import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { createReviewStore, filterResearchRows, reviewStorageKey, DEFAULT_FILTERS, REVIEW_NOTES_SCHEMA } from '../src/research/store.js'
import { createResearchController, buildCountMatrix, buildDiceComparison, viewingPolicy, outcomeLabel, makeAssetLoader, emptyMaskProblem, researchKeyAction } from '../src/research/ui.js'

// ---------------------------------------------------------------- fixture

const A = 'shifts_unet3d', B = 'wmh_synthseg'
const HITS = { both_hit: [true, true], orig_only: [true, false], recon_only: [false, true], both_miss: [false, false], unknown: [null, true] }
const zero = () => ({ both_hit: 0, orig_only: 0, recon_only: 0, both_miss: 0, unknown: 0 })

const MANIFEST = {
  schema: 'research-review/1.0', experiment_id: 'exp1', frozen_run_id: 'run-1', protocol_version: 'v1', comparison_mode: 'co_located',
  conditions: [{ id: 'original', role: 'baseline' }, { id: 'reconstructed', role: 'comparison' }],
  models: [{ id: A, label: 'Shifts 3D U-Net' }, { id: B, label: 'WMH-SynthSeg' }],
  size_bins: [{ id: 'lt50', label: 'Micro' }, { id: '50_200', label: 'Medium' }, { id: 'ge200', label: 'Large' }],
  viewing_layout: { enable_difference_pane: true, link_mode: 'same_world_coord' },
  metrics: { sensitivity_coverages: [0.1, 0.25], gate_verdicts: { [B]: { lt50: 'PASS', '50_200': 'PASS', ge200: 'FAIL' } } }
}

function modelRow(outcome, { dice = null, single = false, availability = 'present', provenance = 'original' } = {}) {
  const [orig, recon] = HITS[outcome]
  const cond = (hit) => ({ pred_mask_asset_id: availability === 'present' ? 'm' : null, reported_hit: hit, overlap_vox: hit ? (single ? 1 : 9) : 0, provenance, availability })
  return {
    conditions: { original: cond(orig), reconstructed: cond(recon) }, detection_outcome: outcome, single_voxel_hit: single,
    majority_3seed_decision: { orig_hit: orig, recon_hit: recon, outcome }, sensitivity: { cov10_outcome: outcome, cov25_outcome: 'both_miss' },
    overlap_3d_dice: { value: dice, status: dice == null ? 'ineligible' : 'computed' }
  }
}

// WMH-SynthSeg medium: 10 both hit, 7 original only, 2 reconstructed only, 1 both miss, 1 unknown = 21 rows.
// The other bins also contain original-only rows, so a drill-down that ignored size would not give 7.
const PLAN = [
  ['lt50', ['both_hit', 'both_hit', 'orig_only', 'orig_only', 'orig_only', 'recon_only', 'both_miss', 'unknown']],
  ['50_200', [...Array(10).fill('both_hit'), ...Array(7).fill('orig_only'), 'recon_only', 'recon_only', 'both_miss', 'unknown']],
  ['ge200', [...Array(8).fill('both_hit'), 'orig_only', 'both_miss']]
]
const MEDIUM_ORIG_ONLY = Array.from({ length: 7 }, (_, i) => `50_200-${i + 10}`)

function makeRows() {
  const rows = []
  for (const [bin, outcomes] of PLAN) {
    outcomes.forEach((o, i) => rows.push({
      pair_id: `${bin}-${i}`, participant_id: `sub-${bin}`, scan_id: `scan-${bin}`, lesion_id: String(i), seed: 0, size_bin: bin,
      models: {
        [A]: modelRow('both_hit', { dice: 0.9 }),
        [B]: modelRow(o, {
          dice: o === 'both_hit' ? (i + 1) / 10 : null, single: bin === 'lt50' && i < 3,
          availability: bin === '50_200' && i < 2 ? 'missing' : bin === '50_200' && i === 2 ? 'invalid' : 'present',
          provenance: bin === '50_200' && i < 2 ? 'none' : bin === 'ge200' && i < 4 ? 'replayed' : 'original'
        })
      }
    }))
  }
  return rows
}

class MemoryStorage {
  constructor() { this.map = new Map(); this.full = false }
  getItem(k) { return this.map.has(k) ? this.map.get(k) : null }
  setItem(k, v) {
    if (this.full) throw Object.assign(new Error('The quota has been exceeded.'), { name: 'QuotaExceededError' })
    this.map.set(k, String(v))
  }
}

