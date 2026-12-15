// Research Mode imaging engine (contract research-review/1.0, Owner B).
// Every export is a pure function or a self-contained object with no DOM dependency, so node:test can
// verify it directly. Volumes are flat typed arrays in NIfTI order: index = x + y*nx + z*nx*ny.
// Masks: any finite non-zero voxel is foreground (NaN is background) unless a label id is given explicitly.
// Images: callers pass calibrated intensities; NIfTI scl_slope / scl_inter are not applied here.

import { validateSameGrid, shapeOfHdr } from '../local_loader.js'

// ---------------------------------------------------------------- label codes & colours

export const RESEARCH_LABEL_CODES = Object.freeze({
  BG: 0, REF: 1, PRED_A: 2, PRED_B: 3, DIFF_A_ONLY: 4, DIFF_B_ONLY: 5, DIFF_COMMON: 6, SEL_OUTLINE: 7
})
const L = RESEARCH_LABEL_CODES

// Picked so every pair is >= 100 apart in RGB space (checked by tests); A[0] = 0 keeps background transparent.
export const RESEARCH_LABEL_COLORS = Object.freeze({
  [L.BG]: [0, 0, 0],
  [L.REF]: [50, 220, 160], // reference target C (teal green)
  [L.PRED_A]: [255, 90, 90], // prediction on condition A, e.g. original R (coral)
  [L.PRED_B]: [80, 160, 255], // prediction on condition B, e.g. reconstructed S (sky blue)
  [L.DIFF_A_ONLY]: [255, 40, 200], // magenta
  [L.DIFF_B_ONLY]: [0, 230, 255], // cyan
  [L.DIFF_COMMON]: [255, 230, 60], // yellow
  [L.SEL_OUTLINE]: [255, 255, 255] // white ring around the selected target
})

const DEFAULT_LABEL_NAMES = Object.freeze({
  [L.BG]: 'background',
  [L.REF]: 'Reference',
  [L.PRED_A]: 'Prediction A',
  [L.PRED_B]: 'Prediction B',
  [L.DIFF_A_ONLY]: 'Diff: A only',
  [L.DIFF_B_ONLY]: 'Diff: B only',
  [L.DIFF_COMMON]: 'Diff: common',
  [L.SEL_OUTLINE]: 'Selection'
})

// Raw Niivue ColorMap ({R,G,B,A,I,labels}) for NVImage.setColormapLabel() / cmapper.makeLabelLut().
// Names are neutral by default; the UI passes condition labels from the manifest (config-driven).
export function researchLabelColorMap({ labels = {} } = {}) {
  const I = Object.values(L).sort((a, b) => a - b)
  return {
    R: I.map((i) => RESEARCH_LABEL_COLORS[i][0]),
    G: I.map((i) => RESEARCH_LABEL_COLORS[i][1]),
    B: I.map((i) => RESEARCH_LABEL_COLORS[i][2]),
    A: I.map((i) => (i === L.BG ? 0 : 255)),
    I,
    labels: I.map((i) => String(labels[i] ?? DEFAULT_LABEL_NAMES[i]))
  }
}

// ---------------------------------------------------------------- geometry helpers

function assertDims(dims) {
  if (!dims || dims.length < 3 || ![0, 1, 2].every((k) => Number.isInteger(dims[k]) && dims[k] > 0)) {
    throw new RangeError(`dims must be three positive integers, got ${JSON.stringify(dims)}`)
  }
  return [dims[0], dims[1], dims[2]]
}

function voxelCount(dims) {
  const [nx, ny, nz] = assertDims(dims)
  return nx * ny * nz
}

function checkLen(arr, N, name) {
  if (arr != null && arr.length !== N) throw new RangeError(`${name} has ${arr.length} voxels, expected ${N}`)
}

// Strict: null / strings are rejected instead of being coerced to voxel 0.
function assertVox(v, name) {
  if (!v || v.length < 3 || ![0, 1, 2].every((k) => Number.isFinite(v[k]))) {
    throw new RangeError(`${name} must be three finite numbers, got ${JSON.stringify(v)}`)
  }
  return [v[0], v[1], v[2]]
}

// Accepts [dx,dy,dz] (manifest assets) or NIfTI-style [qfac,dx,dy,dz,...].
export function normalizePixDims(pixDims) {
  if (!pixDims) return [1, 1, 1]
  const raw = pixDims.length >= 4 ? [pixDims[1], pixDims[2], pixDims[3]] : [pixDims[0], pixDims[1], pixDims[2]]
  return raw.map((v) => {
    const a = Math.abs(Number(v))
    return Number.isFinite(a) && a > 0 ? a : 1
  })
}

const PLANE_AXES = Object.freeze({
  axial: Object.freeze({ u: 0, v: 1, slice: 2 }),
  coronal: Object.freeze({ u: 0, v: 2, slice: 1 }),
  sagittal: Object.freeze({ u: 1, v: 2, slice: 0 })
})
const AXIS_NAMES = ['x', 'y', 'z']

export function planeAxes(plane = 'axial') {
  const ax = PLANE_AXES[plane]
  if (!ax) throw new RangeError(`unknown plane '${plane}' (expected axial | coronal | sagittal)`)
  return ax
}

function isOn(v, labelId) {
  return labelId == null ? v !== 0 && v === v : v === labelId // v === v rejects NaN
}

function binarize(mask, labelId = null) {
  const out = new Uint8Array(mask.length)
  for (let i = 0; i < mask.length; i++) out[i] = isOn(mask[i], labelId) ? 1 : 0
  return out
}

