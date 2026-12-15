// Independent oracle for Research Mode. Section 1 recomputes every answer from raw .nii.gz bytes and imports
// nothing from src/. Production modules are loaded in section 2 and used only on the checked side of an assertion.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'
import { createHash } from 'node:crypto'
import { gunzipSync, gzipSync } from 'node:zlib'
import { fileURLToPath } from 'node:url'

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const RESULTS = path.join(REPO, 'fixtures/research_synthetic/Results')
const STAGE1 = '01_Stage1_CoLocated', STAGE2 = '02_Stage2_Location'

// ================================================================ 1. oracle (no src/ imports)

const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex')

/** NIfTI-1 single-file reader following the header definition; sform first, then qform. */
function readNifti(gz) {
  const buf = gz[0] === 0x1f && gz[1] === 0x8b ? gunzipSync(gz) : gz
  const v = new DataView(buf.buffer, buf.byteOffset, buf.byteLength)
  const le = v.getInt32(0, true) === 348
  if (!le && v.getInt32(0, false) !== 348) throw new Error('not a NIfTI-1 file')
  if (buf.toString('latin1', 344, 347) !== 'n+1') throw new Error('not a single-file NIfTI-1')
  const i16 = (o) => v.getInt16(o, le), f32 = (o) => v.getFloat32(o, le)
  const dims = [42, 44, 46].map(i16), pixdim = [0, 1, 2, 3].map((k) => f32(76 + 4 * k))
  for (let k = 4; k <= i16(40); k++) if (i16(40 + 2 * k) > 1) throw new Error('expected a 3D volume')
  const readers = {
    2: [1, (o) => v.getUint8(o)], 4: [2, i16], 8: [4, (o) => v.getInt32(o, le)], 16: [4, f32],
    64: [8, (o) => v.getFloat64(o, le)], 256: [1, (o) => v.getInt8(o)], 512: [2, (o) => v.getUint16(o, le)]
  }
  const type = readers[i16(70)]
  if (!type) throw new Error(`unsupported datatype ${i16(70)}`)
  const n = dims[0] * dims[1] * dims[2], start = f32(108)
  if (buf.length < start + n * type[0]) throw new Error('truncated voxel data')
  const slope = f32(112) || 1, inter = f32(112) ? f32(116) : 0
  const data = Float64Array.from({ length: n }, (_, i) => type[1](start + i * type[0]) * slope + inter)

  let affine
  if (i16(254) > 0) affine = [280, 296, 312].map((o) => [0, 4, 8, 12].map((d) => f32(o + d)))
  else if (i16(252) > 0) {
    const [b, c, d] = [256, 260, 264].map(f32), a = Math.sqrt(Math.max(0, 1 - b * b - c * c - d * d))
    const [dx, dy, dz] = [pixdim[1], pixdim[2], pixdim[3] * (pixdim[0] < 0 ? -1 : 1)]
    affine = [
      [(a * a + b * b - c * c - d * d) * dx, 2 * (b * c - a * d) * dy, 2 * (b * d + a * c) * dz, f32(268)],
      [2 * (b * c + a * d) * dx, (a * a + c * c - b * b - d * d) * dy, 2 * (c * d - a * b) * dz, f32(272)],
      [2 * (b * d - a * c) * dx, 2 * (c * d + a * b) * dy, (a * a + d * d - b * b - c * c) * dz, f32(276)]]
  } else affine = [0, 1, 2].map((r) => [0, 1, 2, 3].map((c) => (r === c ? pixdim[r + 1] : 0)))
  affine.push([0, 0, 0, 1])
  return { dims, pixDims: pixdim.slice(1), affine, unitCode: v.getUint8(123) & 7, data }
}

const xyz = (i, [nx, ny]) => [i % nx, Math.floor(i / nx) % ny, Math.floor(i / (nx * ny))]
const toMm = (A, p) => [0, 1, 2].map((r) => A[r][0] * p[0] + A[r][1] * p[1] + A[r][2] * p[2] + A[r][3])
const voxels = (data, keep = (x) => x !== 0) => {
  const out = new Set()
  data.forEach((x, i) => { if (keep(x)) out.add(i) })
  return out
}
const common = (a, b) => { let n = 0; for (const i of a) if (b.has(i)) n++; return n }
const dice = (a, b) => (a.size + b.size ? (2 * common(a, b)) / (a.size + b.size) : null)

/** 26-connected components of a voxel set, by depth-first flood fill. */
function components26(set, dims) {
  const [nx, ny, nz] = dims, left = new Set(set), comps = []
  while (left.size) {
    const seed = left.values().next().value, comp = new Set([seed]), stack = [seed]
    left.delete(seed)
    while (stack.length) {
      const [x, y, z] = xyz(stack.pop(), dims)
      for (let k = 0; k < 27; k++) {
        const a = x + (k % 3) - 1, b = y + (Math.floor(k / 3) % 3) - 1, c = z + Math.floor(k / 9) - 1
        if (a < 0 || b < 0 || c < 0 || a >= nx || b >= ny || c >= nz) continue
        const j = a + nx * (b + ny * c)
        if (left.delete(j)) { comp.add(j); stack.push(j) }
      }
    }
    comps.push(comp)
  }
  return comps
}

