import test from 'node:test'
import assert from 'node:assert/strict'
import { cmapper } from '@niivue/niivue'
import { computeNormalizedDiff } from '../src/local_loader.js'
import {
  RESEARCH_LABEL_CODES as L, RESEARCH_LABEL_COLORS, researchLabelColorMap, createPaneState, composeResearchLabels,
  outlineLabels, computeIntensitySubtraction, computePredictionOverlap3D, compareStoredVsRecomputed,
  computeFixedCropBox, linkCrosshairCoords, createVolumeCache, isCanceledLoad, makeThumbnailKey,
  renderCropThumbnailRGBA, checkAssetGridCompat
} from '../src/research/imaging.js'

// ---------------------------------------------------------------- helpers

const DIMS = [12, 11, 9]
const at = (x, y, z, d = DIMS) => x + y * d[0] + z * d[0] * d[1]
const size = (d) => d[0] * d[1] * d[2]
function boxMask(lo, hi, { dims = DIMS, value = 1, into } = {}) {
  const m = into || new Uint8Array(size(dims))
  for (let z = lo[2]; z <= hi[2]; z++) for (let y = lo[1]; y <= hi[1]; y++) for (let x = lo[0]; x <= hi[0]; x++) m[at(x, y, z, dims)] = value
  return m
}
const codesIn = (pane) => [...new Set(pane)].sort((a, b) => a - b)
const countOf = (pane, code) => pane.reduce((n, v) => n + (v === code), 0)
const fill = (o = {}) => createPaneState({ style: 'fill', showDiff: true, ...o })
const tick = () => new Promise((resolve) => setImmediate(resolve))
const isStale = (e) => e.name === 'StaleLoadError' && isCanceledLoad(e)
const isAbort = (e) => e.name === 'AbortError' && isCanceledLoad(e)

// Loader whose requests are resolved by hand, so every race is deterministic.
function manualLoader() {
  const calls = []
  const loader = (id, { signal }) => new Promise((resolve, reject) => calls.push({ id, signal, resolve, reject }))
  return { loader, calls, ids: () => calls.map((c) => c.id) }
}

// ---------------------------------------------------------------- label codes & colours

test('label codes match the locked contract', () => {
  assert.deepEqual({ ...L }, { BG: 0, REF: 1, PRED_A: 2, PRED_B: 3, DIFF_A_ONLY: 4, DIFF_B_ONLY: 5, DIFF_COMMON: 6, SEL_OUTLINE: 7 })
  assert.ok(Object.isFrozen(L))
})

test('researchLabelColorMap is accepted by Niivue makeLabelLut with transparent background and exact colours', () => {
  const cm = researchLabelColorMap({ labels: { [L.PRED_A]: 'Original FLAIR' } })
  assert.deepEqual(cm.I, [0, 1, 2, 3, 4, 5, 6, 7])
  for (const k of ['R', 'G', 'B', 'A', 'labels']) assert.equal(cm[k].length, 8)
  assert.equal(cm.A[0], 0)
  assert.equal(cm.labels[L.PRED_A], 'Original FLAIR')

  const { lut, min, max, labels } = cmapper.makeLabelLut(cm)
  assert.equal(min, 0); assert.equal(max, 7); assert.equal(labels.length, 8)
  assert.equal(lut.length, 32)
  assert.equal(lut[3], 0)
  for (let i = 1; i <= 7; i++) {
    assert.deepEqual([...lut.slice(i * 4, i * 4 + 3)], RESEARCH_LABEL_COLORS[i])
    assert.ok(lut[i * 4 + 3] > 0, `label ${i} must be visible`)
  }
})

test('every pair of label colours is clearly distinct', () => {
  for (let i = 1; i <= 7; i++) {
    for (let j = i + 1; j <= 7; j++) {
      const dist = Math.hypot(...RESEARCH_LABEL_COLORS[i].map((v, k) => v - RESEARCH_LABEL_COLORS[j][k]))
      assert.ok(dist >= 100, `${i} vs ${j}: ${dist}`)
    }
  }
})

// ---------------------------------------------------------------- pane state

test('createPaneState returns independent objects, accepts null and validates values', () => {
  const a = createPaneState(), b = createPaneState(null)
  assert.deepEqual(a, b)
  a.showPredA = false
  assert.equal(b.showPredA, true)
  assert.deepEqual(Object.keys(a).sort(), ['diffMode', 'holdHide', 'imageOnly', 'opacity', 'showDiff', 'showPredA', 'showPredB', 'showRef', 'style'])
  assert.equal(createPaneState({ opacity: 4 }).opacity, 1)
  assert.deepEqual(createPaneState({ style: { paneA: 'fill' } }).style, { paneA: 'fill', paneB: 'outline', paneDiff: 'outline' })
  assert.throws(() => createPaneState({ diffMode: 'both' }), RangeError)
  assert.throws(() => createPaneState({ style: 'dots' }), RangeError)
  assert.throws(() => createPaneState({ opacity: 'x' }), RangeError)
})

// ---------------------------------------------------------------- label composition

