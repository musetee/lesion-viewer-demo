// Research Mode manifest contract (`research-review/1.0`): discovery, validation, derived counts.
// Pure ESM for browser and Node. No network, no DOM, never mutates the manifest or rows it is given.
// Every issue is a plain object { code, message, ...context } so the UI can filter and render it.

export const RESEARCH_SCHEMA_VERSION = 'research-review/1.0'

const OUTCOMES = ['both_hit', 'orig_only', 'recon_only', 'both_miss', 'unknown']
const PROVENANCE = ['original', 'replayed', 'none']
const AVAILABILITY = ['present', 'missing', 'invalid']
const UNBINNED = 'unbinned'

const own = (obj, key) => obj != null && Object.prototype.hasOwnProperty.call(obj, key)
const get = (obj, key) => (own(obj, key) ? obj[key] : undefined)
const list = (v) => (Array.isArray(v) ? v : [])
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v)
const isId = (v) => typeof v === 'string' && v.trim() !== ''
const isNum = (v) => typeof v === 'number' && Number.isFinite(v)
const issue = (code, message, context = {}) => ({ code, message, ...context })

// ---------------------------------------------------------------- paths

/** Canonical forward-slash relative path, or null when the path is empty, absolute or contains `..`. */
export function normalizeRelPath(p) {
  if (typeof p !== 'string' || p.includes('\0')) return null
  const s = p.replace(/\\/g, '/')
  if (s.startsWith('/') || /^[a-z]:/i.test(s) || /^[a-z][a-z0-9+.-]*:\/\//i.test(s)) return null
  const parts = s.split('/').filter((seg) => seg !== '' && seg !== '.')
  if (!parts.length || parts.includes('..')) return null
  return parts.join('/')
}

/** Both paths share one base. '' or '.' as root means that base itself. */
export function isPathContained(rootRel, targetRel) {
  const target = normalizeRelPath(targetRel)
  if (target === null) return false
  if (rootRel === '' || rootRel === '.' || rootRel === './') return true
  const root = normalizeRelPath(rootRel)
  return root !== null && (target === root || target.startsWith(root + '/'))
}

// ---------------------------------------------------------------- discovery

async function readText(entry) {
  if (typeof entry === 'string') return entry
  if (entry instanceof Uint8Array || entry instanceof ArrayBuffer) return new TextDecoder().decode(entry)
  if (typeof entry?.text === 'function') return entry.text()
  if (typeof entry?.bytes === 'function') return new TextDecoder().decode(await entry.bytes())
  throw new Error('unsupported file entry')
}
const readJson = async (entry) => JSON.parse((await readText(entry)).replace(/^\uFEFF/, ''))

/**
 * Finds every review.json in the selection and resolves its files relative to its own folder, so moving or
 * renaming the surrounding folders changes nothing but `manifest_path` / `base_dir`.
 */
export async function discoverManifests(fileMap) {
  const files = new Map()
  const warnings = []
  for (const [key, entry] of fileMap) {
    const path = normalizeRelPath(key)
    if (path === null) warnings.push(issue('unsafe_path', `Ignored file with an unsafe path: ${key}`, { path: key }))
    else files.set(path, entry)
  }

  if (files.size === 1 && /\.json$/i.test([...files.keys()][0])) {
    const path = [...files.keys()][0]
    warnings.push(issue('single_json_only',
      `Only ${path} was selected. Selecting a JSON alone does not grant access to neighboring files; select the whole results folder so its rows, images and masks can be read.`,
      { path }))
  }

  const experiments = []
  const manifestPaths = [...files.keys()].filter((p) => p.split('/').pop() === 'review.json').sort()
  if (!manifestPaths.length) warnings.push(issue('no_manifest', 'No review.json was found in the selection.'))

  for (const manifestPath of manifestPaths) {
    let manifest
    try {
      manifest = await readJson(files.get(manifestPath))
      if (!isObj(manifest)) throw new Error('top level is not an object')
    } catch (err) {
      warnings.push(issue('manifest_unreadable', `${manifestPath} could not be read: ${err.message}`, { path: manifestPath }))
      continue
    }
    const baseDir = manifestPath.split('/').slice(0, -1).join('/')
    const resolve = (rel) => {
      const norm = normalizeRelPath(rel)
      return norm === null ? null : baseDir ? `${baseDir}/${norm}` : norm
    }
    const manifestWarnings = []
    const warn = (code, message, context) => {
      const w = issue(code, `${manifestPath}: ${message}`, { manifest_path: manifestPath, ...context })
      manifestWarnings.push(w)
      warnings.push(w)
    }

    let rows = list(manifest.rows)
    if (manifest.rows_file != null) {
      const rowsPath = resolve(manifest.rows_file)
      if (rowsPath === null) {
        warn('rows_path_rejected', `rows_file points outside the manifest folder: ${manifest.rows_file}`)
      } else if (!files.has(rowsPath)) {
        warn('rows_file_missing', `rows_file ${manifest.rows_file} is not in the selection.`)
      } else {
        try {
          const loaded = await readJson(files.get(rowsPath))
          if (!Array.isArray(loaded)) throw new Error('expected an array of rows')
          if (rows.length) warn('rows_ambiguous', 'both inline rows and rows_file are present; rows_file is used.')
          rows = loaded
        } catch (err) {
          warn('rows_unreadable', `rows_file could not be read: ${err.message}`)
        }
      }
    }

    // `entry` is the caller's own file handle: image bytes stay unread until a lesion is opened.
    const assets = {}
    for (const [id, meta] of Object.entries(isObj(manifest.assets) ? manifest.assets : {})) {
      const path = resolve(meta?.path)
      const present = path !== null && files.has(path)
      assets[id] = { id, meta, path, present, entry: present ? files.get(path) : null }
    }

    experiments.push({
      manifest_path: manifestPath,
      base_dir: baseDir,
      manifest,
      rows,
      assets,
      warnings: manifestWarnings,
      validation: validateExperiment(manifest, rows, { isAssetPresent: (id) => get(assets, id)?.present === true })
    })
  }
  return { experiments, warnings }
}

// ---------------------------------------------------------------- outcomes and derived counts

const asHit = (v) => (v === true || v === 1 ? true : v === false || v === 0 ? false : null)

export function classifyDetectionOutcome(origHit, reconHit) {
  const a = asHit(origHit), b = asHit(reconHit)
  if (a === null || b === null) return 'unknown'
  return a ? (b ? 'both_hit' : 'orig_only') : (b ? 'recon_only' : 'both_miss')
}

function comparedConditions(manifest) {
  const conds = list(manifest?.conditions).filter(isObj)
  const baseline = conds.find((c) => c.role === 'baseline') || conds[0]
  const comparison = conds.find((c) => c !== baseline && c.role === 'comparison') || conds.find((c) => c !== baseline)
  return [baseline?.id, comparison?.id]
}

function outcomeOf(rec, [baseId, compId]) {
  return classifyDetectionOutcome(
    get(rec?.conditions, baseId)?.reported_hit, get(rec?.conditions, compId)?.reported_hit)
}

function median(values) {
  if (!values.length) return null
  const s = [...values].sort((a, b) => a - b), m = s.length >> 1
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2
}

const emptyOutcomes = () => Object.fromEntries(OUTCOMES.map((o) => [o, 0]))
const coverageKey = (c) => `cov${Math.round(c * 100)}`

/**
 * summary[model_id][size_bin_id], counted from rows only. Rows without a record for a model stay in N as
 * `unknown`; rows with an undeclared size bin get their own column so no denominator shrinks silently.
 */
export function computeModelSizeSummary(manifest, rows) {
  const conds = comparedConditions(manifest)
  const condIds = list(manifest?.conditions).map((c) => c?.id)
  const coverages = list(manifest?.metrics?.sensitivity_coverages).filter(isNum).map(coverageKey)
  const binOf = (row) => (row?.size_bin == null ? UNBINNED : String(row.size_bin))
  const binIds = [...new Set([...list(manifest?.size_bins).map((b) => b?.id), ...list(rows).map(binOf)])]
  const summary = {}

  for (const model of list(manifest?.models)) {
    const cells = {}
    for (const bin of binIds) {
      cells[bin] = {
        N: 0, ...emptyOutcomes(),
        single_vox_hits: 0, dice_eligible: 0, dice_recovered: 0, dice_median: null,
        majority_3seed_counts: emptyOutcomes(),
        sensitivity_counts: Object.fromEntries(coverages.map((k) => [k, emptyOutcomes()])),
        missing_masks: 0, invalid_masks: 0, replayed_masks: 0,
        gate_verdict: get(get(manifest?.metrics?.gate_verdicts, model?.id), bin) ?? null
      }
    }
    const dice = {}
    const majoritySeen = new Set()
    for (const row of list(rows)) {
      const bin = binOf(row), cell = cells[bin]
      const rec = get(row?.models, model?.id)
      const outcome = outcomeOf(rec, conds)
      cell.N++
      cell[outcome]++

      const condRecs = condIds.map((id) => get(rec?.conditions, id))
      const singleVoxel = typeof rec?.single_voxel_hit === 'boolean'
        ? rec.single_voxel_hit
        : condRecs.some((c) => asHit(c?.reported_hit) && c.overlap_vox === 1)
      if (singleVoxel) cell.single_vox_hits++

      const overlap = rec?.overlap_3d_dice
      if (outcome === 'both_hit' && overlap?.status !== 'disabled') {
        cell.dice_eligible++
        if (isNum(overlap?.value)) { cell.dice_recovered++; (dice[bin] ||= []).push(overlap.value) }
      }

      // The majority vote is one decision per lesion, so rows for its other seeds must not count it again.
      const lesionKey = row?.scan_id != null && row?.lesion_id != null
        ? JSON.stringify([row.scan_id, row.lesion_id]) : JSON.stringify([row?.pair_id])
      if (!majoritySeen.has(lesionKey)) {
        majoritySeen.add(lesionKey)
        const maj = rec?.majority_3seed_decision
        cell.majority_3seed_counts[classifyDetectionOutcome(maj?.orig_hit, maj?.recon_hit)]++
      }
      for (const k of coverages) {
        const o = get(rec?.sensitivity, `${k}_outcome`)
        cell.sensitivity_counts[k][OUTCOMES.includes(o) ? o : 'unknown']++
      }
      for (const c of condRecs) {
        if (c?.availability === 'invalid') cell.invalid_masks++
        else if (c?.availability !== 'present') cell.missing_masks++
        if (c?.provenance === 'replayed') cell.replayed_masks++
      }
    }
    for (const bin of binIds) cells[bin].dice_median = median(dice[bin] || [])
    summary[model?.id] = cells
  }
  return summary
}

// ---------------------------------------------------------------- consistency checks

/**
 * Compares a change label with the recorded volumes. `consistent` is null when nothing can be compared.
 * Zero change also contradicts enlarged/shrunk (demo L02: labelled shrunk, 1279 -> 1279 mm³).
 */
export function checkChangeLabelConsistency(row) {
  const label = row?.change_label ?? row?.type ?? null
  const num = (...keys) => keys.map((k) => row?.[k]).find(isNum) ?? null
  const baseline = num('baseline_vol_mm3', 't0_volume_mm3')
  const followup = num('followup_vol_mm3', 'remaining_vol_mm3', 't1_volume_mm3')
  const recorded = num('recorded_vol_delta_mm3')
  const delta = recorded ?? (baseline !== null && followup !== null ? followup - baseline : null)

  const rules = {
    enlarged: [[delta, delta <= 0, `volume change is ${delta} mm³`]],
    shrunk: [[delta, delta >= 0, `volume change is ${delta} mm³`]],
    vanished: [[followup, followup > 0, `${followup} mm³ remains at follow-up`], [delta, delta >= 0, `volume change is ${delta} mm³`]],
    new: [[baseline, baseline > 0, `${baseline} mm³ already present at baseline`], [delta, delta <= 0, `volume change is ${delta} mm³`]]
  }
  const usable = (get(rules, label) || []).filter(([value]) => value !== null)
  const reasons = usable.filter(([, conflict]) => conflict).map(([, , text]) => text)
  return {
    consistent: usable.length ? reasons.length === 0 : null,
    change_label: label, delta_mm3: delta, baseline_mm3: baseline, followup_mm3: followup,
    reason: reasons.length ? `Labelled "${label}" but ${reasons.join(' and ')}` : null
  }
}

/** A rounded table value matches if it agrees to its own printed precision; integers must match exactly. */
function sameNumber(expected, actual) {
  if (!isNum(expected) || !isNum(actual)) return expected === actual
  if (Number.isInteger(expected)) return expected === actual
  const decimals = (String(expected).split('.')[1] || '').length
  return Math.abs(expected - actual) <= 0.5 * 10 ** -decimals + 1e-12
}

function compareExpected(expected, actual, path, out) {
  for (const [key, exp] of Object.entries(expected)) {
    const at = [...path, key], act = get(actual, key)
    if (isObj(exp) && isObj(act)) compareExpected(exp, act, at, out)
    else if (!sameNumber(exp, act)) {
      out.push(issue('summary_mismatch',
        `${at.join(' / ')}: table says ${JSON.stringify(exp)}, rows give ${act === undefined ? 'no such value' : JSON.stringify(act)}`,
        { path: at, expected: exp, computed: act ?? null }))
    }
  }
}

/** Accepts { model: { bin: { field: n } } } or a flat list of { model_id, size_bin, ...fields }. */
function nestExpected(expected) {
  if (!Array.isArray(expected)) return isObj(expected) ? expected : {}
  const nested = {}
  for (const { model_id, size_bin, ...fields } of expected.filter(isObj)) (nested[model_id] ||= {})[size_bin] = fields
  return nested
}

function checkIds(items, kind, errors) {
  const ids = new Set()
  for (const item of list(items)) {
    if (!isId(item?.id)) errors.push(issue('invalid_id', `A ${kind} has no usable id.`, { kind }))
    else if (ids.has(item.id)) errors.push(issue('duplicate_id', `Duplicate ${kind} id: ${item.id}`, { kind, id: item.id }))
    else ids.add(item.id)
  }
  return ids
}

/**
 * errors: the experiment breaks the contract (ok = false). warnings: reviewable, but evidence is incomplete.
 * discrepancies: the source disagrees with itself; shown to the reviewer, never corrected here.
 * options.isAssetPresent(assetId) reports whether the file is in the current selection.
 */
export function validateExperiment(manifest, rows, options = {}) {
  const errors = [], warnings = [], discrepancies = []
  const error = (code, message, context) => errors.push(issue(code, message, context))
  const result = (summary) => ({ ok: errors.length === 0, errors, warnings, discrepancies, summary })
  if (!isObj(manifest)) {
    error('manifest_invalid', 'The manifest is not an object.')
    return result({})
  }

  if (manifest.schema !== RESEARCH_SCHEMA_VERSION) {
    error('schema_version', `Expected schema ${RESEARCH_SCHEMA_VERSION}, found ${manifest.schema ?? 'none'}.`)
  }
  for (const key of ['frozen_run_id', 'experiment_id']) {
    if (!isId(manifest[key])) error('missing_field', `${key} is missing or empty.`, { field: key })
  }
  for (const key of ['models', 'conditions']) {
    if (!list(manifest[key]).length) error('missing_field', `${key} must be a non-empty array.`, { field: key })
  }
  const modelIds = checkIds(manifest.models, 'model', errors)
  const condIds = checkIds(manifest.conditions, 'condition', errors)
  const binIds = checkIds(manifest.size_bins, 'size bin', errors)

  const assets = isObj(manifest.assets) ? manifest.assets : {}
  for (const [id, meta] of Object.entries(assets)) {
    if (normalizeRelPath(meta?.path) === null) {
      error('asset_path_rejected', `Asset ${id} points outside the manifest folder or has no path: ${meta?.path}`, { asset_id: id })
    } else if (options.isAssetPresent && !options.isAssetPresent(id)) {
      warnings.push(issue('asset_file_missing', `Asset ${id} is not in the selection: ${meta.path}`, { asset_id: id }))
    }
    if (meta?.sha256 == null) {
      warnings.push(issue('asset_hash_missing', `Asset ${id} has no SHA-256 and cannot be verified.`, { asset_id: id }))
    } else if (!/^[0-9a-f]{64}$/i.test(meta.sha256)) {
      error('asset_hash_malformed', `Asset ${id} has a malformed SHA-256.`, { asset_id: id })
    }
  }

  if (!Array.isArray(rows)) error('rows_invalid', 'Rows must be an array.')
  else if (!rows.length) warnings.push(issue('rows_empty', 'The experiment has no rows.'))

  const compared = comparedConditions(manifest)
  const pairIds = new Set(), lesionKeys = new Map()
  for (const [index, row] of list(rows).entries()) {
    if (!isObj(row)) { error('row_invalid', `Row ${index} is not an object.`, { row_index: index }); continue }
    const at = { pair_id: row.pair_id ?? null, row_index: index }
    const name = `Row ${row.pair_id ?? `#${index}`}`
    const checkRun = (rec, ctx) => {
      if (rec?.frozen_run_id != null && rec.frozen_run_id !== manifest.frozen_run_id) {
        error('wrong_run', `${name} belongs to run ${rec.frozen_run_id}, not ${manifest.frozen_run_id}.`, ctx)
      }
    }
    const checkAsset = (id, field, ctx) => {
      if (id != null && !own(assets, id)) error('unknown_asset', `${name}: ${field} refers to unknown asset ${id}.`, { ...ctx, field, asset_id: id })
    }

    if (!isId(row.pair_id)) error('missing_pair_id', `Row ${index} has no pair_id.`, at)
    else if (pairIds.has(row.pair_id)) error('duplicate_pair_id', `Duplicate pair_id: ${row.pair_id}`, at)
    else pairIds.add(row.pair_id)

    if (row.scan_id != null && row.lesion_id != null) {
      const key = JSON.stringify([row.scan_id, row.lesion_id, row.seed ?? null])
      if (lesionKeys.has(key) && lesionKeys.get(key) !== row.pair_id) {
        warnings.push(issue('ambiguous_lesion', `${name} has the same scan, lesion and seed as ${lesionKeys.get(key)}.`, at))
      } else lesionKeys.set(key, row.pair_id)
    }
    checkRun(row, at)
    if (binIds.size && !binIds.has(row.size_bin)) {
      warnings.push(issue('unknown_size_bin', `${name} has undeclared size bin ${row.size_bin ?? 'none'}.`, at))
    }

    for (const [condId, cond] of Object.entries(row.conditions || {})) {
      const ctx = { ...at, condition_id: condId }
      if (!condIds.has(condId)) error('unknown_condition', `${name} refers to unknown condition ${condId}.`, ctx)
      checkAsset(cond?.image_asset_id, 'image_asset_id', ctx)
      checkAsset(cond?.target_mask_asset_id, 'target_mask_asset_id', ctx)
    }

    for (const modelId of Object.keys(row.source_row_keys || {})) {
      if (!modelIds.has(modelId)) error('unknown_model', `${name}: source_row_keys refers to unknown model ${modelId}.`, { ...at, model_id: modelId })
    }
    for (const [modelId, rec] of Object.entries(row.models || {})) {
      const ctx = { ...at, model_id: modelId }
      if (!modelIds.has(modelId)) { error('unknown_model', `${name} refers to unknown model ${modelId}.`, ctx); continue }
      if (rec?.model_id != null && rec.model_id !== modelId) error('wrong_model', `${name}: record under ${modelId} says it is from ${rec.model_id}.`, ctx)
      checkRun(rec, ctx)

      for (const [condId, c] of Object.entries(rec?.conditions || {})) {
        const cctx = { ...ctx, condition_id: condId }
        if (!condIds.has(condId)) error('unknown_condition', `${name} / ${modelId} refers to unknown condition ${condId}.`, cctx)
        checkAsset(c?.pred_mask_asset_id, 'pred_mask_asset_id', cctx)
        if (!PROVENANCE.includes(c?.provenance)) error('invalid_provenance', `${name} / ${modelId} / ${condId}: invalid provenance ${c?.provenance}.`, cctx)
        if (!AVAILABILITY.includes(c?.availability)) error('invalid_availability', `${name} / ${modelId} / ${condId}: invalid availability ${c?.availability}.`, cctx)
        else if (c.availability === 'present' && c.pred_mask_asset_id == null) {
          error('present_without_mask', `${name} / ${modelId} / ${condId}: mask is marked present but no asset is given.`, cctx)
        }
      }

      const outcome = outcomeOf(rec, compared)
      if (rec?.detection_outcome != null && rec.detection_outcome !== outcome) {
        discrepancies.push(issue('outcome_mismatch',
          `${name} / ${modelId}: recorded ${rec.detection_outcome}, reported hits give ${outcome}.`,
          { ...ctx, expected: rec.detection_outcome, computed: outcome }))
      }
      if (isNum(rec?.overlap_3d_dice?.value) && outcome !== 'both_hit') {
        discrepancies.push(issue('dice_without_paired_hit', `${name} / ${modelId}: a 3D Dice is recorded although the outcome is ${outcome}.`, ctx))
      }
    }

    const label = checkChangeLabelConsistency(row)
    if (label.consistent === false) {
      discrepancies.push(issue('change_label_conflict', `${name}: ${label.reason}.`,
        { ...at, change_label: label.change_label, delta_mm3: label.delta_mm3 }))
    }
  }

  const summary = computeModelSizeSummary(manifest, rows)
  for (const key of ['expected_summary', 'table_summary']) {
    if (manifest[key] != null) compareExpected(nestExpected(manifest[key]), summary, [], discrepancies)
  }
  return result(summary)
}

// ---------------------------------------------------------------- asset bytes

async function sha256Hex(bytes, sha256Fn) {
  if (sha256Fn) return String(await sha256Fn(bytes)).toLowerCase()
  let digest
  if (globalThis.crypto?.subtle) digest = new Uint8Array(await globalThis.crypto.subtle.digest('SHA-256', bytes))
  else {
    // Assembled at run time so the browser bundler does not try to resolve a Node built-in.
    const nodeCrypto = await import(['node', 'crypto'].join(':'))
    digest = nodeCrypto.createHash('sha256').update(bytes).digest()
  }
  return Array.from(digest, (b) => b.toString(16).padStart(2, '0')).join('')
}

/** Voxel bytes of a NIfTI-1/2 file (optionally gzipped); any other input is treated as raw mask values. */
async function voxelBytes(bytes) {
  let data = bytes
  if (data[0] === 0x1f && data[1] === 0x8b) {
    const stream = new Blob([data]).stream().pipeThrough(new DecompressionStream('gzip'))
    data = new Uint8Array(await new Response(stream).arrayBuffer())
  }
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength)
  for (const le of [true, false]) {
    if (data.length >= 352 && view.getInt32(0, le) === 348) return data.subarray(Math.max(352, view.getFloat32(108, le)))
    if (data.length >= 544 && view.getInt32(0, le) === 540) return data.subarray(Math.max(544, Number(view.getBigInt64(168, le))))
  }
  return data
}