// Same rule as main.js toOutline(): keep voxels whose 6-neighbourhood leaves the label (or the volume).
export function outlineLabels(src, dims) {
  const [nx, ny, nz] = assertDims(dims)
  const sy = nx, sz = nx * ny, out = new Uint8Array(src.length)
  for (let z = 0; z < nz; z++) {
    for (let y = 0; y < ny; y++) {
      for (let x = 0; x < nx; x++) {
        const i = x + y * sy + z * sz, v = src[i]
        if (!v) continue
        if (x === 0 || y === 0 || z === 0 || x === nx - 1 || y === ny - 1 || z === nz - 1 ||
          src[i - 1] !== v || src[i + 1] !== v || src[i - sy] !== v || src[i + sy] !== v ||
          src[i - sz] !== v || src[i + sz] !== v) out[i] = v
      }
    }
  }
  return out
}

export function computeMaskBBox(mask, dims, labelId = null) {
  const [nx, ny] = assertDims(dims)
  checkLen(mask, voxelCount(dims), 'mask')
  const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity]
  let count = 0
  const sz = nx * ny
  for (let i = 0; i < mask.length; i++) {
    if (!isOn(mask[i], labelId)) continue
    const z = Math.floor(i / sz), rem = i - z * sz, y = Math.floor(rem / nx), x = rem - y * nx
    if (x < min[0]) min[0] = x
    if (x > max[0]) max[0] = x
    if (y < min[1]) min[1] = y
    if (y > max[1]) max[1] = y
    if (z < min[2]) min[2] = z
    if (z > max[2]) max[2] = z
    count++
  }
  return count ? { min, max, count } : null
}

// Wraps local_loader.validateSameGrid (shape + affine within 0.001 mm at the grid corners).
// Accepts NIfTI headers ({dims:[3,nx,ny,nz,...], affine, xyzt_units}) or manifest asset metadata
// ({dims:[nx,ny,nz], affine, spatial_units}). Never resamples; the caller must reject mismatches.
const UNIT_CODES = { m: 1, meter: 1, mm: 2, um: 3, micron: 3 }
function toHdr(meta) {
  if (!meta) return null
  if (meta.hdr) return meta.hdr
  if (!meta.dims || meta.dims.length < 3) return null
  if (meta.dims.length === 3) {
    return { dims: [3, ...meta.dims, 1, 1, 1, 1], affine: meta.affine, xyzt_units: UNIT_CODES[meta.spatial_units] ?? 2 }
  }
  return meta
}
export function checkAssetGridCompat(a, b) {
  const hdrA = toHdr(a), hdrB = toHdr(b)
  if (!hdrA || !hdrB) return { compatible: false, reason: 'missing_header', dimsA: null, dimsB: null }
  const dimsA = shapeOfHdr(hdrA), dimsB = shapeOfHdr(hdrB)
  if (validateSameGrid(hdrA, hdrB)) return { compatible: true, reason: null, dimsA, dimsB }
  let reason = 'affine_mismatch'
  if (dimsA.some((d, k) => d !== dimsB[k])) reason = 'shape_mismatch'
  else if (!hdrA.affine || !hdrB.affine) reason = 'missing_affine'
  return { compatible: false, reason, dimsA, dimsB }
}

// ---------------------------------------------------------------- pane state & label composition

const PANE_DEFAULTS = Object.freeze({
  showRef: true, showPredA: true, showPredB: true, showDiff: false, diffMode: 'prediction',
  imageOnly: false, holdHide: false, style: 'outline', opacity: 0.85
})
const DIFF_MODES = ['prediction', 'intensity']
const STYLES = ['outline', 'fill']
const PANES = ['paneA', 'paneB', 'paneDiff']

function checkStyle(s) {
  if (!STYLES.includes(s)) throw new RangeError(`style must be 'outline' | 'fill', got '${s}'`)
  return s
}

// Fresh, independent switch object. `style` is one value for all panes or { paneA, paneB, paneDiff }.
export function createPaneState(overrides) {
  const s = { ...PANE_DEFAULTS }
  overrides = overrides || {}
  for (const k of ['showRef', 'showPredA', 'showPredB', 'showDiff', 'imageOnly', 'holdHide']) {
    if (overrides[k] !== undefined) s[k] = !!overrides[k]
  }
  if (overrides.diffMode !== undefined) {
    if (!DIFF_MODES.includes(overrides.diffMode)) throw new RangeError(`diffMode must be 'prediction' | 'intensity', got '${overrides.diffMode}'`)
    s.diffMode = overrides.diffMode
  }
  if (overrides.style !== undefined) {
    const st = overrides.style
    if (st && typeof st === 'object') {
      s.style = Object.fromEntries(PANES.map((p) => [p, checkStyle(st[p] ?? PANE_DEFAULTS.style)]))
    } else s.style = checkStyle(st)
  }
  if (overrides.opacity !== undefined) {
    const o = Number(overrides.opacity)
    if (!Number.isFinite(o)) throw new RangeError(`opacity must be a finite number, got ${overrides.opacity}`)
    s.opacity = Math.min(1, Math.max(0, o))
  }
  return s
}

function styleFor(ps, pane) {
  return typeof ps.style === 'object' ? ps.style[pane] : ps.style
}

function paint(dst, layer, code) {
  if (!layer) return
  for (let i = 0; i < dst.length; i++) if (layer[i]) dst[i] = code
}