test('an asymmetric prediction never leaks into the other pane, in either direction or style', () => {
  const refMask = boxMask([4, 4, 3], [6, 6, 5]), pred = boxMask([5, 5, 3], [9, 8, 5]), empty = new Uint8Array(size(DIMS))
  for (const style of ['fill', 'outline']) {
    const refOnly = composeResearchLabels({ dims: DIMS, refMask, paneState: fill({ style }) }).paneB
    for (const other of [null, empty]) {
      const onlyA = composeResearchLabels({ dims: DIMS, refMask, predAMask: pred, predBMask: other, paneState: fill({ style }) })
      assert.ok(countOf(onlyA.paneA, L.PRED_A) > 0)
      assert.deepEqual(onlyA.paneB, refOnly)
      const onlyB = composeResearchLabels({ dims: DIMS, refMask, predAMask: other, predBMask: pred, paneState: fill({ style }) })
      assert.ok(countOf(onlyB.paneB, L.PRED_B) > 0)
      assert.deepEqual(onlyB.paneA, refOnly)
    }
  }
})

test('toggling one prediction leaves the other pane and all inputs untouched', () => {
  const refMask = boxMask([4, 4, 3], [6, 6, 5]), predAMask = boxMask([3, 4, 3], [5, 6, 5]), predBMask = boxMask([5, 4, 3], [8, 6, 5])
  const inputs = [refMask, predAMask, predBMask], before = inputs.map((m) => m.slice())
  const base = { dims: DIMS, refMask, predAMask, predBMask, selectedTargetMask: refMask }
  const both = composeResearchLabels({ ...base, paneState: fill() })
  const hideA = composeResearchLabels({ ...base, paneState: fill({ showPredA: false }) })
  const hideB = composeResearchLabels({ ...base, paneState: fill({ showPredB: false }) })
  assert.deepEqual(hideA.paneB, both.paneB)
  assert.deepEqual(hideB.paneA, both.paneA)
  assert.equal(countOf(hideA.paneA, L.PRED_A), 0)
  assert.equal(countOf(hideA.paneA, L.REF), 27) // reference fully visible again
  const hideRef = composeResearchLabels({ ...base, paneState: fill({ showRef: false }) })
  assert.equal(countOf(hideRef.paneA, L.REF), 0)
  assert.equal(countOf(hideRef.paneA, L.PRED_A), countOf(predAMask, 1))
  inputs.forEach((m, i) => assert.deepEqual(m, before[i]))
  assert.notEqual(both.paneA.buffer, both.paneB.buffer)
})

test('selection only adds an outline on background: no visible mask voxel changes', () => {
  const refMask = boxMask([4, 4, 3], [6, 6, 5]), predAMask = boxMask([3, 4, 3], [5, 6, 5]), predBMask = boxMask([6, 4, 3], [8, 6, 5])
  for (const style of ['fill', 'outline']) {
    for (const selectionPlane of ['axial', 'coronal', 'sagittal', '3d']) {
      const args = { dims: DIMS, refMask, predAMask, predBMask, paneState: fill({ style }) }
      const plain = composeResearchLabels(args)
      const picked = composeResearchLabels({ ...args, selectedTargetMask: refMask, selectionPlane })
      for (const pane of ['paneA', 'paneB', 'paneDiff']) {
        let added = 0
        plain[pane].forEach((v, i) => {
          if (v !== L.BG) assert.equal(picked[pane][i], v)
          else if (picked[pane][i] !== L.BG) { assert.equal(picked[pane][i], L.SEL_OUTLINE); assert.equal(refMask[i], 0); added++ }
        })
        assert.ok(added > 0, `${style}/${selectionPlane}/${pane} shows the selection`)
      }
    }
  }
})

test('reference and selection label ids isolate one lesion in an instance map', () => {
  const refMask = boxMask([1, 1, 1], [2, 2, 2], { value: 5 })
  boxMask([7, 7, 5], [8, 8, 6], { value: 6, into: refMask })
  const { paneA } = composeResearchLabels({ dims: DIMS, refMask, refLabelId: 5, selectedTargetMask: refMask, selectedLabelId: 5, paneState: fill() })
  assert.equal(countOf(paneA, L.REF), 8)
  assert.equal(paneA[at(7, 7, 5)], L.BG)
  assert.equal(paneA[at(0, 1, 1)], L.SEL_OUTLINE)
  assert.equal(paneA[at(6, 7, 5)], L.BG)
})

test('paneDiff separates A-only, B-only and common voxels exactly', () => {
  const predAMask = boxMask([2, 2, 2], [5, 5, 4]), predBMask = boxMask([4, 2, 2], [8, 5, 4], { value: 9 })
  const { paneDiff, diffStatus } = composeResearchLabels({ dims: DIMS, predAMask, predBMask, paneState: fill() })
  assert.equal(diffStatus, 'shown')
  assert.deepEqual(codesIn(paneDiff), [L.BG, L.DIFF_A_ONLY, L.DIFF_B_ONLY, L.DIFF_COMMON])
  paneDiff.forEach((v, i) => {
    const a = predAMask[i] > 0, b = predBMask[i] > 0
    assert.equal(v, a && b ? L.DIFF_COMMON : a ? L.DIFF_A_ONLY : b ? L.DIFF_B_ONLY : L.BG)
  })
  // hiding the overlays in A/B does not alter the difference result
  const hidden = composeResearchLabels({ dims: DIMS, predAMask, predBMask, paneState: fill({ showPredA: false, showPredB: false }) })
  assert.deepEqual(hidden.paneDiff, paneDiff)
  // outline keeps the class of every remaining voxel
  const outlined = composeResearchLabels({ dims: DIMS, predAMask, predBMask, paneState: fill({ style: 'outline' }) }).paneDiff
  outlined.forEach((v, i) => assert.ok(v === L.BG || v === paneDiff[i]))
  assert.deepEqual(codesIn(outlined), codesIn(paneDiff))
})