/** Predicted region per lesion. A component touching several lesions is split by nearest lesion voxel in mm. */
function assignRegions(pred, targets, dims, affine) {
  const regions = new Map([...targets.keys()].map((k) => [k, new Set()])), merged = new Set()
  const mm = new Map([...targets].map(([k, set]) => [k, [...set].map((i) => toMm(affine, xyz(i, dims)))]))
  for (const comp of components26(pred, dims)) {
    const touched = [...targets.keys()].filter((k) => common(comp, targets.get(k)) > 0)
    if (touched.length > 1) touched.forEach((k) => merged.add(k))
    for (const i of touched.length ? comp : []) {
      let best = touched[0]
      if (touched.length > 1) {
        const p = toMm(affine, xyz(i, dims)), gap = (k) => Math.min(...mm.get(k).map((q) => Math.hypot(p[0] - q[0], p[1] - q[1], p[2] - q[2])))
        let min = Infinity
        for (const k of touched) { const g = gap(k); if (g < min - 1e-9) { min = g; best = k } } // tie: first lesion
      }
      regions.get(best).add(i)
    }
  }
  return { regions, merged }
}

const outcome = (a, b) => (a == null || b == null ? 'unknown' : ['both_miss', 'recon_only', 'orig_only', 'both_hit'][2 * a + 1 * b])
const needVox = (n, pct) => Math.max(1, Math.floor((n * pct + 99) / 100)) // integer ceil: 280 * 0.1 is not 28 in floats

const fileCache = new Map()
function loadVolume(file) {
  if (!fileCache.has(file)) {
    const bytes = fs.readFileSync(file)
    fileCache.set(file, { bytes, sha: sha256(bytes), ...readNifti(bytes) })
  }
  return fileCache.get(file)
}
function loadStage(dir) {
  const root = path.join(RESULTS, dir), json = (f) => JSON.parse(fs.readFileSync(path.join(root, f), 'utf8'))
  const manifest = json('review.json')
  return { root, manifest, rows: json(manifest.rows_file), vol: (id) => loadVolume(path.join(root, manifest.assets[id].path)) }
}

/** Everything the raw masks say about one row and model. A condition without a mask stays null, never a miss. */
function oracleRecord(stage, row, modelId) {
  const per = stage.manifest.conditions.map(({ id }) => {
    const cond = row.conditions[id], ref = stage.vol(cond.target_mask_asset_id)
    const targets = new Map([...new Set(ref.data)].filter(Boolean).sort((a, b) => a - b).map((l) => [l, voxels(ref.data, (x) => x === l)]))
    const target = targets.get(cond.target_label_id), maskId = row.models[modelId].conditions[id].pred_mask_asset_id
    if (maskId == null) return { id, ref, target, region: null, hit: null, overlap: null }
    const mask = stage.vol(maskId)
    const { regions, merged } = assignRegions(voxels(mask.data), targets, mask.dims, mask.affine)
    const region = regions.get(cond.target_label_id), overlap = common(region, target)
    return {
      id, ref, mask, target, region, overlap, hit: overlap >= 1, refDice: dice(region, target),
      merged: merged.has(cond.target_label_id), outside: region.size > overlap
    }
  })
  const [a, b] = per, siteMode = stage.manifest.comparison_mode === 'site_comparison'
  const result = outcome(a.hit, b.hit)
  const cov = (pct) => outcome(...per.map((c) => (c.hit == null ? null : c.overlap >= needVox(c.target.size, pct))))
  const overlap3d = siteMode ? { status: 'disabled', reason: 'different_physical_sites' }
    : result === 'unknown' ? { status: 'unavailable', reason: 'missing_mask' }
      : result !== 'both_hit' ? { status: 'ineligible', reason: result }
        : { status: 'computed', reason: null, value: dice(a.region, b.region), inter: common(a.region, b.region), a: a.region.size, b: b.region.size, outside: a.outside || b.outside }
  return { per, outcome: result, cov10: cov(10), cov25: cov(25), overlap3d }
}

const near = (got, want, msg, tol = 5.01e-7) => assert.ok(typeof got === 'number' && Math.abs(got - want) <= tol, `${msg}: stored ${got}, oracle ${want}`)