const now = () => '2026-12-15T10:00:00.000Z'
const experiment = (patch = {}) => ({ manifest: { ...MANIFEST, ...patch }, rows: makeRows() })
const newStore = (o = {}) => createReviewStore({ storage: new MemoryStorage(), reviewerId: 'r1', experiment: experiment(), now, ...o })
const ids = (r) => r.rows.map((x) => x.pair_id)
function newController({ storage = new MemoryStorage(), manifest = MANIFEST, rows = makeRows(), schema = {} } = {}) {
  const ctl = createResearchController({ storage, reviewerId: 'r1', now, deps: { schema } })
  ctl.setExperiments([{ manifest, rows }])
  return ctl
}

// Same shape as computeModelSizeSummary() in schema.js, written out by hand for WMH-SynthSeg medium.
const MEDIUM_CELL = {
  N: 21, both_hit: 10, orig_only: 7, recon_only: 2, both_miss: 1, unknown: 1, single_vox_hits: 0,
  dice_eligible: 10, dice_recovered: 10, dice_median: 0.55,
  majority_3seed_counts: { both_hit: 10, orig_only: 7, recon_only: 2, both_miss: 1, unknown: 1 },
  sensitivity_counts: { cov10: { both_hit: 10, orig_only: 7, recon_only: 2, both_miss: 1, unknown: 1 }, cov25: { ...zero(), both_miss: 21 } },
  missing_masks: 4, invalid_masks: 2, replayed_masks: 0, gate_verdict: 'PASS'
}

// ---------------------------------------------------------------- review store

test('reviewing or flagging one model never touches another model', () => {
  const s = newStore(), rows = makeRows(), id = rows[0].pair_id
  s.setReviewed(id, A)
  s.setFlag(id, A, { categories: ['geometry'], note: 'shifted' })
  assert.equal(s.isReviewed(id, A), true)
  assert.equal(s.isFlagged(id, A), true)
  assert.equal(s.isReviewed(id, B), false)
  assert.equal(s.isFlagged(id, B), false)
  assert.deepEqual(s.getEntry(id, B), { pair_id: id, model_id: B, reviewed: false, categories: [], note: '', updated_at: null })
  assert.deepEqual(s.getProgress(rows, A), { total: 39, reviewed: 1, flagged: 1, remaining: 38 })
  assert.deepEqual(s.getProgress(rows, B), { total: 39, reviewed: 0, flagged: 0, remaining: 39 })
  assert.equal(filterResearchRows(rows, { model: B, unreviewedOnly: true }, s, MANIFEST).subsetCount, 39)
})

test('notes are separate per reviewer and per frozen run', () => {
  const storage = new MemoryStorage()
  newStore({ storage }).setReviewed('lt50-0', A)
  assert.equal(newStore({ storage, reviewerId: 'r2' }).isReviewed('lt50-0', A), false)
  assert.equal(newStore({ storage, experiment: experiment({ frozen_run_id: 'run-2' }) }).isReviewed('lt50-0', A), false)
  assert.equal(newStore({ storage }).isReviewed('lt50-0', A), true)
})

test('every edit is saved at once; unknown categories are refused', () => {
  const storage = new MemoryStorage(), s = newStore({ storage })
  s.setFlag('lt50-0', A, { categories: ['metric', 'pairing'], note: 'x' })
  const doc = JSON.parse(storage.getItem(reviewStorageKey('r1', 'run-1')))
  assert.deepEqual(doc.entries['r1::run-1::lt50-0::' + A].categories, ['pairing', 'metric'])
  assert.throws(() => s.setFlag('lt50-0', A, { categories: ['typo'] }), RangeError)
  assert.deepEqual(newStore({ storage }).getEntry('lt50-0', A).note, 'x')
})

test('QuotaExceededError is reported, the edit is kept, and a retry saves it', () => {
  const storage = new MemoryStorage(), seen = []
  const s = newStore({ storage, onSaveError: (e) => seen.push(e) })
  storage.full = true
  s.setFlag('lt50-0', A, { categories: ['metric'], note: 'keep me' })
  assert.equal(seen.length, 1)
  assert.equal(s.lastSaveError.name, 'QuotaExceededError')
  assert.equal(s.lastSaveError.phase, 'save')
  assert.equal(s.lastSaveError.pending, 1)
  assert.equal(s.getEntry('lt50-0', A).note, 'keep me')
  assert.equal(storage.map.size, 0)
  assert.equal(s.retrySave(), false)
  storage.full = false
  assert.equal(s.retrySave(), true)
  assert.equal(s.lastSaveError, null)
  assert.equal(newStore({ storage }).getEntry('lt50-0', A).note, 'keep me')
})

