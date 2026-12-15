import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { createHash } from 'node:crypto'
import { gzipSync } from 'node:zlib'
import { buildLocalDataset, extractConnectedComponents } from '../src/local_loader.js'
import {
  RESEARCH_SCHEMA_VERSION, normalizeRelPath, isPathContained, discoverManifests, validateExperiment,
  classifyDetectionOutcome, computeModelSizeSummary, verifyAssetBytes, checkChangeLabelConsistency
} from '../src/research/schema.js'

const sha = (b) => createHash('sha256').update(b).digest('hex')
const codes = (issues) => issues.map((i) => i.code)
const hdrOf = (nx, ny, nz) => ({ dims: [3, nx, ny, nz], pixDims: [1, 1, 1, 1] })

// ---------------------------------------------------------------- fixtures (deliberately not the DoseMatte names)

const pred = (hit, extra = {}) => ({
  reported_hit: hit, overlap_vox: hit ? 5 : 0, pred_mask_asset_id: null, provenance: 'none', availability: 'missing', ...extra
})
const record = (a, b, extra = {}) => ({
  conditions: { before: pred(a), after: pred(b) }, detection_outcome: classifyDetectionOutcome(a, b), ...extra
})
function fixture() {
  const manifest = {
    schema: RESEARCH_SCHEMA_VERSION,
    experiment_id: 'exp-x', frozen_run_id: 'run-x',
    conditions: [{ id: 'after', role: 'comparison' }, { id: 'before', role: 'baseline' }],
    models: ['m1', 'm2', 'm3', 'm4'].map((id) => ({ id, label: id })),
    size_bins: [{ id: 'small' }, { id: 'big' }],
    metrics: { sensitivity_coverages: [0.1, 0.5], gate_verdicts: { m1: { small: 'PASS' } } },
    assets: { img: { path: 'files/img.bin', role: 'image', sha256: sha('img') } },
    rows_file: 'rows.json'
  }
  const row = (n, size_bin, models) => ({
    pair_id: `p${n}`, scan_id: `s${n}`, lesion_id: '1', seed: 0, size_bin,
    conditions: { before: { image_asset_id: 'img' }, after: { image_asset_id: 'img' } }, models
  })
  const rows = [
    row(1, 'small', {
      m1: record(true, true, {
        single_voxel_hit: true, overlap_3d_dice: { value: 0.4, status: 'ok' },
        majority_3seed_decision: { orig_hit: true, recon_hit: false },
        sensitivity: { cov10_outcome: 'both_hit', cov50_outcome: 'both_miss' }
      }),
      m2: record(false, true)
    }),
    row(2, 'small', { m1: record(true, true, { overlap_3d_dice: { value: 0, status: 'ok' } }), m2: record(false, false) }),
    row(3, 'small', { m1: record(true, true, { overlap_3d_dice: { value: null, status: 'missing_mask' } }), m2: record(null, true) }),
    row(4, 'big', { m1: record(true, false), m2: record(true, true) })
  ]
  return { manifest, rows }
}
function fileMapOf({ manifest, rows }, prefix = '') {
  return new Map([
    [`${prefix}review.json`, JSON.stringify(manifest)],
    [`${prefix}rows.json`, { text: async () => JSON.stringify(rows) }],
    [`${prefix}files/img.bin`, new TextEncoder().encode('img')]
  ])
}

// ---------------------------------------------------------------- local binary imports

test('a 1-voxel binary hit stays detected, has no invented confidence and clears every threshold', () => {
  const expertImg = new Uint8Array(10), aiImg = new Uint8Array(10)
  expertImg.fill(1, 0, 3); aiImg.fill(1, 2, 5); aiImg[8] = 1
  const { manifest, arrs } = buildLocalDataset({ hdr: hdrOf(10, 1, 1), expertImg, aiImg })
  assert.deepEqual(manifest.lesions[0].ai, {
    confidence: null, confidence_available: false, ref_dice: 0.333, pred_type: 'new', pred_type_code: 1, detected: true
  })
  assert.deepEqual([...arrs.prob], [0, 0, 100, 100, 100, 0, 0, 0, 100, 0])
  const fp = manifest.ai_false_positives[0].ai
  assert.equal(fp.confidence, null)
  assert.equal(fp.confidence_available, false)
  assert.equal(fp.detected, true)

  const missed = buildLocalDataset({ hdr: hdrOf(10, 1, 1), expertImg, aiImg: new Uint8Array(10) }).manifest.lesions[0].ai
  assert.deepEqual(missed, {
    confidence: null, confidence_available: false, ref_dice: 0, pred_type: null, pred_type_code: 0, detected: false
  })
})

