// Scale and continuity benchmark for the Research Mode data path: index, volume cache, overlap, labels, thumbnails.
// It runs in Node, so browser painting (DOM, WebGL) and folder-picker I/O are not part of any number here.
// Each volume carries its own asset id inside the NIfTI header, so a stale image is recognised by its bytes.
import test from 'node:test'
import assert from 'node:assert/strict'
import os from 'node:os'
import { createHash } from 'node:crypto'
import { gunzipSync, gzipSync } from 'node:zlib'
import { setImmediate as nextTask, setTimeout as sleep } from 'node:timers/promises'
import { discoverManifests } from '../src/research/schema.js'
import {
  composeResearchLabels, computePredictionOverlap3D, createPaneState, createVolumeCache, isCanceledLoad, makeThumbnailKey, renderCropThumbnailRGBA
} from '../src/research/imaging.js'

const ROWS = 2661, SCANS = 89, MODELS = ['model_a', 'model_b', 'model_c'], CONDS = ['original', 'reconstructed']
const DIMS = [48, 48, 32], CACHE_BYTES = 8 * 1024 * 1024
const MB = (b) => Math.round((b / 1048576) * 10) / 10
const ms = (x) => Math.round(x * 100) / 100
const quantile = (xs, q) => [...xs].sort((a, b) => a - b)[Math.min(xs.length - 1, Math.ceil(q * xs.length) - 1)]