test('paneDiff never treats a missing mask as empty and stays blank in intensity or hidden mode', () => {
  const predAMask = boxMask([2, 2, 2], [5, 5, 4])
  const run = (o, predBMask) => composeResearchLabels({ dims: DIMS, predAMask, predBMask, paneState: fill(o) })
  for (const [res, status] of [
    [run({}, null), 'unavailable'], [run({ diffMode: 'intensity' }, predAMask), 'intensity_mode'], [run({ showDiff: false }, predAMask), 'hidden']
  ]) {
    assert.equal(res.diffStatus, status)
    assert.deepEqual(codesIn(res.paneDiff), [0])
  }
  assert.equal(countOf(run({}, new Uint8Array(size(DIMS))).paneDiff, L.DIFF_A_ONLY), 48) // a present empty mask is real evidence
})

test('imageOnly and holdHide zero every overlay, and releasing restores the same labels', () => {
  const m = boxMask([3, 3, 3], [6, 6, 5])
  const args = { dims: DIMS, refMask: m, predAMask: m, predBMask: m, selectedTargetMask: m }
  const shown = composeResearchLabels({ ...args, paneState: fill() })
  for (const o of [{ imageOnly: true }, { holdHide: true }]) {
    const res = composeResearchLabels({ ...args, paneState: fill(o) })
    for (const p of ['paneA', 'paneB', 'paneDiff']) assert.deepEqual(codesIn(res[p]), [0])
  }
  assert.deepEqual(composeResearchLabels({ ...args, paneState: fill() }), shown)
})

test('composition handles NaN voxels, single voxels and wrong lengths', () => {
  const f = new Float32Array(size(DIMS)).fill(NaN)
  f[at(5, 5, 5)] = 1
  const { paneA, paneDiff } = composeResearchLabels({ dims: DIMS, predAMask: f, predBMask: f, paneState: fill({ style: 'outline' }) })
  assert.equal(countOf(paneA, L.PRED_A), 1)
  assert.equal(countOf(paneDiff, L.DIFF_COMMON), 1)
  assert.throws(() => composeResearchLabels({ dims: DIMS, predBMask: new Uint8Array(3) }), /predBMask has 3 voxels/)
  assert.throws(() => composeResearchLabels({ dims: [0, 1, 1] }), RangeError)
  assert.equal(countOf(outlineLabels(boxMask([2, 2, 2], [4, 4, 4]), DIMS), 1), 26)
})

// ---------------------------------------------------------------- intensity subtraction

test('intensity subtraction is B - A, separately labelled, and equals the local-mode diff on non-negative images', () => {
  const a = Float32Array.from({ length: 500 }, (_, i) => i % 50), b = a.map((v, i) => v + (i % 7))
  const res = computeIntensitySubtraction(a, b)
  assert.equal(res.mode, 'intensity')
  assert.equal(res.label, 'Image Intensity Subtraction')
  assert.equal(res.isPredictionDifference, false)
  assert.deepEqual(res.data, computeNormalizedDiff(a, b))
  assert.deepEqual(computeIntensitySubtraction(b, a).data, res.data.map((v) => -v))
  assert.equal(res.scale, 6)
})

test('intensity subtraction keeps negative (z-scored) and sparse differences, and ignores NaN', () => {
  const z = computeIntensitySubtraction(Float32Array.of(-2, -1, 0, NaN), Float32Array.of(-1, -1, 0, 5))
  assert.deepEqual([...z.data], [90, 0, 0, 0])
  const a = new Float32Array(200000), b = new Float32Array(200000)
  b[1] = 1000 // between sampled voxels (step 3)
  const sparse = computeIntensitySubtraction(a, b)
  assert.equal(sparse.scale, 1000)
  assert.equal(sparse.data[1], 90)
  assert.ok(computeIntensitySubtraction(a, a).data.every((v) => v === 0))
  assert.throws(() => computeIntensitySubtraction(a, new Float32Array(3)), RangeError)
  assert.throws(() => computeIntensitySubtraction(a, null), TypeError)
})

// ---------------------------------------------------------------- 3D overlap

const C = boxMask([4, 4, 3], [7, 6, 5]) // 4 x 3 x 3 = 36 voxels
const overlap = (predAMask, predBMask, o = {}) => computePredictionOverlap3D({ refMask: C, predAMask, predBMask, dims: DIMS, ...o })

test('identical predictions give Dice 1 and stay inside the target', () => {
  const r = overlap(C, C)
  assert.equal(r.status, 'computed'); assert.equal(r.reason, null); assert.equal(r.dice3d, 1)
  assert.deepEqual([r.intersectionVox, r.volAVox, r.volBVox, r.origOverlapVox, r.reconOverlapVox], [36, 36, 36, 36, 36])
  assert.deepEqual([r.origHit, r.reconHit, r.extendsOutsideTarget], [true, true, false])
})

test('Dice uses the full 3D masks: not clipped to C and not limited to one slice', () => {
  const a = boxMask([4, 4, 3], [5, 5, 4]) // 8 voxels, all inside C
  const b = boxMask([4, 4, 3], [5, 5, 8]) // 24 voxels, 12 inside C
  const r = overlap(a, b)
  assert.deepEqual([r.intersectionVox, r.volAVox, r.volBVox, r.reconOverlapVox], [8, 8, 24, 12])
  assert.equal(r.dice3d, 16 / 32) // clipped to C: 16/20; slice z=3 only: 1
  assert.deepEqual([r.extendsOutsideTarget, r.extendsOutsideTargetA, r.extendsOutsideTargetB], [true, false, true])
  // agreement outside C counts as well: 24 and 16 voxels sharing 16, of which only 12 lie inside C
  const both = overlap(b, boxMask([4, 4, 3], [5, 5, 6]))
  assert.deepEqual([both.intersectionVox, both.origOverlapVox, both.reconOverlapVox, both.dice3d], [16, 12, 12, 32 / 40])
})