// Ring of voxels just outside the selected target, drawn in-plane (default axial) or in 3D (26-neighbourhood).
function selectionRing(sel, dims, plane, width, labelId) {
  const [nx, ny, nz] = dims, sz = nx * ny
  const ring = new Uint8Array(sel.length)
  const r = Math.max(1, Math.round(width))
  let fixed = -1
  if (plane !== '3d') fixed = planeAxes(plane).slice
  for (let i = 0; i < sel.length; i++) {
    if (!isOn(sel[i], labelId)) continue
    const z = Math.floor(i / sz), rem = i - z * sz, y = Math.floor(rem / nx), x = rem - y * nx
    const rx = fixed === 0 ? 0 : r, ry = fixed === 1 ? 0 : r, rz = fixed === 2 ? 0 : r
    for (let dz = -rz; dz <= rz; dz++) {
      const zz = z + dz
      if (zz < 0 || zz >= nz) continue
      for (let dy = -ry; dy <= ry; dy++) {
        const yy = y + dy
        if (yy < 0 || yy >= ny) continue
        for (let dx = -rx; dx <= rx; dx++) {
          const xx = x + dx
          if (xx < 0 || xx >= nx) continue
          const j = xx + yy * nx + zz * sz
          if (!isOn(sel[j], labelId)) ring[j] = 1
        }
      }
    }
  }
  return ring
}

// Builds three independent label volumes. Pane A only ever sees REF + prediction A, pane B only REF +
// prediction B; the difference pane only the 3-class prediction difference. Within a pane, PRED wins over
// REF where they coincide. The selection ring is written only onto background voxels, so it never hides
// a visible mask voxel. Missing masks are never treated as empty in the difference pane.
export function composeResearchLabels({
  dims, refMask = null, predAMask = null, predBMask = null, paneState, selectedTargetMask = null,
  refLabelId = null, selectedLabelId = null, selectionPlane = 'axial', selectionRingVox = 1
} = {}) {
  const N = voxelCount(dims)
  checkLen(refMask, N, 'refMask'); checkLen(predAMask, N, 'predAMask'); checkLen(predBMask, N, 'predBMask')
  checkLen(selectedTargetMask, N, 'selectedTargetMask')
  const ps = createPaneState(paneState)
  const paneA = new Uint8Array(N), paneB = new Uint8Array(N), paneDiff = new Uint8Array(N)
  if (ps.imageOnly || ps.holdHide) return { paneA, paneB, paneDiff, diffStatus: 'hidden' }

  const layer = (mask, labelId, pane) => {
    if (!mask) return null
    const bin = binarize(mask, labelId)
    return styleFor(ps, pane) === 'outline' ? outlineLabels(bin, dims) : bin
  }
  if (ps.showRef && refMask) {
    paint(paneA, layer(refMask, refLabelId, 'paneA'), L.REF)
    paint(paneB, layer(refMask, refLabelId, 'paneB'), L.REF)
  }
  if (ps.showPredA) paint(paneA, layer(predAMask, null, 'paneA'), L.PRED_A)
  if (ps.showPredB) paint(paneB, layer(predBMask, null, 'paneB'), L.PRED_B)

  let diffStatus = 'hidden'
  if (ps.showDiff && ps.diffMode === 'intensity') diffStatus = 'intensity_mode'
  else if (ps.showDiff && (!predAMask || !predBMask)) diffStatus = 'unavailable'
  else if (ps.showDiff) {
    for (let i = 0; i < N; i++) {
      const a = isOn(predAMask[i], null), b = isOn(predBMask[i], null)
      paneDiff[i] = a ? (b ? L.DIFF_COMMON : L.DIFF_A_ONLY) : (b ? L.DIFF_B_ONLY : L.BG)
    }
    if (styleFor(ps, 'paneDiff') === 'outline') paneDiff.set(outlineLabels(paneDiff, dims))
    diffStatus = 'shown'
  }

  if (selectedTargetMask) {
    const ring = selectionRing(selectedTargetMask, assertDims(dims), selectionPlane, selectionRingVox, selectedLabelId)
    for (const pane of [paneA, paneB, paneDiff]) {
      for (let i = 0; i < N; i++) if (ring[i] && pane[i] === L.BG) pane[i] = L.SEL_OUTLINE
    }
  }
  return { paneA, paneB, paneDiff, diffStatus }
}

// Separately labelled "Image Intensity Subtraction" (B minus A), never a prediction-mask difference.
// Same ±90 display scaling as local_loader.computeNormalizedDiff, but that helper zeroes voxels where both
// images are <= 0, which would hide real differences in z-scored images; here every finite pair counts.
// Display value / 90 * scale gives back the intensity difference (except where clipped).
export function computeIntensitySubtraction(imgA, imgB) {
  if (!imgA || !imgB) throw new TypeError('computeIntensitySubtraction needs two image volumes')
  if (imgA.length !== imgB.length) throw new RangeError(`image lengths differ: ${imgA.length} vs ${imgB.length}`)
  const n = imgA.length, raw = new Float32Array(n), sample = []
  const step = Math.max(1, Math.floor(n / 65536))
  let maxAbs = 0
  for (let i = 0; i < n; i++) {
    const d = imgB[i] - imgA[i]
    if (!Number.isFinite(d) || d === 0) continue
    raw[i] = d
    const m = Math.abs(d)
    if (m > maxAbs) maxAbs = m
    if (i % step === 0) sample.push(m)
  }
  sample.sort((a, b) => a - b)
  // A sparse difference can fall between sampled voxels: fall back to the true maximum.
  const scale = maxAbs === 0 ? 1 : Math.max(sample.length ? sample[Math.floor(0.99 * (sample.length - 1))] : maxAbs, 1e-5)
  const data = new Int16Array(n)
  for (let i = 0; i < n; i++) data[i] = Math.min(127, Math.max(-127, Math.round((raw[i] / scale) * 90)))
  return {
    mode: 'intensity',
    label: 'Image Intensity Subtraction',
    isPredictionDifference: false,
    direction: 'B - A',
    scaling: 'robust p99 of |B - A| mapped to ±90, Int16 clipped to ±127',
    scale,
    data
  }
}

