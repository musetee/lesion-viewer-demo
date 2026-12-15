// Lesion Change Viewer - SYNTHETIC DEMO. All data is synthetic / public template. Not for clinical use.
import { t, initLang, setLang, getLang, LANGS, DICTS, HTML_LANG, i18nWarnings } from './i18n.js'
import { wireLocalLoader } from './local_loader.js'
import * as researchSchema from './research/schema.js'
import * as researchImaging from './research/imaging.js'
import { mountResearchMode } from './research/ui.js'
import { Niivue, NVImage, NVMesh, SLICE_TYPE, MULTIPLANAR_TYPE, SHOW_RENDER, cmapper } from '@niivue/niivue'

const APP_VERSION = '1.2.0'
const FEEDBACK_SCHEMA = 'lesion-change-feedback/1.0'
const D = window.__LCV_DATA__
let M = D.manifest
const $ = (s) => document.querySelector(s)
const $$ = (s) => [...document.querySelectorAll(s)]

// ---------------------------------------------------------------- constants
const TYPE = {
  1: { key: 'new', color: [255, 77, 79] },
  2: { key: 'enlarged', color: [255, 159, 26] },
  3: { key: 'shrunk', color: [61, 139, 255] },
  4: { key: 'vanished', color: [25, 211, 218] },
  5: { key: 'stable', color: [154, 164, 178] }
}
const typeName = (k) => t('type.' + k)
const regionName = (r) => (r ? t('region.' + r) : '')
const BY_KEY = Object.fromEntries(Object.entries(TYPE).map(([c, t]) => [t.key, +c]))
const MARK = 7, HI = 8
const rgb = (c) => `rgb(${c[0]},${c[1]},${c[2]})`
const hex = (c) => '#' + c.map((v) => v.toString(16).padStart(2, '0')).join('')

function labelColorMap() {
  // Raw niivue ColorMap (R,G,B,A,I arrays) expected by NVImage.setColormapLabel() and cmapper.makeLabelLut();
  // index 0 is fully transparent background.
  const cols = { 0: [0, 0, 0], 6: [0, 0, 0], [MARK]: [255, 77, 240], [HI]: [255, 230, 109] }
  for (const [c, t] of Object.entries(TYPE)) cols[+c] = t.color
  const I = [0, 1, 2, 3, 4, 5, 7, 8]
  return {
    R: I.map((i) => cols[i][0]), G: I.map((i) => cols[i][1]), B: I.map((i) => cols[i][2]),
    A: I.map((i) => (i === 0 ? 0 : 255)), I,
    labels: ['bg', 'new', 'enlarged', 'shrunk', 'vanished', 'stable', 'marker', 'highlight']
  }
}
function labelLUT() { return cmapper.makeLabelLut(labelColorMap()) }

// ---------------------------------------------------------------- state
let lesions = M.lesions
let fps = M.ai_false_positives
let rowsAll = [...lesions.map((l) => ({ ...l, kind: 'gt' })), ...fps.map((f) => ({ ...f, kind: 'fp' }))]
let wlDefault = [0, 135], wlFlairPreset = [22, 112], localMode = false
const state = {
  mode: 'side', view: 'axial', source: 'ai', style: 'outline', labOp: 0.85, thr: 0.5, selected: null,
  filter: 'all', corr: null, zoomOn: true, zoom: 2, hold: false, radiological: true,
  tp3d: 'both', brain: 'glass', spin: false, armed: false, flickerOn: true, flickerPhase: 0, researchMode: false,
  verdicts: {}, // id -> {verdict, reader_type, comment}
  missed: [], readerId: '', elapsedBase: 0, sessionStart: new Date()
}
let nvA, nvB, nv3, arrs = {}, N = 0, dims = [0, 0, 0], busyJump = false
let tStart = performance.now()

// ---------------------------------------------------------------- loading helpers
const b64 = (name) => D.vol[name]
async function loadVol(name, opts = {}) {
  return NVImage.loadFromBase64({ base64: b64(name), name: name + '.nii.gz', ...opts })
}

async function makeNiivue(canvas, extra = {}) {
  const nv = new Niivue({
    backColor: [0, 0, 0, 1], crosshairColor: [0.2, 1, 0.6, 0.85], crosshairWidth: 0, show3Dcrosshair: true,
    isColorbar: false, isOrientCube: false, dragAndDropEnabled: false, loadingText: '', logLevel: 'error',
    multiplanarShowRender: SHOW_RENDER.NEVER, multiplanarPadPixels: 3, tileMargin: 2, textHeight: 0.05,
    isNearestInterpolation: false, isRadiologicalConvention: true, ...extra
  })
  await nv.attachToCanvas(canvas)
  return nv
}

async function initViewers() {
  nvA = await makeNiivue($('#cvA')); nvB = await makeNiivue($('#cvB'))
  const base = (n) => loadVol(n, { colormap: 'gray', cal_min: 0, cal_max: 135, trustCalMinMax: true })
  const lab = async () => loadVol('gt', { colormapLabel: labelLUT(), opacity: state.labOp })
  nvA.addVolume(await base('t0')); nvA.addVolume(await lab())
  nvB.addVolume(await base('t1')); nvB.addVolume(await lab())
  nvB.addVolume(await loadVol('diff', { colormap: 'warm', colormapNegative: 'winter', cal_min: 28, cal_max: 70, cal_minNeg: -70, cal_maxNeg: -28, trustCalMinMax: true, opacity: 0 }))
  nvA.syncWith(nvB, { '2d': true, '3d': true }); nvB.syncWith(nvA, { '2d': true, '3d': true })
  const h = nvA.volumes[0].hdr
  dims = [h.dims[1], h.dims[2], h.dims[3]]; N = dims[0] * dims[1] * dims[2]
  // data arrays for client-side composition
  arrs.gt = nvA.volumes[1].img.slice(); arrs.lid = (await loadVol('lid')).img
  arrs.prob = (await loadVol('prob')).img; arrs.pid = (await loadVol('pid')).img
  nvB.onLocationChange = onLoc; nvA.onLocationChange = onLoc
  setView(state.view)
}

// ---------------------------------------------------------------- label composition
let aiTypeByIndex
function refreshAiTypeMap() {
  aiTypeByIndex = new Uint8Array(rowsAll.reduce((m, r) => Math.max(m, r.index), 0) + 1) // local cases can exceed 255 ids
  rowsAll.forEach((r) => { aiTypeByIndex[r.index] = r.ai.pred_type_code || 0 })
}
refreshAiTypeMap()

async function applyLocalCase({ img0, img1, wl, diffArr, dataset, hasExpert, hasAi }) {
  localMode = true
  M = dataset.manifest
  lesions = M.lesions
  fps = M.ai_false_positives
  rowsAll = [...lesions.map((l) => ({ ...l, kind: 'gt' })), ...fps.map((f) => ({ ...f, kind: 'fp' }))]
  refreshAiTypeMap()
  wlDefault = [wl.min, wl.max]
  wlFlairPreset = [wl.flairMin, wl.flairMax]

  state.selected = null; state.filter = 'all'
  resetCaseFeedback()
  while (nvA.volumes.length) nvA.removeVolumeByIndex(0)
  while (nvB.volumes.length) nvB.removeVolumeByIndex(0)

  const labA = NVImage.zerosLike(img0, 'uint8')
  labA.setColormapLabel(labelColorMap()); labA.opacity = state.labOp
  const labB = NVImage.zerosLike(img0, 'uint8')
  labB.setColormapLabel(labelColorMap()); labB.opacity = state.labOp
  const diffVol = NVImage.zerosLike(img0, 'float32')
  diffVol.img.set(diffArr)
  diffVol.colormap = 'warm'; diffVol.colormapNegative = 'winter'
  diffVol.cal_min = 28; diffVol.cal_max = 70; diffVol.cal_minNeg = -70; diffVol.cal_maxNeg = -28
  diffVol.trustCalMinMax = true; diffVol.opacity = state.mode === 'overlay' ? +$('#diffOp').value : 0

  img0.colormap = 'gray'; img0.cal_min = wl.min; img0.cal_max = wl.max; img0.trustCalMinMax = true
  img1.colormap = 'gray'; img1.cal_min = wl.min; img1.cal_max = wl.max; img1.trustCalMinMax = true

  nvA.addVolume(img0); nvA.addVolume(labA)
  nvB.addVolume(img1); nvB.addVolume(labB); nvB.addVolume(diffVol)

  const h = nvA.volumes[0].hdr
  dims = [h.dims[1], h.dims[2], h.dims[3]]; N = dims[0] * dims[1] * dims[2]
  arrs = dataset.arrs

  state.source = hasAi ? 'ai' : (hasExpert ? 'gt' : 'none')
  $$('#srcSeg button').forEach((b) => b.classList.toggle('on', b.dataset.s === state.source))
  if (state.mode === '3d') setMode('side')

  $('#caseId').textContent = M.case_id; $('#caseId2').textContent = M.case_id
  $('#banner').classList.add('local')
  applyLocalStrings()
  setWL(wlDefault[0], wlDefault[1]); applyLabOp()
  rebuildLabels(); renderTable(); renderSel(); renderMissed(); updateBadge()
  if (rowsAll.length) select(rowsAll[0].id)
  else { state.zoomOn = false; applyFocus() }
  toast(t('local.toast.loaded', { id: M.case_id, n: rowsAll.length }))
}