/** Fields of a stored record that the raw masks contradict. */
function contradictions(stage, row, modelId) {
  const o = oracleRecord(stage, row, modelId), rec = row.models[modelId], bad = []
  const check = (field, stored, truth) => {
    const same = typeof truth === 'number' && typeof stored === 'number' ? Math.abs(stored - truth) <= 5.01e-7 : stored === truth
    if (!same) bad.push(field)
  }
  for (const c of o.per.filter((p) => p.region)) {
    const s = rec.conditions[c.id], voxMm3 = c.mask.pixDims.reduce((p, d) => p * d, 1)
    check(`${c.id}.reported_hit`, s.reported_hit, c.hit)
    check(`${c.id}.overlap_vox`, s.overlap_vox, c.overlap)
    check(`${c.id}.ref_dice`, s.ref_dice, c.refDice)
    check(`${c.id}.pred_vol_mm3`, s.pred_vol_mm3, c.hit ? c.region.size * voxMm3 : null)
  }
  const complete = o.outcome !== 'unknown'
  if (complete) {
    check('detection_outcome', rec.detection_outcome, o.outcome)
    check('single_voxel_hit', rec.single_voxel_hit, o.per.some((c) => c.overlap === 1))
    check('cov10_outcome', rec.sensitivity.cov10_outcome, o.cov10)
    check('cov25_outcome', rec.sensitivity.cov25_outcome, o.cov25)
  }
  check('req_vox_10pct', rec.sensitivity.req_vox_10pct, needVox(o.per[0].target.size, 10))
  check('req_vox_25pct', rec.sensitivity.req_vox_25pct, needVox(o.per[0].target.size, 25))
  const d = rec.overlap_3d_dice
  check('dice.status', d.status, o.overlap3d.status)
  check('dice.reason', d.reason, o.overlap3d.reason)
  for (const [k, t] of [['value', 'value'], ['intersection_vox', 'inter'], ['vol_a_vox', 'a'], ['vol_b_vox', 'b'], ['extends_outside_target', 'outside']]) {
    check(`dice.${k}`, d[k], o.overlap3d[t] ?? null)
  }
  return bad
}

const s1 = loadStage(STAGE1), s2 = loadStage(STAGE2)
const modelIds = (s) => s.manifest.models.map((m) => m.id)
const rowOf = (s, lesion) => s.rows.find((r) => r.lesion_id === lesion)
const eachRecord = (s, fn) => s.rows.forEach((row) => modelIds(s).forEach((m) => fn(row, m, `${row.pair_id} / ${m}`)))
const clone = (x) => structuredClone(x)
const edgeSpec = JSON.parse(fs.readFileSync(path.join(s1.root, 'edge_assets/edge_cases.json'), 'utf8'))
const edgeCase = (id) => {
  const c = edgeSpec.cases.find((x) => x.id === id)
  return { ...c, vol: loadVolume(path.join(s1.root, c.asset.path)) }
}

// ================================================================ 2. production code under test

const schema = await import('../src/research/schema.js')
const imaging = await import('../src/research/imaging.js')
const local = await import('../src/local_loader.js')

const asHdr = (vol) => ({ dims: [3, ...vol.dims, 1, 1, 1, 1], pixDims: [1, ...vol.pixDims], affine: vol.affine, xyzt_units: vol.unitCode })
const asMask = (set, dims) => { const m = new Uint8Array(dims[0] * dims[1] * dims[2]); for (const i of set) m[i] = 1; return m }
const codes = (list) => list.map((x) => x.code)
function productionOverlap(stage, row, modelId) {
  const conds = stage.manifest.conditions.map((c) => c.id), rec = row.models[modelId].conditions
  const ref = stage.vol(row.conditions[conds[0]].target_mask_asset_id)
  const [a, b] = conds.map((c) => (rec[c].pred_mask_asset_id ? stage.vol(rec[c].pred_mask_asset_id).data : null))
  return imaging.computePredictionOverlap3D({
    refMask: ref.data, predAMask: a, predBMask: b, dims: ref.dims, comparisonMode: stage.manifest.comparison_mode,
    refLabelId: row.conditions[conds[0]].target_label_id, predALabelId: rec[conds[0]].matched_comp_id, predBLabelId: rec[conds[1]].matched_comp_id
  })
}

// ================================================================ 3. tests

test('oracle self-check on hand-computed cases', () => {
  // 1-D line along x with 1 x 1 x 1 mm, then a grid whose y step is 5 mm.
  const eye = (dy) => [[1, 0, 0, 0], [0, dy, 0, 0], [0, 0, 1, 0], [0, 0, 0, 1]]
  const line = assignRegions(new Set([0, 1, 2, 3, 4, 5, 6]), new Map([[1, new Set([0])], [2, new Set([6])]]), [7, 1, 1], eye(1))
  assert.deepEqual([...line.regions.get(1)], [0, 1, 2, 3], 'voxel 3 is a tie and goes to the first lesion')
  assert.deepEqual([...line.regions.get(2)], [4, 5, 6])
  // Lesion 1 at (0,0), lesion 2 at (3,1). Voxel (0,1): 1 voxel from lesion 1, 3 from lesion 2, but 5 mm against 3 mm.
  const flat = { dims: [4, 2, 1], targets: new Map([[1, new Set([0])], [2, new Set([7])]]), pred: new Set([0, 4, 5, 6, 7]) }
  assert.ok(assignRegions(flat.pred, flat.targets, flat.dims, eye(1)).regions.get(1).has(4))
  assert.ok(assignRegions(flat.pred, flat.targets, flat.dims, eye(5)).regions.get(2).has(4), 'distance is physical, not voxels')
  assert.equal(components26(new Set([0, 7]), [2, 2, 2]).length, 1, 'a corner contact is connected')
  assert.equal(components26(new Set([0, 2]), [3, 1, 1]).length, 2)
  assert.deepEqual([needVox(280, 10), needVox(245, 10), needVox(75, 25), needVox(3, 10)], [28, 25, 19, 1])
  assert.equal(outcome(true, null), 'unknown')
})