// ---------------------------------------------------------------- independent 3D overlap

export const OVERLAP_STATUS = Object.freeze({
  COMPUTED: 'computed', INELIGIBLE: 'ineligible', UNAVAILABLE: 'unavailable', DISABLED: 'disabled', INVALID: 'invalid'
})

function outcomeOf(origHit, reconHit) {
  if (origHit && reconHit) return 'both_hit'
  if (origHit) return 'orig_only'
  if (reconHit) return 'recon_only'
  return 'both_miss'
}

// Dice 2|R∩S|/(|R|+|S|) over the full native-grid prediction masks: no clipping to C, no slice restriction.
// Eligible only when both predictions touch C with >= minOverlapVox voxels.
// For whole-scan component maps pass predALabelId / predBLabelId (the matched component); otherwise every
// foreground voxel in the prediction mask is counted.
export function computePredictionOverlap3D({
  refMask, predAMask, predBMask, dims, comparisonMode = 'co_located', refLabelId = null,
  predALabelId = null, predBLabelId = null, minOverlapVox = 1
} = {}) {
  const res = {
    status: null, reason: null, comparisonMode, outcome: null, dice3d: null,
    intersectionVox: null, volAVox: null, volBVox: null, refVox: null,
    origOverlapVox: null, reconOverlapVox: null, origHit: null, reconHit: null,
    extendsOutsideTarget: null, extendsOutsideTargetA: null, extendsOutsideTargetB: null, missingMasks: []
  }
  if (comparisonMode === 'site_comparison') {
    return { ...res, status: OVERLAP_STATUS.DISABLED, reason: 'different_physical_sites' }
  }
  const N = voxelCount(dims)
  const missing = [['refMask', refMask], ['predAMask', predAMask], ['predBMask', predBMask]].filter(([, m]) => m == null).map(([k]) => k)
  if (missing.length) return { ...res, status: OVERLAP_STATUS.UNAVAILABLE, reason: 'missing_mask', missingMasks: missing }
  for (const [k, m] of [['refMask', refMask], ['predAMask', predAMask], ['predBMask', predBMask]]) {
    if (m.length !== N) return { ...res, status: OVERLAP_STATUS.INVALID, reason: `${k}_length_mismatch` }
  }

  let refVox = 0, volA = 0, volB = 0, inter = 0, ovA = 0, ovB = 0, outA = false, outB = false
  for (let i = 0; i < N; i++) {
    const c = isOn(refMask[i], refLabelId), a = isOn(predAMask[i], predALabelId), b = isOn(predBMask[i], predBLabelId)
    if (c) refVox++
    if (a) { volA++; if (c) ovA++; else outA = true }
    if (b) { volB++; if (c) ovB++; else outB = true }
    if (a && b) inter++
  }
  const need = Math.max(1, Number(minOverlapVox) || 1) // a zero threshold would turn an empty mask into a hit
  const origHit = ovA >= need, reconHit = ovB >= need
  Object.assign(res, {
    intersectionVox: inter, volAVox: volA, volBVox: volB, refVox, origOverlapVox: ovA, reconOverlapVox: ovB,
    origHit, reconHit, outcome: outcomeOf(origHit, reconHit),
    extendsOutsideTarget: outA || outB, extendsOutsideTargetA: outA, extendsOutsideTargetB: outB
  })
  if (refVox === 0) {
    return {
      ...res, status: OVERLAP_STATUS.INVALID, reason: 'empty_reference_mask', origHit: null, reconHit: null, outcome: null,
      extendsOutsideTarget: null, extendsOutsideTargetA: null, extendsOutsideTargetB: null
    }
  }
  if (!(origHit && reconHit)) return { ...res, status: OVERLAP_STATUS.INELIGIBLE, reason: res.outcome }
  return { ...res, status: OVERLAP_STATUS.COMPUTED, dice3d: (2 * inter) / (volA + volB) }
}

function normMetric(m) {
  if (m == null) return { present: false, value: null, status: null, reason: null }
  if (typeof m === 'number') {
    return Number.isFinite(m) ? { present: true, value: m, status: 'computed', reason: null } : { present: true, value: null, status: 'invalid', reason: 'non_finite' }
  }
  const raw = m.value !== undefined ? m.value : m.dice3d
  const value = typeof raw === 'number' && Number.isFinite(raw) ? raw : null
  return { present: true, value, status: m.status ?? (value != null ? 'computed' : null), reason: m.reason ?? null }
}

