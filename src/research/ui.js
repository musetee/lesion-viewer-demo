// Research Mode UI (contract research-review/1.0): Experiment -> Batch Review -> Detail.
// Schema and imaging functions are injected through `deps`, so this file never imports Niivue and
// createResearchController() can be driven in node:test without a DOM or WebGL.
//   deps = { schema: {discoverManifests, validateExperiment, computeModelSizeSummary, verifyAssetBytes},
//            imaging: <all exports of imaging.js>, loadAsset?(experiment, assetId, {signal}) }
import {
  createReviewStore, filterResearchRows, createNavigationState, outcomeOf, hasMissingEvidence, hasReplayedEvidence, isSingleVoxelHit, sizeBinOf,
  DEFAULT_FILTERS, DETECTION_OUTCOMES, DISCREPANCY_CATEGORIES
} from './store.js'

const REVIEWER_KEY = 'lesion-research-review/reviewer'
const ROW_H = 124
const SLICE = { axial: 0, coronal: 1, sagittal: 2, multi: 3 } // Niivue SLICE_TYPE values
const MULTIPLANAR_GRID = 2 // Niivue MULTIPLANAR_TYPE.GRID

// ---------------------------------------------------------------- small pure helpers

const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`)
const pretty = (id) => { const s = String(id ?? '').replace(/_/g, ' '); return s.charAt(0).toUpperCase() + s.slice(1) }
const fmt = (v, d = 3) => (typeof v === 'number' && Number.isFinite(v) ? (Number.isInteger(v) && d !== 3 ? String(v) : v.toFixed(d)) : '–')
const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? String(v) : '–')
const yesNo = (v) => (v === true ? 'Hit' : v === false ? 'Miss' : '–')

export function conditionPair(manifest) {
  const c = manifest?.conditions || []
  const a = c.find((x) => x.role === 'baseline') || c[0]
  const b = c.find((x) => x.role === 'comparison' && x !== a) || c.find((x) => x !== a)
  return [a, b]
}

export function outcomeLabel(manifest, outcome) {
  const [a, b] = conditionPair(manifest)
  return {
    both_hit: 'Both hit', orig_only: `${pretty(a?.id ?? 'baseline')} only`, recon_only: `${pretty(b?.id ?? 'comparison')} only`,
    both_miss: 'Both miss', unknown: 'Unknown'
  }[outcome] ?? pretty(outcome)
}

// Normalizes 'a/b/../c'; returns null when the path leaves the selected folder.
// It may climb out of the manifest folder, so use it for handoff_readme only. Assets go through containedRel().
export function joinRel(base, rel) {
  if (/^([a-zA-Z]:|[\\/])/.test(String(rel))) return null
  const out = []
  for (const p of `${base || ''}/${rel}`.split(/[\\/]+/)) {
    if (!p || p === '.') continue
    if (p === '..') { if (!out.length) return null; out.pop() } else out.push(p)
  }
  return out.join('/')
}

// Asset paths must stay inside the manifest folder: no '..', absolute path, drive letter, backslash or URL scheme.
export function containedRel(rel) {
  if (typeof rel !== 'string' || /[\\\0]/.test(rel) || /^(\/|[a-z][a-z0-9+.-]*:)/i.test(rel)) return null
  const parts = rel.split('/').filter((p) => p && p !== '.')
  return !parts.length || parts.includes('..') ? null : parts.join('/')
}

export function folderSelectionWarning(fileMap) {
  const names = [...(fileMap?.keys?.() || [])]
  return names.length === 1 && /\.json$/i.test(names[0])
    ? 'Only one JSON file was selected. It cannot show images, masks or separate row files. Choose the whole experiment folder instead.'
    : null
}

const shellQuote = (v) => (/^[\w.@%+=:,/-]+$/.test(v) ? v : `'${v.replace(/'/g, `'\\''`)}'`)
// Text to copy only. Nothing in this app runs it.
export function requestCaseCommand(manifest, row, modelId) {
  const rc = manifest?.request_case
  if (!rc?.supported || !rc.instructions_template) return null
  const values = { frozen_run_id: manifest.frozen_run_id, scan_id: row.scan_id, lesion_id: row.lesion_id, model_id: modelId, pair_id: row.pair_id, seed: row.seed, participant_id: row.participant_id }
  return rc.instructions_template.replace(/\{(\w+)\}/g, (m, k) => (values[k] == null ? m : shellQuote(String(values[k]))))
}

export function windowRange({ scrollTop, viewportHeight, rowHeight = ROW_H, count, overscan = 3 }) {
  const first = Math.max(0, Math.min(count, Math.floor(scrollTop / rowHeight) - overscan))
  return { start: first, end: Math.min(count, Math.ceil((scrollTop + viewportHeight) / rowHeight) + overscan) }
}

const isTyping = (el) => !!el && (el.isContentEditable || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT' ||
  (el.tagName === 'INPUT' && !['checkbox', 'radio', 'range', 'button', 'file'].includes(el.type)))

// Returns the action for a keydown, or null when the key belongs to a form field, a dialog or the browser.
export function researchKeyAction(ev, { screen, modalOpen = false } = {}) {
  if (modalOpen || ev.isComposing || ev.ctrlKey || ev.metaKey || ev.altKey) return null
  if (isTyping(ev.target)) return null
  if (ev.key === 'Escape') return screen === 'detail' || screen === 'batch' ? 'back' : null
  if (screen !== 'detail') return null
  if (ev.key === ' ') return /^(BUTTON|INPUT|SUMMARY|A)$/.test(ev.target?.tagName || '') ? null : 'hold'
  if (ev.repeat) return null
  return { n: 'next', p: 'prev', u: 'nextUnreviewed' }[String(ev.key).toLowerCase()] ?? null
}

// ---------------------------------------------------------------- counts

// A count and the rows it opens always come from this one function, so they cannot disagree.
// A row without a record for the model stays in N as `unknown` with its masks missing, as in schema.js.
export function metricPredicate(metric, modelId, manifest) {
  const [kind, value, extra] = metric.split('|')
  const of = (r) => r.models?.[modelId]
  const eligible = (r) => outcomeOf(of(r)) === 'both_hit' && of(r).overlap_3d_dice?.status !== 'disabled'
  switch (kind) {
    case 'n': return () => true
    case 'outcome': return (r) => outcomeOf(of(r)) === value
    case 'single_voxel': return (r) => isSingleVoxelHit(of(r))
    case 'dice_eligible': return eligible
    case 'dice_recovered': return (r) => eligible(r) && Number.isFinite(of(r).overlap_3d_dice?.value)
    case 'majority': return (r) => (of(r)?.majority_3seed_decision?.outcome ?? 'unknown') === value
    case 'sensitivity': return (r) => (of(r)?.sensitivity?.[`${value}_outcome`] ?? 'unknown') === extra
    case 'missing': return (r) => hasMissingEvidence(of(r), manifest)
    case 'replayed': return (r) => hasReplayedEvidence(of(r))
    case 'avail': return (r) => (of(r)?.conditions?.[value]?.availability ?? 'missing') === extra
    case 'prov': return (r) => of(r)?.conditions?.[value]?.provenance === extra
    default: throw new RangeError(`unknown count '${metric}'`)
  }
}

// The majority vote is one decision per lesion, so the rows for its other seeds are not counted again.
function firstRowPerLesion(rows) {
  const seen = new Set()
  return rows.filter((r) => {
    const key = JSON.stringify(r.scan_id != null && r.lesion_id != null ? [r.scan_id, r.lesion_id] : [r.pair_id])
    return !seen.has(key) && !!seen.add(key)
  })
}

export function rowsForMetric(rows, metric, modelId, manifest, sizeBin = 'all') {
  const keep = metricPredicate(metric, modelId, manifest)
  return (metric.startsWith('majority|') ? firstRowPerLesion(rows) : rows).filter((r) => (sizeBin === 'all' || sizeBinOf(r) === sizeBin) && keep(r))
}

// Declared bins first, then any bin that only appears in the rows.
export function sizeBinsOf(manifest, rows) {
  const declared = manifest.size_bins || [], known = new Set(declared.map((b) => b.id))
  return [...declared, ...[...new Set(rows.map(sizeBinOf))].filter((id) => !known.has(id)).map((id) => ({ id, label: `${pretty(id)} (not declared)` }))]
}

export const coveragesOf = (manifest) => (manifest?.metrics?.sensitivity_coverages || []).filter(Number.isFinite)
  .map((c) => ({ key: `cov${Math.round(c * 100)}`, label: `${Math.round(c * 100)}% coverage` }))

const median = (a) => { if (!a.length) return null; const s = a.slice().sort((x, y) => x - y), m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2 }

// Every difference between a line counted here and the matching cell summary[modelId][sizeBin] from schema.js.
function compareWithSchema(line, ref) {
  const out = []
  const check = (key, mine, theirs) => { if (theirs !== undefined && mine !== theirs) out.push(`${key} is ${mine ?? 'empty'} from rows but ${theirs ?? 'empty'} in the schema summary`) }
  const checkGroup = (key, mine, theirs) => { for (const o of DETECTION_OUTCOMES) check(`${key} ${o}`, mine[o], theirs?.[o]) }
  check('N', line.n, ref.N)
  for (const o of DETECTION_OUTCOMES) check(o, line.outcomes[o], ref[o])
  check('single_vox_hits', line.singleVoxel, ref.single_vox_hits)
  check('dice_eligible', line.diceEligible, ref.dice_eligible)
  check('dice_recovered', line.diceRecovered, ref.dice_recovered)
  check('dice_median', line.diceMedian, ref.dice_median)
  checkGroup('majority_3seed_counts', line.majority, ref.majority_3seed_counts)
  for (const [k, counts] of Object.entries(line.sensitivity)) checkGroup(`sensitivity_counts ${k}`, counts, ref.sensitivity_counts?.[k])
  check('missing_masks', line.masks.missing, ref.missing_masks)
  check('invalid_masks', line.masks.invalid, ref.invalid_masks)
  check('replayed_masks', line.masks.replayed, ref.replayed_masks)
  check('gate_verdict', line.gate, ref.gate_verdict)
  return out
}

// `reference` is schema.js' summary, or the function that computes it. `missing` counts lesions with at least
// one mask not present; `masks` counts single masks (one per condition), which is the unit schema.js uses.
export function buildCountMatrix(manifest, rows, reference = null) {
  const bins = [...sizeBinsOf(manifest, rows), { id: 'all', label: 'All sizes' }], coverages = coveragesOf(manifest)
  const mismatches = []
  let summary = reference
  if (typeof reference === 'function') {
    try { summary = reference(manifest, rows) } catch (err) { summary = null; mismatches.push(`Summary cross-check failed: ${err.message}`) }
  }
  const lines = []
  for (const model of manifest.models || []) {
    for (const bin of bins) {
      const pick = (metric) => rowsForMetric(rows, metric, model.id, manifest, bin.id), count = (metric) => pick(metric).length
      const group = (kind) => Object.fromEntries(DETECTION_OUTCOMES.map((o) => [o, count(`${kind}|${o}`)]))
      const masks = (kind, state) => (manifest.conditions || []).reduce((sum, c) => sum + count(`${kind}|${c.id}|${state}`), 0)
      const line = {
        model, bin, n: count('n'), outcomes: group('outcome'), singleVoxel: count('single_voxel'), majority: group('majority'),
        sensitivity: Object.fromEntries(coverages.map(({ key }) => [key, group(`sensitivity|${key}`)])),
        diceEligible: count('dice_eligible'), diceRecovered: count('dice_recovered'),
        diceMedian: median(pick('dice_recovered').map((r) => r.models[model.id].overlap_3d_dice.value)),
        missing: count('missing'), masks: { missing: masks('avail', 'missing'), invalid: masks('avail', 'invalid'), replayed: masks('prov', 'replayed') },
        gate: manifest.metrics?.gate_verdicts?.[model.id]?.[bin.id] ?? null
      }
      const ref = summary?.[model.id]?.[bin.id]
      if (ref && bin.id !== 'all') mismatches.push(...compareWithSchema(line, ref).map((t) => `${model.label || model.id}, ${bin.label}: ${t}`))
      lines.push(line)
    }
  }
  return { lines, mismatches }
}

// Stage 2 panes show two different places: no overlap, no difference pane, crosshair linked by offset from each target.
export function viewingPolicy(manifest) {
  const lay = manifest?.viewing_layout || {}, site = manifest?.comparison_mode === 'site_comparison'
  return { site, linkMode: lay.link_mode || (site ? 'relative_target_offset' : 'same_world_coord'), diffAllowed: !site && lay.enable_difference_pane !== false }
}

// ---------------------------------------------------------------- stored vs recomputed