test('disjoint paired hits score exactly 0 (computed, not missing)', () => {
  const r = overlap(boxMask([4, 4, 3], [4, 4, 3]), boxMask([7, 6, 5], [7, 6, 5]))
  assert.equal(r.status, 'computed'); assert.equal(r.outcome, 'both_hit'); assert.equal(r.dice3d, 0)
})

test('one-sided hits and double misses are ineligible with null Dice', () => {
  const empty = new Uint8Array(size(DIMS)), away = boxMask([0, 0, 0], [1, 1, 1])
  for (const [a, b, reason] of [[C, empty, 'orig_only'], [empty, C, 'recon_only'], [empty, empty, 'both_miss'], [away, away, 'both_miss']]) {
    const r = overlap(a, b)
    assert.equal(r.status, 'ineligible'); assert.equal(r.reason, reason); assert.equal(r.outcome, reason); assert.equal(r.dice3d, null)
  }
  const zeroThreshold = overlap(empty, empty, { minOverlapVox: 0 }) // must not turn an empty mask into a hit
  assert.equal(zeroThreshold.status, 'ineligible'); assert.equal(zeroThreshold.dice3d, null)
  assert.equal(overlap(C, boxMask([4, 4, 3], [4, 4, 3]), { minOverlapVox: 2 }).reason, 'orig_only')
})

test('missing masks are unavailable, unusable masks invalid: neither becomes a score or a miss', () => {
  const r = overlap(C, null)
  assert.equal(r.status, 'unavailable'); assert.equal(r.reason, 'missing_mask'); assert.deepEqual(r.missingMasks, ['predBMask'])
  for (const k of ['dice3d', 'origHit', 'reconHit', 'volAVox', 'extendsOutsideTarget']) assert.equal(r[k], null)
  assert.deepEqual(computePredictionOverlap3D({ dims: DIMS }).missingMasks, ['refMask', 'predAMask', 'predBMask'])
  assert.equal(overlap(C, new Uint8Array(5)).reason, 'predBMask_length_mismatch')
  const emptyRef = overlap(C, C, { refMask: new Uint8Array(size(DIMS)) })
  assert.deepEqual([emptyRef.status, emptyRef.reason, emptyRef.dice3d, emptyRef.origHit, emptyRef.extendsOutsideTarget], ['invalid', 'empty_reference_mask', null, null, null])
})

test('site comparison disables overlap even when identical masks are supplied', () => {
  const r = overlap(C, C, { comparisonMode: 'site_comparison' })
  assert.equal(r.status, 'disabled'); assert.equal(r.reason, 'different_physical_sites')
  assert.equal(r.dice3d, null); assert.equal(r.intersectionVox, null)
})

test('label ids restrict the target and the matched components in whole-scan maps', () => {
  const ref = boxMask([4, 4, 3], [5, 5, 4], { value: 5 }), pred = boxMask([4, 4, 3], [5, 5, 4], { value: 2 })
  boxMask([9, 8, 6], [10, 9, 7], { value: 6, into: ref }); boxMask([9, 8, 6], [10, 9, 7], { value: 3, into: pred })
  const r = computePredictionOverlap3D({ refMask: ref, predAMask: pred, predBMask: pred, dims: DIMS, refLabelId: 5, predALabelId: 2, predBLabelId: 2 })
  assert.deepEqual([r.refVox, r.volAVox, r.dice3d, r.extendsOutsideTarget], [8, 8, 1, false])
  assert.equal(computePredictionOverlap3D({ refMask: ref, predAMask: pred, predBMask: pred, dims: DIMS, refLabelId: 5 }).volAVox, 16)
})

test('stored vs recomputed: agreement, disagreement and states that cannot be compared', () => {
  const computed = { status: 'computed', dice3d: 0.80004 }
  const ok = compareStoredVsRecomputed({ value: 0.8, status: 'computed' }, computed)
  assert.equal(ok.agrees, true); assert.equal(ok.status, 'agree')
  const bad = compareStoredVsRecomputed(0.7, computed)
  assert.equal(bad.agrees, false); assert.equal(bad.status, 'disagree'); assert.equal(bad.stored, 0.7); assert.equal(bad.recomputed, 0.80004)
  assert.ok(Math.abs(bad.delta - 0.10004) < 1e-12)
  assert.equal(compareStoredVsRecomputed(0.7, computed, { tolerance: 0.2 }).agrees, true)

  const status = (s, r) => { const o = compareStoredVsRecomputed(s, r); return [o.status, o.agrees] }
  assert.deepEqual(status(null, computed), ['stored_missing', null])
  assert.deepEqual(status({ value: null, status: 'unavailable', reason: 'missing_mask' }, computed), ['stored_missing', null])
  assert.deepEqual(status(0.8, overlap(C, null)), ['recomputed_unavailable', null])
  assert.deepEqual(status(0.8, null), ['recomputed_unavailable', null])
  const oneSided = overlap(C, new Uint8Array(size(DIMS)))
  assert.deepEqual(status({ value: null, status: 'ineligible', reason: 'orig_only' }, oneSided), ['agree', true])
  assert.deepEqual(status({ value: null, status: 'ineligible', reason: 'recon_only' }, oneSided), ['status_mismatch', false])
  assert.deepEqual(status({ value: 0.5, status: 'computed' }, oneSided), ['status_mismatch', false])
  assert.deepEqual(status({ value: null, status: 'ineligible', reason: 'orig_only' }, computed), ['status_mismatch', false])
  assert.deepEqual(status(NaN, computed), ['status_mismatch', false])
})