test('the controller exposes a save failure to the screen', () => {
  const storage = new MemoryStorage(), ctl = newController({ storage })
  storage.full = true
  ctl.openDetail('lt50-0', B)
  ctl.markReviewed()
  assert.equal(ctl.saveError.name, 'QuotaExceededError')
  storage.full = false
  assert.equal(ctl.retrySave(), true)
  assert.equal(ctl.saveError, null)
})

test('missing storage and unreadable stored notes are both reported, and the old text is backed up', () => {
  const none = newStore({ storage: null })
  none.setReviewed('lt50-0', A)
  assert.equal(none.lastSaveError.name, 'StorageUnavailableError')
  const storage = new MemoryStorage(), key = reviewStorageKey('r1', 'run-1')
  storage.setItem(key, '{broken')
  const s = newStore({ storage })
  assert.equal(s.lastSaveError.phase, 'load')
  s.setReviewed('lt50-0', A)
  assert.equal(storage.getItem(`${key}::unreadable-backup`), '{broken')
  assert.equal(s.lastSaveError, null)
})

test('two open tabs do not erase each other', () => {
  const storage = new MemoryStorage(), one = newStore({ storage }), two = newStore({ storage })
  one.setReviewed('lt50-0', A)
  two.setReviewed('lt50-1', A)
  const again = newStore({ storage })
  assert.deepEqual([again.isReviewed('lt50-0', A), again.isReviewed('lt50-1', A)], [true, true])
})

// ---------------------------------------------------------------- export / import

test('notes survive closing the browser and moving to another machine as JSON text', () => {
  const storage = new MemoryStorage(), s = newStore({ storage })
  s.setFlag('lt50-0', A, { categories: ['segmentation'], note: 'Größe "ä"\nline 2', reviewed: true })
  s.setReviewed('50_200-11', B)
  const reopened = newStore({ storage })
  assert.deepEqual(reopened.exportNotesJSON(), s.exportNotesJSON())

  const text = JSON.stringify(s.exportNotesJSON())
  const otherStorage = new MemoryStorage(), other = newStore({ storage: otherStorage })
  const r = other.importNotesJSON(text)
  assert.deepEqual([r.accepted.length, r.quarantined.length, r.versionMismatch, r.runMismatch, r.saved], [2, 0, false, false, true])
  assert.deepEqual(newStore({ storage: otherStorage }).exportNotesJSON(), s.exportNotesJSON())
  assert.equal(other.importNotesJSON(text).quarantined.length, 0) // importing twice changes nothing
  assert.deepEqual(other.exportNotesJSON(), s.exportNotesJSON())
})

for (const [name, patch, reason, flags] of [
  ['schema version', { schema: 'lesion-research-review/0.9' }, 'schema_version_mismatch', [true, false]],
  ['frozen_run_id', { frozen_run_id: 'run-0' }, 'frozen_run_id_mismatch', [false, true]]
]) {
  test(`notes with another ${name} are held back until explicitly accepted`, () => {
    const src = newStore()
    src.setReviewed('lt50-0', A)
    const doc = { ...src.exportNotesJSON(), ...patch }
    const storage = new MemoryStorage(), dst = newStore({ storage })
    const r = dst.importNotesJSON(JSON.stringify(doc))
    assert.deepEqual([r.versionMismatch, r.runMismatch], flags)
    assert.equal(r.accepted.length, 0)
    assert.deepEqual(r.quarantined.map((q) => [q.reason, q.can_accept]), [[reason, true]])
    assert.equal(dst.isReviewed('lt50-0', A), false)
    assert.equal(storage.map.size, 0) // nothing written

    const ok = dst.importNotesJSON(doc, { acceptMismatched: true })
    assert.equal(ok.accepted.length, 1)
    assert.equal(dst.isReviewed('lt50-0', A), true)
    assert.deepEqual(dst.getEntry('lt50-0', A).imported_from, { schema: doc.schema, frozen_run_id: doc.frozen_run_id })
  })
}

test('unknown rows, unknown models and bad entries are never accepted; conflicts need a decision', () => {
  const s = newStore()
  s.setFlag('lt50-0', A, { note: 'mine' })
  const doc = {
    schema: REVIEW_NOTES_SCHEMA, reviewer_id: 'r1', frozen_run_id: 'run-1',
    entries: [{ pair_id: 'gone', model_id: A, reviewed: true }, { pair_id: 'lt50-0', model_id: 'other', reviewed: true }, { reviewed: true }, null, { pair_id: 'lt50-0', model_id: A, note: 'theirs' }]
  }
  assert.deepEqual(s.importNotesJSON(doc).quarantined.map((q) => q.reason), ['unknown_pair', 'unknown_model', 'invalid_entry', 'invalid_entry', 'conflicts_with_local_note'])
  assert.equal(s.getEntry('lt50-0', A).note, 'mine')
  const forced = s.importNotesJSON(doc, { acceptMismatched: true })
  assert.deepEqual([forced.accepted.length, forced.quarantined.length], [1, 4])
  assert.equal(s.getEntry('lt50-0', A).note, 'theirs')
  assert.throws(() => s.importNotesJSON('{}'), /entries/)
  assert.throws(() => s.importNotesJSON('not json'), SyntaxError)
})