test('components beyond 200 and ids beyond 255 survive without truncation or wrap-around', () => {
  const dots = (n, offset = 0) => Uint8Array.from({ length: 1200 }, (_, i) => (i >= offset && (i - offset) % 2 === 0 && (i - offset) / 2 < n ? 1 : 0))
  const hdr = hdrOf(1200, 1, 1), dims = [1200, 1, 1]

  const cc = extractConnectedComponents(dots(205), dims, hdr)
  assert.equal(cc.components.length, 205)
  assert.equal(cc.component_count, 205)
  assert.equal(cc.truncated, false)
  assert.ok(cc.lid instanceof Uint8Array)

  const many = extractConnectedComponents(dots(300), dims, hdr)
  assert.ok(many.lid instanceof Uint16Array)
  assert.equal(new Set(many.lid).size, 301)

  const capped = extractConnectedComponents(dots(205), dims, hdr, 10)
  assert.deepEqual([capped.components.length, capped.component_count, capped.truncated], [10, 205, true])

  // 205 expert lesions plus 205 AI-only components: 410 distinct ids.
  const ds = buildLocalDataset({ hdr, expertImg: dots(205), aiImg: dots(205, 600) })
  assert.equal(ds.manifest.lesions.length, 205)
  assert.equal(ds.manifest.ai_false_positives.length, 205)
  assert.ok(ds.arrs.pid instanceof Uint16Array)
  for (const fp of ds.manifest.ai_false_positives) assert.equal(ds.arrs.pid[fp.centroid_vox[0]], fp.index)
})

// ---------------------------------------------------------------- paths and discovery

test('paths that leave the manifest folder are rejected', () => {
  assert.equal(normalizeRelPath('./a//b\\c.nii'), 'a/b/c.nii')
  for (const bad of ['../a', 'a/../../b', '/etc/x', 'C:\\x', 'c:x', '..\\a', 'a\\..\\b', '\\\\host\\x', 'https://x/y', '', null]) {
    assert.equal(normalizeRelPath(bad), null, String(bad))
  }
  assert.equal(isPathContained('', 'a/b'), true)
  assert.equal(isPathContained('a', 'a/b'), true)
  assert.equal(isPathContained('a', 'ab/c'), false)
  assert.equal(isPathContained('a', 'a/../b'), false)
})

test('moving the folder changes nothing but its location, and nested manifests are all found', async () => {
  const root = await discoverManifests(fileMapOf(fixture()))
  const moved = await discoverManifests(fileMapOf(fixture(), 'Any Name/Results/deep/'))
  assert.equal(root.experiments[0].validation.ok, true, JSON.stringify(root.experiments[0].validation.errors))
  assert.deepEqual(root.warnings, [])
  assert.deepEqual(moved.experiments[0].validation, root.experiments[0].validation)
  assert.deepEqual(moved.experiments[0].rows, root.experiments[0].rows)
  assert.equal(moved.experiments[0].assets.img.present, true)
  assert.equal(moved.experiments[0].base_dir, 'Any Name/Results/deep')

  const both = await discoverManifests(new Map([...fileMapOf(fixture(), 'a/'), ...fileMapOf(fixture(), 'b/c/')]))
  assert.deepEqual(both.experiments.map((e) => e.manifest_path), ['a/review.json', 'b/c/review.json'])
})

test('rows_file and assets cannot reach a sibling folder even when the file was selected', async () => {
  const fx = fixture()
  fx.manifest.rows_file = '../other/rows.json'
  fx.manifest.assets.img.path = '../other/img.bin'
  const files = fileMapOf(fx, 'exp/')
  files.set('other/rows.json', JSON.stringify(fx.rows))
  files.set('other/img.bin', 'img')
  const { experiments: [exp], warnings } = await discoverManifests(files)
  assert.ok(codes(warnings).includes('rows_path_rejected'))
  assert.deepEqual(exp.rows, [])
  assert.equal(exp.assets.img.present, false)
  assert.ok(codes(exp.validation.errors).includes('asset_path_rejected'))
})