// ---------------------------------------------------------------- crop & linking

test('crop is centred on the target and does not move or resize with the prediction', () => {
  const dims = [100, 100, 60], base = { targetCenterVox: [50, 40, 30], dims, pixDims: [1, 1, 2], cropMm: 40 }
  const bare = computeFixedCropBox({ ...base, plane: 'axial' })
  assert.deepEqual([bare.sliceIndex, bare.xMin, bare.xMax, bare.yMin, bare.yMax], [30, 30, 70, 20, 60])
  assert.deepEqual([bare.sliceMin, bare.sliceMax], [20, 40])
  assert.equal(bare.extendsOutsideCrop, false)
  const withPred = computeFixedCropBox({ ...base, predMask: boxMask([65, 40, 30], [80, 42, 31], { dims }) })
  for (const k of ['sliceIndex', 'xMin', 'xMax', 'yMin', 'yMax']) assert.equal(withPred[k], bare[k])

  const cor = computeFixedCropBox({ ...base, plane: 'coronal' })
  assert.deepEqual([cor.sliceIndex, cor.xMin, cor.xMax, cor.yMin, cor.yMax], [40, 30, 70, 20, 40])
  const sag = computeFixedCropBox({ ...base, plane: 'sagittal' })
  assert.deepEqual([sag.sliceIndex, sag.xMin, sag.xMax, sag.yMin, sag.yMax], [50, 20, 60, 20, 40])
  assert.deepEqual(computeFixedCropBox({ ...base, pixDims: [1, 1, 1, 2, 0, 0, 0, 0] }).min, bare.min) // NIfTI-style pixDims
})

test('out-of-crop prediction raises the edge indicator and fit-to-extent encloses all of it', () => {
  const dims = [100, 100, 60], base = { targetCenterVox: [50, 50, 30], dims, pixDims: [1, 1, 2], cropMm: 40 }
  const touching = computeFixedCropBox({ ...base, predMask: boxMask([45, 45, 28], [70, 50, 31], { dims }) })
  assert.equal(touching.extendsOutsideCrop, false)
  assert.deepEqual([touching.fullExtentBox.xMin, touching.fullExtentBox.xMax], [touching.xMin, touching.xMax])

  const out = computeFixedCropBox({ ...base, predMask: boxMask([45, 45, 28], [85, 50, 31], { dims }) })
  assert.equal(out.extendsOutsideCrop, true); assert.equal(out.extendsOutsideCropInPlane, true)
  assert.deepEqual(out.outOfCropDirections, ['+x'])
  const full = out.fullExtentBox
  assert.equal(full.xMax, 85); assert.equal((full.xMin + full.xMax) / 2, 50) // still centred on the target
  for (let a = 0; a < 3; a++) assert.ok(full.min[a] <= out.predBBox.min[a] && full.max[a] >= out.predBBox.max[a])

  const deep = computeFixedCropBox({ ...base, predMask: boxMask([50, 50, 30], [51, 51, 45], { dims }) })
  assert.equal(deep.extendsOutsideCrop, true); assert.equal(deep.extendsOutsideCropInPlane, false)
  assert.deepEqual(deep.outOfCropDirections, ['+z'])
  assert.ok(deep.fullExtentBox.sliceMax >= 45)
})

test('crop keeps the target centred at volume edges and rejects unusable input', () => {
  const r = computeFixedCropBox({ targetCenterVox: [2, 5, 4], dims: DIMS, pixDims: [1, 1, 1], cropMm: 10 })
  assert.equal((r.xMin + r.xMax) / 2, 2)
  assert.ok(r.xMin < 0); assert.equal(r.clamped.min[0], 0)
  for (const targetCenterVox of [null, [1, 2], [1, NaN, 2], [null, null, null]]) {
    assert.throws(() => computeFixedCropBox({ targetCenterVox, dims: DIMS }), RangeError)
  }
  assert.throws(() => computeFixedCropBox({ targetCenterVox: [1, 1, 1], dims: DIMS, cropMm: 0 }), RangeError)
  assert.throws(() => computeFixedCropBox({ targetCenterVox: [1, 1, 1], dims: DIMS, plane: 'oblique' }), RangeError)
})

test('crosshair linking: same world coordinate in Stage 1, relative target offset in Stage 2', () => {
  const dims = [100, 100, 60]
  assert.deepEqual(linkCrosshairCoords({ sourceVox: [10, 20, 30], linkMode: 'same_world_coord', dims }), [10, 20, 30])
  assert.deepEqual(linkCrosshairCoords({ sourceVox: [-4, 20, 99], dims }), [0, 20, 59])
  const s2 = { sourceTargetVox: [20, 30, 25], targetTargetVox: [70, 60, 40], linkMode: 'relative_target_offset', dims }
  assert.deepEqual(linkCrosshairCoords({ ...s2, sourceVox: [20, 30, 25] }), [70, 60, 40]) // target maps to target
  assert.deepEqual(linkCrosshairCoords({ ...s2, sourceVox: [23, 28, 26] }), [73, 58, 41])
  assert.deepEqual(linkCrosshairCoords({ ...s2, sourceVox: [73, 58, 41], sourceTargetVox: s2.targetTargetVox, targetTargetVox: s2.sourceTargetVox }), [23, 28, 26])
  assert.deepEqual(linkCrosshairCoords({ ...s2, sourceVox: [80, 30, 0] }), [99, 60, 15]) // clamped to dims
  assert.throws(() => linkCrosshairCoords({ ...s2, sourceVox: [1, 1, 1], targetTargetVox: null }), RangeError)
  assert.throws(() => linkCrosshairCoords({ sourceVox: [1, NaN, 1], dims }), RangeError)
  assert.throws(() => linkCrosshairCoords({ sourceVox: [1, 1, 1], linkMode: 'nope', dims }), RangeError)
})