function applyLocalStrings() {
  if (!localMode) return
  $('#banner b').textContent = t('local.banner.main')
  $('#banner .sub').textContent = t('local.banner.sub')
  $('#wm').textContent = t('local.wm')
  $('#interval').textContent = t('local.interval')
  const flairEl = $('.case [data-i18n="hdr.flair"]')
  if (flairEl) flairEl.textContent = t('local.flair')
}

function sphere(out, vox, r, val) {
  const [nx, ny, nz] = dims
  for (let k = -r; k <= r; k++) for (let j = -r; j <= r; j++) for (let i = -r; i <= r; i++) {
    if (i * i + j * j + k * k > r * r + 1) continue
    const x = Math.round(vox[0]) + i, y = Math.round(vox[1]) + j, z = Math.round(vox[2]) + k
    if (x < 0 || y < 0 || z < 0 || x >= nx || y >= ny || z >= nz) continue
    out[x + y * nx + z * nx * ny] = val
  }
}

// keep only boundary voxels (6-neighbourhood) of each label -> outline rendering
function toOutline(src) {
  const [nx, ny, nz] = dims, sy = nx, sz = nx * ny, o = new Uint8Array(N)
  for (let z = 0; z < nz; z++) for (let y = 0; y < ny; y++) for (let x = 0; x < nx; x++) {
    const i = x + y * sy + z * sz, v = src[i]
    if (!v) continue
    if (x === 0 || y === 0 || z === 0 || x === nx - 1 || y === ny - 1 || z === nz - 1 ||
      src[i - 1] !== v || src[i + 1] !== v || src[i - sy] !== v || src[i + sy] !== v || src[i - sz] !== v || src[i + sz] !== v) o[i] = v
  }
  return o
}
function applyLabOp() { const o = state.hold ? 0 : state.labOp; for (const nv of [nvA, nvB]) nv && nv.volumes[1] && nv.setOpacity(1, o) }

function rebuildLabels() {
  if (!nvA || !nvA.volumes[1]) return
  const out = new Uint8Array(N)
  const selRow = state.selected ? rowsAll.find((r) => r.id === state.selected) : null
  const thr = Math.round(state.thr * 100)
  const { gt, lid, prob, pid } = arrs
  if (state.source === 'gt') for (let i = 0; i < N; i++) out[i] = gt[i]
  else if (state.source === 'ai') for (let i = 0; i < N; i++) { const p = pid[i]; if (p && prob[i] >= thr && prob[i] > 0) out[i] = aiTypeByIndex[p] }
  if (selRow && state.source !== 'none') {
    const sel = selRow.index
    if (selRow.kind === 'gt') { for (let i = 0; i < N; i++) if (lid[i] === sel) out[i] = HI }
    else for (let i = 0; i < N; i++) if (pid[i] === sel && prob[i] >= thr) out[i] = HI
  }
  const shown = state.style === 'outline' ? toOutline(out) : out
  for (const m of state.missed) sphere(shown, m.centroid_vox, 2, MARK)
  for (const nv of [nvA, nvB]) {
    const v = nv.volumes[1]
    v.img.set(shown)
    nv.updateGLVolume()
  }
}

// ---------------------------------------------------------------- 2D view / modes
const SLICE = { axial: SLICE_TYPE.AXIAL, coronal: SLICE_TYPE.CORONAL, sagittal: SLICE_TYPE.SAGITTAL, multi: SLICE_TYPE.MULTIPLANAR }
function setView(v) {
  state.view = v
  $$('#viewSeg button').forEach((b) => b.classList.toggle('on', b.dataset.v === v))
  for (const nv of [nvA, nvB]) {
    nv.setSliceType(SLICE[v])
    if (v === 'multi') { nv.setMultiplanarLayout(MULTIPLANAR_TYPE.GRID); nv.opts.multiplanarShowRender = SHOW_RENDER.NEVER }
    nv.drawScene()
  }
  $('#zoomBtn').disabled = v === 'multi'
  if (nvA && nvA.volumes.length) applyFocus()
}

function updateTags() {
  $('#tagA').textContent = t('tag.base'); $('#tagB').textContent = t(state.mode === 'overlay' ? 'tag.follow_sub' : 'tag.follow')
}
function resizeAll() { for (const nv of [nvA, nvB, nv3]) nv && nv.resizeListener && nv.resizeListener() }

function setMode(mode) {
  state.mode = mode
  $$('#modes button').forEach((b) => b.classList.toggle('on', b.dataset.mode === mode))
  const is3d = mode === '3d'
  $('#stage').hidden = is3d; $('#stage3').hidden = !is3d
  $('#stage').className = is3d ? 'side' : mode
  $('#grpView').hidden = is3d; $('#grp3d').hidden = !is3d; $('#grpZoom').hidden = is3d; $('#grpWL').hidden = is3d; $('#convTag').hidden = is3d
  $('#grpFlicker').hidden = mode !== 'flicker'; $('#grpSwipe').hidden = mode !== 'swipe'; $('#grpDiff').hidden = mode !== 'overlay'
  nvB.setOpacity(2, mode === 'overlay' ? +$('#diffOp').value : 0)
  $('#paneA').style.visibility = ''
  updateTags()
  stopFlicker(); if (mode === 'flicker') startFlicker()
  if (mode === 'swipe') applySwipe()
  if (is3d) {
    if (localMode) { toast(t('local.toast.no3d')); setMode('side'); return }
    ensure3D().then(() => { resizeAll(); rebuild3D() })
  }
  requestAnimationFrame(() => { resizeAll(); nvA.drawScene(); nvB.drawScene() })
}

let flickTimer = null
function showFrame(phase) { // phase 1 = follow-up (t1 canvas on top), 0 = baseline (t0 visible underneath)
  state.flickerPhase = phase
  $('#paneB').style.visibility = phase ? 'visible' : 'hidden'
  $('#tagB').style.display = phase ? '' : 'none'; $('#tagA').style.display = phase ? 'none' : ''
}
function startFlicker() {
  stopFlicker(); if (!state.flickerOn) return
  const hz = +$('#flickRate').value
  showFrame(1); flickTimer = setInterval(() => showFrame(state.flickerPhase ^ 1), 500 / hz)
}
function stopFlicker() {
  clearInterval(flickTimer); flickTimer = null
  if (state.mode === 'flicker') return showFrame(state.flickerPhase)
  $('#paneB').style.visibility = ''; $('#tagA').style.display = ''; $('#tagB').style.display = ''
}
function applySwipe() { $('#stage').style.setProperty('--sw', $('#swipePos').value + '%'); $('#swipeVal').textContent = $('#swipePos').value }