const peak = { heap: 0, rss: 0, buffers: 0 }
function sampleMemory() {
  const m = process.memoryUsage()
  peak.heap = Math.max(peak.heap, m.heapUsed); peak.rss = Math.max(peak.rss, m.rss); peak.buffers = Math.max(peak.buffers, m.arrayBuffers)
}
function prng(seed) { // mulberry32
  return () => {
    seed = (seed + 0x6d2b79f5) | 0
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

// ---------------------------------------------------------------- synthetic cohort

function encode(id, data, dims) {
  const buf = Buffer.alloc(352 + data.byteLength), float = data instanceof Float32Array
  buf.writeInt32LE(348, 0)
  ;[3, ...dims, 1, 1, 1, 1].forEach((d, k) => buf.writeInt16LE(d, 40 + 2 * k))
  buf.writeInt16LE(float ? 16 : 2, 70); buf.writeInt16LE(float ? 32 : 8, 72)
  for (let k = 0; k < 4; k++) buf.writeFloatLE(1, 76 + 4 * k)
  buf.writeFloatLE(352, 108); buf.writeUInt8(2, 123); buf.write(id, 148, 'latin1'); buf.write('n+1\0', 344, 'latin1')
  Buffer.from(data.buffer, data.byteOffset, data.byteLength).copy(buf, 352)
  return gzipSync(buf, { level: 1 })
}
function decode(gz) {
  const raw = gunzipSync(gz), own = raw.buffer.slice(raw.byteOffset + 352, raw.byteOffset + raw.byteLength)
  return { tag: raw.toString('latin1', 148, 228).replace(/\0.*$/s, ''), img: raw.readInt16LE(70) === 16 ? new Float32Array(own) : new Uint8Array(own) }
}

const perScan = Math.ceil(ROWS / SCANS) // 30 lesions on a 6 x 5 grid
const centerOf = (j, dims = DIMS) => [4 + 7 * (j % 6), 4 + 7 * Math.floor(j / 6), dims[2] >> 1]
const isHit = (scan, j, m, c) => (scan * 7 + j * 3 + m * 5 + c) % 11 !== 0
function paintCubes(dims, include, shift, value = (j) => j + 1, Type = Uint8Array) {
  const out = new Type(dims[0] * dims[1] * dims[2])
  for (let j = 0; j < perScan; j++) {
    if (!include(j)) continue
    const c = centerOf(j, dims)
    for (let z = -1; z <= 1; z++) for (let y = -1; y <= 1; y++) for (let x = -1; x <= 1; x++) {
      out[c[0] + x + shift[0] + dims[0] * (c[1] + y + shift[1] + dims[1] * (c[2] + z))] = value(j)
    }
  }
  return out
}
// Original prediction is the target moved +1 in x, reconstructed +1 in y: 18 of 27 voxels hit, 12 shared, Dice 24/54.
const SHIFTS = [[1, 0], [0, 1]], PAIR_DICE = 24 / 54
const scanId = (s) => `scan_${String(s).padStart(3, '0')}`

function buildCohort() {
  const files = new Map(), assets = {}, bytesById = new Map()
  let bodyReads = 0
  const add = (id, role, data) => {
    const bytes = encode(id, data, DIMS), path = `assets/${id}.nii.gz`
    assets[id] = { path, role, sha256: createHash('sha256').update(bytes).digest('hex'), dims: DIMS, pixDims: [1, 1, 1], spatial_units: 'mm', format: 'nifti' }
    bytesById.set(id, bytes)
    files.set(`Results/${path}`, { bytes: async () => { bodyReads++; return bytes } })
  }
  for (let s = 0; s < SCANS; s++) {
    const lesionsHere = Math.floor((ROWS - 1 - s) / SCANS) + 1
    for (const [c, cond] of CONDS.entries()) {
      const img = paintCubes(DIMS, (j) => j < lesionsHere, [0, 0], () => 170, Float32Array)
      for (let i = 0; i < img.length; i++) img[i] += 60 + ((i * 31 + s * 17 + c * 5) % 23)
      add(`${scanId(s)}_${cond}`, 'image', img)
      for (const [m, model] of MODELS.entries()) {
        add(`${scanId(s)}_${model}_${cond}`, 'prediction_mask', paintCubes(DIMS, (j) => j < lesionsHere && isHit(s, j, m, c), SHIFTS[c]))
      }
    }
    add(`${scanId(s)}_target`, 'target_mask', paintCubes(DIMS, (j) => j < lesionsHere, [0, 0]))
  }
  const rows = Array.from({ length: ROWS }, (_, i) => {
    const s = i % SCANS, j = Math.floor(i / SCANS), scan = scanId(s)
    const models = Object.fromEntries(MODELS.map((model, m) => {
      const hits = CONDS.map((_, c) => isHit(s, j, m, c)), outcome = hits[0] ? (hits[1] ? 'both_hit' : 'orig_only') : hits[1] ? 'recon_only' : 'both_miss'
      return [model, {
        conditions: Object.fromEntries(CONDS.map((cond, c) => [cond, {
          pred_mask_asset_id: `${scan}_${model}_${cond}`, matched_comp_id: hits[c] ? j + 1 : null, reported_hit: hits[c], overlap_vox: hits[c] ? 18 : 0,
          ref_dice: hits[c] ? 0.666667 : 0, confidence_available: false, provenance: 'original', availability: 'present'
        }])),
        detection_outcome: outcome, single_voxel_hit: false,
        overlap_3d_dice: outcome === 'both_hit' ? { value: 0.444444, status: 'computed', reason: null } : { value: null, status: 'ineligible', reason: outcome }
      }]
    }))
    const condition = (cond) => ({ image_asset_id: `${scan}_${cond}`, target_mask_asset_id: `${scan}_target`, target_label_id: j + 1, target_center_vox: centerOf(j) })
    return { pair_id: `${scan}|${j + 1}|s0`, scan_id: scan, lesion_id: String(j + 1), seed: 0, size_bin: 'lt50', gt_vol_mm3: 27, conditions: Object.fromEntries(CONDS.map((c) => [c, condition(c)])), models }
  })
  files.set('Results/review.json', JSON.stringify({
    schema: 'research-review/1.0', experiment_id: 'bench', frozen_run_id: 'bench_run', comparison_mode: 'co_located',
    conditions: CONDS.map((id, c) => ({ id, label: id, role: c ? 'comparison' : 'baseline' })), models: MODELS.map((id) => ({ id, label: id })),
    size_bins: [{ id: 'lt50', min_mm3: 0, max_mm3: 50 }], metrics: {}, assets, rows_file: 'rows.json'
  }))
  files.set('Results/rows.json', JSON.stringify(rows))
  return { files, bytesById, bodyReads: () => bodyReads }
}

const abortError = () => Object.assign(new Error('aborted'), { name: 'AbortError' })
function makeLoader(bytesById, delay) {
  return async (id, { signal }) => {
    if (delay) await sleep(delay())
    if (signal.aborted) throw abortError()
    return decode(bytesById.get(id))
  }
}
const assetIds = (row, model) => [
  ...CONDS.map((c) => row.conditions[c].image_asset_id), row.conditions[CONDS[0]].target_mask_asset_id, ...CONDS.map((c) => row.models[model].conditions[c].pred_mask_asset_id)]
const tagsMatch = (vols, ids) => vols.every((v, k) => v.tag === ids[k])

/** The work behind one opened lesion: overlap, three label volumes and two crops. */
function openLesion(row, model, vols, dims) {
  const [imgA, imgB, ref, predA, predB] = vols.map((v) => v.img), { target_label_id: label, target_center_vox: targetCenterVox } = row.conditions[CONDS[0]]
  const [a, b] = CONDS.map((c) => row.models[model].conditions[c].matched_comp_id)
  const overlap = computePredictionOverlap3D({ refMask: ref, predAMask: predA, predBMask: predB, dims, refLabelId: label, predALabelId: a, predBLabelId: b })
  const panes = composeResearchLabels({ dims, refMask: ref, predAMask: predA, predBMask: predB, paneState: createPaneState({ showDiff: true }), selectedTargetMask: ref, selectedLabelId: label })
  const thumbs = [[imgA, predA], [imgB, predB]].map(([imgVol, predMask]) => renderCropThumbnailRGBA({ imgVol, refMask: ref, predMask, dims, targetCenterVox, refLabelId: label, wlMin: 0, wlMax: 255 }))
  return { overlap, panes, thumbs }
}

// ---------------------------------------------------------------- shared state, filled in order by the tests below

const cohort = buildCohort()
const report = {
  benchmark: 'research_mode_scale', scope: 'node data path; no DOM or WebGL',
  machine: { cpus: os.cpus().length, platform: os.platform(), node: process.version },
  data: { rows: ROWS, scans: SCANS, models: MODELS.length, assets: cohort.bytesById.size, grid: DIMS }
}
let rows, assets, evictions = 0, stale = 0, delivered = 0

test('index-first load of 2,661 rows reads no image or mask', async () => {
  const t0 = performance.now()
  const { experiments: [exp], warnings } = await discoverManifests(cohort.files)
  report.initial_index_load_ms = ms(performance.now() - t0)
  sampleMemory()
  assert.deepEqual(warnings, [])
  assert.equal(exp.rows.length, ROWS)
  assert.equal(exp.validation.ok, true)
  assert.equal(cohort.bodyReads(), 0, 'opening the index must not touch volumes')
  for (const [m, model] of MODELS.entries()) {
    const cell = exp.validation.summary[model].lt50
    const want = exp.rows.filter((_, i) => CONDS.every((_, c) => isHit(i % SCANS, Math.floor(i / SCANS), m, c))).length
    assert.deepEqual([cell.N, cell.both_hit, cell.dice_recovered], [ROWS, want, want])
  }
  rows = exp.rows; assets = exp.assets
})

test('100 consecutive case and lesion transitions stay correct within a bounded cache', async () => {
  const cache = createVolumeCache({ maxBytes: CACHE_BYTES, loader: makeLoader(cohort.bytesById) })
  const times = []
  let index = 0, cases = 0
  for (let k = 0; k < 100; k++) {
    const sameCase = k % 3 !== 0 && index + SCANS < ROWS
    index = sameCase ? index + SCANS : (index + 7) % ROWS // next lesion of this case, or another case
    if (!sameCase) cases++
    const row = rows[index], model = MODELS[k % MODELS.length], ids = assetIds(row, model)
    const t0 = performance.now(), generation = cache.nextGeneration()
    const vols = await Promise.all(ids.map((id) => cache.load(id, { generation })))
    const { overlap, panes, thumbs } = openLesion(row, model, vols, DIMS)
    times.push(performance.now() - t0)
    delivered += vols.length
    if (!tagsMatch(vols, ids)) stale++
    const stored = row.models[model]
    assert.equal(overlap.outcome, stored.detection_outcome)
    assert.equal(overlap.dice3d, overlap.outcome === 'both_hit' ? PAIR_DICE : null)
    assert.ok(panes.paneA.some(Boolean) && thumbs.every((t) => t.rgba.length === 96 * 96 * 4))
    assert.ok(cache.stats().bytes <= CACHE_BYTES)
    sampleMemory()
    await nextTask()
  }
  const { evictions: n, hits, misses } = cache.stats()
  assert.ok(n > 0 && hits > 0, 'the budget is small enough to evict and large enough to reuse')
  evictions += n
  report.transitions = { count: times.length, case_changes: cases, median_ms: ms(quantile(times, 0.5)), p95_ms: ms(quantile(times, 0.95)), cache_hits: hits, cache_misses: misses }
})

test('500 scroll events over a virtualized window deliver no stale thumbnail', async () => {
  const random = prng(1), cache = createVolumeCache({ maxBytes: CACHE_BYTES, loader: makeLoader(cohort.bytesById, () => random() * 3) })
  const ROW_PX = 64, VIEW_PX = 800, OVERSCAN = 3, thumbs = new Map(), model = MODELS[0], handlerTimes = [], pending = []
  let top = 0, current = 0, maxMounted = 0, drawn = 0, canceled = 0, mounted = new Map()
  const thumbKey = (row) => {
    const { image_asset_id: img, target_mask_asset_id: ref, target_center_vox } = row.conditions.original, hash = (id) => assets[id].meta.sha256
    return makeThumbnailKey({ assetHashA: hash(img), maskHashA: hash(row.models[model].conditions.original.pred_mask_asset_id), refHash: hash(ref), targetCenterVox: target_center_vox, plane: 'axial', wlMin: 0, wlMax: 255, cropMm: 40 })
  }
  async function fillSlot(row, generation) {
    const c = row.conditions.original, ids = [c.image_asset_id, c.target_mask_asset_id, row.models[model].conditions.original.pred_mask_asset_id]
    const key = thumbKey(row)
    if (!thumbs.has(key)) {
      const vols = await Promise.all(ids.map((id) => cache.load(id, { generation, channel: 'scroll' })))
      if (!tagsMatch(vols, ids)) stale++
      thumbs.set(key, { pair: row.pair_id, ...renderCropThumbnailRGBA({ imgVol: vols[0].img, refMask: vols[1].img, predMask: vols[2].img, dims: DIMS, targetCenterVox: c.target_center_vox, refLabelId: c.target_label_id, wlMin: 0, wlMax: 255, outSize: 64 }) })
      if (thumbs.size > 256) thumbs.delete(thumbs.keys().next().value)
    } else { // refresh the LRU position, so rows of the same window cannot evict this thumbnail
      const v = thumbs.get(key)
      thumbs.delete(key); thumbs.set(key, v)
    }
    // No check here that the request is still current: the cache alone has to keep late results away.
    delivered++; drawn++
    if (generation !== current || !mounted.has(row.pair_id) || thumbs.get(key).pair !== row.pair_id) stale++
    mounted.set(row.pair_id, key)
  }
  const maxTop = ROWS * ROW_PX - VIEW_PX
  for (let e = 0; e < 500; e++) {
    const t0 = performance.now()
    top = e % 50 === 49 ? random() * maxTop : Math.min(maxTop, Math.max(0, top + (random() - 0.3) * 4 * VIEW_PX)) // flicks, plus scrollbar jumps
    const first = Math.max(0, Math.floor(top / ROW_PX) - OVERSCAN), last = Math.min(ROWS, Math.ceil((top + VIEW_PX) / ROW_PX) + OVERSCAN)
    const visible = rows.slice(first, last)
    current = cache.nextGeneration('scroll')
    mounted = new Map(visible.map((r) => [r.pair_id, null]))
    maxMounted = Math.max(maxMounted, mounted.size)
    const batch = visible.map((r) => fillSlot(r, current).catch((err) => { if (!isCanceledLoad(err)) throw err; canceled++ }))
    handlerTimes.push(performance.now() - t0)
    pending.push(...batch)
    if (e % 25 === 24) await Promise.all(batch) // the reader pauses and the window fills
    else await nextTask()
    sampleMemory()
    assert.ok(cache.stats().bytes <= CACHE_BYTES)
  }
  await Promise.all(pending)
  assert.ok(maxMounted < 25, `${maxMounted} rows mounted for a ${ROWS}-row table`)
  assert.ok([...mounted.values()].every((key) => thumbs.has(key)), 'the final window is complete')
  assert.ok(canceled > 0 && drawn > 0)
  assert.equal(stale, 0)
  evictions += cache.stats().evictions
  report.scroll = { events: 500, max_rows_mounted: maxMounted, thumbnails_delivered: drawn, superseded_requests: canceled, handler_p95_ms: ms(quantile(handlerTimes, 0.95)) }

  // Replaced mask file: the new hash misses, the unrelated row still hits.
  const [a, b] = [rows[0], rows[1]], [keyA, keyB] = [a, b].map(thumbKey), kept = new Map([[keyA, 'a'], [keyB, 'b']])
  assets[a.models[model].conditions.original.pred_mask_asset_id].meta.sha256 = 'f'.repeat(64)
  assert.equal(kept.has(thumbKey(a)), false)
  assert.equal(kept.get(thumbKey(b)), 'b')
})

/** Switches model while volumes are loading and counts pane updates that no longer belong to the active model. */
async function switchMidLoad({ guarded }) {
  const random = prng(2), cache = createVolumeCache({ maxBytes: CACHE_BYTES, loader: makeLoader(cohort.bytesById, () => random() * 8) })
  const out = { shown: 0, stale: 0, canceled: 0 }, pending = []
  let active = null
  for (let k = 0; k < 150; k++) {
    const row = rows[(Math.floor(k / 3) * 11) % ROWS], model = MODELS[k % MODELS.length], ids = assetIds(row, model)
    active = ids
    const generation = guarded ? cache.nextGeneration() : undefined
    pending.push(Promise.all(ids.map((id) => cache.load(id, { generation }))).then((vols) => {
      out.shown++
      if (!tagsMatch(vols, active)) out.stale++ // compared with what the pane should show now
    }, (err) => { if (!isCanceledLoad(err)) throw err; out.canceled++ }))
    await sleep(random() * 10)
    assert.ok(cache.stats().bytes <= CACHE_BYTES)
    sampleMemory()
  }
  await Promise.all(pending)
  return { ...out, evictions: cache.stats().evictions }
}

test('switching models mid-load never shows the previous model', async () => {
  const unguarded = await switchMidLoad({ guarded: false })
  assert.ok(unguarded.stale > 0, 'control: without generation tokens the same schedule does show stale volumes')
  const guarded = await switchMidLoad({ guarded: true })
  assert.equal(guarded.stale, 0)
  assert.ok(guarded.canceled > 0 && guarded.shown > 0)
  stale += guarded.stale; delivered += guarded.shown; evictions += guarded.evictions
  report.mid_load_switch = { switches: 150, shown: guarded.shown, canceled: guarded.canceled, stale_without_tokens_control: unguarded.stale }
})

test('a full-size brain grid opens from compressed bytes, and the summary is printed', async () => {
  report.peak_memory = { heap_used_mb: MB(peak.heap), rss_mb: MB(peak.rss), array_buffers_mb: MB(peak.buffers) }
  const dims = [182, 218, 182], bytes = new Map(), full = []
  for (let s = 0; s < 3; s++) {
    const row = structuredClone(rows[s + 1]), model = MODELS[0]
    for (const c of CONDS) {
      row.conditions[c].target_center_vox = centerOf(0, dims)
      row.models[model].conditions[c].matched_comp_id = 1
    }
    const [imgA, imgB, ref, predA, predB] = assetIds(row, model), image = new Float32Array(dims[0] * dims[1] * dims[2])
    for (let i = 0; i < image.length; i++) image[i] = (i * 31 + s) % 211
    bytes.set(imgA, encode(imgA, image, dims)); bytes.set(imgB, encode(imgB, image, dims))
    for (const [id, shift] of [[ref, [0, 0]], [predA, SHIFTS[0]], [predB, SHIFTS[1]]]) bytes.set(id, encode(id, paintCubes(dims, () => true, shift), dims))
    full.push({ row, model })
  }
  const maxBytes = 128 * 1024 * 1024, cache = createVolumeCache({ maxBytes, loader: makeLoader(bytes) }), times = [], computeTimes = []
  for (let k = 0; k < 9; k++) {
    const { row, model } = full[k % 3], ids = assetIds(row, model), t0 = performance.now(), generation = cache.nextGeneration()
    const vols = await Promise.all(ids.map((id) => cache.load(id, { generation }))), t1 = performance.now()
    const { overlap } = openLesion(row, model, vols, dims)
    times.push(performance.now() - t0); computeTimes.push(performance.now() - t1)
    delivered += vols.length
    if (!tagsMatch(vols, ids)) stale++
    assert.equal(overlap.dice3d, PAIR_DICE)
    assert.ok(cache.stats().bytes <= maxBytes)
    sampleMemory()
  }
  evictions += cache.stats().evictions
  report.full_brain_grid = { grid: dims, transitions: times.length, median_ms: ms(quantile(times, 0.5)), max_ms: ms(Math.max(...times)), median_compute_only_ms: ms(quantile(computeTimes, 0.5)), peak_rss_mb: MB(peak.rss), peak_array_buffers_mb: MB(peak.buffers) }
  Object.assign(report, { cache_evictions: evictions, images_delivered: delivered, stale_images: stale })
  console.log(`RESEARCH_BENCH ${JSON.stringify(report)}`)

  assert.equal(stale, 0)
  // Generous ceilings: they catch an accidental full-volume load or quadratic step, not machine noise.
  assert.ok(report.initial_index_load_ms < 5000)
  assert.ok(report.transitions.p95_ms < 1000)
})