test('every fixture volume matches its manifest hash, dimensions, spacing, affine and units', async () => {
  for (const stage of [s1, s2]) {
    const listed = Object.values(stage.manifest.assets).map((a) => path.basename(a.path)).sort()
    assert.deepEqual(fs.readdirSync(path.join(stage.root, 'assets')).sort(), listed, 'no unlisted or absent file')
    for (const [id, meta] of Object.entries(stage.manifest.assets)) {
      const vol = stage.vol(id)
      assert.equal(vol.sha, meta.sha256, id)
      assert.deepEqual(vol.dims, meta.dims, id)
      assert.deepEqual(vol.pixDims, meta.pixDims, id)
      assert.deepEqual(vol.affine, meta.affine, id)
      assert.equal(vol.unitCode, 2, `${id} is in mm`)
      const checked = await schema.verifyAssetBytes(vol.bytes, meta)
      assert.equal(checked.sha256, vol.sha, id)
      assert.equal(checked.ok, true, id)
    }
  }
})

test('target geometry and size bins agree with the raw target masks', () => {
  for (const stage of [s1, s2]) {
    for (const row of stage.rows) {
      for (const [id, cond] of Object.entries(row.conditions)) {
        const vol = stage.vol(cond.target_mask_asset_id), target = voxels(vol.data, (x) => x === cond.target_label_id)
        const pts = [...target].map((i) => xyz(i, vol.dims)), axis = (k) => pts.map((p) => p[k])
        const at = `${row.pair_id} / ${id}`
        assert.equal(row.gt_vol_mm3, target.size * vol.pixDims.reduce((p, d) => p * d, 1), at)
        assert.deepEqual(cond.target_bbox_vox, [Math.min, Math.max].map((f) => [0, 1, 2].map((k) => f(...axis(k)))), at)
        for (const k of [0, 1, 2]) {
          const mean = axis(k).reduce((s, v) => s + v, 0) / pts.length
          assert.ok(Math.abs(cond.target_center_vox[k] - mean) <= 0.5, at)
        }
        assert.deepEqual(cond.target_center_mm, toMm(vol.affine, cond.target_center_vox), at)
        const bin = stage.manifest.size_bins.find((b) => row.gt_vol_mm3 >= b.min_mm3 && (b.max_mm3 === null || row.gt_vol_mm3 < b.max_mm3))
        assert.equal(row.size_bin, bin.id, at)
      }
    }
  }
})

test('stored decisions, sensitivity and 3D Dice equal the oracle for every row and model', () => {
  let compared = 0, tableOnly = 0
  for (const stage of [s1, s2]) {
    eachRecord(stage, (row, model, at) => {
      assert.deepEqual(contradictions(stage, row, model), [], at)
      for (const c of oracleRecord(stage, row, model).per) {
        if (!c.region) { tableOnly++; continue }
        compared++
        const stored = row.models[model].conditions[c.id]
        assert.equal(stored.confidence_available, false, at)
        assert.equal(stored.max_prob ?? stored.mean_prob, null, at)
        if (c.hit) assert.deepEqual(voxels(c.mask.data, (x) => x === stored.matched_comp_id), c.region, `${at}: matched component`)
        else assert.equal(stored.matched_comp_id, null, at)
      }
    })
  }
  assert.equal(tableOnly, 1, 'only the deliberately missing syn_07 mask cannot be checked from voxels')
  assert.equal(compared, 2 * 2 * (s1.rows.length + s2.rows.length) - 1)
})

test('production overlap, outcome and stored-vs-recomputed comparison equal the oracle', () => {
  for (const stage of [s1, s2]) {
    eachRecord(stage, (row, model, at) => {
      const o = oracleRecord(stage, row, model), got = productionOverlap(stage, row, model)
      assert.equal(got.status, o.overlap3d.status, at)
      assert.equal(got.reason, o.overlap3d.reason, at)
      if (stage === s1 && o.outcome !== 'unknown') {
        assert.equal(got.outcome, o.outcome, at)
        assert.deepEqual([got.origOverlapVox, got.reconOverlapVox], o.per.map((c) => c.overlap), at)
      }
      assert.equal(schema.classifyDetectionOutcome(...o.per.map((c) => c.hit)), o.outcome, at)
      if (o.overlap3d.status === 'computed') {
        near(got.dice3d, o.overlap3d.value, at, 1e-12)
        assert.deepEqual([got.intersectionVox, got.volAVox, got.volBVox, got.extendsOutsideTarget],
          [o.overlap3d.inter, o.overlap3d.a, o.overlap3d.b, o.overlap3d.outside], at)
        assert.equal(imaging.compareStoredVsRecomputed(row.models[model].overlap_3d_dice, got).status, 'agree', at)
      } else assert.equal(got.dice3d, null, at)
    })
  }
})