// ---------------------------------------------------------------- crosshair / jump
function onLoc(loc) {
  if (busyJump) return
  if (state.armed && loc && loc.vox) {
    setArmed(false) // disarm first: updateGLVolume() inside addMissed re-fires onLocationChange
    addMissed(loc.vox.slice ? [...loc.vox] : Array.from(loc.vox), loc.mm ? Array.from(loc.mm).slice(0, 3) : null)
  }
}
function jumpTo(row) {
  busyJump = true
  const mm = row.centroid_mm
  for (const nv of [nvA, nvB]) {
    const f = nv.mm2frac(mm)
    nv.scene.crosshairPos = [f[0], f[1], f[2]]
    nv.updateGLVolume()
  }
  applyFocus(row)
  setTimeout(() => { busyJump = false }, 120)
}
// Focus zoom: solve the 2D pan (mm) that brings the lesion to the tile centre at zoom z.
function solvePan(nv, mm, zoom) {
  const idx = nv.screenSlices.findIndex((t) => t.axCorSag <= 2 && t.leftTopWidthHeight && t.leftTopWidthHeight[2] > 0)
  if (idx < 0) return null
  const tile = nv.screenSlices[idx], [l, t, w, h] = tile.leftTopWidthHeight, frac = nv.mm2frac(mm)
  const at = (p) => { nv.setPan2Dxyzmm([p[0], p[1], p[2], zoom]); nv.drawScene(); const r = nv.frac2canvasPosWithTile(frac, tile.axCorSag); return r ? r.pos : null }
  const p0 = at([0, 0, 0]); if (!p0) return null
  const cols = [0, 1, 2].map((k) => { const e = [0, 0, 0]; e[k] = 10; const q = at(e); return q ? [(q[0] - p0[0]) / 10, (q[1] - p0[1]) / 10] : [0, 0] })
  const norm = (c) => Math.hypot(c[0], c[1])
  const ax = [0, 1, 2].sort((a, b) => norm(cols[b]) - norm(cols[a])).slice(0, 2)
  const [a, b] = [cols[ax[0]], cols[ax[1]]], det = a[0] * b[1] - a[1] * b[0]
  if (Math.abs(det) < 1e-6) return null
  const dx = l + w / 2 - p0[0], dy = t + h / 2 - p0[1]
  const sa = (dx * b[1] - dy * b[0]) / det, sb = (a[0] * dy - a[1] * dx) / det
  const pan = [0, 0, 0]; pan[ax[0]] = sa; pan[ax[1]] = sb
  return [...pan, zoom]
}
function applyFocus(row) {
  row = row || rowsAll.find((r) => r.id === state.selected)
  const on = state.zoomOn && state.view !== 'multi' && row && nvA && nvA.volumes.length
  $('#zoomBtn').classList.toggle('on', !!state.zoomOn)
  for (const nv of [nvA, nvB]) {
    if (!nv || !nv.volumes.length) continue
    if (!on) { nv.setPan2Dxyzmm([0, 0, 0, 1]); nv.drawScene(); continue }
    const c = nv.canvas; if (!c.clientWidth) continue
    const pan = solvePan(nv, row.centroid_mm, state.zoom)
    nv.setPan2Dxyzmm(pan || [0, 0, 0, 1]); nv.drawScene()
  }
}
function currentVox() {
  const f = nvA.scene.crosshairPos
  const v = nvA.frac2vox ? nvA.frac2vox(f) : f.map((x, i) => x * dims[i])
  const mm = nvA.frac2mm(f)
  return { vox: [v[0], v[1], v[2]].map((x) => Math.round(x * 10) / 10), mm: [mm[0], mm[1], mm[2]].map((x) => Math.round(x * 10) / 10) }
}

// ---------------------------------------------------------------- table
const typeChip = (code) => `<span class="ty"><s style="background:${rgb(TYPE[code].color)}"></s>${typeName(TYPE[code].key)}</span>`
// A binary mask has no confidence, so the threshold does not apply: overlap alone decides detected or missed.
function aiCallBinary(r) {
  const type = r.ai.pred_type_code ? typeName(TYPE[r.ai.pred_type_code].key) : ''
  const span = (cls, text) => `<span class="${cls}" title="${t('ai.conf_unavail')}">${text}</span>`
  if (r.kind === 'fp') return { html: span('ai-fp', t('ai.aionly', { type, c: '' }).trim()), cls: '', status: 'ai_only' }
  if (!r.ai.detected) return { html: span('ai-miss', `✗ ${t('ai.missed')}`), cls: '', status: 'missed' }
  const found = t('ai.detected_bin') + (r.ai.ref_dice != null ? ` (ref Dice ${r.ai.ref_dice.toFixed(3)})` : '')
  if (r.ai.pred_type_code !== r.type_code) return { html: span('ai-warn', `⚠ ${found} · ${t('ai.called', { type, c: '' }).trim()}`), cls: '', status: 'type_mismatch' }
  return { html: span('ai-ok', `✓ ${found}`), cls: '', status: 'match' }
}
function aiCall(r) {
  if (r.ai.confidence_available === false || r.ai.confidence === null) return aiCallBinary(r)
  const c = r.ai.confidence, th = state.thr
  if (r.kind === 'fp') {
    if (c < th) return { html: `<span class="hint">${t('ai.below', { c: c.toFixed(2) })}</span>`, cls: 'dim', status: 'below_threshold' }
    return { html: `<span class="ai-fp">${t('ai.aionly', { type: typeName(TYPE[r.ai.pred_type_code].key), c: c.toFixed(2) })}</span>`, cls: '', status: 'ai_only' }
  }
  if (!r.ai.detected || c < th) return { html: `<span class="ai-miss">✗ ${t('ai.missed')}${r.ai.detected ? ' (' + c.toFixed(2) + ')' : ''}</span>`, cls: '', status: 'missed' }
  if (r.ai.pred_type_code !== r.type_code) return { html: `<span class="ai-warn">⚠ ${t('ai.called', { type: typeName(TYPE[r.ai.pred_type_code].key), c: c.toFixed(2) })}</span>`, cls: '', status: 'type_mismatch' }
  return { html: `<span class="ai-ok">✓ ${typeName(TYPE[r.ai.pred_type_code].key)} ${c.toFixed(2)}</span>`, cls: '', status: 'match' }
}
const ANOMALY = new Set(['missed', 'type_mismatch', 'ai_only'])
const fmtDelta = (r) => r.kind === 'fp' ? '–' : r.delta_pct === null ? '∞' : (r.delta_pct > 0 ? '+' : '') + r.delta_pct.toFixed(0) + '%'
// default order: AI anomalies (missed / type mismatch / AI-only) -> changed lesions -> stable & agreeing -> below-threshold candidates
function tier(r) {
  const st = aiCall(r).status
  if (ANOMALY.has(st)) return 0
  if (st === 'below_threshold') return 3
  return r.type_code !== 5 ? 1 : 2
}
function passes(r, f) {
  const st = aiCall(r).status
  if (f === 'all') return true
  if (f === 'anomaly') return ANOMALY.has(st)
  if (f === 'ai_only') return st === 'ai_only'
  return r.kind === 'gt' && r.type === f
}
function displayRows() {
  return rowsAll.filter((r) => passes(r, state.filter)).map((r) => [tier(r), r.index, r]).sort((a, b) => a[0] - b[0] || a[1] - b[1]).map((x) => x[2])
}
const isReviewed = (id) => !!(state.verdicts[id] && state.verdicts[id].verdict)
const CORR_TYPES = ['new', 'enlarged', 'shrunk', 'vanished', 'stable', 'not_a_lesion'] // enum values are exported as-is (English)

function renderChips() {
  const el = $('#chips'); const nAI = rowsAll.filter((r) => aiCall(r).status === 'ai_only').length
  const nAn = rowsAll.filter((r) => ANOMALY.has(aiCall(r).status)).length
  const items = [['all', t('chip.all'), rowsAll.length, null], ['anomaly', t('chip.anomaly'), nAn, null]]
  for (const [c, ty] of Object.entries(TYPE)) items.push([ty.key, typeName(ty.key), lesions.filter((l) => l.type === ty.key).length, ty.color])
  items.push(['ai_only', t('chip.aionly'), nAI, [255, 77, 240]])
  el.innerHTML = items.map(([k, label, n, col]) => `<button data-f="${k}" class="${state.filter === k ? 'on' : ''}">${col ? `<s style="background:${rgb(col)}"></s>` : ''}${label} <b>${n}</b></button>`).join('')
  el.querySelectorAll('button').forEach((b) => (b.onclick = () => { state.filter = state.filter === b.dataset.f ? 'all' : b.dataset.f; renderTable() }))
}