test('controller keeps mismatched notes aside and imports them only on request', () => {
  const ctl = newController(), src = newStore()
  src.setReviewed('lt50-0', A)
  const raw = JSON.stringify({ ...src.exportNotesJSON(), frozen_run_id: 'run-0' })
  assert.equal(ctl.importNotes(raw).quarantined.length, 1)
  assert.equal(ctl.store.isReviewed('lt50-0', A), false)
  ctl.acceptQuarantined()
  assert.equal(ctl.store.isReviewed('lt50-0', A), true)
  assert.match(ctl.importNotes('oops').error, /JSON/)
})

// ---------------------------------------------------------------- filters

const ROWS = makeRows()
const run = (filters, store = null) => filterResearchRows(ROWS, filters, store, MANIFEST)

test('model, size and outcome filters', () => {
  assert.deepEqual([run({}).subsetCount, run({}).fullDenominator], [39, 39])
  const counts = Object.fromEntries(Object.keys(HITS).map((o) => [o, run({ model: B, outcome: o }).subsetCount]))
  assert.deepEqual(counts, { both_hit: 20, orig_only: 11, recon_only: 3, both_miss: 3, unknown: 2 })
  assert.equal(run({ model: A, outcome: 'orig_only' }).subsetCount, 0)
  assert.deepEqual(['lt50', '50_200', 'ge200'].map((b) => run({ sizeBin: b }).subsetCount), [8, 21, 10])
})

test('WMH-SynthSeg, medium, original only lists exactly the seven keyed rows', () => {
  const r = run({ model: B, sizeBin: '50_200', outcome: 'orig_only' })
  assert.deepEqual(ids(r), MEDIUM_ORIG_ONLY)
  assert.deepEqual([r.subsetCount, r.binDenominator, r.fullDenominator], [7, 21, 39])
})

test('single-voxel filter uses the flag, or one overlapping voxel when the flag is absent', () => {
  assert.deepEqual(ids(run({ model: B, singleVoxelOnly: true })), ['lt50-0', 'lt50-1', 'lt50-2'])
  const rows = makeRows()
  for (const r of rows) delete r.models[B].single_voxel_hit
  assert.deepEqual(ids(filterResearchRows(rows, { model: B, singleVoxelOnly: true }, null, MANIFEST)), ['lt50-0', 'lt50-1', 'lt50-2'])
})

test('low-overlap cutoff lists paired hits only and never changes a verdict or a count', () => {
  const rows = makeRows(), manifest = structuredClone(MANIFEST)
  const orig = rows.find((r) => r.pair_id === '50_200-10').models[B]
  orig.overlap_3d_dice.value = 0 // a Dice on an unpaired hit must not qualify it
  const before = structuredClone({ rows, manifest }), matrix = buildCountMatrix(manifest, rows)
  const at = (max) => ids(filterResearchRows(rows, { model: B, sizeBin: '50_200', lowOverlapMax: max }, null, manifest))
  assert.deepEqual(at(0.3), ['50_200-0', '50_200-1', '50_200-2']) // the cutoff itself is included
  assert.deepEqual(at(0), [])
  assert.equal(at(1).length, 10)
  assert.equal(at('').length, 21) // empty field = off
  assert.deepEqual({ rows, manifest }, before)
  assert.deepEqual(buildCountMatrix(manifest, rows), matrix)

  const ctl = newController(), shown = structuredClone(ctl.getMatrix())
  ctl.setFilters({ model: B, lowOverlapMax: 0.1 })
  ctl.getBatch()
  assert.deepEqual(ctl.getMatrix(), shown)
  assert.equal(ctl.getMatrix().lines.find((l) => l.model.id === B && l.bin.id === '50_200').gate, 'PASS')
})

test('missing evidence covers missing and invalid masks; replayed is separate', () => {
  assert.deepEqual(ids(run({ model: B, missingEvidenceOnly: true })), ['50_200-0', '50_200-1', '50_200-2'])
  assert.deepEqual(ids(run({ model: B, replayedOnly: true })), ['ge200-0', 'ge200-1', 'ge200-2', 'ge200-3'])
  assert.equal(run({ model: A, missingEvidenceOnly: true }).subsetCount, 0)
})