// Instance masks are scored on the selected label only. A 0/1 mask has no instance labels, so all of it is used.
export function maskScope(img, labelId) {
  if (!img) return { labelId: null, note: null, usable: false }
  const id = labelId == null || labelId === '' ? null : Number(labelId)
  let max = 0, found = false, binary = true
  for (let i = 0; i < img.length; i++) {
    const v = img[i]
    if (v !== 0 && v !== 1) binary = false
    if (v > max) max = v
    if (v === id) found = true
  }
  if (id != null && !binary && found) return { labelId: id, note: null, usable: true }
  if (binary) return { labelId: null, note: id != null && id !== 1 ? 'binary mask without lesion labels: the whole mask is used' : null, usable: true }
  if (id == null) return { labelId: null, note: 'no component id stored: the whole mask is used', usable: true }
  return { labelId: null, note: `label ${labelId} is not in this mask`, usable: false }
}

export function buildDiceComparison({ manifest, modelRow, recomputed = null, unavailableReason = null, tolerance = 5e-4 }) {
  const [a, b] = conditionPair(manifest)
  const ca = modelRow?.conditions?.[a?.id] || {}, cb = modelRow?.conditions?.[b?.id] || {}, d = modelRow?.overlap_3d_dice || {}
  const disabled = manifest.comparison_mode === 'site_comparison' || d.status === 'disabled'
  const r = disabled ? null : recomputed
  const line = (key, label, stored, fresh, tol = 0) => ({
    key, label, stored: stored ?? null, recomputed: fresh ?? null,
    disagree: stored != null && fresh != null && (typeof stored === 'number' && typeof fresh === 'number' ? Math.abs(stored - fresh) > tol + 1e-12 : stored !== fresh)
  })
  const A = pretty(a?.id), B = pretty(b?.id)
  const lines = [
    line('dice', '3D Dice (prediction vs prediction)', d.value, r?.dice3d, tolerance),
    line('outcome', 'Detection outcome', modelRow?.detection_outcome, r?.outcome),
    line('hitA', `${A}: detected`, ca.reported_hit, r?.origHit), line('hitB', `${B}: detected`, cb.reported_hit, r?.reconHit),
    line('ovA', `${A}: voxels on target`, ca.overlap_vox, r?.origOverlapVox), line('ovB', `${B}: voxels on target`, cb.overlap_vox, r?.reconOverlapVox),
    line('inter', 'Shared voxels', d.intersection_vox, r?.intersectionVox),
    line('volA', `${A}: predicted voxels`, d.vol_a_vox, r?.volAVox), line('volB', `${B}: predicted voxels`, d.vol_b_vox, r?.volBVox)
  ]
  // Dice stored for a pair that recomputes as ineligible (or the reverse) is also a disagreement.
  if (r && (r.status === 'computed' || r.status === 'ineligible') && (d.value != null) !== (r.dice3d != null) && d.status !== 'unavailable' && d.status != null) lines[0].disagree = true
  let message = null
  if (disabled) message = 'Disabled: different physical sites'
  else if (!r) message = unavailableReason || 'Not recomputed: masks are not available'
  else if (r.status !== 'computed' && r.status !== 'ineligible') message = `Not recomputed: ${pretty(r.reason || r.status)}${r.missingMasks?.length ? ` (${r.missingMasks.join(', ')})` : ''}`
  return { disabled, lines, disagreements: lines.filter((l) => l.disagree).length, message, storedReason: d.reason ?? null, storedStatus: d.status ?? null }
}

// ---------------------------------------------------------------- affine helpers (native voxel <-> mm)

const vox2mm = (A, v) => [0, 1, 2].map((r) => A[r][0] * v[0] + A[r][1] * v[1] + A[r][2] * v[2] + A[r][3])
export function mm2vox(A, mm) {
  const [a, b, c] = A[0], [d, e, f] = A[1], [g, h, i] = A[2]
  const det = a * (e * i - f * h) - b * (d * i - f * g) + c * (d * h - e * g)
  const x = mm[0] - A[0][3], y = mm[1] - A[1][3], z = mm[2] - A[2][3]
  return [
    ((e * i - f * h) * x + (c * h - b * i) * y + (b * f - c * e) * z) / det,
    ((f * g - d * i) * x + (a * i - c * g) * y + (c * d - a * f) * z) / det,
    ((d * h - e * g) * x + (b * g - a * h) * y + (a * e - b * d) * z) / det
  ]
}

// Storage axis that runs along the anatomical plane's normal, plus flips that match the radiological viewer.
export function planeOrientation(affine, plane = 'axial') {
  const world = { axial: 2, coronal: 1, sagittal: 0 }[plane] ?? 2
  const axis = [0, 1, 2].reduce((best, k) => (Math.abs(affine[world][k]) > Math.abs(affine[world][best]) ? k : best), 0)
  const [u, v] = [[1, 2], [0, 2], [0, 1]][axis]
  const main = (k) => [0, 1, 2].reduce((best, w) => (Math.abs(affine[w][k]) > Math.abs(affine[best][k]) ? w : best), 0)
  const up = affine[main(u)][u] > 0
  return { plane: ['sagittal', 'coronal', 'axial'][axis], axis, flipU: main(u) === 0 ? up : !up, flipV: affine[main(v)][v] > 0 }
}

// ---------------------------------------------------------------- controller (no DOM)

function normalizeExperiment(raw, fileMap) {
  const manifest = raw?.manifest || raw
  const manifestPath = raw?.manifestPath ?? raw?.manifest_path ?? raw?.path ?? ''
  const baseDir = raw?.baseDir ?? raw?.base_dir ?? raw?.rootRel ?? (manifestPath.includes('/') ? manifestPath.slice(0, manifestPath.lastIndexOf('/')) : '')
  const pick = (c, k) => (c instanceof Map ? c.get(k) : c?.[k])
  const fileAt = (rel) => { const p = rel == null ? null : joinRel(baseDir, rel); return p == null ? null : fileMap?.get(p) ?? null }
  const assetAt = (rel) => { const p = containedRel(rel); return p == null ? null : fileMap?.get(baseDir ? `${baseDir}/${p}` : p) ?? null }
  // Discovery has already decided which files an asset may use; its null is final. A bare manifest has no such entries.
  const resolved = raw?.manifest ? raw.assets : null
  const has = (o, id) => o != null && Object.prototype.hasOwnProperty.call(o, id)
  return {
    raw, manifest, rows: raw?.rows?.length ? raw.rows : manifest?.rows || [], manifestPath, baseDir, fileAt,
    fileFor: (id) => pick(raw?.assetFiles, id) ?? (has(resolved, id) ? resolved[id]?.entry ?? null : assetAt(manifest?.assets?.[id]?.path)),
    warnings: raw?.warnings || [], validation: raw?.validation ?? null
  }
}

const textOf = (x) => {
  if (typeof x === 'string') return x
  const text = String(x?.message ?? x?.reason ?? x?.code ?? JSON.stringify(x))
  return x?.pair_id && !text.includes(x.pair_id) ? `${x.pair_id}: ${text}` : text
}

export function createResearchController({ deps = {}, storage = null, onRender = () => {}, reviewerId, now } = {}) {
  const schema = deps.schema || {}
  const nav = createNavigationState()
  let experiments = [], experiment = null, store = null, rowById = new Map(), messages = [], errors = [], notice = null
  let matrix = null, batch = null, frozenList = null, opened = null, quarantine = null, reviewer = reviewerId || '', reviewerError = null
  if (!reviewer) { try { reviewer = storage?.getItem(REVIEWER_KEY) || '' } catch (err) { reviewerError = err } }

  const render = (what = 'all') => onRender(ctl, what)
  const makeStore = () => createReviewStore({ storage, reviewerId: reviewer, experiment: { manifest: experiment.manifest, rows: experiment.rows }, ...(now && { now }) })
  const currentList = () => frozenList || ctl.getBatch().rows

  // Rows behind a count. Outcome and size filters are used when they give the same rows; otherwise the keys are pinned.
  function openCount({ modelId, sizeBin = 'all', metric = 'n', label = '' }) {
    const ids = rowsForMetric(experiment.rows, metric, modelId, experiment.manifest, sizeBin).map((r) => r.pair_id)
    const [kind, value] = metric.split('|')
    const plain = { modelId, sizeBin, outcome: kind === 'outcome' ? value : 'all' }
    const listed = filterResearchRows(experiment.rows, { model: modelId, sizeBin, outcome: plain.outcome }, store, experiment.manifest).rows
    const same = listed.length === ids.length && listed.every((r, i) => r.pair_id === ids[i])
    nav.pushToBatchFromCount(same ? plain : { ...plain, outcome: 'all', pairIds: ids, countLabel: label || metric })
    batch = null; frozenList = null; notice = null
    render()
    return ids
  }

  function stepTo(pairId, endMessage) {
    notice = pairId ? null : endMessage
    render('detail')
    return pairId
  }

  const ctl = {
    nav,
    get experiments() { return experiments },
    get experiment() { return experiment },
    get manifest() { return experiment?.manifest ?? null },
    get rows() { return experiment?.rows ?? [] },
    get store() { return store },
    get messages() { return messages },
    get errors() { return errors },
    get notice() { return notice },
    get quarantine() { return quarantine },
    get reviewerId() { return reviewer },
    get saveError() { return store?.lastSaveError ?? (reviewerError && { name: reviewerError.name, message: reviewerError.message, phase: 'reviewer', pending: 0 }) },
    getRow: (pairId = nav.activePairId) => rowById.get(pairId) ?? null,

    async openFileMap(fileMap) {
      if (typeof schema.discoverManifests !== 'function') throw new Error('Research Mode is missing its schema module (discoverManifests)')
      const found = await schema.discoverManifests(fileMap)
      const warning = found?.warnings?.some((w) => w?.code === 'single_json_only') ? null : folderSelectionWarning(fileMap)
      return ctl.setExperiments(found?.experiments || [], { fileMap, warnings: [warning, ...(found?.warnings || [])].filter(Boolean) })
    },
    setExperiments(list, { fileMap = null, warnings = [] } = {}) {
      experiments = list.map((x) => normalizeExperiment(x, fileMap))
      experiment = null; store = null; matrix = null; batch = null; frozenList = null; quarantine = null; rowById = new Map()
      errors = []
      messages = warnings.map(textOf)
      if (!experiments.length) { errors = ['No review.json was found in this selection.']; render(); return experiments }
      ctl.openExperiment(0)
      return experiments
    },
    openExperiment(index) {
      const next = experiments[index]
      if (!next) throw new RangeError(`no experiment ${index}`)
      experiment = next; store = null; rowById = new Map(next.rows.map((r) => [r.pair_id, r]))
      matrix = null; batch = null; frozenList = null; quarantine = null; notice = null; errors = []
      nav.openExperiment(next.manifest?.experiment_id ?? String(index))
      nav.activeModelId = next.manifest?.models?.[0]?.id ?? null
      let v = next.validation
      try { v = v ?? schema.validateExperiment?.(next.manifest, next.rows, {}) } catch (err) { errors.push(`Validation stopped: ${err.message}`) }
      errors.push(...(v?.errors || []).map(textOf))
      next.summary = v?.summary ?? null
      next.notes = [...next.warnings, ...(v?.warnings || []), ...(v?.discrepancies || [])].map(textOf)
      try { store = makeStore() } catch (err) { errors.push(`Reviewing is not possible: ${err.message}`) }
      render()
    },
    setReviewer(id) {
      reviewer = String(id || '').trim()
      reviewerError = null
      try { storage?.setItem(REVIEWER_KEY, reviewer) } catch (err) { reviewerError = err }
      if (experiment) { store = makeStore(); batch = null }
      quarantine = null
      render()
    },

    getMatrix: () => (matrix ??= buildCountMatrix(experiment.manifest, experiment.rows, experiment.summary ?? schema.computeModelSizeSummary)),
    openCount,
    setFilters(patch) { nav.setFilters({ ...nav.filters, ...patch }); if (nav.filters.model !== 'all') nav.activeModelId = nav.filters.model; batch = null; notice = null; render('batch') },
    resetFilters() { nav.setFilters({ ...DEFAULT_FILTERS }); batch = null; notice = null; render('batch') },
    getBatch: () => (batch ??= filterResearchRows(experiment.rows, nav.filters, store, experiment.manifest)),
    openBatch() { nav.screen = 'batch'; batch = null; render() },

    openDetail(pairId, modelId = nav.activeModelId, scrollTop = nav.batchScrollTop) {
      if (!rowById.get(pairId)?.models?.[modelId]) return false
      frozenList = ctl.getBatch().rows // N/P keep walking this list even if a review changes what the filters match
      nav.openDetail(pairId, modelId, { scrollTop, rows: frozenList })
      opened = pairId; notice = null
      render()
      return true
    },
    back() {
      if (nav.screen === 'batch') { nav.backToExperiment(); render(); return null }
      if (nav.screen !== 'detail') return null
      const view = nav.backToBatch()
      frozenList = null; batch = null
      const index = ctl.getBatch().rows.findIndex((r) => r.pair_id === view.pairId)
      nav.selectedIndex = index
      notice = index < 0 ? 'The lesion you just viewed no longer matches these filters.' : null
      const result = { ...view, selectedIndex: index, moved: view.pairId !== opened }
      ctl.lastBack = result
      render()
      return result
    },
    list: currentList,
    next: () => stepTo(nav.nextRow(currentList()), 'End of the list.'),
    prev: () => stepTo(nav.prevRow(currentList()), 'Start of the list.'),
    nextUnreviewed: () => stepTo(nav.nextUnreviewed(currentList(), store), 'No other unreviewed lesion in this list for this model.'),
    setModel(modelId) {
      if (!ctl.getRow()?.models?.[modelId]) return false
      nav.activeModelId = modelId
      notice = null
      render('detail')
      return true
    },

    entry: (pairId = nav.activePairId, modelId = nav.activeModelId) => store.getEntry(pairId, modelId),
    setFlag(patch, pairId = nav.activePairId, modelId = nav.activeModelId) {
      const e = store.setFlag(pairId, modelId, patch)
      render('review')
      return e
    },
    markReviewed: (reviewed = true) => ctl.setFlag({ reviewed }),
    retrySave() { const ok = store?.retrySave() ?? true; if (reviewerError) ctl.setReviewer(reviewer); else render('review'); return ok },

    exportNotes: () => store.exportNotesJSON(),
    importNotes(raw, { acceptMismatched = false } = {}) {
      try {
        const result = store.importNotesJSON(raw, { acceptMismatched })
        quarantine = { raw, ...result, error: null }
      } catch (err) { quarantine = { raw: null, accepted: [], quarantined: [], error: err.message } }
      batch = null
      render()
      return quarantine
    },
    acceptQuarantined: () => (quarantine?.raw ? ctl.importNotes(quarantine.raw, { acceptMismatched: true }) : null),
    dismissQuarantine() { quarantine = null; render() }
  }
  return ctl
}

