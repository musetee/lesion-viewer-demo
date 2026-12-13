import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'
import { cmapper } from '@niivue/niivue'
import { setLang, t } from '../src/i18n.js'
import { buildLocalDataset } from '../src/local_loader.js'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const mainSrc = fs.readFileSync(path.join(root, 'src/main.js'), 'utf8')

test('lesion table shows only the measured mask volume locally and keeps demo volumes and delta', () => {
  const hdr = { dims: [3, 1289, 1, 1], pixDims: [1, 1, 1, 1] }
  const expertImg = new Uint8Array(1289).fill(2)
  const local = buildLocalDataset({ hdr, expertImg }).manifest.lesions[0]
  const demo = JSON.parse(fs.readFileSync(path.join(root, 'data/lesions.json'), 'utf8')).lesions.find((r) => r.id === 'L01')
  const formatters = mainSrc.slice(mainSrc.indexOf('const fmtDelta'), mainSrc.indexOf('// default order:'))
  const renderer = mainSrc.slice(mainSrc.indexOf('const navText'), mainSrc.indexOf('function select('))
  const renderVolumes = (lesion, localMode) => {
    const rowsAll = [{ ...lesion, kind: 'gt' }]
    const row = { dataset: {} }
    const tb = { appendChild() {} }
    vm.runInNewContext(formatters + renderer + '\nrenderTable()', {
      localMode, rowsAll, lesions: rowsAll, t,
      state: { selected: lesion.id, verdicts: {}, thr: 0.5 },
      $: (s) => s === '#tbl tbody' ? tb : {},
      $$: () => [],
      document: { createElement: () => row },
      displayRows: () => rowsAll,
      aiCall: () => ({ status: 'match', html: '' }),
      regionName: () => '',
      typeChip: () => '',
      renderChips() {},
      isReviewed: () => false
    })
    return [...row.innerHTML.matchAll(/<td class="num">([^<]*)<\/td>/g)].map((m) => m[1])
  }
  try {
    for (const lang of ['en', 'de', 'zh']) {
      setLang(lang)
      assert.deepEqual(renderVolumes(local, true), ['1289 mm³'], `local volume (${lang})`)
      assert.deepEqual(renderVolumes(demo, false), ['400', '1289', '+222%'], `demo volumes (${lang})`)
    }
  } finally {
    setLang('en')
  }
  assert.equal(local.volume_mm3, 1289)
  assert.equal('t0_volume_mm3' in local || 't1_volume_mm3' in local || 'delta_pct' in local, false)
})

function loadColorHelpers() {
  const start = mainSrc.indexOf('const TYPE = {')
  const end = mainSrc.indexOf('// ---------------------------------------------------------------- state')
  assert.ok(start !== -1 && end > start, 'could not locate color constants/helpers in src/main.js')
  const block = mainSrc.slice(start, end)
  const ctx = {
    cmapper,
    t: (k) => k
  }
  vm.runInNewContext(`${block}\nthis.__exported = { TYPE, MARK, HI, labelColorMap, labelLUT }`, ctx)
  return ctx.__exported
}

function loadRebuildLabels({ state, rowsAll, arrs, dims }) {
  const start = mainSrc.indexOf('function sphere(')
  const end = mainSrc.indexOf('// ---------------------------------------------------------------- 2D view / modes')
  assert.ok(start !== -1 && end > start, 'could not locate rebuildLabels block in src/main.js')
  const block = mainSrc.slice(start, end)
  const N = dims[0] * dims[1] * dims[2]
  const imgA = new Uint8Array(N)
  const imgB = new Uint8Array(N)
  let updated = 0
  const makeNv = (img) => ({
    volumes: [null, { img }],
    setOpacity() {},
    updateGLVolume() { updated++ }
  })
  const aiTypeByIndex = new Uint8Array(256)
  rowsAll.forEach((r) => { aiTypeByIndex[r.index] = r.ai.pred_type_code || 0 })
  const ctx = {
    dims,
    N,
    MARK: 7,
    HI: 8,
    state,
    rowsAll,
    arrs,
    aiTypeByIndex,
    nvA: makeNv(imgA),
    nvB: makeNv(imgB),
    Uint8Array
  }
  vm.runInNewContext(`${block}\nthis.__exported = { rebuildLabels }`, ctx)
  return { rebuildLabels: ctx.__exported.rebuildLabels, imgA, imgB, getUpdated: () => updated }
}