test('flagged and unreviewed filters follow the chosen model', () => {
  const s = newStore()
  s.setFlag('ge200-0', B, { categories: ['metric'] })
  s.setReviewed('ge200-1', B)
  assert.deepEqual(ids(run({ model: B, flaggedOnly: true }, s)), ['ge200-0'])
  assert.deepEqual(ids(run({ model: A, flaggedOnly: true }, s)), [])
  assert.equal(run({ model: B, sizeBin: 'ge200', unreviewedOnly: true }, s).subsetCount, 9)
  assert.equal(run({ model: A, sizeBin: 'ge200', unreviewedOnly: true }, s).subsetCount, 10)
})

test('with all models, one and the same model must meet every condition', () => {
  assert.deepEqual(ids(run({ model: 'all', outcome: 'both_hit', missingEvidenceOnly: true })), ['50_200-0', '50_200-1', '50_200-2'])
  assert.equal(run({ model: 'all', outcome: 'orig_only', replayedOnly: true }).subsetCount, 0)
})

test('seeded random sample is reproducible and states its denominators', () => {
  const pick = (seed, rows = ROWS) => filterResearchRows(rows, { sampleSize: 10, sampleSeed: seed }, null, MANIFEST)
  const a = pick(42)
  assert.deepEqual(ids(a), ids(pick(42)))
  assert.notDeepEqual(ids(a), ids(pick(43)))
  assert.deepEqual([a.subsetCount, a.fullDenominator, a.populationCount, a.sampled, a.sampleSeed], [10, 39, 39, true, 42])
  assert.equal(new Set(ids(a)).size, 10)
  assert.deepEqual(ids(pick(42, ROWS.slice().reverse())).sort(), ids(a).slice().sort()) // row order does not matter
  assert.deepEqual(run({ sampleSize: 500 }).sampled, false)

  const s = newStore()
  s.setReviewed(ids(a)[0], B)
  const left = filterResearchRows(ROWS, { model: B, sampleSize: 10, sampleSeed: 42, unreviewedOnly: true }, s, MANIFEST)
  assert.deepEqual(ids(left), ids(a).slice(1)) // reviewing does not redraw the sample
})

// ---------------------------------------------------------------- counts against the schema summary

test('matrix agrees with the schema summary shape and reports each differing field', () => {
  const line = (m) => m.lines.find((l) => l.model.id === B && l.bin.id === '50_200')
  const ok = buildCountMatrix(MANIFEST, ROWS, () => ({ [B]: { '50_200': MEDIUM_CELL } }))
  assert.deepEqual(ok.mismatches, [])
  assert.deepEqual([line(ok).n, line(ok).outcomes.orig_only, line(ok).diceMedian], [21, 7, 0.55])
  assert.deepEqual(line(ok).masks, { missing: 4, invalid: 2, replayed: 0 })
  assert.equal(line(ok).missing, 3) // lesions, not single masks

  for (const [key, value] of Object.entries(MEDIUM_CELL)) {
    const wrong = structuredClone(MEDIUM_CELL)
    if (key === 'sensitivity_counts') wrong[key].cov10.orig_only++
    else if (typeof value === 'object') wrong[key].orig_only++
    else wrong[key] = key === 'gate_verdict' ? 'FAIL' : value + 1
    const { mismatches } = buildCountMatrix(MANIFEST, ROWS, { [B]: { '50_200': wrong } })
    assert.equal(mismatches.length, 1, key)
    assert.ok(mismatches[0].includes(key), mismatches[0])
  }
  assert.match(buildCountMatrix(MANIFEST, ROWS, () => { throw new Error('boom') }).mismatches[0], /boom/)
})