test('production per-model, per-size counts equal counts taken from the raw masks', () => {
  for (const stage of [s1, s2]) {
    const summary = schema.computeModelSizeSummary(stage.manifest, stage.rows)
    for (const model of modelIds(stage)) {
      for (const { id: bin } of stage.manifest.size_bins) {
        const want = { N: 0, both_hit: 0, orig_only: 0, recon_only: 0, both_miss: 0, unknown: 0 }, values = []
        for (const row of stage.rows.filter((r) => r.size_bin === bin)) {
          const o = oracleRecord(stage, row, model)
          // Where a mask is missing the only evidence is the table's own hit flag.
          const hits = o.per.map((c) => c.hit ?? row.models[model].conditions[c.id].reported_hit)
          want.N++
          want[outcome(...hits)]++
          if (o.overlap3d.status === 'computed') values.push(o.overlap3d.value)
        }
        const cell = summary[model][bin], at = `${stage.manifest.experiment_id} / ${model} / ${bin}`
        for (const [k, n] of Object.entries(want)) assert.equal(cell[k], n, `${at} / ${k}`)
        assert.equal(cell.dice_recovered, values.length, at)
        assert.equal(cell.dice_eligible, stage === s2 ? 0 : want.both_hit, at)
        values.sort((x, y) => x - y)
        const mid = values.length / 2
        if (values.length) near(cell.dice_median, (values[Math.ceil(mid) - 1] + values[Math.floor(mid)]) / 2, at)
        else assert.equal(cell.dice_median, null, at)
      }
    }
  }
})

// ---------------------------------------------------------------- detection and confidence

test('3-voxel target and 3-voxel prediction sharing one voxel: hit, Dice 0.333, no confidence, no threshold miss', () => {
  const row = rowOf(s1, 'syn_01'), [c] = oracleRecord(s1, row, 'model_alpha').per
  assert.deepEqual([c.target.size, c.region.size, c.overlap, c.hit], [3, 3, 1, true])
  near(c.refDice, 1 / 3, 'oracle', 1e-12)

  // Research Mode: a hit at the default rule, unchanged by a degenerate threshold, and still drawn.
  const research = productionOverlap(s1, row, 'model_alpha')
  assert.deepEqual([research.origHit, research.reconHit, research.outcome], [true, true, 'both_hit'])
  const refMask = asMask(c.target, c.ref.dims), predMask = asMask(c.region, c.ref.dims)
  const panes = imaging.composeResearchLabels({ dims: c.ref.dims, refMask, predAMask: predMask, predBMask: predMask, paneState: imaging.createPaneState() })
  for (const i of c.region) assert.equal(panes.paneA[i], imaging.RESEARCH_LABEL_CODES.PRED_A)
  assert.equal(row.models.model_alpha.single_voxel_hit, true)

  // Local import: binary voxels carry probability 100, so every threshold of the slider keeps them.
  const { manifest, arrs } = local.buildLocalDataset({ hdr: asHdr(c.ref), expertImg: refMask, aiImg: predMask })
  const { ai } = manifest.lesions[0]
  assert.deepEqual([ai.detected, ai.ref_dice, ai.confidence, ai.confidence_available], [true, 0.333, null, false])
  for (const thr of [0, 50, 100]) for (const i of c.region) assert.ok(arrs.prob[i] >= thr && arrs.pid[i] === 1)
  assert.equal(manifest.ai_false_positives.length, 0)
})

// A binary mask has no confidence: null < 0.5 is true, so comparing it with the slider would class the hit as missed.
test('local-mode lesion table keeps a binary hit at the default threshold', () => {
  const src = fs.readFileSync(path.join(REPO, 'src/main.js'), 'utf8')
  const thr = Number(/\bthr: ([\d.]+)/.exec(src)[1])
  const fn = src.slice(src.indexOf('function aiCallBinary'), src.indexOf('const ANOMALY'))
  const [c] = oracleRecord(s1, rowOf(s1, 'syn_01'), 'model_alpha').per
  const { lesions } = local.buildLocalDataset({ hdr: asHdr(c.ref), expertImg: asMask(c.target, c.ref.dims), aiImg: asMask(c.region, c.ref.dims) }).manifest
  const call = vm.runInNewContext(`${fn}; aiCall`, { state: { thr }, t: (k) => k, typeName: (k) => k, TYPE: { 1: { key: 'new' } } })
  assert.equal(call({ ...lesions[0], kind: 'gt' }).status, 'match')
})

test('demo lesions keep their own numeric probabilities', () => {
  const demo = JSON.parse(fs.readFileSync(path.join(REPO, 'data/lesions.json'), 'utf8'))
  assert.equal(demo.SYNTHETIC_DEMO, true)
  for (const l of demo.lesions) assert.ok(typeof l.ai.confidence === 'number' && l.ai.confidence > 0 && l.ai.confidence <= 1, l.id)
})