test('labelColorMap returns raw ColorMap accepted by cmapper.makeLabelLut (prevents local NIfTI crash)', () => {
  const { labelColorMap, labelLUT } = loadColorHelpers()
  const raw = labelColorMap()
  assert.ok(Array.isArray(raw.R) && Array.isArray(raw.G) && Array.isArray(raw.B))
  assert.equal(raw.R.length, raw.I.length)
  assert.equal(raw.A[0], 0, 'background label 0 must be transparent')

  // Simulates NVImage.setColormapLabel(cm) which calls cmapper.makeLabelLut(cm)
  const lut = cmapper.makeLabelLut(raw)
  assert.ok(lut && lut.lut instanceof Uint8ClampedArray)

  // Confirm compiled LUT would fail if passed into setColormapLabel again
  assert.throws(() => cmapper.makeLabelLut(labelLUT()), /Invalid colormap table/)

  // Verify applyLocalCase passes labelColorMap(), not labelLUT()
  const applyStart = mainSrc.indexOf('async function applyLocalCase(')
  const applyEnd = mainSrc.indexOf('function applyLocalStrings(')
  const applyBlock = mainSrc.slice(applyStart, applyEnd)
  assert.ok(applyBlock.includes('setColormapLabel(labelColorMap())'))
  assert.equal(applyBlock.includes('setColormapLabel(labelLUT())'), false)
})

test('Mask Off (state.source === "none") hides both masks and selected lesion highlight', () => {
  const dims = [4, 4, 4]
  const N = 64
  const gt = new Uint8Array(N)
  const lid = new Uint8Array(N)
  const prob = new Uint8Array(N)
  const pid = new Uint8Array(N)
  gt[21] = 2
  lid[21] = 1
  prob[21] = 95
  pid[21] = 1

  const rowsAll = [{ id: 'L01', index: 1, kind: 'gt', ai: { pred_type_code: 2 } }]
  const state = { source: 'none', style: 'fill', thr: 0.5, selected: 'L01', missed: [], hold: false, labOp: 0.85 }
  const { rebuildLabels, imgA, imgB } = loadRebuildLabels({ state, rowsAll, arrs: { gt, lid, prob, pid }, dims })

  rebuildLabels()
  assert.equal(imgA[21], 0, 'Off mode must clear selected lesion highlight on baseline pane')
  assert.equal(imgB[21], 0, 'Off mode must clear selected lesion highlight on follow-up pane')
  assert.equal(imgA.reduce((a, b) => a + b, 0), 0)

  // Switching back to Expert or AI restores the selected highlight (HI = 8)
  state.source = 'gt'
  rebuildLabels()
  assert.equal(imgA[21], 8)
  assert.equal(imgB[21], 8)

  state.source = 'ai'
  rebuildLabels()
  assert.equal(imgA[21], 8)
  assert.equal(imgB[21], 8)
})