test('clicking any count opens exactly that many rows, also with extra seeds and incomplete rows', () => {
  const rows = makeRows()
  rows.push({ ...structuredClone(rows[0]), pair_id: 'lt50-0-s1', seed: 1 }) // second seed of the same lesion
  delete rows[3].models[B] // no record for this model
  rows[5].size_bin = null // not in a declared size bin
  const ctl = newController({ rows }), n = (id, bin) => ctl.getMatrix().lines.find((l) => l.model.id === id && l.bin.id === bin)
  const metrics = (l) => [['n', l.n], ['single_voxel', l.singleVoxel], ['dice_eligible', l.diceEligible], ['dice_recovered', l.diceRecovered], ['missing', l.missing],
    ...Object.entries(l.outcomes).map(([o, v]) => [`outcome|${o}`, v]), ...Object.entries(l.majority).map(([o, v]) => [`majority|${o}`, v]),
    ...Object.entries(l.sensitivity).flatMap(([k, g]) => Object.entries(g).map(([o, v]) => [`sensitivity|${k}|${o}`, v]))]
  for (const l of ctl.getMatrix().lines) {
    for (const [metric, value] of metrics(l)) {
      ctl.openCount({ modelId: l.model.id, sizeBin: l.bin.id, metric })
      assert.equal(ctl.getBatch().subsetCount, value, `${l.model.id} ${l.bin.id} ${metric}`)
    }
  }
  assert.equal(n(B, 'all').n, 40)
  assert.equal(Object.values(n(B, 'all').majority).reduce((a, b) => a + b), 39) // one decision per lesion
  assert.equal(n(B, 'unbinned').n, 1)
})

test('validation result { ok, errors, warnings, discrepancies, summary } reaches the screen', () => {
  const validateExperiment = () => ({
    ok: false, errors: [{ code: 'duplicate_pair_id', message: 'Duplicate pair_id: x', pair_id: 'x' }],
    warnings: [{ code: 'asset_hash_missing', message: 'Asset a has no SHA-256.' }], discrepancies: [{ code: 'change_label_conflict', message: 'volume conflict', pair_id: 'lt50-0' }],
    summary: { [B]: { '50_200': { ...MEDIUM_CELL, N: 99 } } }
  })
  const ctl = newController({ schema: { validateExperiment } })
  assert.deepEqual(ctl.errors, ['Duplicate pair_id: x'])
  assert.deepEqual(ctl.experiment.notes, ['Asset a has no SHA-256.', 'lt50-0: volume conflict'])
  assert.deepEqual(ctl.getMatrix().mismatches, ['WMH-SynthSeg, Medium: N is 21 from rows but 99 in the schema summary'])
})

// Runs as soon as Owner A's module is in the same tree.
const schemaUrl = new URL('../src/research/schema.js', import.meta.url)
test('real schema.js: same counts, and its validation opens cleanly', { skip: existsSync(schemaUrl) ? false : 'src/research/schema.js is not on this branch' }, async () => {
  const schema = await import(schemaUrl.href), rows = makeRows()
  assert.deepEqual(schema.computeModelSizeSummary(MANIFEST, rows)[B]['50_200'], MEDIUM_CELL)
  rows.push({ ...structuredClone(rows[0]), pair_id: 'lt50-0-s1', seed: 1 })
  delete rows[3].models[B]
  rows[5].size_bin = null
  assert.deepEqual(buildCountMatrix(MANIFEST, rows, schema.computeModelSizeSummary).mismatches, [])
  const manifest = { ...MANIFEST, assets: { m: { path: 'm.nii.gz', role: 'prediction_mask', sha256: 'a'.repeat(64) } }, rows_file: 'rows.json' }
  const ctl = createResearchController({ storage: new MemoryStorage(), reviewerId: 'r1', deps: { schema } })
  await ctl.openFileMap(new Map([['Results/review.json', JSON.stringify(manifest)], ['Results/rows.json', JSON.stringify(makeRows())]]))
  assert.deepEqual(ctl.errors, [])
  assert.deepEqual(ctl.getMatrix().mismatches, [])
  assert.deepEqual(ctl.openCount({ modelId: B, sizeBin: '50_200', metric: 'outcome|orig_only' }), MEDIUM_ORIG_ONLY)
})

// ---------------------------------------------------------------- asset checks

test('an empty prediction is a possible miss, not a broken file; a changed hash is refused', async () => {
  const hdr = { dims: [3, 2, 2, 2], pixDims: [1, 1, 1, 1], affine: [[1, 0, 0, 0], [0, 1, 0, 0], [0, 0, 1, 0], [0, 0, 0, 1]] }
  const nvImageCtor = { loadFromFile: async () => ({ hdr, img: new Uint8Array(8) }) }
  const exp = { manifest: { assets: { p: { path: 'p.nii', role: 'prediction_mask' } } }, fileFor: () => new Uint8Array(8) }
  const load = (verdict) => makeAssetLoader({ nvImageCtor, schema: { verifyAssetBytes: async () => verdict } })(exp, 'p')
  const empty = await load({ ok: false, hash_ok: true, all_zero: true, issues: [{ code: 'all_zero_mask' }] })
  assert.equal(empty.allZero, true)
  assert.equal(emptyMaskProblem(empty, 'pred', false), null)
  assert.match(emptyMaskProblem(empty, 'pred', true), /hit is reported/)
  assert.match(emptyMaskProblem(empty, 'ref'), /empty/)
  await assert.rejects(load({ ok: false, hash_ok: false, all_zero: false, issues: [] }), /SHA-256/)
})