/**
 * ok means the hash was checked and matches, and a mask has at least one labelled voxel. `hash_ok` is null when
 * it could not be checked. An all-zero prediction can be a genuine miss, so callers should weigh `all_zero`
 * against the reported hit; an all-zero reference mask never is.
 */
export async function verifyAssetBytes(bytes, assetMeta, sha256Fn) {
  const data = ArrayBuffer.isView(bytes)
    ? new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength) : new Uint8Array(bytes)
  const issues = []
  const expected = assetMeta?.sha256?.toLowerCase() ?? null
  let sha256 = null, hash_ok = null, all_zero = null

  try {
    sha256 = await sha256Hex(data, sha256Fn)
  } catch (err) {
    issues.push(issue('hash_unavailable', `SHA-256 could not be computed: ${err.message}`))
  }
  if (expected === null) issues.push(issue('hash_not_recorded', 'The manifest has no SHA-256 for this asset.'))
  else if (sha256 !== null) {
    hash_ok = sha256 === expected
    if (!hash_ok) issues.push(issue('hash_mismatch', `File changed since the manifest was written: expected ${expected}, found ${sha256}.`, { expected, computed: sha256 }))
  }

  if (/mask|label|seg/i.test(assetMeta?.role ?? '')) {
    try {
      all_zero = (await voxelBytes(data)).every((v) => v === 0)
      if (all_zero) issues.push(issue('all_zero_mask', 'The mask contains no labelled voxels.'))
    } catch (err) {
      issues.push(issue('mask_unreadable', `The mask could not be decoded: ${err.message}`))
    }
  }
  return { ok: issues.length === 0, sha256, expected_sha256: expected, hash_ok, all_zero, issues }
}