// ---------------------------------------------------------------- volume cache

test('cache evicts least recently used volumes and never exceeds maxBytes', async () => {
  const sizes = { a: 40, b: 40, c: 40, huge: 500 }
  const cache = createVolumeCache({ maxBytes: 100, loader: async (id) => ({ hdr: {}, img: new Uint8Array(sizes[id]) }) })
  await cache.load('a'); await cache.load('b'); await cache.load('a') // a becomes most recent
  await cache.load('c')
  assert.deepEqual(['a', 'b', 'c'].map(cache.has), [true, false, true])
  const huge = await cache.load('huge') // returned but not stored
  assert.equal(huge.img.length, 500); assert.equal(cache.has('huge'), false)
  const s = cache.stats()
  assert.deepEqual([s.entries, s.bytes, s.hits, s.misses, s.evictions, s.inflight], [2, 80, 1, 4, 1, 0])
  cache.clear()
  assert.equal(cache.stats().bytes, 0)
})

test('cache measures custom volume shapes and rejects unbounded or invalid configuration', async () => {
  const cache = createVolumeCache({ maxBytes: 100, loader: async () => ({ data: new Float32Array(10), mask: new Uint8Array(10) }) })
  await cache.load('a'); assert.equal(cache.stats().bytes, 50)
  for (const maxBytes of [NaN, Infinity, -1]) assert.throws(() => createVolumeCache({ maxBytes, loader: async () => 1 }), RangeError)
  assert.throws(() => createVolumeCache({}), TypeError)
  await assert.rejects(cache.load(null), TypeError)
})

test('concurrent loads of one asset share a single loader call; failures are not cached', async () => {
  const m = manualLoader(), cache = createVolumeCache({ loader: m.loader })
  const p = [cache.load('a'), cache.load('a')]
  await tick()
  assert.equal(m.calls.length, 1); assert.equal(cache.stats().deduped, 1)
  const vol = new Uint8Array(4); m.calls[0].resolve(vol)
  assert.deepEqual((await Promise.all(p)).map((v) => v === vol), [true, true])

  const bad = cache.load('x'); await tick(); m.calls[1].reject(new Error('disk'))
  await assert.rejects(bad, /disk/)
  const retry = cache.load('x'); await tick(); m.calls[2].resolve(vol)
  assert.equal(await retry, vol)
  const throwing = createVolumeCache({ loader: async () => vol, sizeOf: () => { throw new Error('size') } })
  await assert.rejects(throwing.load('a'), /size/) // must reject, not hang
})

test('a newer generation rejects slow older loads, aborts their loader and never stores them', async () => {
  const m = manualLoader(), cache = createVolumeCache({ loader: m.loader })
  const g1 = cache.nextGeneration(), old = cache.load('old', { generation: g1 })
  await tick()
  const g2 = cache.nextGeneration(), fresh = cache.load('new', { generation: g2 })
  await assert.rejects(old, isStale)
  assert.equal(m.calls[0].signal.aborted, true)
  assert.equal(cache.isCurrent(g1), false); assert.equal(cache.isCurrent(g2), true)
  await tick()
  const vol = new Uint8Array(2); m.calls[1].resolve(vol); assert.equal(await fresh, vol)
  m.calls[0].resolve(new Uint8Array(9)); await tick() // a loader that ignored its signal finishes late
  assert.equal(cache.has('old'), false); assert.equal(cache.has('new'), true)
  await assert.rejects(cache.load('new', { generation: g1 }), isStale) // even a cached hit is refused when stale
})

test('a new generation needing the same asset keeps the running load; other channels are unaffected', async () => {
  const m = manualLoader(), cache = createVolumeCache({ loader: m.loader })
  const old = cache.load('img', { generation: 1 }), side = cache.load('thumb', { generation: 1, channel: 'thumbs' })
  await tick()
  const next = cache.load('img', { generation: 2 })
  await assert.rejects(old, isStale)
  await tick()
  assert.deepEqual(m.ids(), ['img', 'thumb']) // not restarted
  assert.equal(m.calls[0].signal.aborted, false); assert.equal(m.calls[1].signal.aborted, false)
  const v = new Uint8Array(1); m.calls[0].resolve(v); m.calls[1].resolve(v)
  assert.equal(await next, v); assert.equal(await side, v)
})

test('AbortSignal cancels one waiter; the loader stops only when nobody waits', async () => {
  const m = manualLoader(), cache = createVolumeCache({ loader: m.loader })
  const c1 = new AbortController(), c2 = new AbortController()
  const p1 = cache.load('a', { signal: c1.signal }), p2 = cache.load('a', { signal: c2.signal })
  await tick()
  c1.abort(); await assert.rejects(p1, isAbort); await tick()
  assert.equal(m.calls[0].signal.aborted, false)
  c2.abort(); await assert.rejects(p2, isAbort); await tick()
  assert.equal(m.calls[0].signal.aborted, true); assert.equal(cache.stats().inflight, 0)
  await assert.rejects(cache.load('a', { signal: c1.signal }), isAbort)
  assert.equal(m.calls.length, 1); assert.equal(cache.stats().canceled, 3)
})