test('a lone JSON explains that its neighbors cannot be read, and broken JSON does not throw', async () => {
  const { warnings } = await discoverManifests(new Map([['review.json', JSON.stringify(fixture().manifest)]]))
  const lone = warnings.find((w) => w.code === 'single_json_only')
  assert.match(lone.message, /does not grant access to neighboring files/)
  assert.ok(codes(warnings).includes('rows_file_missing'))

  const broken = await discoverManifests(new Map([['review.json', '{'], ['x.bin', '']]))
  assert.deepEqual(codes(broken.warnings), ['manifest_unreadable'])
  assert.deepEqual(broken.experiments, [])
})

// ---------------------------------------------------------------- validation

test('schema, identity and reference errors are each rejected', () => {
  const cases = {
    schema_version: (m) => { m.schema = 'research-review/2.0' },
    missing_field: (m) => { m.frozen_run_id = ' ' },
    duplicate_id: (m) => { m.models.push({ id: 'm1' }) },
    duplicate_pair_id: (_, r) => { r[1].pair_id = r[0].pair_id },
    unknown_model: (_, r) => { r[0].models.ghost = record(true, true) },
    wrong_model: (_, r) => { r[0].models.m1.model_id = 'm2' },
    wrong_run: (_, r) => { r[0].frozen_run_id = 'run-y' },
    unknown_condition: (_, r) => { r[0].conditions.ghost = {} },
    unknown_asset: (_, r) => { r[0].models.m1.conditions.before.pred_mask_asset_id = 'ghost' },
    asset_path_rejected: (m) => { m.assets.img.path = 'C:\\img.bin' },
    present_without_mask: (_, r) => { r[0].models.m1.conditions.before.availability = 'present' }
  }
  for (const [code, mutate] of Object.entries(cases)) {
    const { manifest, rows } = fixture()
    mutate(manifest, rows)
    const v = validateExperiment(manifest, rows)
    assert.equal(v.ok, false, code)
    assert.deepEqual([...new Set(codes(v.errors))], [code])
  }
  for (const key of ['models', 'conditions', 'experiment_id']) {
    const { manifest, rows } = fixture()
    delete manifest[key]
    assert.ok(validateExperiment(manifest, rows).errors.some((e) => e.field === key), key)
  }
  assert.equal(validateExperiment(null, null).ok, false)
})

test('a change label that contradicts the recorded volume is flagged and left as recorded', () => {
  const demo = JSON.parse(fs.readFileSync(new URL('../data/lesions.json', import.meta.url), 'utf8')).lesions
  assert.equal(checkChangeLabelConsistency(demo.find((l) => l.id === 'L02')).consistent, false)
  assert.equal(checkChangeLabelConsistency(demo.find((l) => l.id === 'L01')).consistent, true)

  const check = (change_label, rest) => checkChangeLabelConsistency({ change_label, ...rest }).consistent
  assert.equal(check('enlarged', { recorded_vol_delta_mm3: -5 }), false)
  assert.equal(check('shrunk', { recorded_vol_delta_mm3: 5 }), false)
  assert.equal(check('shrunk', { recorded_vol_delta_mm3: -5 }), true)
  assert.equal(check('vanished', { followup_vol_mm3: 3 }), false)
  assert.equal(check('new', { baseline_vol_mm3: 3 }), false)
  assert.equal(check('enlarged', {}), null)
  assert.equal(check(null, { recorded_vol_delta_mm3: 5 }), null)

  const { manifest, rows } = fixture()
  Object.assign(rows[0], { change_label: 'shrunk', recorded_vol_delta_mm3: 12 })
  const before = structuredClone({ manifest, rows })
  const v = validateExperiment(manifest, rows)
  assert.deepEqual(codes(v.discrepancies), ['change_label_conflict'])
  assert.equal(v.discrepancies[0].pair_id, 'p1')
  assert.deepEqual({ manifest, rows }, before)
})

test('recorded outcomes and table totals that disagree with the rows are surfaced', () => {
  const { manifest, rows } = fixture()
  rows[3].models.m1.detection_outcome = 'both_hit'
  manifest.expected_summary = { m1: { small: { N: 3, both_hit: 2, dice_median: 0.2 } } }
  manifest.table_summary = [{ model_id: 'm2', size_bin: 'big', N: 7 }]
  const { discrepancies } = validateExperiment(manifest, rows)
  assert.deepEqual(codes(discrepancies), ['outcome_mismatch', 'summary_mismatch', 'summary_mismatch'])
  assert.deepEqual(discrepancies.slice(1).map((d) => [d.path.join('/'), d.expected, d.computed]),
    [['m1/small/both_hit', 2, 3], ['m2/big/N', 7, 1]])
})