const navText = (pos, n) => t('nav.pos', { pos: pos + 1 || '–', n, u: rowsAll.filter((r) => !isReviewed(r.id)).length })
function renderTable() {
  $('#maskVolHead').hidden = !localMode
  $$('#tbl [data-timepoint-volume]').forEach((th) => { th.hidden = localMode })
  const columnCount = localMode ? 5 : 7
  const tb = $('#tbl tbody'); tb.innerHTML = ''
  let det = 0, match = 0, aiOnly = 0
  for (const r of rowsAll) { const st = aiCall(r).status; if (r.kind === 'gt' && st !== 'missed') det++; if (st === 'match') match++; if (st === 'ai_only') aiOnly++ }
  const rows = displayRows()
  for (const r of rows) {
    const a = aiCall(r), v = state.verdicts[r.id] || {}
    const tr = document.createElement('tr')
    tr.className = [a.cls, r.kind === 'fp' ? 'fp' : '', state.selected === r.id ? 'sel' : '', v.verdict ? 'rev' : ''].join(' ')
    tr.dataset.id = r.id
    const volumeCells = localMode ? `<td class="num">${r.volume_mm3.toFixed(0)} mm³</td>` :
      `<td class="num">${r.kind === 'fp' ? '–' : r.t0_volume_mm3.toFixed(0)}</td><td class="num">${r.kind === 'fp' ? r.volume_mm3.toFixed(0) : r.t1_volume_mm3.toFixed(0)}</td><td class="num">${fmtDelta(r)}</td>`
    tr.innerHTML = `<td title="${r.region ? regionName(r.region) : t('row.aionly_cand')}"><b>${r.id}</b></td>
      <td>${r.kind === 'fp' ? `<span class="hint">${t('row.noref')}</span>` : typeChip(r.type_code)}</td>
      ${volumeCells}<td>${a.html}</td>
      <td class="rv"><button class="a ${v.verdict === 'agree' ? 'on' : ''}" title="${t('row.agree.title')}">✓</button> <button class="d ${v.verdict === 'disagree' ? 'on' : ''}" title="${t('row.disagree.title')}">✗</button></td>`
    tr.onclick = (e) => {
      const b = e.target.closest('button')
      select(r.id)
      if (b) setVerdict(r.id, b.classList.contains('a') ? 'agree' : 'disagree', { toggle: true, auto: true })
    }
    tb.appendChild(tr)
    if (state.corr === r.id && v.verdict === 'disagree') {
      const c = document.createElement('tr'); c.className = 'corr'; c.dataset.corr = r.id
      c.innerHTML = `<td colspan="${columnCount}"><div class="corrbox"><b>${t('corr.label')}</b>${CORR_TYPES.map((k) => `<label class="rt"><input type="radio" name="rt-${r.id}" value="${k}" ${v.reader_type === k ? 'checked' : ''}>${typeName(k)}</label>`).join('')}
        <input class="sc" maxlength="120" placeholder="${t('corr.placeholder')}" value="${(v.comment || '').replace(/"/g, '&quot;')}"><button class="done">${t('corr.done')} ↵</button></div></td>`
      c.onclick = (e) => e.stopPropagation()
      c.querySelectorAll('input[type=radio]').forEach((i) => (i.onchange = () => patchVerdict(r.id, 'reader_type', i.value)))
      const sc = c.querySelector('.sc'); sc.oninput = () => patchVerdict(r.id, 'comment', sc.value)
      sc.onkeydown = (e) => { if (e.key === 'Enter') finishCorrection() }
      c.querySelector('.done').onclick = finishCorrection
      tb.appendChild(c)
    }
  }
  if (!rows.length) tb.innerHTML = `<tr><td colspan="${columnCount}" class="hint">${t('row.norows')}</td></tr>`
  renderChips()
  const pos = rows.findIndex((r) => r.id === state.selected)
  $('#navPos').textContent = navText(pos, rows.length)
  const noConf = localMode && rowsAll.some((r) => r.ai.confidence_available === false)
  const thrText = noConf ? '–' : state.thr.toFixed(2)
  $('#thr').disabled = noConf
  $('#thrVal').textContent = thrText
  $('#thrSummary').innerHTML = (noConf ? `${t('ai.conf_unavail')}<br>` : '') + t('thr.summary', { thr: `<b>${thrText}</b>`, det: `<b>${det}/${lesions.length}</b>`, match: `<b>${match}</b>`, ai: `<b>${aiOnly}</b>` })
}

function select(id, opts = {}) {
  state.selected = id
  const r = rowsAll.find((x) => x.id === id)
  $$('#tbl tbody tr:not(.corr)').forEach((tr) => tr.classList.toggle('sel', tr.dataset.id === id))
  jumpTo(r); rebuildLabels(); if (state.mode === '3d') rebuild3D()
  renderSel()
  const pos = displayRows().findIndex((x) => x.id === id)
  $('#navPos').textContent = navText(pos, displayRows().length)
  const tr = $(`#tbl tbody tr[data-id="${id}"]`); if (tr && opts.scroll !== false) tr.scrollIntoView({ block: 'nearest' })
}
function step(d) {
  const rows = displayRows(); if (!rows.length) return
  const i = rows.findIndex((r) => r.id === state.selected)
  select(rows[(i < 0 ? (d > 0 ? 0 : rows.length - 1) : (i + d + rows.length) % rows.length)].id)
}
function nextUnreviewed() {
  const rows = displayRows(), i = rows.findIndex((r) => r.id === state.selected)
  for (let k = 1; k <= rows.length; k++) { const r = rows[(i + k + rows.length) % rows.length]; if (!isReviewed(r.id)) { select(r.id); return r.id } }
  toast(t('toast.allrev')); return null
}
function toast(msg) { const t = $('#toast'); t.textContent = msg; t.hidden = false; clearTimeout(toast._t); toast._t = setTimeout(() => (t.hidden = true), 2200) }
function finishCorrection() { state.corr = null; renderTable(); renderSel(); nextUnreviewed() }
function patchVerdict(id, k, val) { // silent update (no table re-render, keeps focus in the inline editor)
  const v = state.verdicts[id] = state.verdicts[id] || {}
  v[k] = val || null; updateBadge(); if (state.selected === id) renderSel()
}

// ---------------------------------------------------------------- feedback
function resetCaseFeedback() {
  state.verdicts = {}; state.corr = null; state.missed = []; state.missedSeq = 0; state.imported = false
  setArmed(false)
  $('#overall').value = ''; $('#rType').value = ''; $('#lesComment').value = ''
  $('#vAgree').classList.toggle('on', false); $('#vDis').classList.toggle('on', false)
  state.elapsedBase = 0; state.sessionStart = new Date(); tStart = performance.now()
  tickTimer()
  delete window.__lastExport
}
function setVerdict(id, verdict, o = {}) {
  const v = state.verdicts[id] = state.verdicts[id] || {}
  const off = o.toggle && v.verdict === verdict
  v.verdict = off ? null : verdict
  if (!v.verdict && !v.comment && !v.reader_type) delete state.verdicts[id]
  state.corr = !off && verdict === 'disagree' ? id : null // inline correction opens under the row
  renderTable(); renderSel(); updateBadge()
  if (!off && verdict === 'agree' && o.auto) nextUnreviewed()
  if (state.corr) { const c = $(`#tbl tr.corr[data-corr="${id}"]`); c && c.scrollIntoView({ block: 'nearest' }) }
}
function renderSel() {
  const r = rowsAll.find((x) => x.id === state.selected)
  const has = !!r
  for (const id of ['#vAgree', '#vDis', '#vClear', '#rType', '#lesComment']) $(id).disabled = !has
  if (!has) { $('#selInfo').textContent = t('fb.sel.empty'); return }
  const v = state.verdicts[r.id] || {}, a = aiCall(r)
  $('#selInfo').innerHTML = `<b>${r.id}</b> · ${r.kind === 'fp' ? t('row.aionly_cand') : typeChip(r.type_code) + ' · ' + regionName(r.region)} · ${a.html}`
  $('#vAgree').classList.toggle('on', v.verdict === 'agree'); $('#vDis').classList.toggle('on', v.verdict === 'disagree')
  $('#rType').value = v.reader_type || ''
  if (document.activeElement !== $('#lesComment')) $('#lesComment').value = v.comment || ''
}
function patchSel(k, val) {
  if (!state.selected) return
  const v = state.verdicts[state.selected] = state.verdicts[state.selected] || {}
  v[k] = val || null
  if (!v.verdict && !v.comment && !v.reader_type) delete state.verdicts[state.selected]
  renderTable(); updateBadge()
}
function updateBadge() {
  const n = Object.values(state.verdicts).filter((v) => v.verdict).length + state.missed.length
  $('#fbBadge').textContent = n
  $('#fbStatus').textContent = t('fb.status', { n: Object.values(state.verdicts).filter((v) => v.verdict).length, N: rowsAll.length, m: state.missed.length }) + (state.imported ? ' · ' + t('fb.imported') : '')
}
function setArmed(on) {
  state.armed = on; $('#armMiss').classList.toggle('on', on)
  $('#armMiss').textContent = on ? '● ' + t('fb.arm.on') : '+ ' + t('fb.arm')
  for (const c of ['#cvA', '#cvB', '#cv3']) $(c).style.cursor = on ? 'copy' : ''
}
function addMissed(vox, mm) {
  if (!mm) { const c = currentVox(); mm = c.mm }
  const m = { id: 'M' + (state.missedSeq = (state.missedSeq || 0) + 1), centroid_vox: vox.map((x) => Math.round(x * 10) / 10), centroid_mm: mm.map((x) => Math.round(x * 10) / 10), comment: '', added_at: new Date().toISOString() }
  state.missed.push(m); renderMissed(); rebuildLabels(); updateBadge(); if (state.mode === '3d') rebuild3D()
}
function renderMissed() {
  const el = $('#missList'); el.innerHTML = state.missed.length ? '' : `<div class="hint">${t('fb.miss.none')}</div>`
  state.missed.forEach((m, i) => {
    const d = document.createElement('div'); d.className = 'm'
    d.innerHTML = `<span class="c">${m.id}</span><span class="mono">vox (${m.centroid_vox.join(', ')})</span><button title="${t('fb.miss.del')}">✕</button><input placeholder="${t('fb.miss.comment.ph')}" value="${(m.comment || '').replace(/"/g, '&quot;')}">`
    d.querySelector('.c').onclick = () => jumpTo({ centroid_mm: m.centroid_mm })
    d.querySelector('button').onclick = () => { state.missed.splice(i, 1); renderMissed(); rebuildLabels(); updateBadge(); state.mode === '3d' && rebuild3D() }
    d.querySelector('input').oninput = (e) => { m.comment = e.target.value }
    el.appendChild(d)
  })
}
const elapsed = () => state.elapsedBase + (performance.now() - tStart) / 1000
const mmss = (s) => { s = Math.floor(s); return String(Math.floor(s / 60)).padStart(2, '0') + ':' + String(s % 60).padStart(2, '0') }
function tickTimer() { const t = mmss(elapsed()); $('#timer').textContent = t; $('#timerTop').textContent = t }