test('invalidate and clear discard in-flight loads instead of returning or storing old bytes', async () => {
  for (const discard of [(c) => c.invalidate('a'), (c) => c.clear()]) {
    const m = manualLoader(), cache = createVolumeCache({ loader: m.loader })
    const old = cache.load('a'); await tick()
    discard(cache)
    const fresh = cache.load('a')
    await assert.rejects(old, isStale); await tick()
    assert.equal(m.calls.length, 2) // the new request does not join the discarded one
    m.calls[0].resolve(new Uint8Array([1])); await tick()
    assert.equal(cache.has('a'), false)
    const v = new Uint8Array([2]); m.calls[1].resolve(v)
    assert.equal(await fresh, v); assert.equal(cache.peek('a'), v)
  }
})

test('prefetch is sequential, skips cached and missing ids, reports failures and is replaced by a new batch', async () => {
  const seen = [], cache = createVolumeCache({ loader: async (id) => { seen.push(id); if (id === 'bad') throw new Error('x'); return new Uint8Array(1) } })
  await cache.load('a')
  assert.deepEqual(await cache.prefetch(['a', null, 'bad', 'b']), { loaded: 1, skipped: 2, failed: 1, canceled: 0 })
  assert.deepEqual(seen, ['a', 'bad', 'b'])
  assert.equal(cache.has('b'), true)

  const m = manualLoader(), slow = createVolumeCache({ loader: m.loader })
  const first = slow.prefetch(['p', 'q']); await tick()
  const user = slow.load('p') // the user opens the case being prefetched
  const second = slow.prefetch([]); await tick()
  assert.equal(m.calls[0].signal.aborted, false) // still needed by the user
  m.calls[0].resolve(new Uint8Array(1)); await user
  assert.deepEqual(await first, { loaded: 0, skipped: 0, failed: 0, canceled: 2 }); await second
  assert.deepEqual(m.ids(), ['p'])
})

test('100 rapid model switches with random load times never deliver a stale volume', async () => {
  const cache = createVolumeCache({
    maxBytes: 64, loader: async (id) => { await new Promise((r) => setTimeout(r, (id * 7) % 5)); return Uint8Array.of(id) }
  })
  let shown = null, staleShown = 0, canceled = 0
  const jobs = []
  for (let i = 0; i < 100; i++) {
    const g = cache.nextGeneration()
    jobs.push(cache.load(i, { generation: g }).then(
      (v) => { if (!cache.isCurrent(g)) staleShown++; shown = v[0] },
      (e) => { assert.ok(isCanceledLoad(e)); canceled++ }))
    if (i % 3 === 0) await tick()
  }
  await Promise.all(jobs)
  assert.equal(shown, 99); assert.equal(staleShown, 0); assert.ok(canceled > 0)
  assert.equal(cache.stats().inflight, 0)
})

// ---------------------------------------------------------------- thumbnails

test('thumbnail key is deterministic and changes with every input', () => {
  const base = {
    assetHashA: 'a1', assetHashB: 'b1', maskHashA: 'ma', maskHashB: 'mb', refHash: 'r', targetCenterVox: [1, 2, 3],
    plane: 'axial', wlMin: 0, wlMax: 100, overlayFlags: { showRef: true, showPred: true }, cropMm: 40
  }
  const key = makeThumbnailKey(base)
  assert.equal(typeof key, 'string')
  assert.equal(makeThumbnailKey({ ...structuredClone(base), overlayFlags: { showPred: true, showRef: true }, targetCenterVox: Int16Array.of(1, 2, 3) }), key)
  const changes = {
    assetHashA: 'a2', assetHashB: 'b2', maskHashA: 'mx', maskHashB: null, refHash: 'r2', targetCenterVox: [1, 2, 4], plane: 'coronal',
    wlMin: 1, wlMax: 101, overlayFlags: { showRef: false, showPred: true }, cropMm: 41, outSize: 128, refLabelId: 5
  }
  const keys = Object.entries(changes).map(([k, v]) => makeThumbnailKey({ ...base, [k]: v }))
  assert.equal(new Set([key, ...keys]).size, keys.length + 1)
  assert.notEqual(makeThumbnailKey({ ...base, maskHashA: 'mb', maskHashB: 'ma' }), key) // swapped panes
  assert.notEqual(makeThumbnailKey({ ...base, maskHashA: '~' }), makeThumbnailKey({ ...base, maskHashA: null }))
})

const RED = [255, 0, 0], GREEN = [0, 255, 0], EDGE = [0, 0, 255]
const pixels = (t, c) => {
  const out = []
  for (let o = 0; o < t.width * t.height; o++) if (c.every((v, k) => t.rgba[o * 4 + k] === v)) out.push([o % t.width, Math.floor(o / t.width)])
  return out
}
const thumb = (o) => renderCropThumbnailRGBA({ dims: DIMS, pixDims: [1, 1, 1], targetCenterVox: [5, 5, 4], cropMm: 5, outSize: 5, predColorRgb: RED, refColorRgb: GREEN, edgeColorRgb: EDGE, edgeWidth: 1, ...o })

