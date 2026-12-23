import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'
import { setLang, t } from '../src/i18n.js'
import { buildLocalDataset } from '../src/local_loader.js'
import * as schema from '../src/research/schema.js'
import * as imaging from '../src/research/imaging.js'
import { createResearchController, researchKeyAction } from '../src/research/ui.js'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8')
const mainSrc = read('src/main.js')
const slice = (from, to) => {
  const a = mainSrc.indexOf(from), b = mainSrc.indexOf(to, a)
  assert.ok(a !== -1 && b > a, `markers not found in src/main.js: ${from}`)
  return mainSrc.slice(a, b)
}

// ---------------------------------------------------------------- 1. standalone build

test('standalone file contains Research Mode, loads no external script, and src/research makes no network call', () => {
  const html = read('viewer_standalone.html')
  assert.match(html, /<button id="researchBtn"/)
  assert.match(html, /<\/main>\s*<section id="researchRoot" hidden><\/section>/)
  assert.match(html, /\.rm-root\{/, 'Research Mode styles are inlined')
  assert.match(html, /id="localDlg"/, 'the local NIfTI dialog is kept')
  assert.doesNotMatch(html, /<script\b[^>]*\bsrc\s*=/i)
  assert.equal(html.includes('pulse.musetee.org'), false)

  for (const f of fs.readdirSync(path.join(root, 'src/research'))) {
    assert.doesNotMatch(read(`src/research/${f}`), /\bfetch\s*\(|XMLHttpRequest|WebSocket|sendBeacon|EventSource|https?:\/\//, f)
  }
})

// ---------------------------------------------------------------- 2. binary masks have no confidence

function loadAiCall(state) {
  const ctx = { t, state }
  const types = slice('const TYPE = {', '// ---------------------------------------------------------------- state')
  vm.runInNewContext(`${types}\n${slice('function aiCallBinary(', 'const ANOMALY')}\nthis.aiCall = aiCall`, ctx)
  return ctx.aiCall
}

// Lesion 1..3, prediction 3..5 (one shared voxel), prediction 9..10 without a lesion, lesion 14..15 without a prediction.
function binaryCase(expertCode = 1, aiCode = 1) {
  const n = 18, expertImg = new Uint8Array(n), aiImg = new Uint8Array(n)
  expertImg.fill(expertCode, 1, 4); aiImg.fill(aiCode, 3, 6); aiImg.fill(aiCode, 9, 11); expertImg.fill(expertCode, 14, 16)
  return buildLocalDataset({ hdr: { dims: [3, n, 1, 1], pixDims: [1, 1, 1, 1] }, expertImg, aiImg })
}

test('a one-voxel binary hit is detected at every threshold; real confidences still follow the threshold', () => {
  const { lesions: [hit, miss], ai_false_positives: [fp] } = binaryCase().manifest
  assert.deepEqual([hit.ai.detected, hit.ai.ref_dice, hit.ai.confidence, hit.ai.confidence_available], [true, 0.333, null, false])
  const state = { thr: 0.5 }, aiCall = loadAiCall(state)
  const text = (r) => aiCall(r).html.replace(/<[^>]*>/g, '')
  const mismatch = binaryCase(1, 2).manifest.lesions[0]
  for (const thr of [0, 0.5, 0.95, 1]) {
    state.thr = thr
    assert.equal(aiCall({ ...hit, kind: 'gt' }).status, 'match', `thr ${thr}`)
    assert.equal(text({ ...hit, kind: 'gt' }), '✓ Detected (ref Dice 0.333)')
    assert.equal(aiCall({ ...mismatch, kind: 'gt' }).status, 'type_mismatch')
    assert.equal(aiCall({ ...miss, kind: 'gt' }).status, 'missed')
    assert.equal(aiCall({ ...fp, kind: 'fp' }).status, 'ai_only')
    assert.doesNotMatch(text({ ...fp, kind: 'fp' }), /\d/, 'no invented confidence')
  }

  const demo = { kind: 'gt', type_code: 1, ai: { detected: true, confidence: 0.4, pred_type_code: 1 } }
  state.thr = 0.5
  assert.equal(aiCall(demo).status, 'missed')
  assert.equal(aiCall({ ...demo, kind: 'fp' }).status, 'below_threshold')
  state.thr = 0.4
  assert.equal(aiCall(demo).status, 'match')
})

test('the threshold slider is disabled only for local cases without confidence, in every language', () => {
  const render = (rows, localMode) => {
    const els = {}, $ = (s) => (els[s] ??= { appendChild() {} })
    vm.runInNewContext(`${slice('const navText', 'function select(')}\nrenderTable()`, {
      localMode, rowsAll: rows, lesions: rows, t, $, $$: () => [], state: { thr: 0.5, verdicts: {} }, isReviewed: () => false,
      displayRows: () => [], renderChips() {}, aiCall: () => ({ status: 'match' }), document: {}
    })
    return els
  }
  const local = binaryCase().manifest.lesions, demo = [{ id: 'L01', kind: 'gt', ai: { detected: true, confidence: 0.4 } }]
  try {
    for (const [lang, hint] of [['en', 'Confidence unavailable (binary mask)'], ['de', 'Konfidenz nicht verfügbar (Binärmaske)'], ['zh', '无置信度（二值掩膜）']]) {
      setLang(lang)
      const a = render(local, true), b = render(demo, false)
      assert.equal(a['#thr'].disabled, true)
      assert.ok(a['#thrSummary'].innerHTML.includes(hint))
      assert.equal(b['#thr'].disabled, false)
      assert.equal(b['#thrVal'].textContent, '0.50')
      assert.equal(b['#thrSummary'].innerHTML.includes(hint), false)
    }
  } finally { setLang('en') }
})

test('the AI overlay keeps binary voxels at any threshold and lesion ids above 255', () => {
  const n = 1200, mask = new Uint8Array(n)
  for (let i = 0; i < 300; i++) mask[i * 4 + 1] = 2
  const { manifest, arrs } = buildLocalDataset({ hdr: { dims: [3, n, 1, 1], pixDims: [1, 1, 1, 1] }, expertImg: mask, aiImg: mask })
  assert.equal(manifest.lesions.length, 300)
  const img = new Uint8Array(n), nv = { volumes: [null, { img }], updateGLVolume() {} }
  const state = { source: 'ai', style: 'fill', thr: 1, selected: null, missed: [] }
  const src = slice('let aiTypeByIndex', 'async function applyLocalCase(') + slice('function sphere(', '// ---------------------------------------------------------------- 2D view / modes')
  vm.runInNewContext(`${src}\nrebuildLabels()`, { rowsAll: manifest.lesions, arrs, dims: [n, 1, 1], N: n, HI: 8, MARK: 7, state, nvA: nv, nvB: nv })
  assert.deepEqual(img, mask)
})

// ---------------------------------------------------------------- mode switch

function loadModeSwitch() {
  const els = {}, calls = []
  const ctx = {
    state: { researchMode: false }, $: (s) => (els[s] ??= { hidden: s === '#researchRoot' }),
    Niivue: class {}, NVImage: class {}, researchSchema: schema, researchImaging: imaging, URLSearchParams,
    location: { hash: '', search: '' }, setHold: (on) => calls.push(`hold ${on}`), resizeAll: () => calls.push('resize'),
    mountResearchMode: (o) => { ctx.mounted = o; calls.push('mount'); return { show: () => calls.push('show'), hide: () => calls.push('hide') } }
  }
  vm.runInNewContext(`${slice('let research = null', '// ---------------------------------------------------------------- reader-UX helpers')}
    Object.assign(this, { openResearchMode, closeResearchMode, wantsResearch })`, ctx)
  return { ctx, els, calls }
}

test('Research Mode mounts once, swaps with the demo and opens from the URL only on request', async () => {
  const { ctx, els, calls } = loadModeSwitch()
  const hidden = () => [els.main.hidden, els['#foot'].hidden, els['#researchRoot'].hidden, ctx.state.researchMode]
  ctx.openResearchMode()
  assert.deepEqual(hidden(), [true, true, false, true])
  ctx.mounted.onExitToDemo()
  assert.deepEqual(hidden(), [false, false, true, false])
  ctx.openResearchMode()
  assert.deepEqual(calls, ['mount', 'hold false', 'show', 'hide', 'resize', 'hold false', 'show'])

  // The dependencies main.js passes are the ones the controller reads.
  const ctl = createResearchController({ deps: ctx.mounted.deps, reviewerId: 'r1' })
  assert.equal((await ctl.openFileMap(fileMapOf(SYNTHETIC))).length, 2)

  assert.equal(ctx.wantsResearch(), false)
  ctx.location.hash = '#research'
  assert.equal(ctx.wantsResearch(), true)
  Object.assign(ctx.location, { hash: '', search: '?mode=research' })
  assert.equal(ctx.wantsResearch(), true)
})

test('demo shortcuts are silent while Research Mode is open', () => {
  const ctx = { state: { researchMode: true } } // every other name is missing, so any further step would throw
  vm.runInNewContext(`${slice('const isTyping =', '// ---------------------------------------------------------------- DOM overlay')}\nObject.assign(this, { onKey, onKeyUp })`, ctx)
  for (const key of ['n', 'a', '[', '1', '?', 'Escape', ' ']) {
    const ev = { key, code: key === ' ' ? 'Space' : '', target: { tagName: 'BODY' }, preventDefault() { assert.fail('handled') } }
    ctx.onKey(ev); ctx.onKeyUp(ev)
  }
})

test('Research Mode shortcuts ignore closed dialogs and leave keys to visible modals', () => {
  const src = read('src/research/ui.js')
  const start = src.indexOf('  const keyActions ='), end = src.indexOf("  on(window, 'keyup'", start)
  assert.ok(start !== -1 && end > start, 'could not locate Research Mode keydown listener')
  const template = read('src/template.html')
  const dialogs = ['help', 'localDlg'].map((id) => {
    assert.match(template, new RegExp(`<dialog id="${id}" [^>]*aria-modal="true"[^>]*>`))
    return { tag: 'dialog', ariaModal: true, open: false, getClientRects() { return this.open ? [{}] : [] } }
  })
  const modal = { tag: 'div', ariaModal: true, display: 'none', visibility: 'visible', getClientRects() { return this.display === 'none' ? [] : [{}] } }
  const querySelectorAll = (selector) => [...dialogs, modal].filter((el) => selector.split(',').some((sel) => {
    if (sel === 'dialog[open]') return el.tag === 'dialog' && el.open
    if (sel === '[aria-modal="true"]:not([hidden])') return el.ariaModal && !el.hidden
    if (sel === '[aria-modal="true"]:not(dialog):not([hidden])') return el.tag !== 'dialog' && el.ariaModal && !el.hidden
    assert.fail(`Unexpected modal selector: ${sel}`)
  }))
  const calls = []
  const spy = (name) => () => calls.push(name)
  let keydown
  vm.runInNewContext(src.slice(start, end), {
    window: {}, on: (_el, _type, listener) => { keydown = listener }, visible: () => true,
    document: { querySelectorAll, querySelector: (sel) => querySelectorAll(sel)[0] ?? null },
    getComputedStyle: (el) => ({ visibility: el.visibility ?? 'visible' }),
    researchKeyAction, ctl: { nav: { screen: 'detail' } }, flushNote() {},
    actions: { next: spy('next'), prev: spy('prev'), unrev: spy('unreviewed'), back: spy('back') },
    setHold: (on) => calls.push(on)
  })
  const pressShortcuts = (allowed, scenario) => {
    calls.length = 0
    for (const key of ['N', 'p', 'u', 'Escape', ' ']) {
      let prevented = false, stopped = false
      keydown({ key, target: { tagName: 'DIV' }, preventDefault() { prevented = true }, stopImmediatePropagation() { stopped = true } })
      assert.deepEqual([prevented, stopped], [allowed, allowed], `${key}: ${scenario}`)
    }
    assert.deepEqual(calls, allowed ? ['next', 'prev', 'unreviewed', 'back', true] : [], scenario)
  }
  pressShortcuts(true, 'both template dialogs are closed')
  for (const dialog of dialogs) {
    dialog.open = true
    pressShortcuts(false, 'an open dialog must retain its keys')
    dialog.open = false
  }
  modal.display = 'block'
  pressShortcuts(false, 'a visible ARIA modal must retain its keys')
  modal.visibility = 'hidden'
  pressShortcuts(true, 'a CSS-hidden ARIA modal must not suppress shortcuts')
})

// ---------------------------------------------------------------- 3. end to end on result folders

const SYNTHETIC = path.join(root, 'fixtures/research_synthetic')
const LOCAL_REVIEW_DIR = process.env.RESEARCH_REVIEW_DIR || ''

function fileMapOf(dir) {
  return new Map(fs.readdirSync(dir, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => {
    const file = path.join(e.parentPath, e.name)
    return [path.relative(dir, file).split(path.sep).join('/'), {
      text: async () => fs.readFileSync(file, 'utf8'), arrayBuffer: async () => new Uint8Array(fs.readFileSync(file)).buffer
    }]
  }))
}
const memoryStorage = () => { const m = new Map(); return { getItem: (k) => m.get(k) ?? null, setItem: (k, v) => { m.set(k, String(v)) } } }
async function openPackage(dir) {
  const { experiments } = await schema.discoverManifests(fileMapOf(dir))
  const ctl = createResearchController({ deps: { schema, imaging }, storage: memoryStorage(), reviewerId: 'r1' })
  ctl.setExperiments(experiments)
  return { experiments, ctl }
}
const outcomeIds = (rows, model, bin, outcome) => rows.filter((r) => r.size_bin === bin && r.models[model]?.detection_outcome === outcome).map((r) => r.pair_id)

function reviewRoundTrip(ctl, model, bin, outcome) {
  const want = outcomeIds(ctl.rows, model, bin, outcome), pair = want.at(-1)
  assert.ok(want.length)
  assert.deepEqual(ctl.openCount({ modelId: model, sizeBin: bin, metric: `outcome|${outcome}` }), want)
  assert.deepEqual(ctl.getBatch().rows.map((r) => r.pair_id), want)
  const filters = { ...ctl.nav.filters }
  assert.equal(ctl.openDetail(pair, model, 226), true)
  assert.deepEqual([ctl.nav.screen, ctl.nav.activePairId, ctl.nav.activeModelId], ['detail', pair, model])
  ctl.setFlag({ categories: ['segmentation'], note: 'check edge' })
  const back = ctl.back()
  assert.deepEqual([ctl.nav.screen, back.pairId, back.modelId, back.scrollTop, back.selectedIndex], ['batch', pair, model, 226, want.length - 1])
  assert.deepEqual(ctl.nav.filters, filters)
  assert.equal(ctl.store.isFlagged(pair, model), true)
  assert.equal(ctl.entry(pair, model).note, 'check edge')
  return want
}

test('synthetic Stage 1 and Stage 2: discovery, validation, counts and review round trip', async () => {
  const { experiments, ctl } = await openPackage(SYNTHETIC)
  assert.deepEqual(experiments.map((e) => e.manifest.comparison_mode), ['co_located', 'site_comparison'])
  experiments.forEach(({ manifest, rows, assets }, i) => {
    assert.deepEqual(schema.validateExperiment(manifest, rows, { isAssetPresent: (id) => assets[id]?.present === true }).errors, [])
    ctl.openExperiment(i)
    assert.deepEqual(ctl.errors, [])
    const summary = schema.computeModelSizeSummary(manifest, rows)
    let opened = 0
    for (const { id: model } of manifest.models) for (const { id: bin } of manifest.size_bins) {
      for (const o of ['both_hit', 'orig_only', 'recon_only', 'both_miss']) {
        assert.equal(summary[model][bin][o], outcomeIds(rows, model, bin, o).length, `${manifest.experiment_id} ${model} ${bin} ${o}`)
        if (summary[model][bin][o]) { reviewRoundTrip(ctl, model, bin, o); opened++ }
      }
    }
    assert.ok(opened > 0)
  })
})

test('optional local review package (RESEARCH_REVIEW_DIR): WMH-SynthSeg medium 7-row check',
  { skip: LOCAL_REVIEW_DIR && fs.existsSync(LOCAL_REVIEW_DIR) ? false : 'set RESEARCH_REVIEW_DIR to run against a local review folder' }, async () => {
    const { experiments, ctl } = await openPackage(LOCAL_REVIEW_DIR)
    const index = experiments.findIndex((e) => e.manifest.experiment_id === 'dosematte-stage1-shifts')
    const { manifest, rows, assets } = experiments[index]
    assert.deepEqual(schema.validateExperiment(manifest, rows, { isAssetPresent: (id) => assets[id]?.present === true }).errors, [])
    const c = schema.computeModelSizeSummary(manifest, rows).wmh_synthseg['50_200']
    assert.deepEqual([c.N, c.both_hit, c.orig_only, c.recon_only, c.both_miss, c.unknown], [525, 138, 7, 27, 353, 0])
    ctl.openExperiment(index)
    const ids = reviewRoundTrip(ctl, 'wmh_synthseg', '50_200', 'orig_only')
    assert.equal(new Set(ids).size, 7)
  })