// ---------------------------------------------------------------- independent overlap

test('paired-overlap regimes: identical, disjoint, one-sided, double miss, missing mask', () => {
  const at = (lesion) => {
    const row = rowOf(s1, lesion)
    return { o: oracleRecord(s1, row, 'model_alpha').overlap3d, p: productionOverlap(s1, row, 'model_alpha'), row }
  }
  for (const [lesion, value] of [['syn_02', 1], ['syn_03', 0]]) {
    const { o, p } = at(lesion)
    assert.deepEqual([o.status, o.value, p.status, p.dice3d], ['computed', value, 'computed', value], lesion)
    assert.ok(p.origHit && p.reconHit, `${lesion}: both predictions touch the target`)
  }
  for (const [lesion, reason] of [['syn_04', 'orig_only'], ['syn_05', 'recon_only'], ['syn_06', 'both_miss']]) {
    const { o, p } = at(lesion)
    assert.deepEqual([o.status, o.reason, p.status, p.reason, p.dice3d], ['ineligible', reason, 'ineligible', reason, null], lesion)
  }
  const { o, p, row } = at('syn_07')
  assert.deepEqual([o.status, p.status, p.dice3d, p.missingMasks], ['unavailable', 'unavailable', null, ['predBMask']])
  const gone = row.models.model_alpha.conditions.reconstructed
  assert.deepEqual([gone.availability, gone.provenance, gone.pred_mask_asset_id, gone.reported_hit], ['missing', 'none', null, true])
})

test('masks extending outside the target are scored in full, not clipped to the target', () => {
  const row = rowOf(s1, 'syn_08'), o = oracleRecord(s1, row, 'model_alpha'), [a, b] = o.per
  const clip = (c) => new Set([...c.region].filter((i) => c.target.has(i)))
  assert.equal(dice(clip(a), clip(b)), 1, 'clipping would hide the disagreement')
  near(o.overlap3d.value, 200 / 360, 'full Dice', 1e-12)
  const p = productionOverlap(s1, row, 'model_alpha')
  near(p.dice3d, 200 / 360, 'production', 1e-12)
  assert.equal(p.extendsOutsideTarget, true)
})

test('one prediction merging syn_09 and syn_10 is split by physical distance', () => {
  const recs = ['syn_09', 'syn_10'].map((l) => oracleRecord(s1, rowOf(s1, l), 'model_alpha'))
  const [a, b] = recs.map((r) => r.per[0])
  assert.equal(components26(voxels(a.mask.data), a.mask.dims).length, 1, 'one raw component')
  assert.ok(a.merged && b.merged && !recs[0].per[1].merged)
  assert.equal(common(a.region, b.region), 0)
  assert.deepEqual([a.region.size, b.region.size], [12, 12])
  for (const [k, lesion] of ['syn_09', 'syn_10'].entries()) {
    const row = rowOf(s1, lesion), want = recs[k].overlap3d.value, [orig, recon] = recs[k].per
    near(productionOverlap(s1, row, 'model_alpha').dice3d, want, lesion, 1e-12)
    const { dims } = orig.mask
    const whole = imaging.computePredictionOverlap3D({
      refMask: asMask(orig.target, dims), predAMask: asMask(voxels(orig.mask.data), dims), predBMask: asMask(recon.region, dims), dims
    })
    assert.ok(Math.abs(whole.dice3d - want) > 0.01, `${lesion}: the unsplit component would give a different Dice`)
  }
})

// ---------------------------------------------------------------- identity and geometry

test('edge masks: all-zero, shifted affine and changed hash are each detected', async () => {
  const reference = { dims: edgeSpec.reference_dims, affine: edgeSpec.reference_affine, spatial_units: 'mm' }
  const hdrRef = asHdr(s1.vol('syn_scan_08_target'))

  const zero = edgeCase('all_zero_mask')
  assert.equal(voxels(zero.vol.data).size, 0)
  assert.equal(zero.vol.sha, zero.asset.sha256)
  assert.deepEqual(codes((await schema.verifyAssetBytes(zero.vol.bytes, zero.asset)).issues), ['all_zero_mask'])

  const shifted = edgeCase('shifted_affine_mask'), origin = toMm(shifted.vol.affine, [0, 0, 0])
  assert.deepEqual(origin, [40, 0, 0])
  assert.deepEqual(shifted.vol.dims, reference.dims, 'the shape alone would not reveal it')
  assert.equal(imaging.checkAssetGridCompat(shifted.asset, reference).reason, 'affine_mismatch')
  assert.equal(imaging.checkAssetGridCompat(asHdr(shifted.vol), hdrRef).reason, 'affine_mismatch')
  assert.equal(local.validateSameGrid(asHdr(shifted.vol), hdrRef), false)

  const changed = edgeCase('changed_hash_mask')
  assert.equal(changed.vol.sha, changed.actual_sha256)
  assert.notEqual(changed.vol.sha, changed.asset.sha256)
  const verdict = await schema.verifyAssetBytes(changed.vol.bytes, changed.asset)
  assert.deepEqual([verdict.ok, verdict.hash_ok, codes(verdict.issues)], [false, false, ['hash_mismatch']])
})