// ---------------------------------------------------------------- asset loading

async function sha256Hex(bytes) {
  if (!globalThis.crypto?.subtle) return null
  const h = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))
  return Array.from(h, (b) => b.toString(16).padStart(2, '0')).join('')
}

const dims3 = (d) => (d?.length > 3 ? [d[1], d[2], d[3]] : d?.slice(0, 3)).map(Number)
const assertAlive = (signal) => { if (signal?.aborted) throw Object.assign(new Error('Load aborted'), { name: 'AbortError' }) }

export function makeAssetLoader({ nvImageCtor, schema }) {
  return async (experiment, id, { signal } = {}) => {
    const meta = experiment.manifest.assets?.[id]
    if (!meta) throw new Error(`asset ${id} is not listed in review.json`)
    // Windows separators are accepted here because schema.js resolves them; '..' is still refused.
    if (containedRel(String(meta.path ?? '').replace(/\\/g, '/')) == null) throw new Error(`unsafe path: ${meta.path} is outside the review.json folder`)
    const file = experiment.fileFor(id)
    if (!file) throw new Error(`file not found: ${meta.path}`)
    const bytes = file instanceof Uint8Array ? file : new Uint8Array(await file.arrayBuffer())
    assertAlive(signal)
    let hashChecked = false
    if (meta.sha256) {
      const got = await sha256Hex(bytes)
      hashChecked = got != null
      if (got && got !== String(meta.sha256).toLowerCase()) throw new Error(`file changed: SHA-256 of ${meta.path} does not match review.json`)
    }
    let allZero = false
    if (typeof schema.verifyAssetBytes === 'function') {
      // `ok` is also false for an empty mask or a hash that was never recorded. Neither is a broken file:
      // an empty prediction can be a genuine miss, so it is passed on and judged by emptyMaskProblem().
      const v = await schema.verifyAssetBytes(bytes, meta, hashChecked ? sha256Hex : undefined)
      if (v?.hash_ok === false) throw new Error(`file changed: SHA-256 of ${meta.path} does not match review.json`)
      allZero = v?.all_zero === true
    }
    assertAlive(signal)
    if (!nvImageCtor) throw new Error('image reader is not available')
    const name = meta.path.split('/').pop()
    const nvimg = await nvImageCtor.loadFromFile({ file: file instanceof Uint8Array ? new File([file], name) : file, name })
    assertAlive(signal)
    const dims = dims3(nvimg.hdr.dims)
    if (meta.dims && dims3(meta.dims).some((v, k) => v !== dims[k])) throw new Error(`image size of ${meta.path} does not match review.json`)
    if (meta.affine && meta.affine.slice(0, 3).some((r, i) => r.some((v, j) => Math.abs(v - nvimg.hdr.affine[i][j]) > 1e-3))) {
      throw new Error(`image position (affine) of ${meta.path} does not match review.json`)
    }
    return { id, meta, nvimg, img: nvimg.img, hdr: nvimg.hdr, dims, pixDims: [1, 2, 3].map((k) => Math.abs(nvimg.hdr.pixDims[k])), affine: nvimg.hdr.affine, hashChecked, allZero }
  }
}

// An empty reference is never valid; an empty prediction contradicts a reported hit.
export function emptyMaskProblem(asset, kind, reportedHit = null) {
  if (!asset?.allZero) return null
  if (kind === 'ref') return 'file is empty (no labelled voxels)'
  return reportedHit === true || reportedHit === 1 ? 'file is empty although a hit is reported' : null
}

const isCanceled = (e) => e?.name === 'AbortError' || e?.name === 'StaleLoadError'

function slopeOf(hdr) {
  const s = Number(hdr?.scl_slope), i = Number(hdr?.scl_inter)
  return [Number.isFinite(s) && s !== 0 ? s : 1, Number.isFinite(i) ? i : 0]
}
function calibrated(asset) {
  const [s, i] = slopeOf(asset.hdr)
  return s === 1 && i === 0 ? asset.img : Float32Array.from(asset.img, (v) => v * s + i)
}
// Display window in calibrated units from non-background voxels; also works for z-scored images.
const windows = new WeakMap()
function windowOf(asset) {
  if (windows.has(asset)) return windows.get(asset)
  const { img } = asset, [s, i0] = slopeOf(asset.hdr), step = Math.max(1, Math.floor(img.length / 65536)), vals = []
  for (let i = 0; i < img.length; i += step) if (Number.isFinite(img[i]) && img[i] !== 0) vals.push(img[i] * s + i0)
  vals.sort((a, b) => a - b)
  const q = (p) => vals[Math.floor(p * (vals.length - 1))]
  const wl = vals.length ? [q(0.01), Math.max(q(0.995), q(0.01) + 1e-3)] : [0, 1]
  windows.set(asset, wl)
  return wl
}

const gridProblem = (imaging, image, mask) => {
  const g = imaging.checkAssetGridCompat?.(image, mask)
  return g && !g.compatible ? `not on the image grid (${pretty(g.reason).toLowerCase()})` : null
}

// ---------------------------------------------------------------- batch thumbnails

function createThumbnails({ root, ctl, imaging, cache }) {
  const rgbaCache = new Map(), queue = [], jobs = new Map()
  let running = 0
  const observer = new IntersectionObserver((entries) => {
    for (const e of entries) e.isIntersecting ? enqueue(e.target) : cancel(e.target)
  }, { root, rootMargin: '150px' })

  function enqueue(cv) {
    if (jobs.has(cv) || cv.dataset.done) return
    const job = { cv, ctrl: new AbortController() }
    jobs.set(cv, job); queue.push(job); pump()
  }
  function cancel(cv) {
    const job = jobs.get(cv)
    if (!job) return
    job.ctrl.abort(); jobs.delete(cv)
  }
  function pump() {
    while (running < 3 && queue.length) {
      const job = queue.shift()
      if (job.ctrl.signal.aborted) continue
      running++
      draw(job).catch((err) => {
        if (isCanceled(err) || job.ctrl.signal.aborted) return
        const s = document.createElement('span')
        s.className = 'rm-badge bad'; s.textContent = `Cannot show: ${err.message}`
        job.cv.replaceWith(s)
      }).finally(() => { running--; if (jobs.get(job.cv) === job) jobs.delete(job.cv); pump() })
    }
  }
  async function draw({ cv, ctrl }) {
    const { pair, model, cond } = cv.dataset, signal = ctrl.signal
    const { manifest } = ctl, row = ctl.getRow(pair), lay = manifest.viewing_layout || {}
    const [a, b] = conditionPair(manifest), c = row.conditions[cond], m = row.models[model].conditions[cond]
    const load = (id) => cache.load(id, { signal })
    const wlId = lay.shared_window === false ? c.image_asset_id : row.conditions[a.id]?.image_asset_id ?? c.image_asset_id
    const hash = (id) => (id ? manifest.assets?.[id]?.sha256 || `id:${id}` : null)
    const image = await load(c.image_asset_id), wlImage = await load(wlId)
    const [wlMin, wlMax] = windowOf(wlImage)
    const o = planeOrientation(image.affine, lay.default_plane || 'axial')
    const isB = cond === b?.id, cropMm = lay.crop_mm || 40
    const key = imaging.makeThumbnailKey({
      [isB ? 'assetHashB' : 'assetHashA']: hash(c.image_asset_id), [isB ? 'maskHashB' : 'maskHashA']: hash(m.pred_mask_asset_id),
      refHash: hash(c.target_mask_asset_id), targetCenterVox: c.target_center_vox, plane: o.plane, wlMin, wlMax,
      overlayFlags: 'ref+pred', cropMm, refLabel: c.target_label_id, flips: [o.flipU, o.flipV]
    })
    let out = rgbaCache.get(key)
    if (!out) {
      const pred = await load(m.pred_mask_asset_id), ref = c.target_mask_asset_id ? await load(c.target_mask_asset_id) : null
      for (const [mask, name] of [[pred, 'prediction'], [ref, 'reference']]) {
        const bad = mask && (gridProblem(imaging, image, mask) || emptyMaskProblem(mask, mask === pred ? 'pred' : 'ref', m.reported_hit))
        if (bad) throw new Error(`${name} ${bad}`)
      }
      const scope = maskScope(ref?.img, c.target_label_id), [slope, inter] = slopeOf(image.hdr)
      const colors = imaging.RESEARCH_LABEL_COLORS, codes = imaging.RESEARCH_LABEL_CODES
      const wl = [(wlMin - inter) / slope, (wlMax - inter) / slope]
      out = imaging.renderCropThumbnailRGBA({
        imgVol: image.img, refMask: scope.usable ? ref.img : null, predMask: pred.img, dims: image.dims, pixDims: image.pixDims,
        targetCenterVox: c.target_center_vox, plane: o.plane, cropMm, wlMin: wl[0], wlMax: wl[1], showRef: true, showPred: true,
        refLabelId: scope.labelId, flipU: o.flipU, flipV: o.flipV,
        ...(colors && codes && { predColorRgb: colors[isB ? codes.PRED_B : codes.PRED_A], refColorRgb: colors[codes.REF] })
      })
      rgbaCache.set(key, out)
      if (rgbaCache.size > 600) rgbaCache.delete(rgbaCache.keys().next().value)
    }
    assertAlive(signal)
    cv.width = out.width; cv.height = out.height
    cv.getContext('2d').putImageData(new ImageData(out.rgba, out.width, out.height), 0, 0)
    cv.dataset.done = '1'
    cv.title = out.extendsOutsideCrop ? 'Prediction continues outside this crop' : ''
  }
  return {
    observe: (el) => el.querySelectorAll('canvas[data-pair]').forEach((c) => observer.observe(c)),
    release: (el) => el.querySelectorAll('canvas[data-pair]').forEach((c) => { observer.unobserve(c); cancel(c) }),
    destroy() { observer.disconnect(); for (const j of jobs.values()) j.ctrl.abort(); jobs.clear(); queue.length = 0 }
  }
}

// ---------------------------------------------------------------- detail viewer (Niivue)