test('an asset path never reaches a file outside the manifest folder', async () => {
  const schema = await import(schemaUrl.href)
  const secret = new Uint8Array([1, 2, 3]), good = new Uint8Array([4, 5, 6])
  let reads = 0
  const load = makeAssetLoader({ schema: {}, nvImageCtor: { loadFromFile: async () => { reads++; throw new Error('reader reached') } } })
  const manifest = {
    ...MANIFEST, handoff_readme: '../README.md',
    assets: { bad: { path: '../02_Exp/secret.nii.gz', role: 'prediction_mask' }, ok: { path: 'masks/ok.nii.gz', role: 'prediction_mask' } }
  }
  const fileMap = new Map([
    ['Results/01_Exp/review.json', JSON.stringify({ ...manifest, rows: makeRows() })], ['Results/01_Exp/masks/ok.nii.gz', good],
    ['Results/02_Exp/secret.nii.gz', secret], ['Results/README.md', 'hello']
  ])
  const ctl = createResearchController({ storage: new MemoryStorage(), reviewerId: 'r1', deps: { schema } })
  await ctl.openFileMap(fileMap)
  assert.equal(ctl.experiment.fileFor('bad'), null)
  assert.equal(ctl.experiment.fileFor('ok'), good)
  assert.equal(ctl.experiment.fileAt(manifest.handoff_readme), 'hello')
  await assert.rejects(load(ctl.experiment, 'bad'), /unsafe path/)
  assert.equal(reads, 0)
  await assert.rejects(load(ctl.experiment, 'ok'), /reader reached/)

  // Without entries from discovery, the fallback lookup is contained as well.
  ctl.setExperiments([{ manifest, rows: makeRows(), baseDir: 'Results/01_Exp' }], { fileMap })
  assert.equal(ctl.experiment.fileFor('bad'), null)
  assert.equal(ctl.experiment.fileFor('ok'), good)

  // The loader refuses unsafe paths before it asks for the file, whatever fileFor would return.
  for (const path of ['../x.nii', 'a/../../x.nii', '..\\x.nii', '/x.nii', '\\x.nii', 'C:\\x.nii', 'C:x.nii', 'file:///x.nii', 'https://h/x.nii', '', null]) {
    const exp = { manifest: { assets: { a: { path } } }, fileFor: () => assert.fail(`file requested for ${path}`) }
    await assert.rejects(load(exp, 'a'), /unsafe path/)
  }
})

// ---------------------------------------------------------------- navigation

test('count 7 -> batch at 420 px -> detail -> flag -> back restores row, model, filters and scroll', () => {
  const storage = new MemoryStorage(), ctl = newController({ storage })
  assert.equal(ctl.nav.screen, 'experiment')
  assert.equal(ctl.getMatrix().lines.find((l) => l.model.id === B && l.bin.id === '50_200').outcomes.orig_only, 7)

  ctl.openCount({ modelId: B, sizeBin: '50_200', metric: 'outcome|orig_only' })
  assert.equal(ctl.nav.screen, 'batch')
  assert.deepEqual(ids(ctl.getBatch()), MEDIUM_ORIG_ONLY)
  const filters = { ...ctl.nav.filters }
  assert.deepEqual(filters, { ...DEFAULT_FILTERS, model: B, sizeBin: '50_200', outcome: 'orig_only' })

  const pair = MEDIUM_ORIG_ONLY[4]
  assert.equal(ctl.openDetail(pair, B, 420), true)
  assert.deepEqual([ctl.nav.screen, ctl.nav.activePairId, ctl.nav.activeModelId], ['detail', pair, B])
  ctl.setFlag({ categories: ['segmentation'], note: 'one slice missing' })

  const back = ctl.back()
  assert.deepEqual([back.pairId, back.modelId, back.scrollTop, back.selectedIndex, back.moved], [pair, B, 420, 4, false])
  assert.deepEqual(back.filters, filters)
  assert.deepEqual([ctl.nav.screen, ctl.nav.batchScrollTop, ctl.nav.activePairId, ctl.nav.activeModelId], ['batch', 420, pair, B])
  assert.deepEqual(ctl.nav.filters, filters)
  assert.deepEqual(ids(ctl.getBatch()), MEDIUM_ORIG_ONLY)
  assert.equal(ctl.entry(pair, B).note, 'one slice missing')
  assert.equal(ctl.store.isFlagged(pair, A), false)
  assert.equal(newStore({ storage }).getEntry(pair, B).note, 'one slice missing')
  ctl.back()
  assert.equal(ctl.nav.screen, 'experiment')
})