test('205 components survive without truncation or id wrap-around', () => {
  const { vol } = edgeCase('many_205_components')
  assert.equal(components26(voxels(vol.data), vol.dims).length, 205)
  const got = local.extractConnectedComponents(vol.data, vol.dims, asHdr(vol))
  assert.deepEqual([got.component_count, got.components.length, got.truncated], [205, 205, false])
  assert.equal(new Set(got.lid.filter(Boolean)).size, 205)
  // Expert and AI components together exceed 255 ids: 205 missed lesions plus 205 AI-only candidates.
  const shifted = new Uint8Array(vol.data.length)
  for (const i of voxels(vol.data)) shifted[i + 1] = 1
  const ds = local.buildLocalDataset({ hdr: asHdr(vol), expertImg: vol.data, aiImg: shifted })
  assert.deepEqual([ds.manifest.lesions.length, ds.manifest.ai_false_positives.length], [205, 205])
  assert.equal(new Set(ds.arrs.pid.filter(Boolean)).size, 205)
  assert.equal(ds.arrs.pid.reduce((m, v) => Math.max(m, v), 0), 410)
})

test('the untouched fixture is valid and its only discrepancy is the syn_12 change label', () => {
  for (const stage of [s1, s2]) {
    const before = JSON.stringify([stage.manifest, stage.rows])
    const v = schema.validateExperiment(stage.manifest, stage.rows)
    assert.deepEqual(v.errors, [])
    assert.deepEqual(v.discrepancies.map((d) => [d.code, d.pair_id]), stage === s1 ? [['change_label_conflict', rowOf(s1, 'syn_12').pair_id]] : [])
    assert.equal(JSON.stringify([stage.manifest, stage.rows]), before, 'validation must not edit the source')
  }
  const row = rowOf(s1, 'syn_12')
  assert.deepEqual([row.change_label, row.recorded_vol_delta_mm3], ['enlarged', -25])
  const l02 = JSON.parse(fs.readFileSync(path.join(REPO, 'data/lesions.json'), 'utf8')).lesions.find((l) => l.id === 'L02')
  assert.ok(l02.type === 'shrunk' && l02.t1_volume_mm3 >= l02.t0_volume_mm3)
  assert.equal(schema.checkChangeLabelConsistency(l02).consistent, false)
})

test('duplicate pair id, wrong model and wrong run are rejected and point at the offending row', () => {
  const cases = {
    duplicate_pair_id: (rows) => { rows[3].pair_id = rows[2].pair_id },
    unknown_model: (rows) => { rows[3].models.model_gamma = rows[3].models.model_beta },
    wrong_model: (rows) => { rows[3].models.model_alpha.model_id = 'model_beta' },
    wrong_run: (rows) => { rows[3].frozen_run_id = 'another_run' },
    unknown_asset: (rows) => { rows[3].models.model_alpha.conditions.original.pred_mask_asset_id = 'nowhere' }
  }
  for (const [code, corrupt] of Object.entries(cases)) {
    const rows = clone(s1.rows)
    corrupt(rows)
    const v = schema.validateExperiment(s1.manifest, rows)
    assert.equal(v.ok, false, code)
    assert.deepEqual(v.errors.map((e) => [e.code, e.row_index]), [[code, 3]])
  }
})

// ---------------------------------------------------------------- stage 2

test('stage 2 compares two sites: separate targets, no voxelwise overlap, linking by target offset', () => {
  assert.equal(s2.manifest.viewing_layout.link_mode, 'relative_target_offset')
  assert.equal(s2.manifest.viewing_layout.enable_difference_pane, false)
  for (const row of s2.rows) {
    const { deep_wm: deep, periventricular: peri } = row.conditions
    assert.notDeepEqual(deep.target_center_vox, peri.target_center_vox)
    const { per } = oracleRecord(s2, row, 'model_alpha'), { dims } = per[0].ref
    assert.equal(common(per[0].target, per[1].target), 0, 'the two sites share no voxel')
    assert.equal(per[0].target.size, per[1].target.size, 'same lesion, different place')
    for (const model of modelIds(s2)) {
      const p = productionOverlap(s2, row, model)
      assert.deepEqual([p.status, p.reason, p.dice3d, p.intersectionVox], ['disabled', 'different_physical_sites', null, null])
    }
    const offsets = [[0, 0, 0], [2, -3, 1], [-1, 1, -2], [40, -40, 40]]
    for (const [from, to] of [[deep, peri], [peri, deep]]) {
      for (const off of offsets) {
        const sourceVox = from.target_center_vox.map((c, k) => c + off[k])
        const want = to.target_center_vox.map((c, k) => Math.min(dims[k] - 1, Math.max(0, c + off[k])))
        assert.deepEqual(imaging.linkCrosshairCoords({
          sourceVox, sourceTargetVox: from.target_center_vox, targetTargetVox: to.target_center_vox, linkMode: s2.manifest.viewing_layout.link_mode, dims
        }), want)
      }
    }
  }
})