test('thumbnail samples the target slice with window, orientation and opaque black padding', () => {
  const imgVol = new Float32Array(size(DIMS)); imgVol[at(5, 5, 4)] = 50; imgVol[at(6, 7, 4)] = 100; imgVol[at(5, 5, 3)] = 100
  const t = thumb({ imgVol, wlMin: 0, wlMax: 100 })
  assert.ok(t.rgba instanceof Uint8ClampedArray); assert.equal(t.rgba.length, 100); assert.equal(t.sliceIndex, 4)
  const g = (x, y) => t.rgba[(x + y * 5) * 4]
  assert.equal(g(2, 2), 128)
  assert.equal(g(3, 0), 255) // y + 2 at the top row
  assert.ok(t.rgba.every((v, i) => i % 4 !== 3 || v === 255))
  const corner = thumb({ imgVol: new Float32Array(size(DIMS)).fill(1), targetCenterVox: [0, 0, 4] })
  assert.equal(corner.rgba[0], 0); assert.equal(corner.rgba[2 * 4], 255)
})

test('thumbnail overlays honour switches, keep the prediction out when hidden and never recentre on it', () => {
  const refMask = boxMask([5, 5, 4], [5, 5, 4]), predMask = boxMask([6, 5, 4], [6, 5, 4])
  const t = thumb({ refMask, predMask })
  assert.deepEqual(pixels(t, GREEN), [[2, 2]]); assert.deepEqual(pixels(t, RED), [[3, 2]])
  assert.deepEqual(pixels(thumb({ refMask, predMask, showPred: false }), RED), [])
  assert.deepEqual(pixels(thumb({ refMask, predMask, showRef: false }), GREEN), [])
})

test('thumbnail marks the crop edges where the prediction continues', () => {
  const t = thumb({ predMask: boxMask([5, 5, 4], [10, 5, 4]) })
  assert.equal(t.extendsOutsideCrop, true); assert.deepEqual(t.edges, ['right'])
  assert.deepEqual(pixels(t, EDGE).map(([x]) => x), [4, 4, 4, 4, 4])
  assert.deepEqual(thumb({ predMask: boxMask([5, 5, 4], [10, 5, 4]), flipU: true }).edges, ['left'])
  assert.deepEqual(thumb({ predMask: boxMask([5, 5, 4], [5, 10, 4]) }).edges, ['top'])
  const through = thumb({ predMask: boxMask([5, 5, 4], [5, 5, 8]) })
  assert.equal(through.extendsOutsideCrop, true); assert.deepEqual(through.edges, [])
  assert.deepEqual(pixels(thumb({ predMask: boxMask([5, 5, 4], [10, 5, 4]), showPred: false }), EDGE), [])
})

test('thumbnail is physically square for anisotropic voxels', () => {
  const dims = [41, 41, 21], predMask = boxMask([15, 20, 9], [25, 20, 11], { dims }) // 11 mm wide, 3 x 4 = 12 mm tall
  const t = renderCropThumbnailRGBA({ predMask, dims, pixDims: [1, 1, 4], targetCenterVox: [20, 20, 10], plane: 'coronal', cropMm: 40, outSize: 80, predColorRgb: RED })
  const p = pixels(t, RED), span = (k) => Math.max(...p.map((q) => q[k])) - Math.min(...p.map((q) => q[k])) + 1
  assert.equal(span(0), 22); assert.equal(span(1), 24) // 2 px per mm on both axes
})

test('a single-voxel hit survives downsampling at every position', () => {
  const dims = [61, 61, 3]
  for (const flipU of [false, true]) {
    for (let x = 10; x <= 50; x++) {
      const predMask = new Uint8Array(size(dims)); predMask[at(x, 60 - x, 1, dims)] = 1
      const t = renderCropThumbnailRGBA({ predMask, dims, pixDims: [1, 1, 1], targetCenterVox: [30, 30, 1], cropMm: 40, outSize: 16, flipU, predColorRgb: RED })
      assert.equal(t.extendsOutsideCrop, false)
      assert.ok(pixels(t, RED).length >= 1, `voxel x=${x} flipU=${flipU} vanished`)
    }
  }
})

// ---------------------------------------------------------------- grid compatibility

test('grid check accepts matching assets across manifest and NIfTI headers and explains every rejection', () => {
  const eye = (tx = 0) => [[1, 0, 0, tx], [0, 1, 0, 0], [0, 0, 1, 0], [0, 0, 0, 1]]
  const asset = (o = {}) => ({ dims: [10, 11, 12], affine: eye(), spatial_units: 'mm', ...o })
  const hdr = (o = {}) => ({ dims: [3, 10, 11, 12, 1, 1, 1, 1], affine: eye(), xyzt_units: 10, ...o })
  const check = (a, b) => { const r = checkAssetGridCompat(a, b); return [r.compatible, r.reason] }
  assert.deepEqual(checkAssetGridCompat(asset(), { hdr: hdr() }), { compatible: true, reason: null, dimsA: [10, 11, 12], dimsB: [10, 11, 12] })
  assert.deepEqual(check(asset({ dims: Int16Array.of(10, 11, 12) }), hdr()), [true, null])
  assert.deepEqual(check(asset(), asset({ affine: eye(0.0005) })), [true, null])
  assert.deepEqual(check(asset(), asset({ affine: eye(0.5) })), [false, 'affine_mismatch'])
  assert.deepEqual(check(asset(), asset({ dims: [10, 11, 13] })), [false, 'shape_mismatch'])
  assert.deepEqual(check(asset(), asset({ affine: undefined })), [false, 'missing_affine'])
  assert.deepEqual(check(asset(), asset({ spatial_units: 'um' })), [false, 'affine_mismatch'])
  assert.deepEqual(check(asset(), null), [false, 'missing_header'])
  assert.deepEqual(check(asset(), {}), [false, 'missing_header'])
})