function buildFeedback() {
  const lf = rowsAll.map((r) => {
    const v = state.verdicts[r.id] || {}, a = aiCall(r)
    return {
      lesion_id: r.id, index: r.index, kind: r.kind === 'gt' ? 'reference_lesion' : 'ai_only_candidate',
      reference_type: r.kind === 'gt' ? r.type : null, centroid_vox: r.centroid_vox, centroid_mm: r.centroid_mm,
      ai_decision: { status: a.status, confidence: r.ai.confidence, pred_type: r.ai.pred_type, threshold: state.thr },
      verdict: v.verdict || 'unreviewed', reader_type: v.reader_type || null, comment: v.comment || ''
    }
  })
  return {
    schema: FEEDBACK_SCHEMA, app_version: APP_VERSION, synthetic_demo: !localMode && !!M.SYNTHETIC_DEMO, local_files: localMode,
    exported_at: new Date().toISOString(), case_id: M.case_id,
    data_version: { generator: M.generator, generator_version: M.generator_version, seed: M.seed, shape: M.shape, voxel_size_mm: M.voxel_size_mm, background: M.background },
    reader: { id: state.readerId || $('#readerId').value || 'anonymous', session_started_at: state.sessionStart.toISOString(), reading_time_s: Math.round(elapsed()) },
    ai_threshold: state.thr, lesion_feedback: lf,
    missed_lesions: state.missed.map((m) => ({ ...m })), overall_comment: $('#overall').value
  }
}
function exportFeedback() {
  const fb = buildFeedback()
  const blob = new Blob([JSON.stringify(fb, null, 2)], { type: 'application/json' })
  const a = document.createElement('a'); a.href = URL.createObjectURL(blob)
  a.download = `feedback_${fb.case_id}_${fb.reader.id.replace(/[^\w-]/g, '_')}_${fb.exported_at.replace(/[:.]/g, '-')}.json`
  document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 2000)
  window.__lastExport = fb
}
function importFeedback(obj) {
  if (!obj || obj.schema !== FEEDBACK_SCHEMA) throw new Error('Not a ' + FEEDBACK_SCHEMA + ' file')
  if (obj.case_id !== M.case_id) console.warn('case_id mismatch', obj.case_id)
  state.verdicts = {}; state.corr = null
  for (const f of obj.lesion_feedback || []) if (f.verdict !== 'unreviewed' || f.comment || f.reader_type)
    state.verdicts[f.lesion_id] = { verdict: f.verdict === 'unreviewed' ? null : f.verdict, reader_type: f.reader_type, comment: f.comment }
  state.missed = (obj.missed_lesions || []).map((m) => ({ ...m }))
  state.missedSeq = state.missed.length
  $('#overall').value = obj.overall_comment || ''
  if (obj.reader && obj.reader.id) { $('#readerId').value = obj.reader.id; state.readerId = obj.reader.id }
  state.elapsedBase = (obj.reader && obj.reader.reading_time_s) || 0; tStart = performance.now()
  renderTable(); renderSel(); renderMissed(); rebuildLabels(); updateBadge()
  state.imported = true; updateBadge()
}

// ---------------------------------------------------------------- 3D
let meshObjs = [], brainMesh = null, spinTimer = null, labels3d = []
async function ensure3D() {
  if (nv3) return
  nv3 = await makeNiivue($('#cv3'), { backColor: [0.02, 0.04, 0.07, 1], meshXRay: 0.0, isOrientCube: true, show3Dcrosshair: false })
  nv3.setSliceType(SLICE_TYPE.RENDER)
  nv3.setRenderAzimuthElevation(235, 18)
  const b = D.meshes.brain
  brainMesh = new NVMesh(new Float32Array(b.v), new Uint32Array(b.f), 'brain', new Uint8Array([190, 200, 215, 255]), 0.2, true, nv3.gl)
  nv3.addMesh(brainMesh)
  nv3.onLocationChange = onLoc
}
function ico(c, r) { // low-poly sphere (octahedron subdivided once) for markers
  const v = [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]], f = [[0, 2, 4], [2, 1, 4], [1, 3, 4], [3, 0, 4], [2, 0, 5], [1, 2, 5], [3, 1, 5], [0, 3, 5]]
  const pts = [], tris = []
  for (const q of v) pts.push(c[0] + q[0] * r, c[1] + q[1] * r, c[2] + q[2] * r)
  for (const t of f) tris.push(...t)
  return { pts: new Float32Array(pts), tris: new Uint32Array(tris) }
}
function rebuild3D() {
  if (!nv3) return
  for (const m of meshObjs) nv3.removeMesh(m)
  meshObjs = []
  brainMesh.visible = state.brain === 'glass'; brainMesh.opacity = 0.2
  const add = (mesh, name, col, op) => {
    const m = new NVMesh(new Float32Array(mesh.v), new Uint32Array(mesh.f), name, new Uint8Array([...col, 255]), op, true, nv3.gl)
    nv3.addMesh(m); meshObjs.push(m)
  }
  const thr = state.thr, labelRows = []
  for (const r of rowsAll) {
    const L = D.meshes.lesions[r.id]; if (!L) continue
    let code, show = true
    if (state.source === 'ai') { code = r.ai.pred_type_code; show = r.ai.detected && r.ai.confidence >= thr }
    else if (state.source === 'gt') { code = r.type_code; show = r.kind === 'gt' }
    else { code = 5; show = r.kind === 'gt' }
    const isSel = state.selected === r.id
    if (!show && !(isSel && r.kind === 'gt')) continue
    labelRows.push(r)
    const col = isSel ? [255, 230, 109] : (state.source === 'none' ? [154, 164, 178] : TYPE[code].color)
    const tp = state.tp3d
    const m0 = L.t0, m1 = L.t1
    if (tp === 'both') { if (m0) add(m0, r.id + '_t0', col, m1 ? 0.28 : 0.9); if (m1) add(m1, r.id + '_t1', col, 1) }
    else if (tp === 't0') { if (m0) add(m0, r.id, col, 1) }
    else if (m1) add(m1, r.id, col, 1)
  }
  for (const m of state.missed) { const s = ico(m.centroid_mm, 3.2); add({ v: s.pts, f: s.tris }, m.id, [255, 77, 240], 1) }
  labels3d = labelRows.map((r) => ({ text: r.id, mm: r.centroid_mm, sel: r.id === state.selected }))
  for (const m of state.missed) labels3d.push({ text: m.id, mm: m.centroid_mm, mark: true })
  nv3.updateGLVolume(); nv3.drawScene()
}
function setSpin(on) {
  state.spin = on; $('#spin').classList.toggle('on', on)
  clearInterval(spinTimer)
  if (on) spinTimer = setInterval(() => { nv3.scene.renderAzimuth = (nv3.scene.renderAzimuth + 1.5) % 360; nv3.drawScene() }, 40)
}