// Stored manifest metric vs independently recomputed overlap, for side-by-side display on disagreement.
// `agrees` is null when one side cannot be evaluated (nothing to compare), never a silent `true`.
export function compareStoredVsRecomputed(storedMetric, recomputed, { tolerance = 5e-4 } = {}) {
  const s = normMetric(storedMetric), r = normMetric(recomputed)
  const out = {
    agrees: null, stored: s.value, recomputed: r.value, delta: null, status: null,
    storedStatus: s.status, recomputedStatus: r.status, storedReason: s.reason, recomputedReason: r.reason, tolerance
  }
  const storedBlank = s.value == null && (s.status == null || s.status === OVERLAP_STATUS.UNAVAILABLE || s.status === 'missing')
  if (!s.present || storedBlank) return { ...out, status: 'stored_missing' }
  if (!r.present || (r.value == null && (r.status === OVERLAP_STATUS.UNAVAILABLE || r.status === OVERLAP_STATUS.INVALID))) {
    return { ...out, status: 'recomputed_unavailable' }
  }
  if (s.value != null && r.value != null) {
    const delta = r.value - s.value
    const agrees = Math.abs(delta) <= tolerance + 1e-12
    return { ...out, delta, agrees, status: agrees ? 'agree' : 'disagree' }
  }
  if (s.value == null && r.value == null) {
    const agrees = s.status === r.status && (s.reason == null || r.reason == null || s.reason === r.reason)
    return { ...out, agrees, status: agrees ? 'agree' : 'status_mismatch' }
  }
  return { ...out, agrees: false, status: 'status_mismatch' }
}

// ---------------------------------------------------------------- fixed physical crop & linking

// Half-width in voxels: every voxel whose extent enters the cube; one that only touches its face is out.
function cubeBounds(center, pd, cropMm) {
  const h = pd.map((d) => Math.max(0, Math.ceil(cropMm / (2 * d) - 0.5 - 1e-9)))
  return { min: center.map((c, a) => c - h[a]), max: center.map((c, a) => c + h[a]) }
}

function planeView(box, ax, cropMm) {
  return {
    cropMm,
    xMin: box.min[ax.u], xMax: box.max[ax.u], yMin: box.min[ax.v], yMax: box.max[ax.v],
    sliceMin: box.min[ax.slice], sliceMax: box.max[ax.slice],
    min: box.min.slice(), max: box.max.slice()
  }
}

// Physical cube of cropMm centred strictly on the reference target C (never on the prediction).
// x/y refer to the in-plane horizontal (u) / vertical (v) voxel axes of `plane`. Bounds are not clamped,
// so the target stays centred near volume edges; `clamped` gives the in-volume part. A prediction voxel
// outside the cube (tested on its 3D bounding box) raises the edge indicator; `fullExtentBox` is the
// smallest target-centred cube that encloses the whole prediction ("Fit to extent").
export function computeFixedCropBox({
  targetCenterVox, dims, pixDims, cropMm = 40, plane = 'axial', predMask = null, predBBox = null, predLabelId = null
} = {}) {
  const d = assertDims(dims)
  const ax = planeAxes(plane)
  const target = assertVox(targetCenterVox, 'targetCenterVox')
  if (!(Number.isFinite(cropMm) && cropMm > 0)) throw new RangeError(`cropMm must be a finite number > 0, got ${cropMm}`)
  const pd = normalizePixDims(pixDims)
  const center = target.map(Math.round)
  const sliceIndex = Math.min(d[ax.slice] - 1, Math.max(0, center[ax.slice]))
  const box = cubeBounds(center, pd, cropMm)
  const bbox = predBBox || (predMask ? computeMaskBBox(predMask, d, predLabelId) : null)

  const outOfCropDirections = []
  let fitCropMm = cropMm
  if (bbox) {
    for (let a = 0; a < 3; a++) {
      if (bbox.min[a] < box.min[a]) outOfCropDirections.push('-' + AXIS_NAMES[a])
      if (bbox.max[a] > box.max[a]) outOfCropDirections.push('+' + AXIS_NAMES[a])
      const half = Math.max(center[a] - bbox.min[a], bbox.max[a] - center[a])
      fitCropMm = Math.max(fitCropMm, (2 * half + 1) * pd[a]) // up to the far face of the outermost voxel
    }
  }
  const inPlane = [ax.u, ax.v].map((a) => AXIS_NAMES[a])
  if (!outOfCropDirections.length) fitCropMm = cropMm // already fully inside: "fit" equals the fixed crop
  const full = fitCropMm === cropMm ? box : cubeBounds(center, pd, fitCropMm)
  return {
    plane, axes: { ...ax }, center, sliceIndex, ...planeView(box, ax, cropMm),
    clamped: { min: box.min.map((v, a) => Math.max(0, v)), max: box.max.map((v, a) => Math.min(d[a] - 1, v)) },
    extendsOutsideCrop: outOfCropDirections.length > 0,
    extendsOutsideCropInPlane: outOfCropDirections.some((dir) => inPlane.includes(dir.slice(1))),
    outOfCropDirections,
    predBBox: bbox ? { min: bbox.min.slice(), max: bbox.max.slice(), count: bbox.count } : null,
    fullExtentBox: planeView(full, ax, fitCropMm)
  }
}

function clampVox(v, dims) {
  return [0, 1, 2].map((k) => Math.min(dims[k] - 1, Math.max(0, v[k])))
}