test('next, previous and next-unreviewed walk the opened list even when a review shrinks it', () => {
  const ctl = newController()
  ctl.setFilters({ model: B, sizeBin: '50_200', outcome: 'orig_only', unreviewedOnly: true })
  const [p0, p1, p2] = MEDIUM_ORIG_ONLY
  ctl.openDetail(p0, B, 0)
  assert.equal(ctl.prev(), null)
  ctl.markReviewed()
  assert.equal(ctl.next(), p1)
  assert.equal(ctl.prev(), p0)
  ctl.store.setReviewed(p1, B)
  assert.equal(ctl.nextUnreviewed(), p2)
  ctl.markReviewed()
  assert.equal(ctl.back().selectedIndex, -1)
  assert.match(ctl.notice, /no longer matches/)
  assert.equal(ctl.getBatch().subsetCount, 4)
})

test('detail navigation skips rows without the selected model before saving a review', () => {
  const rows = makeRows().slice(0, 4)
  const [first, gap, last, tail] = rows.map((r) => r.pair_id)
  delete rows[1].models[B]
  delete rows[3].models[B]
  const storage = new MemoryStorage(), ctl = newController({ storage, rows })
  assert.deepEqual(ids(ctl.getBatch()), [first, gap, last, tail])
  assert.equal(ctl.openDetail(first, B), true)

  assert.equal(ctl.next(), last)
  assert.equal(ctl.next(), null)
  ctl.markReviewed()
  assert.equal(ctl.prev(), first)
  assert.equal(ctl.prev(), null)
  assert.equal(ctl.nextUnreviewed(), null)
  assert.equal(ctl.setModel(A), true)
  assert.equal(ctl.next(), gap)

  const reopened = newController({ storage, rows })
  assert.deepEqual(rows.map((r) => reopened.entry(r.pair_id, B).reviewed), [false, false, true, false])
})

test('keyboard shortcuts stay out of text fields and browser shortcuts', () => {
  const key = (k, o = {}) => researchKeyAction({ key: k, target: { tagName: 'DIV' }, ...o }, { screen: 'detail' })
  assert.deepEqual(['n', 'P', 'u', ' ', 'Escape'].map((k) => key(k)), ['next', 'prev', 'nextUnreviewed', 'hold', 'back'])
  assert.equal(key('n', { target: { tagName: 'TEXTAREA' } }), null)
  assert.equal(key('n', { ctrlKey: true }), null)
})

// ---------------------------------------------------------------- Stage 2

test('site comparison: overlap disabled, no difference pane, crosshair linked by target offset', () => {
  const manifest = {
    ...MANIFEST, comparison_mode: 'site_comparison',
    conditions: [{ id: 'deep_wm', role: 'baseline' }, { id: 'periventricular', role: 'comparison' }],
    viewing_layout: { enable_difference_pane: false, link_mode: 'relative_target_offset' }
  }
  assert.deepEqual(viewingPolicy(manifest), { site: true, linkMode: 'relative_target_offset', diffAllowed: false })
  assert.deepEqual(viewingPolicy({ ...manifest, viewing_layout: { enable_difference_pane: true } }), { site: true, linkMode: 'relative_target_offset', diffAllowed: false })
  assert.deepEqual(viewingPolicy(MANIFEST), { site: false, linkMode: 'same_world_coord', diffAllowed: true })
  assert.equal(outcomeLabel(manifest, 'orig_only'), 'Deep wm only')

  const rows = makeRows().map((r) => {
    for (const m of Object.values(r.models)) {
      m.conditions = { deep_wm: m.conditions.original, periventricular: m.conditions.reconstructed }
      m.overlap_3d_dice = { value: null, status: 'disabled', reason: 'different_physical_sites' }
    }
    return r
  })
  const cmp = buildDiceComparison({ manifest, modelRow: rows[0].models[B], recomputed: { status: 'computed', dice3d: 0.8, origHit: false } })
  assert.deepEqual([cmp.disabled, cmp.disagreements, cmp.storedReason], [true, 0, 'different_physical_sites'])
  assert.match(cmp.message, /different physical sites/)
  assert.ok(cmp.lines.every((l) => l.recomputed === null))

  const line = newController({ manifest, rows }).getMatrix().lines.find((l) => l.model.id === B && l.bin.id === '50_200')
  assert.deepEqual([line.outcomes.orig_only, line.diceEligible, line.diceRecovered, line.diceMedian], [7, 0, 0, null])
})