function createDetailViewer({ canvases, niivueCtor, nvImageCtor, imaging, onMove, onWindow }) {
  const panes = [] // { nv, imageKey, lab, diff }
  const view = { plane: 'axial', zoom: 1, fit: false, opacity: 0.85 }
  let ready = null, cur = null, linking = false, generation = 0

  const init = () => (ready ??= (async () => {
    for (const canvas of canvases) {
      const nv = new niivueCtor({
        backColor: [0, 0, 0, 1], crosshairColor: [0.2, 1, 0.6, 0.85], crosshairWidth: 0.5, isColorbar: false, isOrientCube: false,
        dragAndDropEnabled: false, loadingText: '', logLevel: 'error', multiplanarShowRender: 0, isRadiologicalConvention: true
      })
      await nv.attachToCanvas(canvas)
      const pane = { nv, imageKey: null, lab: null, diff: null }
      nv.onLocationChange = () => moved(panes.indexOf(pane))
      nv.onIntensityChange = () => windowed(pane)
      panes.push(pane)
    }
  })())

  const imageOf = (i) => (i === 1 ? cur.imageB : cur.imageA)
  const targetOf = (i) => (i === 1 ? cur.targetB : cur.targetA)
  const voxAt = (i) => { const { nv } = panes[i]; return mm2vox(imageOf(i).affine, nv.frac2mm(nv.scene.crosshairPos, 0, true)) }
  function place(i, vox) {
    const { nv } = panes[i], f = nv.mm2frac(vox2mm(imageOf(i).affine, vox), 0, true)
    nv.scene.crosshairPos = [f[0], f[1], f[2]]
    nv.drawScene()
  }
  function linked(from, to, vox) {
    if (to === from) return vox
    const src = imageOf(from), dst = imageOf(to), mode = (from === 1) !== (to === 1) ? cur.linkMode : 'same_world_coord'
    if (mode === 'same_world_coord' && cur.gridNote) return mm2vox(dst.affine, vox2mm(src.affine, vox)) // different grids: link by mm
    return imaging.linkCrosshairCoords({ sourceVox: vox, sourceTargetVox: targetOf(from), targetTargetVox: targetOf(to), linkMode: mode, dims: dst.dims })
  }
  function moved(i) {
    if (linking || !cur || i < 0 || !imageOf(i)) return
    linking = true
    try {
      const vox = voxAt(i)
      for (let k = 0; k < panes.length; k++) if (k !== i && imageOf(k) && panes[k].nv.volumes.length) place(k, linked(i, k, vox))
      report()
    } catch (err) { onMove(null, err) } finally { linking = false }
  }
  function report() {
    const at = [0, 1].map((i) => (imageOf(i) && panes[i].nv.volumes.length ? voxAt(i).map(Math.round) : null))
    onMove({ at, axis: cur.imageA || cur.imageB ? planeOrientation((cur.imageA || cur.imageB).affine, view.plane === 'multi' ? 'axial' : view.plane).axis : 2, dims: (cur.imageA || cur.imageB)?.dims }, null)
  }
  function windowed(pane) {
    const v = pane.nv.volumes[0]
    if (linking || !cur || !v) return
    if (cur.sharedWindow) setWindow(v.cal_min, v.cal_max, pane)
    onWindow([v.cal_min, v.cal_max])
  }
  function setWindow(lo, hi, except = null) {
    linking = true
    for (const p of panes) {
      const v = p.nv.volumes[0]
      if (!v || p === except) continue
      v.cal_min = lo; v.cal_max = hi
      p.nv.updateGLVolume()
    }
    linking = false
  }

  // Puts the target in the tile centre with `mm` millimetres across the shorter side.
  function focus(i, mm) {
    const { nv } = panes[i]
    if (!nv.volumes.length) return
    nv.setPan2Dxyzmm([0, 0, 0, 1])
    nv.drawScene()
    if (!mm || view.plane === 'multi' || !nv.canvas.clientWidth) return
    const tile = nv.screenSlices.find((t) => t.axCorSag <= 2 && t.leftTopWidthHeight?.[2] > 0)
    if (!tile) return
    const [l, t, w, h] = tile.leftTopWidthHeight, frac = nv.mm2frac(vox2mm(imageOf(i).affine, targetOf(i)), 0, true)
    const at = (p, z) => { nv.setPan2Dxyzmm([...p, z]); nv.drawScene(); return nv.frac2canvasPosWithTile(frac, tile.axCorSag)?.pos }
    const measure = (z) => {
      const o = at([0, 0, 0], z)
      return o && { o, cols: [0, 1, 2].map((k) => { const e = [0, 0, 0]; e[k] = 10; const q = at(e, z); return q ? [(q[0] - o[0]) / 10, (q[1] - o[1]) / 10] : [0, 0] }) }
    }
    const size = (c) => Math.hypot(c[0], c[1])
    const one = measure(1), pxPerMm = one && Math.max(...one.cols.map(size))
    const z = pxPerMm ? Math.max(0.2, Math.min(w, h) / (mm * pxPerMm)) : 1
    const m = measure(z)
    let pan = [0, 0, 0]
    if (m) {
      const [x, y] = [0, 1, 2].sort((p, q) => size(m.cols[q]) - size(m.cols[p]))
      const a = m.cols[x], b = m.cols[y], det = a[0] * b[1] - a[1] * b[0], dx = l + w / 2 - m.o[0], dy = t + h / 2 - m.o[1]
      if (Math.abs(det) > 1e-6) { pan = [0, 0, 0]; pan[x] = (dx * b[1] - dy * b[0]) / det; pan[y] = (a[0] * dy - a[1] * dx) / det }
    }
    nv.setPan2Dxyzmm([...pan, z])
    nv.drawScene()
  }
  function refocus() {
    if (!cur) return
    const mm = view.zoom === 0 ? null : (view.fit ? cur.fitMm : cur.cropMm) / view.zoom
    linking = true
    panes.forEach((p, i) => { p.nv.resizeListener?.(); if (imageOf(i)) focus(i, mm) })
    linking = false
  }

  function setPaneImage(i, asset, { colorMap, wl }) {
    const p = panes[i], { nv } = p
    if (p.imageKey !== (asset?.id ?? null) || p.asset !== asset) {
      while (nv.volumes.length) nv.removeVolumeByIndex(0)
      Object.assign(p, { imageKey: asset?.id ?? null, asset, lab: null, diff: null })
      if (!asset) { nv.drawScene(); return }
      const base = i === 1 && !cur.sharedWindow && asset === cur.imageA ? asset.nvimg.clone() : asset.nvimg
      Object.assign(base, { colormap: 'gray', trustCalMinMax: true, opacity: 1 })
      nv.addVolume(base)
      p.lab = nvImageCtor.zerosLike(base, 'uint8')
      p.lab.setColormapLabel(colorMap)
      p.lab.opacity = view.opacity
      nv.addVolume(p.lab)
    }
    if (asset) { nv.volumes[0].cal_min = wl[0]; nv.volumes[0].cal_max = wl[1] }
  }

  function compose(ps) {
    if (!cur) return null
    const { imageA, imageB, refA, refB, predA, predB, scopeA, scopeB } = cur
    const native = (img) => planeOrientation(img.affine, view.plane === 'multi' ? 'axial' : view.plane).plane
    const side = (image, ref, scope, extra) => image && imaging.composeResearchLabels({
      dims: image.dims, refMask: scope.usable ? ref.img : null, refLabelId: scope.labelId, selectedTargetMask: scope.usable ? ref.img : null,
      selectedLabelId: scope.labelId, selectionPlane: native(image), paneState: ps, ...extra
    })
    const a = side(imageA, refA, scopeA, { predAMask: predA?.img, predBMask: cur.sameGrid ? predB?.img : null })
    const b = side(imageB, refB, scopeB, { predBMask: predB?.img })
    linking = true
    const put = (i, arr) => { const p = panes[i]; if (p.lab && arr) p.lab.img.set(arr) }
    put(0, a?.paneA); put(1, b?.paneB)
    if (panes[2]?.lab) {
      const p = panes[2], intensity = ps.showDiff && ps.diffMode === 'intensity' && cur.sameGrid
      put(2, a?.paneDiff)
      if (intensity && !p.diff) {
        const sub = cur.subtraction ??= imaging.computeIntensitySubtraction(calibrated(imageA), calibrated(imageB))
        p.diff = nvImageCtor.zerosLike(imageA.nvimg, 'int16')
        p.diff.img.set(sub.data)
        Object.assign(p.diff, { colormap: 'warm', colormapNegative: 'winter', cal_min: 20, cal_max: 90, cal_minNeg: -90, cal_maxNeg: -20, trustCalMinMax: true })
        p.nv.addVolume(p.diff)
      }
      if (p.diff) p.nv.setOpacity(2, intensity ? 0.75 : 0)
    }
    for (const p of panes) if (p.nv.volumes.length) p.nv.updateGLVolume()
    linking = false
    return a?.diffStatus ?? 'unavailable'
  }

  return {
    view, init, refocus, compose, setWindow: (lo, hi) => setWindow(lo, hi),
    nextGeneration: () => ++generation, isCurrent: (g) => g === generation,
    get current() { return cur },
    clear() { cur = null; linking = true; for (const p of panes) { while (p.nv.volumes.length) p.nv.removeVolumeByIndex(0); Object.assign(p, { imageKey: null, asset: null, lab: null, diff: null }); p.nv.drawScene() } linking = false },
    show(next, paneState, colorMap) {
      const samePair = cur && cur.imageA === next.imageA && cur.imageB === next.imageB && cur.pairId === next.pairId
      const keep = samePair && panes[0].nv.volumes.length ? voxAt(0) : null
      cur = next
      linking = true
      const wlA = keep && panes[0].nv.volumes[0] ? [panes[0].nv.volumes[0].cal_min, panes[0].nv.volumes[0].cal_max] : windowOf(next.imageA || next.imageB)
      const wlB = next.sharedWindow || !next.imageB ? wlA : windowOf(next.imageB)
      setPaneImage(0, next.imageA, { colorMap, wl: wlA }); setPaneImage(1, next.imageB, { colorMap, wl: wlB })
      if (panes[2]) setPaneImage(2, next.diffEnabled ? next.imageA : null, { colorMap, wl: wlA })
      linking = false
      const status = compose(paneState)
      this.setPlane(view.plane)
      linking = true
      for (let i = 0; i < panes.length; i++) if (imageOf(i) && panes[i].nv.volumes.length) place(i, keep ? linked(0, i, keep) : targetOf(i))
      linking = false
      report(); onWindow(wlA)
      return status
    },
    setPlane(plane) {
      view.plane = plane
      linking = true
      for (const { nv } of panes) {
        if (plane === 'multi') nv.setMultiplanarLayout?.(MULTIPLANAR_GRID)
        nv.setSliceType(SLICE[plane])
      }
      linking = false
      refocus()
    },
    recenter() { if (cur) { place(0, targetOf(0)); moved(0); refocus() } },
    setOverlayOpacity(o) { for (const p of panes) if (p.lab) p.nv.setOpacity(1, o); const d = panes[2]; if (d?.diff) d.nv.setOpacity(2, o && cur.intensityShown ? 0.75 : 0) },
    destroy() { generation++; cur = null; for (const { nv } of panes) { nv.onLocationChange = () => {}; nv.cleanup?.() } }
  }
}

// ---------------------------------------------------------------- folder reading

async function readDirectoryHandle(handle, prefix = handle.name, out = new Map()) {
  for await (const [name, child] of handle.entries()) {
    if (name.startsWith('.')) continue
    if (child.kind === 'directory') await readDirectoryHandle(child, `${prefix}/${name}`, out)
    else out.set(`${prefix}/${name}`, await child.getFile())
  }
  return out
}
const filesToMap = (files) => new Map([...files].map((f) => [f.webkitRelativePath || f.name, f]))

function safeLocalStorage() { try { return window.localStorage } catch { return null } }

// ---------------------------------------------------------------- mount

const SHELL = `
<div class="rm-top"><b>Research Mode</b><span data-r="crumb"></span><span class="rm-sp"></span><button data-a="exit">Exit to demo</button></div>
<div class="rm-banner bad" role="alert" data-r="saveError" hidden></div>
<div class="rm-banner warn" role="status" data-r="notice" hidden></div>
<section class="rm-screen rm-exp" data-screen="experiment"></section>
<section class="rm-screen rm-batch" data-screen="batch" hidden>
  <div class="rm-filters" data-r="filters"></div>
  <div class="rm-counter" data-r="counter"></div>
  <div class="rm-hscroll"><div class="rm-thead" data-r="thead"></div>
  <div class="rm-viewport" data-r="viewport" tabindex="0"><div class="rm-spacer" data-r="spacer"></div></div></div>
</section>
<section class="rm-screen rm-detail" data-screen="detail" hidden>
  <div class="rm-dhead"><button data-a="back" title="Esc">← Back</button><div data-r="dhead"></div><span class="rm-sp"></span><span data-r="slice" class="rm-mono"></span></div>
  <div class="rm-tools" data-r="tools">
    <span class="rm-seg" data-r="plane"><button data-plane="axial">Axial</button><button data-plane="coronal">Coronal</button><button data-plane="sagittal">Sagittal</button><button data-plane="multi">Multi</button></span>
    <span class="rm-seg" data-r="layout"><button data-layout="side">Side by side</button><button data-layout="flicker">Flicker</button><button data-layout="swipe">Swipe</button></span>
    <label data-r="swipeBox" hidden>Swipe <input type="range" min="0" max="100" value="50" data-r="swipe"></label>
    <label>Zoom <input type="range" min="0.25" max="4" step="0.05" value="1" data-r="zoom"></label>
    <button data-a="fit" aria-pressed="false">Fit to extent</button><button data-a="whole" aria-pressed="false">Whole slice</button><button data-a="recenter">Go to target</button>
    <label>Window <input type="number" step="any" data-r="wlMin" aria-label="Window minimum"><input type="number" step="any" data-r="wlMax" aria-label="Window maximum"></label>
    <label title="Confidence is shown only when the model stored it">Confidence <input type="range" disabled data-r="conf"><span data-r="confText"></span></label>
  </div>
  <div class="rm-tools" data-r="switches"></div>
  <div class="rm-dbody"><div class="rm-panes" data-r="panes">
    <figure data-pane="0"><figcaption data-r="cap0"></figcaption><canvas></canvas><span class="rm-edge" data-r="edge0" hidden></span><div class="rm-msg" data-r="msg0" hidden></div></figure>
    <figure data-pane="1"><figcaption data-r="cap1"></figcaption><canvas></canvas><span class="rm-edge" data-r="edge1" hidden></span><div class="rm-msg" data-r="msg1" hidden></div></figure>
    <figure data-pane="2" hidden><figcaption data-r="cap2"></figcaption><canvas></canvas><div class="rm-msg" data-r="msg2" hidden></div></figure>
  </div>
  <aside class="rm-side"><div data-r="review"></div><div data-r="dice"></div><div data-r="evidence"></div></aside></div>
</section>`