// ---------------------------------------------------------------- UI wiring
function legend() {
  $('#legend').innerHTML = Object.entries(TYPE).map(([c, ty]) => `<span class="chip"><s style="background:${rgb(ty.color)}"></s>${typeName(ty.key)}</span>`).join('') +
    `<span class="chip"><s style="background:#ffe66d"></s>${t('legend.sel')}</span><span class="chip"><s style="background:#ff4df0"></s>${t('legend.mark')}</span>` +
    `<span class="hint" style="margin-left:auto">${t('legend.hint')}</span>`
}
function wire() {
  $$('#modes button').forEach((b) => (b.onclick = () => setMode(b.dataset.mode)))
  $$('#viewSeg button').forEach((b) => (b.onclick = () => { setView(b.dataset.v); requestAnimationFrame(resizeAll) }))
  $$('#srcSeg button').forEach((b) => (b.onclick = () => {
    state.source = b.dataset.s; $$('#srcSeg button').forEach((x) => x.classList.toggle('on', x === b))
    rebuildLabels(); state.mode === '3d' && rebuild3D()
  }))
  $('#labOp').oninput = (e) => { state.labOp = +e.target.value; $('#labOpVal').textContent = e.target.value; applyLabOp() }
  $$('#styleSeg button').forEach((b) => (b.onclick = () => setStyle(b.dataset.st)))
  $('#zoomBtn').onclick = () => { state.zoomOn = !state.zoomOn; applyFocus() }
  $('#zoomReset').onclick = () => { state.zoomOn = false; applyFocus() }
  $('#convBtn').onclick = () => setConvention(!state.radiological)
  $('#wlReset').onclick = () => setWL(wlDefault[0], wlDefault[1])
  $('#wlFlair').onclick = () => setWL(wlFlairPreset[0], wlFlairPreset[1])
  $('#prevL').onclick = () => step(-1); $('#nextL').onclick = () => step(1); $('#nextU').onclick = nextUnreviewed
  const help = $('#help')
  $('#helpBtn').onclick = (e) => { e.currentTarget.focus(); toggleHelp() }
  $('#helpClose').onclick = closeHelp
  $('#researchBtn').onclick = () => (state.researchMode ? closeResearchMode() : openResearchMode())
  $('#helpBackdrop').onclick = closeHelp
  help.onclick = (e) => {
    if (e.target !== help) return
    const { top, right, bottom, left } = help.getBoundingClientRect()
    if (e.clientX < left || e.clientX >= right || e.clientY < top || e.clientY >= bottom) closeHelp()
  }
  window.addEventListener('keydown', onKey); window.addEventListener('keyup', onKeyUp); window.addEventListener('blur', () => setHold(false))
  $('#diffOp').oninput = (e) => nvB.setOpacity(2, +e.target.value)
  $('#flickRate').oninput = (e) => { $('#flickVal').textContent = (+e.target.value).toFixed(1); if (state.mode === 'flicker') startFlicker() }
  $('#flickPlay').onclick = () => { state.flickerOn = !state.flickerOn; $('#flickPlay').textContent = state.flickerOn ? '⏸' : '▶'; state.flickerOn ? startFlicker() : stopFlicker() }
  $('#swipePos').oninput = applySwipe
  const line = $('#swipeLine'); let drag = false
  line.addEventListener('pointerdown', (e) => { drag = true; line.setPointerCapture(e.pointerId) })
  line.addEventListener('pointerup', () => { drag = false })
  line.addEventListener('pointermove', (e) => {
    if (!drag) return
    const r = $('#stage').getBoundingClientRect(); $('#swipePos').value = Math.max(0, Math.min(100, ((e.clientX - r.left) / r.width) * 100)); applySwipe()
  })
  $('#thr').oninput = (e) => { state.thr = +e.target.value; renderTable(); rebuildLabels(); state.mode === '3d' && rebuild3D(); renderSel() }
  $$('.tabs button').forEach((b) => (b.onclick = () => {
    $$('.tabs button').forEach((x) => x.classList.toggle('on', x === b))
    $('#tabTable').hidden = b.dataset.tab !== 'table'; $('#tabFb').hidden = b.dataset.tab !== 'fb'
  }))
  $$('#tpSeg button').forEach((b) => (b.onclick = () => { state.tp3d = b.dataset.t; $$('#tpSeg button').forEach((x) => x.classList.toggle('on', x === b)); rebuild3D() }))
  $$('#brainSeg button').forEach((b) => (b.onclick = () => { state.brain = b.dataset.b; $$('#brainSeg button').forEach((x) => x.classList.toggle('on', x === b)); rebuild3D() }))
  $('#spin').onclick = () => setSpin(!state.spin)
  $('#reset3d').onclick = () => { nv3.setRenderAzimuthElevation(235, 18); nv3.drawScene() }
  $('#vAgree').onclick = () => setVerdict(state.selected, 'agree', { toggle: true })
  $('#vDis').onclick = () => setVerdict(state.selected, 'disagree', { toggle: true })
  $('#vClear').onclick = () => { delete state.verdicts[state.selected]; renderTable(); renderSel(); updateBadge() }
  $('#rType').onchange = (e) => patchSel('reader_type', e.target.value)
  $('#lesComment').oninput = (e) => patchSel('comment', e.target.value)
  $('#armMiss').onclick = () => setArmed(!state.armed)
  $('#addHere').onclick = () => { const c = currentVox(); addMissed(c.vox, c.mm) }
  $('#readerId').oninput = (e) => { state.readerId = e.target.value }
  $('#exportBtn').onclick = exportFeedback
  $('#importBtn').onclick = () => $('#importFile').click()
  $('#importFile').onchange = async (e) => {
    const f = e.target.files[0]; if (!f) return
    e.target.value = ''
    const session = state.sessionStart
    try {
      const data = await f.text()
      if (session === state.sessionStart) importFeedback(JSON.parse(data))
    } catch (err) {
      if (session === state.sessionStart) $('#fbStatus').textContent = t('fb.importfail', { msg: err.message })
    }
  }
  window.addEventListener('resize', resizeAll)
  const ro = new ResizeObserver(() => { clearTimeout(window.__rt); window.__rt = setTimeout(() => { resizeAll(); if (nvA && nvA.volumes.length) { applyFocus(); nvA.drawScene(); nvB.drawScene() } }, 30) })
  for (const e of ['#stageWrap', '#paneA', '#paneB', '#stage3']) ro.observe($(e))
  setInterval(() => { tickTimer(); syncWL(); updateStatus() }, 250)
}

// ---------------------------------------------------------------- Research Mode (mounted on first use)
let research = null
function showResearch(on) {
  state.researchMode = on
  $('main').hidden = on; $('#foot').hidden = on; $('#researchRoot').hidden = !on
}
function openResearchMode() {
  research ??= mountResearchMode({
    container: $('#researchRoot'), onExitToDemo: closeResearchMode, niivueCtor: Niivue, nvImageCtor: NVImage,
    deps: { schema: researchSchema, imaging: researchImaging }
  })
  setHold(false) // the Space keyup will not reach the demo any more
  showResearch(true)
  research.show()
}
function closeResearchMode() {
  if (!state.researchMode) return
  research.hide()
  showResearch(false)
  resizeAll()
}
const wantsResearch = () => location.hash === '#research' || new URLSearchParams(location.search).get('mode') === 'research'