// ---------------------------------------------------------------- deliberate corruption

test('a corrupted row is caught by the oracle and by production, and only that row is flagged', () => {
  const rows = clone(s1.rows), row = rows.find((r) => r.lesion_id === 'syn_08'), rec = row.models.model_alpha
  rec.overlap_3d_dice.value = 0.95
  rec.conditions.reconstructed.reported_hit = false
  const flagged = []
  for (const r of rows) for (const m of modelIds(s1)) if (contradictions(s1, r, m).length) flagged.push([r.lesion_id, m])
  assert.deepEqual(flagged, [['syn_08', 'model_alpha']])
  assert.deepEqual(contradictions(s1, row, 'model_alpha'), ['reconstructed.reported_hit', 'dice.value'])

  const cmp = imaging.compareStoredVsRecomputed(rec.overlap_3d_dice, productionOverlap(s1, row, 'model_alpha'))
  assert.deepEqual([cmp.status, cmp.stored], ['disagree', 0.95])
  near(cmp.recomputed, 200 / 360, 'both values stay visible', 1e-12)
  const own = schema.validateExperiment(s1.manifest, rows).discrepancies.filter((d) => d.code !== 'change_label_conflict')
  assert.deepEqual(own.map((d) => [d.code, d.pair_id, d.model_id]),
    [['outcome_mismatch', row.pair_id, 'model_alpha'], ['dice_without_paired_hit', row.pair_id, 'model_alpha']])
})

test('swapped assets are caught by hash, and a swapped pointer by its voxels', async () => {
  const [idA, idB] = ['syn_scan_02_model_alpha_original', 'syn_scan_08_model_alpha_original']
  for (const [bytesOf, metaOf] of [[idA, idB], [idB, idA]]) {
    const { bytes, sha } = s1.vol(bytesOf), meta = s1.manifest.assets[metaOf]
    assert.notEqual(sha, meta.sha256)
    assert.deepEqual(codes((await schema.verifyAssetBytes(bytes, meta)).issues), ['hash_mismatch'])
  }
  // Both files are intact here, so hashes pass; only recomputation reveals that the row points at another scan.
  const rows = clone(s1.rows), row = rows.find((r) => r.lesion_id === 'syn_08')
  row.models.model_alpha.conditions.original.pred_mask_asset_id = idA
  assert.ok(contradictions(s1, row, 'model_alpha').includes('original.pred_vol_mm3'))
  assert.equal(imaging.compareStoredVsRecomputed(row.models.model_alpha.overlap_3d_dice, productionOverlap(s1, row, 'model_alpha')).status, 'disagree')
  // One flipped voxel in an otherwise valid file.
  const vol = s1.vol(idB), raw = gunzipSync(vol.bytes)
  raw[raw.length - 1] ^= 1
  assert.equal((await schema.verifyAssetBytes(gzipSync(raw), s1.manifest.assets[idB])).hash_ok, false)
})

test('a stale thumbnail key never serves the new content', () => {
  const row = rowOf(s1, 'syn_08'), hash = (id) => s1.vol(id).sha
  const base = {
    assetHashA: hash('syn_scan_08_original'), assetHashB: hash('syn_scan_08_reconstructed'),
    maskHashA: hash('syn_scan_08_model_alpha_original'), maskHashB: hash('syn_scan_08_model_alpha_reconstructed'),
    refHash: hash('syn_scan_08_target'), targetCenterVox: row.conditions.original.target_center_vox, plane: 'axial',
    wlMin: 0, wlMax: 170, overlayFlags: { ref: true, pred: true }, cropMm: 40
  }
  const thumbs = new Map([[imaging.makeThumbnailKey(base), 'old']])
  assert.equal(thumbs.get(imaging.makeThumbnailKey(clone(base))), 'old', 'same inputs, same key')
  const other = edgeCase('changed_hash_mask').vol.sha
  const changes = {
    assetHashA: other, assetHashB: other, maskHashA: other, maskHashB: other, refHash: other,
    targetCenterVox: [15, 15, 11], plane: 'coronal', wlMin: 1, wlMax: 171, overlayFlags: { ref: true, pred: false }, cropMm: 41
  }
  for (const [field, value] of Object.entries(changes)) {
    const key = imaging.makeThumbnailKey({ ...base, [field]: value })
    assert.equal(thumbs.has(key), false, `${field} must invalidate the thumbnail`)
    thumbs.set(key, field)
  }
  assert.equal(thumbs.size, 1 + Object.keys(changes).length)
  const swapped = imaging.makeThumbnailKey({ ...base, maskHashA: base.maskHashB, maskHashB: base.maskHashA })
  assert.equal(thumbs.has(swapped), false, 'exchanging the two predictions is a different thumbnail')
})