// Stage 1 'same_world_coord': same voxel in both co-registered panes.
// Stage 2 'relative_target_offset': keep the same offset from each pane's own target (deep vs boundary).
export function linkCrosshairCoords({ sourceVox, sourceTargetVox, targetTargetVox, linkMode = 'same_world_coord', dims } = {}) {
  const d = assertDims(dims)
  const src = assertVox(sourceVox, 'sourceVox')
  if (linkMode === 'same_world_coord') return clampVox(src, d)
  if (linkMode === 'relative_target_offset') {
    const from = assertVox(sourceTargetVox, 'sourceTargetVox'), to = assertVox(targetTargetVox, 'targetTargetVox')
    return clampVox(src.map((v, k) => to[k] + (v - from[k])), d)
  }
  throw new RangeError(`unknown linkMode '${linkMode}'`)
}

// ---------------------------------------------------------------- bounded volume cache

export class StaleLoadError extends Error {
  constructor(message = 'Load superseded by a newer generation') {
    super(message)
    this.name = 'StaleLoadError'
    this.code = 'STALE'
  }
}

function abortError(message = 'Load aborted') {
  const e = new Error(message)
  e.name = 'AbortError'
  e.code = 'ABORT_ERR'
  return e
}

export function isCanceledLoad(err) {
  return !!err && (err.name === 'AbortError' || err.name === 'StaleLoadError')
}

// Bytes of a buffer, a typed array, or an object holding typed arrays directly (NVImage.img, { img, mask }).
function defaultSizeOf(v) {
  if (v == null || typeof v !== 'object') return 0
  if (typeof v.byteLength === 'number') return v.byteLength
  if (typeof v.bytes === 'number') return v.bytes
  const buffers = new Set()
  for (const x of Object.values(v)) {
    if (ArrayBuffer.isView(x)) buffers.add(x.buffer)
    else if (x instanceof ArrayBuffer) buffers.add(x)
  }
  let total = 0
  for (const b of buffers) total += b.byteLength
  return total
}

// LRU cache keyed by asset id. loader(assetId, { signal }) -> Promise<volume>.
// - Concurrent loads of one asset share a single loader call; the loader is aborted once every waiter has
//   gone (aborted or superseded). The abort is deferred by one microtask so that switching generation and
//   asking for the same asset again in the same tick keeps the running load instead of restarting it.
// - Generation tokens (per channel): a load with a newer generation immediately rejects every pending
//   older-generation waiter with StaleLoadError, so a slow old volume can never be displayed late.
// - invalidate() / clear() also reject in-flight loads: bytes read before them are never stored or returned.
// - Volumes whose size cannot be measured count as 0 bytes: pass `sizeOf` for custom volume shapes.
export function createVolumeCache({ maxBytes = 256 * 1024 * 1024, loader, sizeOf = defaultSizeOf, idle = () => Promise.resolve() } = {}) {
  if (typeof loader !== 'function') throw new TypeError('createVolumeCache needs a loader(assetId, { signal }) function')
  if (!(Number.isFinite(maxBytes) && maxBytes >= 0)) throw new RangeError(`maxBytes must be a finite number >= 0, got ${maxBytes}`)
  const entries = new Map() // insertion order = LRU order (oldest first)
  const inflight = new Map()
  const latestGen = new Map()
  const st = { hits: 0, misses: 0, evictions: 0, canceled: 0, deduped: 0 }
  let bytes = 0
  let prefetchCtl = null

  function drop(id) {
    const e = entries.get(id)
    if (!e) return
    entries.delete(id)
    bytes -= e.bytes
  }

  function store(id, value) {
    let b = Number(sizeOf(value))
    if (!(b >= 0)) b = 0
    drop(id)
    if (b > maxBytes) return false
    while (bytes + b > maxBytes && entries.size) {
      const oldest = entries.keys().next().value
      drop(oldest)
      st.evictions++
    }
    entries.set(id, { value, bytes: b })
    bytes += b
    return true
  }

  function start(id) {
    const controller = new AbortController()
    const rec = { id, controller, waiters: new Set() }
    inflight.set(id, rec)
    const finish = (err, value) => {
      if (inflight.get(id) === rec) inflight.delete(id)
      for (const w of [...rec.waiters]) w.settle(err, value)
      rec.waiters.clear()
    }
    Promise.resolve()
      .then(() => loader(id, { signal: controller.signal }))
      .then((value) => {
        if (!controller.signal.aborted) store(id, value)
        finish(null, value)
      })
      .catch((err) => finish(err ?? new Error(`loading ${id} failed`))) // nothing cached, the next load retries
    return rec
  }

  function cancelRec(rec) {
    if (inflight.get(rec.id) !== rec) return
    inflight.delete(rec.id)
    rec.controller.abort()
  }

  function detach(w, err) {
    const rec = w.rec
    if (!rec.waiters.delete(w)) return
    st.canceled++
    w.settle(err)
    if (rec.waiters.size === 0) queueMicrotask(() => { if (rec.waiters.size === 0) cancelRec(rec) })
  }

  function rejectInflight(rec, message) {
    cancelRec(rec)
    for (const w of [...rec.waiters]) detach(w, new StaleLoadError(message))
  }

  function supersede(channel, generation) {
    for (const rec of [...inflight.values()]) {
      for (const w of [...rec.waiters]) {
        if (w.channel === channel && w.generation != null && w.generation < generation) detach(w, new StaleLoadError())
      }
    }
  }

  function load(assetId, { signal, generation, channel = 'default' } = {}) {
    if (assetId == null) return Promise.reject(new TypeError('load needs an asset id (mask or image asset is missing)'))
    if (signal?.aborted) { st.canceled++; return Promise.reject(abortError()) }
    if (generation != null) {
      const latest = latestGen.get(channel)
      if (latest != null && generation < latest) { st.canceled++; return Promise.reject(new StaleLoadError()) }
      if (latest == null || generation > latest) { latestGen.set(channel, generation); supersede(channel, generation) }
    }
    const hit = entries.get(assetId)
    if (hit) {
      st.hits++
      entries.delete(assetId); entries.set(assetId, hit)
      return Promise.resolve(hit.value)
    }
    st.misses++
    let rec = inflight.get(assetId)
    if (rec) st.deduped++
    else rec = start(assetId)
    return new Promise((resolve, reject) => {
      const onAbort = () => detach(w, abortError())
      const w = {
        rec, generation, channel,
        settle(err, value) {
          signal?.removeEventListener('abort', onAbort)
          if (err) reject(err); else resolve(value)
        }
      }
      rec.waiters.add(w)
      signal?.addEventListener('abort', onAbort, { once: true })
    })
  }

  function nextGeneration(channel = 'default') {
    const g = (latestGen.get(channel) ?? 0) + 1
    latestGen.set(channel, g)
    supersede(channel, g)
    return g
  }

  // Best-effort, sequential (one asset at a time) prefetch for the next case. A new call cancels the
  // previous batch; errors are swallowed and reported in the resolved summary. Null ids (missing masks) are skipped.
  function prefetch(assetIds) {
    prefetchCtl?.abort()
    const ctl = new AbortController()
    prefetchCtl = ctl
    const summary = { loaded: 0, skipped: 0, failed: 0, canceled: 0 }
    const done = (async () => {
      for (const id of assetIds || []) {
        if (!ctl.signal.aborted) await idle()
        if (ctl.signal.aborted) { summary.canceled++; continue }
        if (id == null || entries.has(id)) { summary.skipped++; continue }
        try { await load(id, { signal: ctl.signal }); summary.loaded++ }
        catch (err) { if (isCanceledLoad(err)) summary.canceled++; else summary.failed++ }
      }
      if (prefetchCtl === ctl) prefetchCtl = null
      return summary
    })()
    done.cancel = () => ctl.abort()
    return done
  }

  return {
    load,
    prefetch,
    nextGeneration,
    isCurrent: (generation, channel = 'default') => generation === latestGen.get(channel),
    has: (id) => entries.has(id),
    peek: (id) => entries.get(id)?.value,
    invalidate(id) {
      drop(id)
      if (inflight.has(id)) rejectInflight(inflight.get(id), 'Asset invalidated while loading')
    },
    clear() {
      prefetchCtl?.abort()
      for (const rec of [...inflight.values()]) rejectInflight(rec, 'Cache cleared while loading')
      entries.clear()
      bytes = 0
    },
    stats: () => ({ entries: entries.size, bytes, maxBytes, inflight: inflight.size, ...st })
  }
}