// ---------------------------------------------------------------- reader-UX helpers
function setStyle(st) {
  state.style = st; state.labOp = st === 'outline' ? 0.85 : 0.35
  $('#labOp').value = state.labOp; $('#labOpVal').textContent = state.labOp.toFixed(2)
  $$('#styleSeg button').forEach((b) => b.classList.toggle('on', b.dataset.st === st))
  rebuildLabels(); applyLabOp()
}
function setHold(on) { if (state.hold === on) return; state.hold = on; applyLabOp() }
function updateConvText() {
  const rad = state.radiological
  $('#convBtn').textContent = t(rad ? 'conv.rad' : 'conv.neuro'); $('#convTag').textContent = t(rad ? 'conv.tag.rad' : 'conv.tag.neuro')
}
function setConvention(rad) {
  state.radiological = rad
  for (const nv of [nvA, nvB]) { nv.setRadiologicalConvention(rad); nv.drawScene() }
  updateConvText()
  requestAnimationFrame(() => applyFocus())
}
let wlLast = null
function setWL(mn, mx) { for (const nv of [nvA, nvB]) { const v = nv.volumes[0]; v.cal_min = mn; v.cal_max = mx; nv.updateGLVolume() } wlLast = [mn, mx]; syncWL() }
function syncWL() {
  if (!nvA || !nvB || !nvA.volumes.length || !nvB.volumes.length) return
  const a = nvA.volumes[0], b = nvB.volumes[0], cur = [a.cal_min, a.cal_max], curB = [b.cal_min, b.cal_max]
  if (wlLast && (curB[0] !== wlLast[0] || curB[1] !== wlLast[1]) && (cur[0] === wlLast[0] && cur[1] === wlLast[1])) { a.cal_min = b.cal_min; a.cal_max = b.cal_max; nvA.updateGLVolume(); }
  else if (wlLast && (cur[0] !== wlLast[0] || cur[1] !== wlLast[1])) { b.cal_min = a.cal_min; b.cal_max = a.cal_max; nvB.updateGLVolume() }
  wlLast = [a.cal_min, a.cal_max]
  $('#wlVal').textContent = `${Math.round(a.cal_max - a.cal_min)} / ${Math.round((a.cal_max + a.cal_min) / 2)}`
}
function updateStatus() {
  if (!nvA || !nvB || !nvA.volumes.length || !nvB.volumes.length || !arrs.lid) return
  const f = nvA.scene.crosshairPos, v = nvA.frac2vox(f).map((x) => Math.round(x)), mm = nvA.frac2mm(f)
  const idx = v[0] + v[1] * dims[0] + v[2] * dims[0] * dims[1]
  const in_ = v.every((x, i) => x >= 0 && x < dims[i])
  const lid = in_ ? arrs.lid[idx] : 0
  $('#stPos').innerHTML = `vox <b>(${v.join(', ')})</b> · mm <b>(${[0, 1, 2].map((i) => mm[i].toFixed(1)).join(', ')})</b>`
  $('#stVal').innerHTML = in_ ? `FLAIR t0 <b>${nvA.volumes[0].img[idx]}</b> · t1 <b>${nvB.volumes[0].img[idx]}</b>${lid ? ` · ${t('st.inlesion')} <b>L${String(lid).padStart(2, '0')}</b>` : ''}` : ''
}
// Safari < 15.4 has no HTMLDialogElement: emulate the modal with a backdrop and manual focus return.
const hasShowModal = (d) => typeof d.showModal === 'function'
const helpOpen = () => $('#help').hasAttribute('open')
let helpReturnFocus = null
function openHelp() {
  const help = $('#help')
  if (hasShowModal(help)) return help.showModal()
  helpReturnFocus = document.activeElement
  help.setAttribute('open', '')
  $('#helpBackdrop').hidden = false
  $('#helpClose').focus()
}
function closeHelp() {
  const help = $('#help')
  if (hasShowModal(help)) return help.close()
  help.removeAttribute('open')
  $('#helpBackdrop').hidden = true
  helpReturnFocus?.focus()
  helpReturnFocus = null
}
function toggleHelp() { helpOpen() ? closeHelp() : openHelp() }
const isTyping = (e) => /^(INPUT|TEXTAREA|SELECT)$/.test(e.target.tagName) && e.target.type !== 'range' && e.target.type !== 'radio' && e.target.type !== 'checkbox'
const otherModalOpen = () => $('dialog[open][aria-modal="true"]:not(#help)') ||
  (CSS.supports('selector(:modal)') && $('dialog:modal:not(#help)'))
function onKeyUp(e) { if (state.researchMode) return; if (e.code === 'Space') setHold(false) }
function onKey(e) {
  if (state.researchMode) return
  if (otherModalOpen()) return
  const k = e.key, isHelpKey = k === '?' || (k === '/' && e.shiftKey)
  if (helpOpen() && k === 'Tab') {
    e.preventDefault()
    const close = $('#helpClose')
    close.focus()
    close.scrollIntoView({ block: 'nearest' })
    return
  }
  if (e.ctrlKey || e.metaKey || e.altKey) return
  if (helpOpen()) { if (isHelpKey || k === 'Escape') closeHelp(); return }
  if (k === 'Escape') { if (state.corr) { state.corr = null; renderTable() } return }
  if (isTyping(e)) return
  const lower = k.toLowerCase()
  if (e.code === 'Space') { e.preventDefault(); if (!e.repeat) setHold(true); return }
  if (isHelpKey) { toggleHelp(); return }
  if (k === 'Enter' && state.corr) { finishCorrection(); return }
  const modes = { 1: 'side', 2: 'overlay', 3: 'flicker', 4: 'swipe', 5: '3d' }
  if (modes[k]) { setMode(modes[k]); return }
  const isArrowInput = e.target?.tagName === 'INPUT' && (e.target.type === 'range' || e.target.type === 'radio')
  if ((!isArrowInput && k === 'ArrowDown') || lower === 'n') { e.preventDefault(); step(1) }
  else if ((!isArrowInput && k === 'ArrowUp') || lower === 'p') { e.preventDefault(); step(-1) }
  else if (lower === 'u') nextUnreviewed()
  else if (lower === 'a' && state.selected) setVerdict(state.selected, 'agree', { auto: true })
  else if (lower === 'd' && state.selected) setVerdict(state.selected, 'disagree', {})
  else if ((k === '[' || k === ']') && !$('#thr').disabled) { const t = Math.max(0, Math.min(1, Math.round((state.thr + (k === ']' ? 0.05 : -0.05)) * 100) / 100)); $('#thr').value = t; $('#thr').dispatchEvent(new Event('input')) }
  else if (lower === 'o') setStyle(state.style === 'outline' ? 'fill' : 'outline')
  else if (lower === 'z') { state.zoomOn = !state.zoomOn; applyFocus() }
  else if (lower === 'w') setWL(0, 135)
  else if (lower === 'f' && state.mode === 'flicker') $('#flickPlay').click()
  else if (lower === 'm') { const c = currentVox(); addMissed(c.vox, c.mm) }
}