// ---------------------------------------------------------------- derived counts

test('detection outcome needs both hits to be known', () => {
  assert.equal(classifyDetectionOutcome(true, true), 'both_hit')
  assert.equal(classifyDetectionOutcome(true, false), 'orig_only')
  assert.equal(classifyDetectionOutcome(false, true), 'recon_only')
  assert.equal(classifyDetectionOutcome(false, false), 'both_miss')
  for (const pair of [[null, true], [true, undefined], ['false', true]]) assert.equal(classifyDetectionOutcome(...pair), 'unknown')
})

test('summary follows the configured models, conditions, bins and coverages', () => {
  const { manifest, rows } = fixture()
  const s = computeModelSizeSummary(manifest, rows)
  assert.deepEqual(Object.keys(s), ['m1', 'm2', 'm3', 'm4'])
  assert.deepEqual(s.m1.small, {
    N: 3, both_hit: 3, orig_only: 0, recon_only: 0, both_miss: 0, unknown: 0,
    single_vox_hits: 1, dice_eligible: 3, dice_recovered: 2, dice_median: 0.2,
    majority_3seed_counts: { both_hit: 0, orig_only: 1, recon_only: 0, both_miss: 0, unknown: 2 },
    sensitivity_counts: {
      cov10: { both_hit: 1, orig_only: 0, recon_only: 0, both_miss: 0, unknown: 2 },
      cov50: { both_hit: 0, orig_only: 0, recon_only: 0, both_miss: 1, unknown: 2 }
    },
    missing_masks: 6, invalid_masks: 0, replayed_masks: 0, gate_verdict: 'PASS'
  })
  // Baseline is found by role, not by position: `before` is listed second.
  assert.equal(s.m1.big.orig_only, 1)
  assert.deepEqual([s.m2.small.recon_only, s.m2.small.both_miss, s.m2.small.unknown], [1, 1, 1])
  // A model with no records keeps its full denominator.
  assert.deepEqual([s.m3.small.N, s.m3.small.unknown, s.m3.big.gate_verdict], [3, 3, null])

  rows[3].size_bin = 'huge'
  rows[0].models.m1.overlap_3d_dice = { value: null, status: 'disabled' }
  rows[0].models.m1.conditions.before = pred(true, { pred_mask_asset_id: 'x', provenance: 'replayed', availability: 'present' })
  const s2 = computeModelSizeSummary(manifest, rows)
  assert.equal(s2.m1.huge.N, 1)
  assert.deepEqual([s2.m1.small.dice_eligible, s2.m1.small.missing_masks, s2.m1.small.replayed_masks], [2, 5, 1])
})

// ---------------------------------------------------------------- asset bytes

test('changed files and all-zero masks are detected, including inside gzipped NIfTI', async () => {
  const nifti = (value) => {
    const b = Buffer.alloc(352 + 8)
    b.writeInt32LE(348, 0); b.writeFloatLE(352, 108); b.write('n+1\0', 344, 'latin1')
    b[355] = value
    return new Uint8Array(gzipSync(b))
  }
  const good = nifti(1), empty = nifti(0)
  const meta = (bytes, role = 'target_mask') => ({ role, sha256: sha(bytes) })

  const ok = await verifyAssetBytes(good, meta(good))
  assert.deepEqual([ok.ok, ok.hash_ok, ok.all_zero], [true, true, false])

  const changed = await verifyAssetBytes(good, meta(empty))
  assert.deepEqual([changed.ok, changed.hash_ok, codes(changed.issues)], [false, false, ['hash_mismatch']])

  const zero = await verifyAssetBytes(empty, meta(empty))
  assert.deepEqual([zero.hash_ok, zero.all_zero, codes(zero.issues)], [true, true, ['all_zero_mask']])

  const raw = new Uint8Array(8)
  assert.equal((await verifyAssetBytes(raw, meta(raw))).all_zero, true)
  assert.equal((await verifyAssetBytes(raw, meta(raw, 'image'))).ok, true)

  const custom = await verifyAssetBytes(raw, { role: 'image', sha256: 'ab' }, async () => 'AB')
  assert.equal(custom.hash_ok, true)
  const unrecorded = await verifyAssetBytes(raw, { role: 'image' })
  assert.deepEqual([unrecorded.ok, unrecorded.hash_ok], [false, null])
})