// ---------------------------------------------------------------- thumbnails

export const THUMBNAIL_KEY_VERSION = 'thumb/1'
const THUMB_KEY_FIELDS = ['assetHashA', 'assetHashB', 'maskHashA', 'maskHashB', 'refHash', 'targetCenterVox',
  'plane', 'wlMin', 'wlMax', 'overlayFlags', 'cropMm']

function canon(v) {
  if (v == null) return '~'
  if (typeof v === 'number') return Object.is(v, -0) ? '0' : String(v)
  if (typeof v === 'string') return JSON.stringify(v)
  if (typeof v === 'boolean') return v ? 'T' : 'F'
  if (Array.isArray(v) || ArrayBuffer.isView(v)) return '[' + Array.from(v, canon).join(',') + ']'
  if (typeof v === 'object') return '{' + Object.keys(v).sort().map((k) => JSON.stringify(k) + ':' + canon(v[k])).join(',') + '}'
  return JSON.stringify(String(v))
}

// Deterministic key: any change in asset/mask content hashes, target, plane, window, overlay flags or crop
// size yields a different key. Object keys are order-independent. Any other parameter (outSize, refLabelId,
// colours, ...) is folded into `extra` so that a renderer option can never be ignored silently.
export function makeThumbnailKey(params = {}) {
  const extra = Object.fromEntries(Object.entries(params).filter(([k, v]) => v !== undefined && !THUMB_KEY_FIELDS.includes(k)))
  return THUMBNAIL_KEY_VERSION + '|' + THUMB_KEY_FIELDS.map((f) => f + '=' + canon(params[f])).join('|') + '|extra=' + canon(extra)
}

function contourOf(inside, size) {
  const c = new Uint8Array(size * size)
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const i = x + y * size
      if (!inside[i]) continue
      if (x === 0 || y === 0 || x === size - 1 || y === size - 1 ||
        !inside[i - 1] || !inside[i + 1] || !inside[i - size] || !inside[i + size]) c[i] = 1
    }
  }
  return c
}