// ---------------------------------------------------------------- DOM overlay: swipe crosshair, lesion / missed-mark labels
function drawOv() {
  const cv = $('#ov'), wr = $('#stageWrap').getBoundingClientRect()
  if (cv.width !== Math.round(wr.width) || cv.height !== Math.round(wr.height)) { cv.width = Math.round(wr.width); cv.height = Math.round(wr.height) }
  const ctx = cv.getContext('2d'); ctx.clearRect(0, 0, cv.width, cv.height)
  xh = []
  if (state.mode === '3d') { draw3dLabels(ctx, cv); return }
  if (!nvB || !nvB.volumes.length) return
  const panes = state.mode === 'side' ? [[nvA, '#cvA']] .concat([[nvB, '#cvB']]) : [[nvB, '#cvB']]
  const targets = state.missed.map((m) => ({ text: m.id, mm: m.centroid_mm, col: '#ff4df0' }))
  const sel = state.source !== 'none' ? rowsAll.find((r) => r.id === state.selected) : null
  if (sel) targets.push({ text: sel.id, mm: sel.centroid_mm, col: '#ffe66d', sel: true })
  ctx.font = '600 12px -apple-system, "Segoe UI", sans-serif'; ctx.textBaseline = 'middle'
  for (const [nv, id] of panes) {
    const c = $(id), r = c.getBoundingClientRect(); if (r.width < 10 || !c.width) continue
    const sx = r.width / c.width, sy = r.height / c.height, ox = r.left - wr.left, oy = r.top - wr.top
    const frac = nv.scene.crosshairPos
    nv.screenSlices.forEach((t, i) => {
      if (t.axCorSag > 2 || !t.leftTopWidthHeight || t.leftTopWidthHeight[2] <= 0) return
      const [l, tp, w, h] = t.leftTopWidthHeight
      {
        const q = nv.frac2canvasPosWithTile(frac, t.axCorSag)
        if (q && q.tileIndex === i) {
          const x = ox + q.pos[0] * sx, y = oy + q.pos[1] * sy, x0 = ox + l * sx, x1 = ox + (l + w) * sx, y0 = oy + tp * sy, y1 = oy + (tp + h) * sy
          const g = state.mode === 'swipe' ? 0 : 6 // swipe: unbroken line through the divider; others: small gap at the centre
          ctx.strokeStyle = 'rgba(51,255,153,0.9)'; ctx.lineWidth = 1.5
          ctx.beginPath()
          ctx.moveTo(x, y0); ctx.lineTo(x, y - g); ctx.moveTo(x, y + g); ctx.lineTo(x, y1)
          ctx.moveTo(x0, y); ctx.lineTo(x - g, y); ctx.moveTo(x + g, y); ctx.lineTo(x1, y); ctx.stroke()
          xh.push({ x, y, x0, x1, y0, y1, pane: id })
        }
      }
      const axis = [2, 1, 0][t.axCorSag]
      for (const tg of targets) {
        const f = nv.mm2frac(tg.mm)
        if (Math.abs(f[axis] - t.sliceFrac) * dims[axis] > 3) continue
        const q = nv.frac2canvasPosWithTile(f, t.axCorSag); if (!q || q.tileIndex !== i) continue
        const x = ox + q.pos[0] * sx + (tg.sel ? 16 : 9), y = oy + q.pos[1] * sy - (tg.sel ? 16 : 9)
        const tw = ctx.measureText(tg.text).width
        ctx.fillStyle = 'rgba(8,14,22,0.82)'; ctx.strokeStyle = tg.col; ctx.lineWidth = 1
        ctx.beginPath(); ctx.roundRect(x - 4, y - 9, tw + 8, 18, 9); ctx.fill(); ctx.stroke()
        ctx.fillStyle = tg.col; ctx.fillText(tg.text, x, y + 0.5)
      }
    })
  }
}
let xh = []
function draw3dLabels(ctx, cv) { // project lesion centroids with niivue's own MVP matrix -> DOM labels (ID matches table rows)
  if (!nv3 || !labels3d.length) return
  const c = $('#cv3'), r = c.getBoundingClientRect(), wr = $('#stageWrap').getBoundingClientRect()
  const ltwh = [0, 0, c.width, c.height], sx = r.width / c.width, sy = r.height / c.height
  const [mvp] = nv3.calculateMvpMatrix(null, ltwh, nv3.scene.renderAzimuth, nv3.scene.renderElevation)
  ctx.font = '600 12px -apple-system, "Segoe UI", sans-serif'; ctx.textBaseline = 'middle'
  for (const L of labels3d) {
    const p = nv3.calculateScreenPoint(L.mm, mvp, ltwh); if (!p || !isFinite(p[0])) continue
    const x = r.left - wr.left + p[0] * sx + 8, y = r.top - wr.top + p[1] * sy - 8, col = L.mark ? '#ff4df0' : L.sel ? '#ffe66d' : '#e8f1fb'
    const tw = ctx.measureText(L.text).width
    ctx.fillStyle = 'rgba(8,14,22,0.78)'; ctx.strokeStyle = col; ctx.lineWidth = 1
    ctx.beginPath(); ctx.roundRect(x - 4, y - 9, tw + 8, 18, 9); ctx.fill(); ctx.stroke()
    ctx.fillStyle = col; ctx.fillText(L.text, x, y + 0.5)
  }
}
function ovLoop() { try { drawOv() } catch (e) { /* tiles not ready yet */ } requestAnimationFrame(ovLoop) }
function pickRepresentative() { // large, clearly enlarged lesion that the AI got right (type + confidence)
  if (!lesions.length) return null
  const cand = lesions.filter((l) => l.type === 'enlarged' && l.ai.detected && l.ai.pred_type === 'enlarged' && l.ai.confidence >= 0.8)
  cand.sort((a, b) => localMode ? b.volume_mm3 - a.volume_mm3 : b.t1_volume_mm3 - a.t1_volume_mm3)
  return (cand[0] || lesions.find((l) => l.type_code !== 5) || lesions[0]).id
}

async function main() {
  $('#caseId').textContent = M.case_id; $('#caseId2').textContent = M.case_id
  const { readerId, ...entryState } = history.state || {}
  $('#readerId').value = state.readerId = readerId || ''
  if (readerId !== undefined) history.replaceState(entryState, '')
  wire(); wireLang(); applyI18n()
  wireLocalLoader({ $, t, NVImage, onLoadLocal: applyLocalCase, onResetDemo: () => {
    history.replaceState({ ...history.state, readerId: $('#readerId').value }, '')
    location.reload()
  } })
  await initViewers()
  setConvention(true); setWL(wlDefault[0], wlDefault[1]); applyLabOp()
  rebuildLabels()
  $('#loading').remove()
  requestAnimationFrame(ovLoop)
  const repId = pickRepresentative()
  if (repId) select(repId, { scroll: getComputedStyle($('main')).flexDirection === 'row' }) // open on a representative changing lesion
  window.__lcv = { state, nvA, nvB, get nv3() { return nv3 }, setMode, select, rebuildLabels, get rowsAll() { return rowsAll }, buildFeedback, importFeedback, i18n: { t, setLang: (l) => { setLang(l); applyI18n() }, getLang, DICTS, warnings: i18nWarnings, LANGS }, setView, showFrame, step, nextUnreviewed, displayRows, setStyle, setHold, applyFocus, setWL, xhairInfo: () => xh, rep: pickRepresentative, openResearchMode, closeResearchMode, ready: true }
  if (wantsResearch()) openResearchMode()
}
// ---------------------------------------------------------------- i18n application
function renderHelp() {
  const K = (...ks) => ks.map((k) => `<kbd>${k}</kbd>`).join(' ')
  const rows = [
    [K('↑', '↓') + ' / ' + K('P', 'N'), 'help.r1'], [K('U'), 'help.r2'], [K('A'), 'help.r3'], [K('D'), 'help.r4'],
    [K('Enter') + ' / ' + K('Esc'), 'help.r5'], [K('1') + '–' + K('5'), 'help.r6'], [K('[', ']'), 'help.r7'],
    [K(t('key.space')), 'help.r8'], [K('O'), 'help.r9'], [K('Z'), 'help.r10'], [K('W'), 'help.r11'],
    [K('F'), 'help.r12'], [K('M'), 'help.r13'], [K('?'), 'help.r14']
  ]
  $('#helpTbl').innerHTML = rows.map(([k, key]) => `<tr><td>${k}</td><td>${t(key)}</td></tr>`).join('')
}
function applyI18n() {
  const lang = getLang()
  document.documentElement.lang = HTML_LANG[lang]; document.title = t('app.doctitle')
  $$('[data-i18n]').forEach((el) => { el.textContent = t(el.dataset.i18n) })
  for (const [attr, dattr] of [['title', 'i18nTitle'], ['placeholder', 'i18nPlaceholder'], ['aria-label', 'i18nAriaLabel']])
    $$(`[data-i18n-${attr}]`).forEach((el) => el.setAttribute(attr, t(el.dataset[dattr])))
  $$('#langSw button').forEach((b) => { const on = b.dataset.lang === lang; b.classList.toggle('on', on); b.setAttribute('aria-pressed', on) })
  $('#interval').textContent = localMode ? t('local.interval') : t('interval.value', { n: M.followup_interval_months })
  applyLocalStrings()
  updateTags(); updateConvText(); renderHelp(); legend(); renderTable(); renderSel(); renderMissed(); updateBadge(); setArmed(state.armed)
}
function wireLang() {
  $$('#langSw button').forEach((b) => (b.onclick = () => { setLang(b.dataset.lang); applyI18n() }))
}
initLang()

main().catch((e) => { console.error('INIT FAILED', e); $('#loading').textContent = 'Init failed: ' + e.message })
