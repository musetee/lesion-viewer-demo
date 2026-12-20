// Research Mode: review notes, browsing filters and navigation state (contract research-review/1.0).
// Standalone on purpose: no DOM, no imports. Nothing here ever changes a frozen study result;
// filters only choose which rows are listed, and notes are kept apart from the evidence package.

export const REVIEW_NOTES_SCHEMA = 'lesion-research-review/1.0'
export const DISCREPANCY_CATEGORIES = Object.freeze(['pairing', 'geometry', 'segmentation', 'metric'])
export const DETECTION_OUTCOMES = Object.freeze(['both_hit', 'orig_only', 'recon_only', 'both_miss', 'unknown'])

// ---------------------------------------------------------------- seeded sampling

export function mulberry32(seed) {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6D2B79F5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const byPairId = (a, b) => (a.pair_id < b.pair_id ? -1 : a.pair_id > b.pair_id ? 1 : 0)

// Same seed + same population => same rows, whatever order the rows arrive in. Output keeps input order.
export function sampleRows(rows, size, seed = 0) {
  if (size >= rows.length) return rows.slice()
  const pool = rows.slice().sort(byPairId)
  const rand = mulberry32(seed)
  const picked = new Set()
  for (let i = 0; i < size; i++) {
    const j = i + Math.floor(rand() * (pool.length - i))
    ;[pool[i], pool[j]] = [pool[j], pool[i]]
    picked.add(pool[i])
  }
  return rows.filter((r) => picked.has(r))
}

// ---------------------------------------------------------------- review store

const manifestOf = (experiment) => experiment?.manifest || experiment
const clone = (v) => JSON.parse(JSON.stringify(v))

// '::' separates key parts, so ':' inside a part is escaped; ordinary ids are stored unchanged.
const keyPart = (s) => String(s).replace(/[%:]/g, (c) => encodeURIComponent(c))
export const reviewKey = (reviewerId, frozenRunId, pairId, modelId) =>
  [reviewerId, frozenRunId, pairId, modelId].map(keyPart).join('::')
export const reviewStorageKey = (reviewerId, frozenRunId) =>
  [REVIEW_NOTES_SCHEMA, keyPart(reviewerId), keyPart(frozenRunId)].join('::')

function checkCategories(categories) {
  if (!Array.isArray(categories)) throw new TypeError('categories must be an array')
  const bad = categories.filter((c) => !DISCREPANCY_CATEGORIES.includes(c))
  if (bad.length) throw new RangeError(`unknown discrepancy category: ${bad.join(', ')}`)
  return DISCREPANCY_CATEGORIES.filter((c) => categories.includes(c))
}

const isEmptyEntry = (e) => !e.reviewed && !e.categories.length && !e.note
const sameContent = (a, b) => a.reviewed === b.reviewed && a.note === b.note && a.categories.join() === b.categories.join()

export function createReviewStore({ storage, reviewerId = 'researcher', experiment, onSaveError, now = () => new Date().toISOString() } = {}) {
  const manifest = manifestOf(experiment)
  const runId = manifest?.frozen_run_id
  if (!runId) throw new Error('createReviewStore needs an experiment with frozen_run_id')
  const reviewer = String(reviewerId || '').trim() || 'researcher'
  const spaces = new Map() // reviewer id -> { entries: Map, dirty: Set, corrupt: string|null }
  let lastSaveError = null

  const keyFor = (who, pairId, modelId) => {
    if (!pairId || !modelId) throw new TypeError('a review entry needs both pair_id and model_id')
    return reviewKey(who, runId, pairId, modelId)
  }

  function readStored(who) {
    if (!storage) return { entries: new Map(), corrupt: null }
    const raw = storage.getItem(reviewStorageKey(who, runId))
    if (!raw) return { entries: new Map(), corrupt: null }
    try {
      const doc = JSON.parse(raw)
      if (doc.schema !== REVIEW_NOTES_SCHEMA || doc.frozen_run_id !== runId || !doc.entries) throw new Error('unexpected notes format')
      return { entries: new Map(Object.entries(doc.entries)), corrupt: null }
    } catch {
      return { entries: new Map(), corrupt: raw }
    }
  }

  function reportError(error, phase) {
    let pending = 0
    for (const s of spaces.values()) pending += s.dirty.size
    lastSaveError = { name: error?.name || 'Error', message: error?.message || String(error), phase, at: now(), pending, error }
    onSaveError?.(lastSaveError)
  }

  function space(who) {
    let s = spaces.get(who)
    if (s) return s
    s = { entries: new Map(), dirty: new Set(), corrupt: null }
    spaces.set(who, s)
    try {
      const stored = readStored(who)
      s.entries = stored.entries
      s.corrupt = stored.corrupt
      if (stored.corrupt) reportError(new Error('Saved notes could not be read. The old text is kept as a backup when you next save.'), 'load')
    } catch (err) { reportError(err, 'load') }
    return s
  }

  // Re-reads storage and applies only this session's unsaved keys, so two open tabs do not erase each other.
  // Edits that fail to save stay in memory and are retried with the next save.
  function persist(who) {
    const s = space(who)
    try {
      if (!storage) throw Object.assign(new Error('Browser storage is not available'), { name: 'StorageUnavailableError' })
      const stored = readStored(who)
      if (stored.corrupt) storage.setItem(`${reviewStorageKey(who, runId)}::unreadable-backup`, stored.corrupt)
      const merged = stored.entries
      for (const key of s.dirty) {
        if (s.entries.has(key)) merged.set(key, s.entries.get(key))
        else merged.delete(key)
      }
      storage.setItem(reviewStorageKey(who, runId), JSON.stringify({
        schema: REVIEW_NOTES_SCHEMA, reviewer_id: who, frozen_run_id: runId, entries: Object.fromEntries(merged)
      }))
      s.entries = merged
      s.dirty.clear()
      s.corrupt = null
      if (![...spaces.values()].some((x) => x.dirty.size || x.corrupt)) lastSaveError = null
      return true
    } catch (err) {
      reportError(err, 'save')
      return false
    }
  }

  function put(who, pairId, modelId, entry) {
    const s = space(who), key = keyFor(who, pairId, modelId)
    if (isEmptyEntry(entry)) s.entries.delete(key)
    else s.entries.set(key, entry)
    s.dirty.add(key)
  }

  const peek = (pairId, modelId) => space(reviewer).entries.get(keyFor(reviewer, pairId, modelId))
  function getEntry(pairId, modelId) {
    const e = peek(pairId, modelId)
    return e ? clone(e) : { pair_id: pairId, model_id: modelId, reviewed: false, categories: [], note: '', updated_at: null }
  }

  function edit(pairId, modelId, patch) {
    put(reviewer, pairId, modelId, { ...getEntry(pairId, modelId), ...patch, updated_at: now() })
    persist(reviewer)
    return getEntry(pairId, modelId)
  }

  function setFlag(pairId, modelId, { categories, note, reviewed } = {}) {
    const patch = {}
    if (categories !== undefined) patch.categories = checkCategories(categories)
    if (note !== undefined) patch.note = String(note ?? '')
    if (reviewed !== undefined) patch.reviewed = !!reviewed
    return edit(pairId, modelId, patch)
  }

  function getProgress(rows = [], modelId = null) {
    let total = 0, reviewed = 0, flagged = 0
    for (const row of rows) {
      for (const m of modelId ? [modelId] : Object.keys(row.models || {})) {
        if (!row.models?.[m]) continue
        total++
        const e = peek(row.pair_id, m)
        if (e?.reviewed) reviewed++
        if (e?.categories.length) flagged++
      }
    }
    return { total, reviewed, flagged, remaining: total - reviewed }
  }

  function exportNotesJSON() {
    return {
      schema: REVIEW_NOTES_SCHEMA,
      reviewer_id: reviewer,
      experiment_id: manifest.experiment_id ?? null,
      frozen_run_id: runId,
      protocol_version: manifest.protocol_version ?? null,
      exported_at: now(),
      entries: [...space(reviewer).entries.values()].map(clone)
        .sort((a, b) => byPairId(a, b) || (a.model_id < b.model_id ? -1 : a.model_id > b.model_id ? 1 : 0))
    }
  }

  // Notes always stay under the reviewer who wrote them. Anything that cannot be matched with certainty is
  // returned in `quarantined` and NOT stored; calling again with acceptMismatched is the explicit decision.
  // Notes for a pair or model absent from this experiment are never accepted.
  function importNotesJSON(raw, { acceptMismatched = false } = {}) {
    const doc = typeof raw === 'string' ? JSON.parse(raw) : raw
    if (!doc || typeof doc !== 'object' || !Array.isArray(doc.entries)) throw new TypeError('This file does not contain review notes (no entries list)')
    const who = String(doc.reviewer_id || '').trim() || reviewer
    const versionMismatch = doc.schema !== REVIEW_NOTES_SCHEMA
    const runMismatch = doc.frozen_run_id !== runId
    const rows = experiment?.rows?.length ? experiment.rows : manifest.rows?.length ? manifest.rows : null
    const rowById = rows && new Map(rows.map((r) => [r.pair_id, r]))
    const models = manifest.models?.length ? new Set(manifest.models.map((m) => m.id)) : null
    const accepted = [], quarantined = []
    const s = space(who)
    let changed = false

    for (const src of doc.entries) {
      const hold = (reason, canAccept = true) => quarantined.push({ entry: clone(src ?? null), reason, can_accept: canAccept })
      let entry
      try {
        if (!src.pair_id || !src.model_id) throw new TypeError('missing id')
        entry = {
          pair_id: String(src.pair_id), model_id: String(src.model_id), reviewed: src.reviewed === true,
          categories: checkCategories(src.categories ?? []), note: String(src.note ?? ''), updated_at: src.updated_at ?? null
        }
        if (src.imported_from) entry.imported_from = clone(src.imported_from)
      } catch { hold('invalid_entry', false); continue }
      if (models && !models.has(entry.model_id)) { hold('unknown_model', false); continue }
      if (rowById && !rowById.get(entry.pair_id)?.models?.[entry.model_id]) { hold('unknown_pair', false); continue }
      if (!acceptMismatched && versionMismatch) { hold('schema_version_mismatch'); continue }
      if (!acceptMismatched && runMismatch) { hold('frozen_run_id_mismatch'); continue }
      const local = s.entries.get(keyFor(who, entry.pair_id, entry.model_id))
      if (local && sameContent(local, entry)) { accepted.push(clone(local)); continue }
      if (local && !acceptMismatched) { hold('conflicts_with_local_note'); continue }
      if (versionMismatch || runMismatch) entry.imported_from = { schema: doc.schema ?? null, frozen_run_id: doc.frozen_run_id ?? null }
      put(who, entry.pair_id, entry.model_id, entry)
      accepted.push(clone(entry))
      changed = true
    }
    const saved = changed ? persist(who) : true
    return { accepted, quarantined, versionMismatch, runMismatch, reviewerId: who, reviewerMismatch: who !== reviewer, saved }
  }

  space(reviewer)
  return {
    reviewerId: reviewer,
    frozenRunId: runId,
    getEntry,
    setReviewed: (pairId, modelId, reviewed = true) => edit(pairId, modelId, { reviewed: !!reviewed }),
    setFlag,
    clearEntry: (pairId, modelId) => edit(pairId, modelId, { reviewed: false, categories: [], note: '' }),
    isReviewed: (pairId, modelId) => !!peek(pairId, modelId)?.reviewed,
    isFlagged: (pairId, modelId) => !!peek(pairId, modelId)?.categories.length,
    getProgress,
    getLastSaveError: () => lastSaveError,
    get lastSaveError() { return lastSaveError },
    retrySave: () => [...spaces.keys()].filter((who) => spaces.get(who).dirty.size).every(persist),
    exportNotesJSON,
    importNotesJSON
  }
}

// ---------------------------------------------------------------- filters

export const DEFAULT_FILTERS = Object.freeze({
  model: 'all', sizeBin: 'all', outcome: 'all', singleVoxelOnly: false, lowOverlapMax: null,
  missingEvidenceOnly: false, replayedOnly: false, flaggedOnly: false, unreviewedOnly: false,
  searchText: '', sampleSize: null, sampleSeed: 0,
  pairIds: null, countLabel: '' // exact keyed rows behind a clicked count that has no filter of its own
})

const isAll = (v) => v == null || v === '' || v === 'all'
const numberOrNull = (v) => (v == null || v === '' || !Number.isFinite(Number(v)) ? null : Number(v))

export const outcomeOf = (modelRow) =>
  DETECTION_OUTCOMES.includes(modelRow?.detection_outcome) ? modelRow.detection_outcome : 'unknown'

// Rows without a size bin get their own column, as in schema.js, so no denominator shrinks silently.
export const sizeBinOf = (row) => (row?.size_bin == null ? 'unbinned' : String(row.size_bin))

// Uses the stored flag; a hit that rests on exactly one voxel counts when the flag itself is absent.
export const isSingleVoxelHit = (modelRow) => (typeof modelRow?.single_voxel_hit === 'boolean'
  ? modelRow.single_voxel_hit
  : Object.values(modelRow?.conditions || {}).some((c) => (c?.reported_hit === true || c?.reported_hit === 1) && c.overlap_vox === 1))

const conditionIds = (modelRow, manifest) =>
  manifest?.conditions?.length ? manifest.conditions.map((c) => c.id) : Object.keys(modelRow?.conditions || {})

export const hasMissingEvidence = (modelRow, manifest) => {
  const ids = conditionIds(modelRow, manifest)
  return !ids.length || ids.some((c) => modelRow?.conditions?.[c]?.availability !== 'present')
}
export const hasReplayedEvidence = (modelRow) =>
  Object.values(modelRow?.conditions || {}).some((c) => c?.provenance === 'replayed')

// Every per-model condition must hold for the SAME model. With model 'all', a row is listed when at least
// one model satisfies all of them. `lowOverlapMax` only looks at paired hits that have a stored Dice.
// The random sample is drawn before the reviewed/flagged filters, so it does not shift as review proceeds.
export function filterResearchRows(rows, filters = {}, reviewStore = null, manifest = null) {
  const f = { ...DEFAULT_FILTERS, ...filters }
  const allModels = manifest?.models?.length ? manifest.models.map((m) => m.id) : null
  const low = numberOrNull(f.lowOverlapMax)
  const words = String(f.searchText || '').toLowerCase().split(/\s+/).filter(Boolean)
  const modelsFor = (row) => (isAll(f.model) ? allModels || Object.keys(row.models || {}) : [f.model])

  const evidenceOk = (row, id) => {
    const m = row.models?.[id]
    if (!isAll(f.outcome) && outcomeOf(m) !== f.outcome) return false
    if (f.singleVoxelOnly && !isSingleVoxelHit(m)) return false
    if (low != null) {
      const dice = m?.overlap_3d_dice?.value
      if (outcomeOf(m) !== 'both_hit' || typeof dice !== 'number' || !(dice <= low)) return false
    }
    if (f.missingEvidenceOnly && !hasMissingEvidence(m, manifest)) return false
    if (f.replayedOnly && !hasReplayedEvidence(m)) return false
    return true
  }
  const reviewOk = (row, id) => {
    if (!f.flaggedOnly && !f.unreviewedOnly) return true
    const e = reviewStore?.getEntry(row.pair_id, id)
    return !(f.flaggedOnly && !e?.categories?.length) && !(f.unreviewedOnly && e?.reviewed)
  }
  const textOk = (row) => {
    if (!words.length) return true
    const text = [row.pair_id, row.participant_id, row.scan_id, row.lesion_id, ...Object.values(row.source_row_keys || {})].join(' ').toLowerCase()
    return words.every((w) => text.includes(w))
  }

  const keyed = Array.isArray(f.pairIds) ? new Set(f.pairIds) : null
  const inBin = rows.filter((r) => isAll(f.sizeBin) || sizeBinOf(r) === f.sizeBin)
  let out = inBin.filter((r) => (!keyed || keyed.has(r.pair_id)) && textOk(r) && modelsFor(r).some((id) => evidenceOk(r, id)))
  const populationCount = out.length
  const size = numberOrNull(f.sampleSize)
  const sampleSeed = (numberOrNull(f.sampleSeed) ?? 0) >>> 0
  const sampled = size != null && size >= 1 && size < out.length
  if (sampled) out = sampleRows(out, Math.floor(size), sampleSeed)
  out = out.filter((r) => modelsFor(r).some((id) => evidenceOk(r, id) && reviewOk(r, id)))
  return { rows: out, subsetCount: out.length, fullDenominator: rows.length, binDenominator: inBin.length, populationCount, sampled, sampleSeed }
}

// ---------------------------------------------------------------- navigation

const idsOf = (rows) => rows.map((r) => (typeof r === 'string' ? r : r.pair_id))
const canStepTo = (row, modelId) => typeof row === 'string' || !!row.models?.[modelId]

// One plain object per mounted UI. `rows` arguments are the rows currently listed in Batch Review.
export function createNavigationState(initial = {}) {
  const nav = {
    screen: 'experiment', activeExperimentId: null, activeModelId: null, activePairId: null,
    filters: { ...DEFAULT_FILTERS }, batchScrollTop: 0, selectedIndex: -1, ...initial,

    openExperiment(experimentId) {
      Object.assign(nav, {
        screen: 'experiment', activeExperimentId: experimentId, activeModelId: null, activePairId: null,
        filters: { ...DEFAULT_FILTERS }, batchScrollTop: 0, selectedIndex: -1
      })
      batchView = null
    },
    pushToBatchFromCount({ modelId, sizeBin = 'all', outcome = 'all', pairIds = null, countLabel = '' }) {
      nav.setFilters({ ...DEFAULT_FILTERS, model: modelId ?? 'all', sizeBin, outcome, pairIds, countLabel })
      nav.activeModelId = modelId ?? nav.activeModelId
      nav.screen = 'batch'
    },
    setFilters(filters) {
      nav.filters = { ...DEFAULT_FILTERS, ...filters }
      nav.batchScrollTop = 0
      nav.selectedIndex = -1
      nav.activePairId = null
      batchView = null
    },
    select(rows, pairId) {
      nav.activePairId = pairId
      nav.selectedIndex = idsOf(rows).indexOf(pairId)
      return pairId
    },
    openDetail(pairId, modelId, { scrollTop = nav.batchScrollTop, rows = null } = {}) {
      nav.activePairId = pairId
      nav.activeModelId = modelId
      if (rows) nav.selectedIndex = idsOf(rows).indexOf(pairId)
      nav.batchScrollTop = scrollTop
      batchView = { filters: { ...nav.filters }, batchScrollTop: scrollTop }
      nav.screen = 'detail'
    },
    // Filters and scroll position are exactly those at openDetail. Row and model are the ones now on screen:
    // the opened ones, unless the reader stepped with N/P/U or switched model, which must not lose their place.
    backToBatch() {
      if (batchView) Object.assign(nav, { filters: { ...batchView.filters }, batchScrollTop: batchView.batchScrollTop })
      nav.screen = 'batch'
      return { pairId: nav.activePairId, modelId: nav.activeModelId, filters: { ...nav.filters }, scrollTop: nav.batchScrollTop, selectedIndex: nav.selectedIndex }
    },
    backToExperiment() { nav.screen = 'experiment' },

    // Steps stop at the ends (null) instead of wrapping, so a reader knows the list is finished.
    nextRow: (rows) => step(rows, 1),
    prevRow: (rows) => step(rows, -1),
    // Searches forward, then from the top; null when every other listed row is reviewed for this model.
    nextUnreviewed(rows, reviewStore, modelId = nav.activeModelId) {
      const ids = idsOf(rows), at = ids.indexOf(nav.activePairId)
      for (let k = 1; k <= ids.length; k++) {
        const i = (at + k) % ids.length, id = ids[i]
        if (id !== nav.activePairId && canStepTo(rows[i], modelId) && !reviewStore.getEntry(id, modelId).reviewed) return nav.select(rows, id)
      }
      return null
    }
  }
  let batchView = null
  function step(rows, d) {
    const ids = idsOf(rows), at = ids.indexOf(nav.activePairId)
    const start = at < 0 ? (d > 0 ? 0 : ids.length - 1) : at + d
    for (let i = start; i >= 0 && i < ids.length; i += d) {
      if (canStepTo(rows[i], nav.activeModelId)) return nav.select(rows, ids[i])
    }
    return null
  }
  return nav
}