// Nearest-neighbour 2D crop through the target slice, physically square (cropMm × cropMm) and centred on
// the reference target, also for anisotropic voxels. A mask voxel smaller than one output pixel still lights
// at least one pixel, so single-voxel hits never vanish. Contours are 1 output pixel wide; prediction contour is drawn over reference.
// flipV=true puts the highest v index (e.g. anterior / superior) at the top row.
// An edge band marks in-plane directions where the prediction leaves the crop.
export function renderCropThumbnailRGBA({
  imgVol = null, refMask = null, predMask = null, dims, pixDims, targetCenterVox, plane = 'axial', cropMm = 40,
  wlMin = 0, wlMax = 1, showRef = true, showPred = true, predColorRgb = [255, 90, 90], refColorRgb = [50, 220, 160],
  outSize = 96, refLabelId = null, predBBox = null, flipU = false, flipV = true, edgeColorRgb = [255, 200, 0], edgeWidth = 2
} = {}) {
  const d = assertDims(dims)
  const N = d[0] * d[1] * d[2]
  checkLen(imgVol, N, 'imgVol'); checkLen(refMask, N, 'refMask'); checkLen(predMask, N, 'predMask')
  const size = Math.max(1, Math.round(outSize))
  const crop = computeFixedCropBox({ targetCenterVox, dims: d, pixDims, cropMm, plane, predMask: predBBox ? null : predMask, predBBox })
  const ax = crop.axes
  const stride = [1, d[0], d[0] * d[1]]
  const pd = normalizePixDims(pixDims)
  const sliceOff = crop.sliceIndex * stride[ax.slice]

  // Output pixel <-> voxel, both through mm offsets from the target centre.
  const voxelAt = (p, a, flip) => {
    const mm = ((p + 0.5) / size - 0.5) * cropMm
    return crop.center[a] + Math.round((flip ? -mm : mm) / pd[a])
  }
  const pixelAt = (vox, a, flip) => {
    const mm = (vox - crop.center[a]) * pd[a]
    return Math.min(size - 1, Math.max(0, Math.floor(((flip ? -mm : mm) / cropMm + 0.5) * size)))
  }
  const colU = new Int32Array(size), rowV = new Int32Array(size)
  for (let p = 0; p < size; p++) { colU[p] = voxelAt(p, ax.u, flipU); rowV[p] = voxelAt(p, ax.v, flipV) }

  const rgba = new Uint8ClampedArray(size * size * 4)
  const refIn = new Uint8Array(size * size), predIn = new Uint8Array(size * size)
  const lo = Number(wlMin), span = Math.max(Number(wlMax) - lo, 1e-6)
  for (let py = 0; py < size; py++) {
    const v = rowV[py]
    const vOk = v >= 0 && v < d[ax.v]
    for (let px = 0; px < size; px++) {
      const o = px + py * size, u = colU[px]
      rgba[o * 4 + 3] = 255
      if (!vOk || u < 0 || u >= d[ax.u]) continue
      const idx = u * stride[ax.u] + v * stride[ax.v] + sliceOff
      if (imgVol) {
        const val = imgVol[idx]
        const g = Number.isFinite(val) ? Math.round(Math.min(1, Math.max(0, (val - lo) / span)) * 255) : 0
        rgba[o * 4] = g; rgba[o * 4 + 1] = g; rgba[o * 4 + 2] = g
      }
      if (showRef && refMask && isOn(refMask[idx], refLabelId)) refIn[o] = 1
      if (showPred && predMask && isOn(predMask[idx], null)) predIn[o] = 1
    }
  }
  // Nearest sampling can step over voxels smaller than a pixel: light the pixel at each mask voxel's centre.
  for (let v = Math.max(0, crop.yMin); v <= Math.min(d[ax.v] - 1, crop.yMax); v++) {
    for (let u = Math.max(0, crop.xMin); u <= Math.min(d[ax.u] - 1, crop.xMax); u++) {
      const idx = u * stride[ax.u] + v * stride[ax.v] + sliceOff
      const o = pixelAt(u, ax.u, flipU) + pixelAt(v, ax.v, flipV) * size
      if (showRef && refMask && isOn(refMask[idx], refLabelId)) refIn[o] = 1
      if (showPred && predMask && isOn(predMask[idx], null)) predIn[o] = 1
    }
  }
  const put = (o, c) => { rgba[o * 4] = c[0]; rgba[o * 4 + 1] = c[1]; rgba[o * 4 + 2] = c[2]; rgba[o * 4 + 3] = 255 }
  if (showRef && refMask) { const c = contourOf(refIn, size); for (let o = 0; o < c.length; o++) if (c[o]) put(o, refColorRgb) }
  if (showPred && predMask) { const c = contourOf(predIn, size); for (let o = 0; o < c.length; o++) if (c[o]) put(o, predColorRgb) }

  const edges = []
  if (showPred && crop.extendsOutsideCrop) {
    const uName = AXIS_NAMES[ax.u], vName = AXIS_NAMES[ax.v]
    for (const dir of crop.outOfCropDirections) {
      const sign = dir[0], axis = dir.slice(1)
      if (axis === uName) edges.push((sign === '-') !== flipU ? 'left' : 'right')
      else if (axis === vName) edges.push((sign === '-') !== flipV ? 'top' : 'bottom')
    }
    const w = Math.max(1, Math.min(size, Math.round(edgeWidth)))
    for (const e of edges) {
      for (let k = 0; k < w; k++) {
        for (let p = 0; p < size; p++) {
          if (e === 'left') put(k + p * size, edgeColorRgb)
          else if (e === 'right') put(size - 1 - k + p * size, edgeColorRgb)
          else if (e === 'top') put(p + k * size, edgeColorRgb)
          else put(p + (size - 1 - k) * size, edgeColorRgb)
        }
      }
    }
  }

  return {
    rgba, width: size, height: size, plane, sliceIndex: crop.sliceIndex,
    extendsOutsideCrop: crop.extendsOutsideCrop, outOfCropDirections: crop.outOfCropDirections, edges, crop
  }
}