const SWITCHES = [['showRef', 'Reference C', 'REF'], ['showPredA', 'A', 'PRED_A'], ['showPredB', 'B', 'PRED_B'], ['showDiff', 'Difference pane'], ['imageOnly', 'Image only']]

export function mountResearchMode({ container, onExitToDemo = () => {}, niivueCtor, nvImageCtor, deps = {}, fileLoader = null, storage } = {}) {
  if (!container) throw new TypeError('mountResearchMode needs a container element')
  const schema = deps.schema || {}, imaging = deps.imaging || {}
  const canDraw = typeof imaging.createVolumeCache === 'function' && typeof imaging.composeResearchLabels === 'function'
  const root = document.createElement('div')
  root.className = 'rm-root'
  root.innerHTML = SHELL
  container.appendChild(root)
  const $ = (r) => root.querySelector(`[data-r="${r}"]`)
  const screens = Object.fromEntries([...root.querySelectorAll('[data-screen]')].map((s) => [s.dataset.screen, s]))
  const ac = new AbortController(), on = (el, type, fn, opts) => el.addEventListener(type, fn, { signal: ac.signal, ...opts })

  let cache = null, cacheFor = null, thumbs = null, viewer = null, shownScreen = null, busy = '', pickError = '', readme = null
  let paneState = { showRef: true, showPredA: true, showPredB: true, showDiff: false, diffMode: 'prediction', imageOnly: false, holdHide: false, style: 'outline' }
  let layout = 'side', flickerTimer = null, detailKey = null, noteTimer = null, noteDraft = null
  const rowNodes = new Map()

  const loadAsset = deps.loadAsset || makeAssetLoader({ nvImageCtor, schema })
  const ctl = createResearchController({ deps, storage: storage === undefined ? safeLocalStorage() : storage, onRender: (_c, what) => render(what) })

  function useCache() {
    if (!canDraw || cacheFor === ctl.experiment) return
    thumbs?.destroy(); cache?.clear()
    const exp = cacheFor = ctl.experiment
    cache = imaging.createVolumeCache({ maxBytes: 512 * 1024 * 1024, loader: (id, o) => loadAsset(exp, id, o), sizeOf: (v) => v?.img?.byteLength ?? 0 })
    thumbs = createThumbnails({ root: $('viewport'), ctl, imaging, cache })
    detailKey = null
    clearRows()
  }

  // ---- shared chrome
  function render(what = 'all') {
    renderChrome()
    if (!ctl.experiment) { showScreen('experiment'); renderExperiment(); return }
    useCache()
    const { screen } = ctl.nav
    const changed = shownScreen !== screen
    showScreen(screen)
    if (screen === 'experiment') renderExperiment()
    else if (screen === 'batch') renderBatch(changed)
    else if (what === 'review') renderReview()
    else renderDetail()
  }
  function showScreen(name) {
    shownScreen = name
    for (const [k, el] of Object.entries(screens)) el.hidden = k !== name
    if (name !== 'detail') stopFlicker()
  }
  function renderChrome() {
    const m = ctl.manifest
    $('crumb').textContent = m ? `${m.title || m.experiment_id} · run ${m.frozen_run_id}` : ''
    const e = ctl.saveError, box = $('saveError')
    box.hidden = !e
    if (e) {
      const what = e.phase === 'load' ? 'Saved notes could not be loaded' : 'Your last change is NOT saved'
      box.innerHTML = `<b>${what}</b> ${esc(e.name)}: ${esc(e.message)}${e.pending ? ` · ${e.pending} unsaved note(s) kept in this tab` : ''} <button data-a="retry">Try saving again</button>${ctl.store ? '<button data-a="export">Export notes now</button>' : ''}`
    }
    $('notice').hidden = !ctl.notice
    $('notice').textContent = ctl.notice || ''
  }

  // ---- experiment screen
  const countBtn = (line, metric, value, label) => (value
    ? `<button class="rm-n" data-count="${esc(metric)}" data-model="${esc(line.model.id)}" data-bin="${esc(line.bin.id)}" data-label="${esc(`${line.model.label || line.model.id}, ${line.bin.label}: ${label}`)}" title="${esc(label)}: list these ${value}">${value}</button>`
    : `<span class="rm-zero">${value}</span>`)
  const groupCells = (line, kind, values, name) => `<td class="rm-group">${DETECTION_OUTCOMES.filter((o) => o !== 'unknown' || values.unknown)
    .map((o) => countBtn(line, `${kind}|${o}`, values[o], `${name}, ${outcomeLabel(ctl.manifest, o)}`)).join('<i>/</i>')}</td>`

  function renderExperiment() {
    const m = ctl.manifest, el = screens.experiment
    const picker = `<div class="rm-card rm-pick"><button class="rm-primary" data-a="pick">Open experiment folder</button>
      <label class="rm-link">or select files<input type="file" multiple data-r="files" hidden></label><input type="file" webkitdirectory multiple data-r="folder" hidden>
      <span>${esc(busy || 'Files stay on this computer.')}</span>${pickError ? `<p class="rm-err">${esc(pickError)}</p>` : ''}
      ${ctl.experiments.length > 1 ? `<label>Experiment <select data-r="expSel">${ctl.experiments.map((x, i) => `<option value="${i}" ${x === ctl.experiment ? 'selected' : ''}>${esc(x.manifest?.title || x.manifest?.experiment_id || x.manifestPath)}</option>`).join('')}</select></label>` : ''}
      ${ctl.messages.map((t) => `<p class="rm-warn">${esc(t)}</p>`).join('')}</div>`
    const errors = ctl.errors.length ? `<div class="rm-card rm-err"><b>Problems in this package (${ctl.errors.length})</b><ul>${ctl.errors.slice(0, 50).map((t) => `<li>${esc(t)}</li>`).join('')}</ul></div>` : ''
    if (!m) { el.innerHTML = picker + errors; return }
    const notes = ctl.experiment.notes || [], matrix = ctl.getMatrix(), coverages = coveragesOf(m), out = (o) => esc(outcomeLabel(m, o))
    const seeds = [...new Set(ctl.rows.map((r) => r.seed))]
    const progress = ctl.store ? (m.models || []).map((x) => ({ x, p: ctl.store.getProgress(ctl.rows, x.id) })) : []
    el.innerHTML = `${picker}${errors}
    <div class="rm-card"><h2>${esc(m.title || m.experiment_id)}</h2><p class="rm-q">${esc(m.question || 'No scientific question is stored in this package.')}</p>
      <p class="rm-mut">Run ${esc(m.frozen_run_id)} · protocol ${esc(m.protocol_version)} · ${ctl.rows.length} paired lesions${m.comparison_mode === 'site_comparison' ? ' · site comparison (different physical sites)' : ''}</p>
      ${m.handoff_readme ? `<details data-r="readme" ${readme?.open ? 'open' : ''}><summary>Results README</summary><pre>${esc(readme?.text ?? 'Loading…')}</pre></details>` : ''}
      ${notes.length ? `<details><summary>${notes.length} data warning(s)</summary><ul>${notes.slice(0, 200).map((t) => `<li>${esc(t)}</li>`).join('')}</ul>${notes.length > 200 ? `<p>${notes.length - 200} more not shown.</p>` : ''}</details>` : ''}</div>
    <div class="rm-card rm-scrollx"><h3>Detection by model and lesion size</h3><p class="rm-mut">Click a count to list exactly those lesions.${seeds.length > 1 ? ` Rows cover ${seeds.length} seeds and each seed is counted separately, except in the 3-seed majority (one decision per lesion).` : ''}</p>
      ${matrix.mismatches.map((t) => `<p class="rm-err">${esc(t)}</p>`).join('')}
      <table class="rm-matrix"><thead><tr><th>Model</th><th>Lesion size</th><th>N</th>${DETECTION_OUTCOMES.map((o) => `<th>${out(o)}</th>`).join('')}
        <th>Single-voxel hit</th><th title="Pairs with a stored 3D Dice / pairs that can have one (detected in both, same site) / all pairs">Dice available / eligible / all</th><th>Median Dice</th>
        ${['3-seed majority', ...coverages.map((c) => `Needs ${c.label}`)].map((h) => `<th title="${out('both_hit')} / ${out('orig_only')} / ${out('recon_only')} / ${out('both_miss')} (/ unknown)">${h}</th>`).join('')}<th>Gate verdict</th><th>Mask missing</th></tr></thead>
      <tbody>${matrix.lines.map((l) => `<tr class="${l.bin.id === 'all' ? 'rm-total' : ''}"><td>${esc(l.model.label || l.model.id)}</td><td>${esc(l.bin.label)}</td><td>${countBtn(l, 'n', l.n, 'all lesions')}</td>
        ${DETECTION_OUTCOMES.map((o) => `<td>${countBtn(l, `outcome|${o}`, l.outcomes[o], outcomeLabel(m, o))}</td>`).join('')}
        <td>${countBtn(l, 'single_voxel', l.singleVoxel, 'single-voxel hit')}</td><td class="rm-group">${countBtn(l, 'dice_recovered', l.diceRecovered, 'stored Dice available')}<i>/</i>${countBtn(l, 'dice_eligible', l.diceEligible, 'Dice eligible')}<i>/</i>${countBtn(l, 'n', l.n, 'all lesions')}</td><td>${fmt(l.diceMedian)}</td>
        ${groupCells(l, 'majority', l.majority, '3-seed majority')}${coverages.map((c) => groupCells(l, `sensitivity|${c.key}`, l.sensitivity[c.key], c.label)).join('')}
        <td>${l.gate ? `<span class="rm-badge ${/^pass$/i.test(l.gate) ? 'ok' : 'warn'}">${esc(l.gate)}</span>` : '–'}</td><td>${countBtn(l, 'missing', l.missing, 'at least one mask missing')}</td></tr>`).join('')}</tbody></table></div>
    <div class="rm-row2"><div class="rm-card"><h3>Prediction masks in this package</h3>${coverageTable(m)}</div>
    <div class="rm-card"><h3>Review</h3><label>Reviewer ID <input data-r="reviewer" value="${esc(ctl.reviewerId)}" placeholder="researcher" maxlength="80"></label>
      ${progress.map(({ x, p }) => `<div class="rm-prog"><span>${esc(x.label || x.id)}</span><progress max="${p.total || 1}" value="${p.reviewed}"></progress><span>${p.reviewed} / ${p.total} reviewed · ${p.flagged} flagged</span></div>`).join('')}
      <p><button data-a="all">Open all lesions</button> <button data-a="export" ${ctl.store ? '' : 'disabled'}>Export notes</button> <label class="rm-btn">Import notes<input type="file" accept=".json,application/json" data-r="import" hidden></label></p>${quarantinePanel()}</div></div>`
  }

  function coverageTable(m) {
    const count = (model, metric) => countBtn({ model, bin: { id: 'all', label: 'All sizes' } }, metric, ctl.rows.filter(metricPredicate(metric, model.id, m)).length, metric.split('|').slice(1).map(pretty).join(', '))
    return `<table class="rm-matrix"><thead><tr><th>Model</th><th>Condition</th><th>Present</th><th>Missing</th><th>Invalid</th><th>From original run</th><th>Replayed</th></tr></thead><tbody>${(m.models || []).flatMap((x) => (m.conditions || []).map((c) =>
      `<tr><td>${esc(x.label || x.id)}</td><td>${esc(c.label || c.id)}</td>${['present', 'missing', 'invalid'].map((s) => `<td>${count(x, `avail|${c.id}|${s}`)}</td>`).join('')}${['original', 'replayed'].map((s) => `<td>${count(x, `prov|${c.id}|${s}`)}</td>`).join('')}</tr>`)).join('')}</tbody></table>`
  }

  const REASONS = {
    schema_version_mismatch: 'written with a different notes version', frozen_run_id_mismatch: 'written for a different run', conflicts_with_local_note: 'different from a note you already have',
    unknown_model: 'model is not in this experiment', unknown_pair: 'lesion is not in this experiment', invalid_entry: 'unreadable note'
  }
  function quarantinePanel() {
    const q = ctl.quarantine
    if (!q) return ''
    if (q.error) return `<div class="rm-quar"><b>Import failed.</b> ${esc(q.error)} <button data-a="dismiss">Close</button></div>`
    const by = new Map()
    for (const x of q.quarantined) by.set(x.reason, [...(by.get(x.reason) || []), x])
    const can = q.quarantined.filter((x) => x.can_accept).length
    return `<div class="rm-quar" role="status"><b>${q.accepted.length} note(s) imported, ${q.quarantined.length} held back.</b>
      ${q.reviewerMismatch ? `<p>These notes belong to reviewer “${esc(q.reviewerId)}” and stay under that ID. Change the reviewer ID to see them.</p>` : ''}
      ${q.saved ? '' : '<p class="rm-err">Imported notes are not saved yet. See the error above.</p>'}
      ${[...by].map(([reason, list]) => `<details><summary>${list.length}: ${esc(REASONS[reason] || reason)}</summary><ul>${list.slice(0, 50).map(({ entry }) => `<li>${esc(entry?.pair_id)} · ${esc(entry?.model_id)}${entry?.note ? ` · ${esc(entry.note)}` : ''}</li>`).join('')}</ul></details>`).join('')}
      ${can ? `<button data-a="acceptQ">Import ${can} held-back note(s) anyway, replacing mine where they differ</button>` : ''} <button data-a="dismiss">${can ? 'Leave them out' : 'Close'}</button></div>`
  }

  async function loadReadme() {
    const exp = ctl.experiment, rel = exp?.manifest?.handoff_readme
    if (!rel || readme?.exp === exp) return
    readme = { exp, text: null, open: false }
    let text
    try {
      const f = exp.fileAt(rel)
      text = !f ? `Not found in the selected folder: ${rel}. Select the parent Results folder to include it.` : typeof f === 'string' ? f : f instanceof Uint8Array ? new TextDecoder().decode(f) : await f.text()
    } catch (err) { text = `Could not read README: ${err.message}` }
    if (readme.exp !== exp) return
    readme.text = text
    const pre = $('readme')?.querySelector('pre')
    if (pre) pre.textContent = text
  }

  async function openFiles(getMap) {
    pickError = ''; busy = 'Reading folder…'
    renderExperiment()
    try {
      const map = await getMap()
      busy = ''
      if (map?.size) { await ctl.openFileMap(map); loadReadme() } else renderExperiment()
    } catch (err) {
      busy = ''
      if (err?.name !== 'AbortError') pickError = err.message
      renderExperiment()
    }
  }
  function pickFolder() {
    if (fileLoader) return openFiles(fileLoader)
    if (!window.showDirectoryPicker) return $('folder').click()
    return openFiles(async () => {
      let handle
      try { handle = await window.showDirectoryPicker({ mode: 'read' }) } catch (err) {
        if (err.name === 'AbortError') throw err
        $('folder').click() // picker blocked (e.g. file://): use the plain folder input
        return null
      }
      return readDirectoryHandle(handle)
    })
  }

  // ---- batch screen
  const opt = (v, label, cur) => `<option value="${esc(v)}" ${String(cur) === String(v) ? 'selected' : ''}>${esc(label)}</option>`
  function renderFilters() {
    const f = ctl.nav.filters, m = ctl.manifest, box = (k, label) => `<label><input type="checkbox" data-f="${k}" ${f[k] ? 'checked' : ''}>${label}</label>`
    const html = `<button data-a="back" title="Esc">← Experiment</button>
      <select data-f="model" aria-label="Model">${opt('all', 'All models', f.model)}${(m.models || []).map((x) => opt(x.id, x.label || x.id, f.model)).join('')}</select>
      <select data-f="sizeBin" aria-label="Lesion size">${opt('all', 'All sizes', f.sizeBin)}${sizeBinsOf(m, ctl.rows).map((x) => opt(x.id, x.label, f.sizeBin)).join('')}</select>
      <select data-f="outcome" aria-label="Detection outcome">${opt('all', 'All outcomes', f.outcome)}${DETECTION_OUTCOMES.map((o) => opt(o, outcomeLabel(m, o), f.outcome)).join('')}</select>
      ${box('singleVoxelOnly', 'Single-voxel hit')}<label title="For browsing only. Applies to pairs detected in both conditions.">Dice at most <input type="number" min="0" max="1" step="0.05" data-f="lowOverlapMax" value="${esc(f.lowOverlapMax ?? '')}"> <i>browsing only</i></label>
      ${box('missingEvidenceOnly', 'Mask missing')}${box('replayedOnly', 'Replayed')}${box('flaggedOnly', 'Flagged')}${box('unreviewedOnly', 'Unreviewed')}
      <label>Random sample <input type="number" min="1" step="1" data-f="sampleSize" value="${esc(f.sampleSize ?? '')}" placeholder="N"></label><label>Seed <input type="number" min="0" step="1" data-f="sampleSeed" value="${esc(f.sampleSeed)}"></label>
      <input type="search" data-f="searchText" placeholder="Case or lesion ID" value="${esc(f.searchText)}"><button data-a="reset">Reset</button>
      ${f.pairIds ? `<span class="rm-badge acc">${esc(f.countLabel)} <button data-a="unpin" aria-label="Remove this restriction">×</button></span>` : ''}`
    const active = document.activeElement?.dataset?.f
    $('filters').innerHTML = html
    if (active) root.querySelector(`[data-f="${active}"]`)?.focus()
  }

  function clearRows() { for (const n of rowNodes.values()) { thumbs?.release(n); n.remove() } rowNodes.clear() }

  function renderBatch(entering) {
    const m = ctl.manifest, b = ctl.getBatch(), f = ctl.nav.filters, vp = $('viewport')
    renderFilters()
    $('counter').innerHTML = `<b>Showing ${b.subsetCount} / ${b.fullDenominator}</b> (full denominator)${b.sampled ? ` · random sample from ${b.populationCount}, seed ${b.sampleSeed}` : ''} <span class="rm-mut">Filters only change what is listed. Study counts and verdicts stay the same.</span>`
    const cols = `190px repeat(${m.models.length}, minmax(290px, 1fr))`
    root.style.setProperty('--rm-cols', cols)
    root.style.setProperty('--rm-minw', `${190 + 290 * m.models.length}px`)
    $('thead').innerHTML = `<span>Lesion</span>${m.models.map((x) => `<span class="${x.id === f.model ? 'on' : ''}">${esc(x.label || x.id)}</span>`).join('')}`
    $('spacer').style.height = `${Math.max(1, b.rows.length) * ROW_H}px`
    clearRows()
    let top = ctl.nav.batchScrollTop
    const at = ctl.nav.selectedIndex
    // Back restores the exact position; only if the reader moved to another lesion is that row brought into view.
    if (entering && ctl.lastBack?.moved && at >= 0 && (at * ROW_H < top || (at + 1) * ROW_H > top + vp.clientHeight)) top = Math.max(0, at * ROW_H - vp.clientHeight / 2)
    ctl.lastBack = null
    vp.scrollTop = top
    renderRows()
    if (entering && at >= 0) rowNodes.get(ctl.nav.activePairId)?.querySelector('.rm-cell.on')?.focus({ preventScroll: true })
  }

  function renderRows() {
    const { rows } = ctl.getBatch(), vp = $('viewport'), spacer = $('spacer')
    if (!rows.length) { clearRows(); spacer.innerHTML = '<p class="rm-empty">No lesion matches these filters.</p>'; return }
    spacer.querySelector('.rm-empty')?.remove()
    const { start, end } = windowRange({ scrollTop: vp.scrollTop, viewportHeight: vp.clientHeight || 600, count: rows.length })
    const want = new Set(rows.slice(start, end).map((r) => r.pair_id))
    for (const [id, n] of rowNodes) if (!want.has(id)) { thumbs?.release(n); n.remove(); rowNodes.delete(id) }
    for (let i = start; i < end; i++) {
      if (rowNodes.has(rows[i].pair_id)) continue
      const n = document.createElement('div')
      n.className = `rm-tr${rows[i].pair_id === ctl.nav.activePairId ? ' on' : ''}`
      n.style.top = `${i * ROW_H}px`
      n.innerHTML = rowHTML(rows[i], i)
      spacer.appendChild(n); rowNodes.set(rows[i].pair_id, n)
      thumbs?.observe(n)
    }
  }

  function rowHTML(r, i) {
    const m = ctl.manifest, bin = m.size_bins?.find((b) => b.id === r.size_bin)
    return `<div class="rm-id"><b>${esc(r.scan_id)}</b><span>Lesion ${esc(r.lesion_id)} · seed ${esc(r.seed)}</span><span class="rm-mut">${esc(bin?.label ?? r.size_bin)}</span><span class="rm-mut">${fmt(r.gt_vol_mm3, 1)} mm³${r.change_label ? ` · ${esc(r.change_label)}` : ''}</span><span class="rm-mut">#${i + 1}</span></div>
      ${m.models.map((x) => cellHTML(r, x)).join('')}`
  }
  const provBadge = (c) => {
    if (c?.availability === 'invalid') return `<span class="rm-badge bad" title="${esc(c.invalid_reason)}">Invalid</span>`
    if (c?.availability !== 'present') return '<span class="rm-badge">Missing</span>'
    return c.provenance === 'replayed' ? '<span class="rm-badge warn">Replayed</span>' : c.provenance === 'original' ? '<span class="rm-badge ok">Original</span>' : '<span class="rm-badge">Source not stated</span>'
  }
  function diceText(x) {
    const d = x?.overlap_3d_dice
    if (d?.value != null) return `Dice ${fmt(d.value)}`
    return d?.reason ? `No Dice: ${DETECTION_OUTCOMES.includes(d.reason) ? outcomeLabel(ctl.manifest, d.reason).toLowerCase() : pretty(d.reason).toLowerCase()}` : 'No Dice'
  }
  function cellHTML(r, x) {
    const mr = r.models?.[x.id], m = ctl.manifest
    if (!mr) return '<div class="rm-cell none">No result</div>'
    const e = ctl.store?.getEntry(r.pair_id, x.id), o = outcomeOf(mr)
    const on = r.pair_id === ctl.nav.activePairId && x.id === ctl.nav.activeModelId
    const shot = (c) => {
      const mc = mr.conditions?.[c.id], name = pretty(c.id)
      const ok = canDraw && mc?.availability === 'present' && mc.pred_mask_asset_id && r.conditions?.[c.id]?.image_asset_id && r.conditions[c.id].target_center_vox
      const why = !canDraw ? 'Images off' : mc?.availability === 'present' ? 'Image missing' : mc?.availability === 'invalid' ? 'Mask invalid' : 'Mask missing'
      return `<span class="rm-shot" title="${esc(c.label)}">${ok ? `<canvas width="80" height="80" data-pair="${esc(r.pair_id)}" data-model="${esc(x.id)}" data-cond="${esc(c.id)}"></canvas>` : `<span class="rm-noimg">${why}<b>${yesNo(mc?.reported_hit)}</b></span>`}<i>${esc(name)}</i></span>`
    }
    return `<button class="rm-cell${on ? ' on' : ''}" data-open="${esc(r.pair_id)}" data-model="${esc(x.id)}">${(m.conditions || []).map(shot).join('')}
      <span class="rm-meta"><span class="rm-out ${o}">${esc(outcomeLabel(m, o))}</span><span>${esc(diceText(mr))}</span><span>${(m.conditions || []).map((c) => provBadge(mr.conditions?.[c.id])).join('')}</span>
      <span>${mr.single_voxel_hit ? '<span class="rm-badge warn">1 voxel</span>' : ''}${e?.reviewed ? '<span class="rm-badge ok">✓ Reviewed</span>' : ''}${e?.categories.length ? `<span class="rm-badge bad" title="${esc(e.categories.join(', '))}">⚑ Flagged</span>` : ''}${mr.discrepancies?.length ? '<span class="rm-badge bad">Data warning</span>' : ''}</span></span></button>`
  }

  // ---- detail screen
  function renderDetail() {
    const row = ctl.getRow(), m = ctl.manifest, modelId = ctl.nav.activeModelId, mr = row?.models?.[modelId]
    if (!mr) return
    const [a, b] = conditionPair(m), list = ctl.list(), at = list.findIndex((r) => r.pair_id === row.pair_id)
    $('dhead').innerHTML = `<b>${esc(row.scan_id)}</b> · Lesion <b>${esc(row.lesion_id)}</b> · <select data-r="modelSel" aria-label="Model">${m.models.filter((x) => row.models[x.id]).map((x) => opt(x.id, x.label || x.id, modelId)).join('')}</select> · seed ${esc(row.seed)}
      <span class="rm-out ${outcomeOf(mr)}">${esc(outcomeLabel(m, outcomeOf(mr)))}</span> ${[a, b].filter(Boolean).map((c) => `<span>${esc(pretty(c.id))} ${provBadge(mr.conditions?.[c.id])}</span>`).join(' ')} <span class="rm-mut">${at + 1} / ${list.length}</span>`
    ;[a, b].forEach((c, i) => { $(`cap${i}`).textContent = c ? c.label || c.id : 'No second condition' })
    const probs = [a, b].map((c) => c && mr.conditions?.[c.id]).map((c) => (c?.confidence_available && typeof c.max_prob === 'number' ? `max ${fmt(c.max_prob, 2)}` : null))
    const hasConf = m.models.find((x) => x.id === modelId)?.confidence_available !== false && probs.some(Boolean)
    $('confText').textContent = hasConf ? `${pretty(a.id)} ${probs[0] ?? 'n/a'} · ${pretty(b?.id)} ${probs[1] ?? 'n/a'} (read only)` : 'Confidence unavailable'
    renderReview(); renderEvidence(row, mr, modelId); renderSwitches()
    const key = `${ctl.manifest.frozen_run_id}|${row.pair_id}|${modelId}`
    if (key !== detailKey || !viewer?.current) { detailKey = key; loadDetail(row, mr, modelId) }
    else viewer.refocus()
  }

  function renderSwitches() {
    const m = ctl.manifest, [a, b] = conditionPair(m), { site, diffAllowed } = viewingPolicy(m), noDiff = !diffAllowed
    if (noDiff) paneState.showDiff = false
    const names = { A: `${pretty(a?.id)} prediction`, B: `${pretty(b?.id)} prediction` }, colors = imaging.RESEARCH_LABEL_COLORS, codes = imaging.RESEARCH_LABEL_CODES
    const dot = (code) => (colors && codes && code ? `<s style="background:rgb(${colors[codes[code]]})"></s>` : '')
    $('switches').innerHTML = `${SWITCHES.map(([k, label, code]) => `<label ${k === 'showDiff' && noDiff ? `title="${site ? 'Off: the two panes show different physical sites' : 'Off in this package'}"` : ''}><input type="checkbox" data-s="${k}" ${paneState[k] ? 'checked' : ''} ${k === 'showDiff' && noDiff ? 'disabled' : ''}>${dot(code)}${esc(names[label] || label)}</label>`).join('')}
      <span class="rm-seg"><button data-style="outline" class="${paneState.style === 'outline' ? 'on' : ''}">Outline</button><button data-style="fill" class="${paneState.style === 'fill' ? 'on' : ''}">Fill</button></span>
      ${paneState.showDiff ? `<span class="rm-seg"><button data-diff="prediction" class="${paneState.diffMode === 'prediction' ? 'on' : ''}">Prediction Difference</button><button data-diff="intensity" class="${paneState.diffMode === 'intensity' ? 'on' : ''}">Image Intensity Subtraction</button></span>
        <span class="rm-mut">${paneState.diffMode === 'prediction' ? `${dot('DIFF_A_ONLY')}${esc(pretty(a?.id))} only ${dot('DIFF_B_ONLY')}${esc(pretty(b?.id))} only ${dot('DIFF_COMMON')}Common` : `${esc(pretty(b?.id))} minus ${esc(pretty(a?.id))}; not a mask difference`}</span>` : ''}
      <span class="rm-mut">Hold Space to hide overlays</span>`
    $('cap2').textContent = paneState.diffMode === 'prediction' ? `Prediction Difference: ${pretty(a?.id)} only / ${pretty(b?.id)} only / Common` : `Image Intensity Subtraction (${pretty(b?.id)} − ${pretty(a?.id)})`
    root.querySelector('[data-pane="2"]').hidden = !paneState.showDiff || layout !== 'side'
    root.querySelectorAll('[data-plane]').forEach((x) => x.classList.toggle('on', x.dataset.plane === (viewer?.view.plane ?? m.viewing_layout?.default_plane ?? 'axial')))
    root.querySelectorAll('[data-layout]').forEach((x) => x.classList.toggle('on', x.dataset.layout === layout))
  }

  const setMsg = (i, text) => { const e = $(`msg${i}`); e.hidden = !text; e.textContent = text || '' }

  async function loadDetail(row, mr, modelId) {
    const m = ctl.manifest, lay = m.viewing_layout || {}, conds = conditionPair(m)
    renderDice(mr, null, 'Loading masks…')
    $('edge0').hidden = $('edge1').hidden = true
    $('slice').textContent = ''
    if (!canDraw || !niivueCtor || !nvImageCtor) {
      setMsg(0, 'Image viewer is not available.'); setMsg(1, 'Image viewer is not available.')
      renderDice(mr, null, 'Not recomputed: image module is not available')
      return
    }
    if (!viewer) {
      viewer = createDetailViewer({ canvases: [...root.querySelectorAll('.rm-panes canvas')], niivueCtor, nvImageCtor, imaging, onMove: showSlice, onWindow: ([lo, hi]) => { $('wlMin').value = +lo.toPrecision(5); $('wlMax').value = +hi.toPrecision(5) } })
      viewer.view.plane = SLICE[lay.default_plane] != null ? lay.default_plane : 'axial'
      renderSwitches()
    }
    const token = viewer.nextGeneration(), generation = cache.nextGeneration('detail')
    if (viewer.current?.pairId !== row.pair_id && viewer.current) viewer.clear() // never leave the previous case on screen
    setMsg(0, 'Loading…'); setMsg(1, 'Loading…'); setMsg(2, '')
    const problems = [[], []]
    const load = async (id, i, what) => {
      if (!id) return null
      try { return await cache.load(id, { generation, channel: 'detail' }) } catch (err) {
        if (!isCanceled(err)) problems[i].push(`${what}: ${err.message}`)
        return null
      }
    }
    try {
      await viewer.init()
      const parts = await Promise.all(conds.map(async (c, i) => {
        const rc = c && row.conditions?.[c.id], mc = c && mr.conditions?.[c.id]
        if (!rc) return {}
        if (mc?.availability !== 'present') problems[i].push(mc?.availability === 'invalid' ? `Prediction mask invalid: ${mc.invalid_reason || 'no reason stored'}` : 'Prediction mask missing (not the same as “nothing predicted”)')
        const [image, ref, pred] = await Promise.all([load(rc.image_asset_id, i, 'Image'), load(rc.target_mask_asset_id, i, 'Reference'), load(mc?.availability === 'present' ? mc.pred_mask_asset_id : null, i, 'Prediction')])
        return { rc, mc, image, ref, pred }
      }))
      if (!viewer.isCurrent(token)) return
      parts.forEach((p, i) => {
        if (!p.image) { if (p.rc && !p.rc.image_asset_id) problems[i].push('Image is not in this package'); return }
        for (const [k, name] of [['ref', 'Reference'], ['pred', 'Prediction']]) {
          const bad = p[k] && (gridProblem(imaging, p.image, p[k]) || emptyMaskProblem(p[k], k, p.mc?.reported_hit))
          if (bad) { problems[i].push(`${name} not shown: ${bad}`); p[k] = null }
        }
        if (!p.rc.target_center_vox) { problems[i].push('Target position is not stored; showing the image centre'); p.center = p.image.dims.map((d) => (d - 1) / 2) } else p.center = p.rc.target_center_vox
      })
      const [A, B] = parts, { site, linkMode, diffAllowed } = viewingPolicy(m)
      const gridNote = A.image && B.image && !site ? gridProblem(imaging, A.image, B.image) : null
      if (gridNote) problems[1].push(`The two images are on different grids; linked by position in mm, no difference shown`)
      const scopeA = maskScope(A.ref?.img, A.rc?.target_label_id), scopeB = maskScope(B.ref?.img, B.rc?.target_label_id)
      const predScope = [A, B].map((p) => maskScope(p.pred?.img, p.mc?.matched_comp_id))
      ;[[scopeA, A.ref, 'Reference', 0], [scopeB, B.ref, 'Reference', 1], [predScope[0], A.pred, 'Prediction', 0], [predScope[1], B.pred, 'Prediction', 1]].forEach(([s, asset, name, i]) => { if (asset && s.note) problems[i].push(`${name}: ${s.note}`) })
      if (!A.image && !B.image) {
        viewer.clear()
        finishMessages(problems)
        renderDice(mr, null, 'Not recomputed: masks are not available')
        return
      }
      const cropMm = lay.crop_mm || 40
      const crops = parts.map((p, i) => (p.image && p.pred ? imaging.computeFixedCropBox({ targetCenterVox: p.center, dims: p.image.dims, pixDims: p.image.pixDims, cropMm, plane: planeOrientation(p.image.affine, 'axial').plane, predMask: p.pred.img, predLabelId: predScope[i].labelId }) : null))
      const fitMm = Math.max(cropMm, ...crops.map((c) => c?.fullExtentBox?.cropMm ?? 0))
      const sameGrid = !!A.image && !!B.image && !site && !gridNote
      viewer.show({
        pairId: row.pair_id, modelId, imageA: A.image, imageB: B.image, refA: A.ref, refB: B.ref, predA: A.pred, predB: B.pred, scopeA, scopeB,
        targetA: A.center, targetB: B.center, linkMode, sameGrid, gridNote,
        sharedWindow: lay.shared_window !== false, diffEnabled: sameGrid && diffAllowed, cropMm, fitMm, crops
      }, paneState, imaging.researchLabelColorMap())
      finishMessages(problems)
      showEdges(); afterCompose()
      let reason = null, fresh = null
      if (gridNote) reason = 'Not recomputed: the two images are on different grids'
      else if (A.ref && !scopeA.usable) reason = `Not recomputed: ${scopeA.note}`
      else if (predScope.some((s, i) => parts[i].pred && !s.usable)) reason = 'Not recomputed: the stored component is not in the prediction mask'
      else if (!site) {
        fresh = imaging.computePredictionOverlap3D({
          refMask: A.ref?.img, predAMask: A.pred?.img, predBMask: B.pred?.img, dims: (A.image || B.image).dims, comparisonMode: m.comparison_mode,
          refLabelId: scopeA.labelId, predALabelId: predScope[0].labelId, predBLabelId: predScope[1].labelId, minOverlapVox: m.metrics?.min_overlap_vox ?? 1
        })
      }
      renderDice(mr, fresh, reason)
      prefetchNext(modelId)
    } catch (err) {
      if (!viewer.isCurrent(token) || isCanceled(err)) return
      viewer.clear()
      setMsg(0, `Cannot show this case: ${err.message}`); setMsg(1, `Cannot show this case: ${err.message}`)
      renderDice(mr, null, `Not recomputed: ${err.message}`)
    }
  }
  const finishMessages = (problems) => problems.forEach((p, i) => setMsg(i, p.join('\n')))
  function prefetchNext(modelId) {
    const list = ctl.list(), next = list[list.findIndex((r) => r.pair_id === ctl.nav.activePairId) + 1]
    if (!next) return
    cache.prefetch(conditionPair(ctl.manifest).filter(Boolean).flatMap((c) => [next.conditions?.[c.id]?.image_asset_id, next.conditions?.[c.id]?.target_mask_asset_id, next.models?.[modelId]?.conditions?.[c.id]?.pred_mask_asset_id]))
  }

  function showSlice(info, err) {
    if (err) { $('slice').textContent = `Link error: ${err.message}`; return }
    const { plane } = viewer.view, name = plane === 'multi' ? 'Axial' : pretty(plane)
    const [p, q] = info.at, k = info.axis
    $('slice').textContent = `${name} slice ${p ? p[k] + 1 : '–'}${q && (!p || q[k] !== p[k]) ? ` | ${q[k] + 1}` : ''} / ${info.dims?.[k] ?? '–'} · voxel ${[p, q].filter(Boolean).filter((v, i, l) => !i || String(v) !== String(l[0])).map((v) => v.join(', ')).join(' | ')}`
  }
  function showEdges() {
    const cur = viewer?.current
    ;[0, 1].forEach((i) => {
      const c = cur?.crops[i], e = $(`edge${i}`)
      e.hidden = !c?.extendsOutsideCrop || viewer.view.fit
      e.textContent = c?.extendsOutsideCrop ? `⚠ Prediction continues outside the ${cur.cropMm} mm view (${c.outOfCropDirections.join(', ')})` : ''
    })
    root.querySelector('[data-a="fit"]').setAttribute('aria-pressed', String(!!viewer?.view.fit))
    root.querySelector('[data-a="whole"]').setAttribute('aria-pressed', String(viewer?.view.zoom === 0))
  }
  function afterCompose() {
    const cur = viewer?.current
    if (!cur) return
    cur.intensityShown = paneState.showDiff && paneState.diffMode === 'intensity' && cur.sameGrid
    viewer.setOverlayOpacity(paneState.holdHide || paneState.imageOnly ? 0 : viewer.view.opacity)
    if (!paneState.showDiff) return setMsg(2, '')
    setMsg(2, !cur.diffEnabled ? 'Difference is not available for this pair.' : paneState.diffMode === 'prediction' && !(cur.predA && cur.predB) ? 'Prediction difference needs both masks.' : '')
  }
  function recompose() {
    renderSwitches()
    if (!viewer?.current) return
    viewer.compose(paneState); afterCompose()
    requestAnimationFrame(() => viewer?.refocus())
  }
  function setHold(v) {
    if (paneState.holdHide === v) return
    paneState.holdHide = v
    afterCompose()
  }
  function stopFlicker() { clearInterval(flickerTimer); flickerTimer = null; $('panes').classList.remove('rm-showA') }
  function setLayout(next) {
    layout = next
    stopFlicker()
    const p = $('panes')
    p.dataset.layout = next
    $('swipeBox').hidden = next !== 'swipe'
    p.style.setProperty('--swipe', `${$('swipe').value}%`)
    if (next === 'flicker') flickerTimer = setInterval(() => p.classList.toggle('rm-showA'), 600)
    renderSwitches()
    requestAnimationFrame(() => viewer?.refocus())
  }

  function renderDice(mr, fresh, unavailableReason) {
    const c = buildDiceComparison({ manifest: ctl.manifest, modelRow: mr, recomputed: fresh, unavailableReason })
    const show = (k, v) => (v == null ? '–' : k === 'dice' ? fmt(v, 4) : typeof v === 'boolean' ? yesNo(v) : k === 'outcome' ? outcomeLabel(ctl.manifest, v) : num(v))
    $('dice').innerHTML = `<h3>Stored vs recomputed</h3>${c.disagreements ? `<p class="rm-err"><b>${c.disagreements} value(s) disagree.</b> Neither is changed automatically.</p>` : ''}${c.message ? `<p class="rm-warn">${esc(c.message)}</p>` : ''}
      <table class="rm-dice"><thead><tr><th></th><th>Stored</th><th>Recomputed</th></tr></thead><tbody>${c.lines.map((l) => `<tr class="${l.disagree ? 'bad' : ''}"><td>${esc(l.label)}</td><td>${esc(show(l.key, l.stored))}</td><td>${c.disabled ? 'Disabled' : esc(show(l.key, l.recomputed))}</td></tr>`).join('')}</tbody></table>
      ${c.storedReason ? `<p class="rm-mut">Stored Dice: ${esc(pretty(c.storedStatus))}, ${esc(pretty(c.storedReason).toLowerCase())}</p>` : ''}${fresh?.extendsOutsideTarget ? '<p class="rm-mut">A prediction extends beyond the reference. Dice uses its full 3D extent.</p>' : ''}`
  }

  function renderEvidence(row, mr, modelId) {
    const m = ctl.manifest, open = $('evidence').querySelector('details')?.open
    const ids = [...new Set(conditionPair(m).filter(Boolean).flatMap((c) => [row.conditions?.[c.id]?.image_asset_id, row.conditions?.[c.id]?.target_mask_asset_id, mr.conditions?.[c.id]?.pred_mask_asset_id]).filter(Boolean))]
    const cmds = [...new Set([requestCaseCommand(m, row, modelId), ...Object.values(mr.conditions || {}).map((c) => c.retrieval_cmd)].filter(Boolean))]
    const dl = (k, v) => `<dt>${esc(k)}</dt><dd>${esc(v ?? '–')}</dd>`
    $('evidence').innerHTML = `<details ${open ? 'open' : ''}><summary>Evidence paths and frozen row keys</summary><dl>${dl('Run', m.frozen_run_id)}${dl('Pair', row.pair_id)}${dl('Row key', row.source_row_keys?.[modelId])}${dl('Detection rule', mr.rule_id)}${dl('Model version', mr.model_version)}
      ${(m.source_tables || []).map((s) => dl(s.role || 'Table', `${s.path}  sha256 ${s.sha256}`)).join('')}${ids.map((id) => dl(m.assets?.[id]?.role || 'Asset', `${m.assets?.[id]?.path ?? `${id} (not listed)`}  sha256 ${m.assets?.[id]?.sha256 ?? '–'}`)).join('')}</dl>
      ${(mr.discrepancies || []).length ? `<p class="rm-err">${mr.discrepancies.map((d) => esc(textOf(d))).join('<br>')}</p>` : ''}
      <h4>Get this case</h4>${cmds.length ? `<p class="rm-mut">Copy and run it yourself in a terminal. This page never runs it.</p>${cmds.map((c) => `<div class="rm-cmd"><textarea readonly rows="3" aria-label="Retrieval command">${esc(c)}</textarea><button data-a="copy">Copy</button></div>`).join('')}` : '<p class="rm-mut">No retrieval command in this package.</p>'}</details>`
  }

  function renderReview() {
    if (!ctl.store) { $('review').innerHTML = '<p class="rm-err">Notes are not available for this package.</p>'; return }
    const { activePairId: pair, activeModelId: model } = ctl.nav, e = ctl.entry(), key = `${pair}\n${model}`, box = $('review')
    if (box.dataset.key !== key) {
      box.dataset.key = key
      box.innerHTML = `<h3>Review <span class="rm-mut">this model only</span></h3><div class="rm-flags">${DISCREPANCY_CATEGORIES.map((c) => `<label><input type="checkbox" data-flag="${c}">${pretty(c)}</label>`).join('')}</div>
        <textarea data-r="note" rows="2" maxlength="2000" placeholder="Brief note" aria-label="Brief note"></textarea>
        <div class="rm-actions"><button class="rm-primary" data-a="reviewed"></button><button data-a="unrev">Next unreviewed <kbd>U</kbd></button><button data-a="prev">Previous <kbd>P</kbd></button><button data-a="next">Next <kbd>N</kbd></button></div>`
      $('note').value = e.note
    }
    box.querySelectorAll('[data-flag]').forEach((x) => { x.checked = e.categories.includes(x.dataset.flag) })
    const b = box.querySelector('[data-a="reviewed"]')
    b.textContent = e.reviewed ? '✓ Reviewed (undo)' : 'Mark reviewed'
    b.setAttribute('aria-pressed', String(e.reviewed))
  }
  // The draft remembers which lesion and model it was typed for, so moving on can never attach it to another.
  function flushNote() {
    clearTimeout(noteTimer)
    if (!noteDraft) return
    const { note, pair, model } = noteDraft
    noteDraft = null
    ctl.setFlag({ note }, pair, model)
  }

  // ---- events
  function download(name, obj) {
    const a = document.createElement('a'), url = URL.createObjectURL(new Blob([JSON.stringify(obj, null, 2)], { type: 'application/json' }))
    a.href = url; a.download = name; a.click()
    setTimeout(() => URL.revokeObjectURL(url), 1000)
  }
  const actions = {
    exit: () => { api.hide(); onExitToDemo() },
    pick: pickFolder,
    retry: () => ctl.retrySave(),
    export: () => download(`review_${String(ctl.manifest.frozen_run_id).replace(/[^\w.-]+/g, '_')}_${ctl.store.reviewerId.replace(/[^\w.-]+/g, '_')}.json`, ctl.exportNotes()),
    acceptQ: () => ctl.acceptQuarantined(), dismiss: () => ctl.dismissQuarantine(),
    all: () => { ctl.resetFilters(); ctl.openBatch() },
    back: () => ctl.back(), reset: () => ctl.resetFilters(), unpin: () => ctl.setFilters({ pairIds: null, countLabel: '' }),
    next: () => ctl.next(), prev: () => ctl.prev(), unrev: () => ctl.nextUnreviewed(),
    reviewed: () => ctl.markReviewed(!ctl.entry().reviewed),
    fit: () => { if (viewer) { viewer.view.fit = !viewer.view.fit; viewer.view.zoom = 1; $('zoom').value = 1; viewer.refocus(); showEdges() } },
    whole: () => { if (viewer) { viewer.view.zoom = viewer.view.zoom === 0 ? +$('zoom').value : 0; viewer.refocus(); showEdges() } },
    recenter: () => viewer?.recenter(),
    copy: async (b) => {
      const ta = b.previousElementSibling
      try { await navigator.clipboard.writeText(ta.value) } catch { ta.select(); document.execCommand?.('copy') }
      b.textContent = 'Copied'
    }
  }
  on(root, 'click', (ev) => {
    const b = ev.target.closest('button')
    if (!b || b.disabled) return
    const d = b.dataset
    flushNote()
    if (d.a) actions[d.a]?.(b)
    else if (d.count) ctl.openCount({ modelId: d.model, sizeBin: d.bin, metric: d.count, label: d.label })
    else if (d.open) ctl.openDetail(d.open, d.model, $('viewport').scrollTop)
    else if (d.plane) { viewer?.setPlane(d.plane); recompose() }
    else if (d.layout) setLayout(d.layout)
    else if (d.style) { paneState.style = d.style; recompose() }
    else if (d.diff) { paneState.diffMode = d.diff; recompose() }
  })
  on(root, 'change', (ev) => {
    const el = ev.target, d = el.dataset
    if (d.f) ctl.setFilters({ [d.f]: el.type === 'checkbox' ? el.checked : el.type === 'number' ? (el.value === '' ? (d.f === 'sampleSeed' ? 0 : null) : Number(el.value)) : el.value })
    else if (d.s) { paneState[d.s] = el.checked; recompose() }
    else if (d.flag) { flushNote(); ctl.setFlag({ categories: [...root.querySelectorAll('[data-flag]:checked')].map((x) => x.dataset.flag) }) }
    else if (d.r === 'modelSel') { flushNote(); ctl.setModel(el.value) }
    else if (d.r === 'expSel') { ctl.openExperiment(+el.value); loadReadme() }
    else if (d.r === 'reviewer') ctl.setReviewer(el.value)
    else if (d.r === 'note') flushNote()
    else if (d.r === 'wlMin' || d.r === 'wlMax') {
      const lo = parseFloat($('wlMin').value), hi = parseFloat($('wlMax').value)
      if (lo < hi) viewer?.setWindow(lo, hi)
    } else if (d.r === 'folder' || d.r === 'files') { const map = filesToMap(el.files); if (map.size) openFiles(async () => map) }
    else if (d.r === 'import' && el.files[0]) el.files[0].text().then((t) => ctl.importNotes(t), (err) => { pickError = `Could not read notes: ${err.message}`; renderExperiment() })
  })
  on(root, 'input', (ev) => {
    const el = ev.target
    if (el.dataset.r === 'note') {
      noteDraft = { note: el.value, pair: ctl.nav.activePairId, model: ctl.nav.activeModelId }
      clearTimeout(noteTimer)
      noteTimer = setTimeout(flushNote, 400)
    } else if (el.dataset.r === 'zoom' && viewer) { viewer.view.zoom = +el.value; viewer.refocus(); showEdges() }
    else if (el.dataset.r === 'swipe') $('panes').style.setProperty('--swipe', `${el.value}%`)
  })
  on(root, 'toggle', (ev) => { if (ev.target.dataset?.r === 'readme' && readme) readme.open = ev.target.open }, { capture: true })
  let scrollFrame = 0
  on($('viewport'), 'scroll', () => {
    if (ctl.nav.screen !== 'batch' || shownScreen !== 'batch') return
    ctl.nav.batchScrollTop = $('viewport').scrollTop
    if (!scrollFrame) scrollFrame = requestAnimationFrame(() => { scrollFrame = 0; if (shownScreen === 'batch') renderRows() })
  })

  const visible = () => root.isConnected && !root.hidden && root.getClientRects().length > 0
  const keyActions = { next: actions.next, prev: actions.prev, nextUnreviewed: actions.unrev, back: actions.back, hold: () => setHold(true) }
  // Capture on window: while Research Mode is open, the demo viewer's own shortcuts must not fire as well.
  on(window, 'keydown', (ev) => {
    if (!visible()) return
    const modals = document.querySelectorAll('dialog[open],[aria-modal="true"]:not(dialog):not([hidden])')
    const modalOpen = [...modals].some((el) => el.getClientRects().length > 0 && getComputedStyle(el).visibility === 'visible')
    if (modalOpen) return
    const action = researchKeyAction(ev, { screen: ctl.nav.screen })
    ev.stopImmediatePropagation()
    if (!action) { if (ev.key === 'Escape') ev.target?.blur?.(); return }
    ev.preventDefault()
    if (action !== 'hold') flushNote()
    keyActions[action]()
  }, { capture: true })
  on(window, 'keyup', (ev) => { if (ev.key === ' ') setHold(false) }, { capture: true })
  on(window, 'blur', () => setHold(false))
  on(window, 'pagehide', flushNote)
  const resizer = new ResizeObserver(() => { if (!visible()) return; if (shownScreen === 'batch') renderRows(); else if (shownScreen === 'detail') viewer?.refocus() })
  resizer.observe(root)

  const api = {
    controller: ctl,
    openFileMap: (map) => openFiles(async () => map),
    show() { root.hidden = false; render() },
    hide() { flushNote(); setHold(false); stopFlicker(); if (layout === 'flicker') layout = 'side', $('panes').dataset.layout = 'side'; root.hidden = true },
    destroy() { flushNote(); stopFlicker(); ac.abort(); resizer.disconnect(); thumbs?.destroy(); viewer?.destroy(); cache?.clear(); root.remove() }
  }
  $('panes').dataset.layout = 'side'
  render()
  return api
}