test('loading a local case clears the previous case feedback and starts a fresh reading timer', async () => {
  const state = {
    mode: 'side', selected: 'L01', corr: 'L01', filter: 'all',
    verdicts: { L01: { verdict: 'disagree', reader_type: 'shrunk', comment: 'Previous lesion note' } },
    missed: [{ id: 'M3' }], missedSeq: 3, armed: true, imported: true,
    elapsedBase: 120, sessionStart: new Date(0), readerId: 'test-reader'
  }
  const fields = new Map()
  const $ = (selector) => {
    if (!fields.has(selector)) {
      const classes = new Set()
      fields.set(selector, {
        value: '', style: {},
        classList: {
          add: (key) => classes.add(key),
          contains: (key) => classes.has(key),
          toggle: (key, on) => on ? classes.add(key) : classes.delete(key)
        }
      })
    }
    return fields.get(selector)
  }
  $('#overall').value = 'Previous case comment'
  $('#readerId').value = state.readerId
  $('#rType').value = 'shrunk'
  $('#lesComment').value = 'Previous lesion note'
  $('#vDis').classList.add('on')
  $('#armMiss').classList.add('on')
  $('#cvA').style.cursor = 'copy'
  const img = { hdr: { dims: [3, 2, 2, 2] } }
  const makeNv = () => ({
    volumes: [],
    addVolume(vol) { this.volumes.push(vol) }
  })
  const noop = () => {}
  const localCase = mainSrc.slice(mainSrc.indexOf('async function applyLocalCase('), mainSrc.indexOf('function sphere('))
  const feedback = mainSrc.slice(mainSrc.indexOf('// ---------------------------------------------------------------- feedback'), mainSrc.indexOf('// ---------------------------------------------------------------- 3D'))
  const ctx = {
    state, $, $$: () => [], t: (key) => key,
    APP_VERSION: 'test', FEEDBACK_SCHEMA: 'lesion-change-feedback/1.0',
    localMode: false, M: {}, lesions: [], fps: [], rowsAll: [], arrs: {}, dims: [], N: 0,
    wlDefault: [], wlFlairPreset: [], tStart: 0, performance: { now: () => 5000 },
    document: { activeElement: $('#lesComment') }, window: {},
    nvA: makeNv(), nvB: makeNv(), NVImage: { zerosLike: () => ({ setColormapLabel: noop, img: new Float32Array(8) }) },
    labelColorMap: noop, refreshAiTypeMap: noop, setWL: noop, applyLabOp: noop,
    rebuildLabels: noop, renderTable: noop, applyFocus: noop, toast: noop
  }
  vm.runInNewContext(`${localCase}\n${feedback}\nthis.__exported = { applyLocalCase, buildFeedback }`, ctx)
  const { applyLocalCase, buildFeedback } = ctx.__exported
  const previous = buildFeedback()
  await applyLocalCase({
    img0: img, img1: img, wl: {}, diffArr: new Float32Array(8),
    dataset: { manifest: { case_id: 'local-test', lesions: [], ai_false_positives: [] } },
    hasExpert: false, hasAi: false
  })
  const current = buildFeedback()

  assert.equal(current.case_id, 'local-test')
  assert.equal(current.overall_comment, '', 'export must not include the previous case comment')
  assert.equal($('#overall').value, '')
  assert.equal($('#rType').value, '')
  assert.equal($('#lesComment').value, '')
  assert.equal($('#vDis').classList.contains('on'), false)
  assert.equal(Object.keys(state.verdicts).length, 0)
  assert.equal(state.corr, null)
  assert.equal(current.missed_lesions.length, 0)
  assert.equal(state.missedSeq, 0)
  assert.equal(state.armed, false)
  assert.equal($('#armMiss').classList.contains('on'), false)
  assert.equal($('#cvA').style.cursor, '')
  assert.equal(state.imported, false)
  assert.equal($('#fbBadge').textContent, 0)
  assert.equal(current.reader.id, previous.reader.id)
  assert.equal($('#readerId').value, 'test-reader')
  assert.notEqual(current.reader.session_started_at, previous.reader.session_started_at)
  assert.equal(current.reader.reading_time_s, 0)
  assert.equal($('#timer').textContent, '00:00')
  assert.equal($('#timerTop').textContent, '00:00')
})

test('returning to the demo restores the reader ID for one reload only', async () => {
  const start = mainSrc.indexOf('async function main()')
  const end = mainSrc.indexOf('// ---------------------------------------------------------------- i18n application', start)
  const reader = { value: '' }
  const history = {
    state: { unrelated: true },
    replaceState(value) { this.state = value }
  }
  const noop = () => {}
  const ctx = {
    M: { case_id: 'demo' }, state: {}, history, location: { reload: noop },
    $: (selector) => selector === '#readerId' ? reader : {},
    wire: noop, wireLang: noop, applyI18n: noop, applyLocalCase: noop, NVImage: {}, t: noop,
    wireLocalLoader: ({ onResetDemo }) => { ctx.resetDemo = onResetDemo },
    initViewers: async () => { throw new Error('skip viewer rendering') }
  }
  vm.runInNewContext(`${mainSrc.slice(start, end)}\nthis.startDemo = main`, ctx)
  const openDemo = () => assert.rejects(ctx.startDemo(), /skip viewer rendering/)

  await openDemo()
  reader.value = 'test-reader'
  ctx.resetDemo()
  await openDemo()
  assert.equal(reader.value, 'test-reader')
  assert.equal(ctx.state.readerId, 'test-reader')
  assert.equal(history.state.unrelated, true)
  reader.value = ''
  await openDemo()
  assert.equal(reader.value, '', 'a subsequent refresh must not resurrect the previous reader ID')
})
