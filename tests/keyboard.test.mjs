import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const mainSrc = fs.readFileSync(path.join(root, 'src/main.js'), 'utf8')

function loadKeyHandler() {
  const start = mainSrc.indexOf('const isTyping =')
  const end = mainSrc.indexOf('// ---------------------------------------------------------------- DOM overlay')
  assert.ok(start !== -1 && end > start, 'could not locate keyboard handler block in src/main.js')
  const block = mainSrc.slice(start, end)

  const calls = []
  const thrEl = {
    value: '0.5',
    dispatchEvent(ev) { calls.push(['thr.dispatchEvent', ev.type, this.value]) }
  }
  const elements = {
    '#help': { hidden: true },
    '#helpClose': { focus() { calls.push(['helpClose.focus']) }, scrollIntoView() {} },
    '#thr': thrEl,
    '#flickPlay': { click() { calls.push(['flickPlay.click']) } }
  }
  const state = { corr: null, selected: 'L01', thr: 0.5, style: 'outline', zoomOn: false, mode: 'side' }
  const ctx = {
    Event: class { constructor(type) { this.type = type } },
    $: (sel) => elements[sel],
    state,
    toggleHelp: (on) => { elements['#help'].hidden = on === undefined ? !elements['#help'].hidden : !on; calls.push(['toggleHelp', on]) },
    helpOpen: () => !elements['#help'].hidden,
    closeHelp: () => { elements['#help'].hidden = true; calls.push(['closeHelp']) },
    setHold: (on) => calls.push(['setHold', on]),
    renderTable: () => calls.push(['renderTable']),
    finishCorrection: () => calls.push(['finishCorrection']),
    setMode: (m) => { state.mode = m; calls.push(['setMode', m]) },
    step: (d) => calls.push(['step', d]),
    nextUnreviewed: () => calls.push(['nextUnreviewed']),
    setVerdict: (...a) => calls.push(['setVerdict', ...a]),
    setStyle: (s) => { state.style = s; calls.push(['setStyle', s]) },
    applyFocus: () => calls.push(['applyFocus']),
    setWL: (a, b) => calls.push(['setWL', a, b]),
    currentVox: () => ({ vox: [0, 0, 0], mm: [0, 0, 0] }),
    addMissed: (...a) => calls.push(['addMissed', ...a])
  }
  vm.runInNewContext(`${block}\nthis.__exported = { isTyping, onKey, onKeyUp }`, ctx)
  return { ...ctx.__exported, calls, state, elements }
}

function makeEvent(key, target = { tagName: 'BODY' }, extra = {}) {
  let prevented = false
  return {
    key,
    code: extra.code || key,
    ctrlKey: false,
    metaKey: false,
    altKey: false,
    shiftKey: false,
    repeat: false,
    target,
    ...extra,
    preventDefault() { prevented = true },
    get defaultPrevented() { return prevented }
  }
}

test('ArrowUp/ArrowDown do not intercept or step lesions when a range slider is focused', () => {
  const { onKey, calls } = loadKeyHandler()
  const slider = { tagName: 'INPUT', type: 'range', id: 'thr' }

  const up = makeEvent('ArrowUp', slider)
  onKey(up)
  assert.equal(up.defaultPrevented, false, 'ArrowUp on range slider must not call preventDefault()')
  assert.deepEqual(calls, [], 'ArrowUp on range slider must not step lesions')

  const down = makeEvent('ArrowDown', slider)
  onKey(down)
  assert.equal(down.defaultPrevented, false, 'ArrowDown on range slider must not call preventDefault()')
  assert.deepEqual(calls, [], 'ArrowDown on range slider must not step lesions')
})

test('ArrowUp/ArrowDown do not intercept when a radio input is focused', () => {
  const { onKey, calls } = loadKeyHandler()
  const radio = { tagName: 'INPUT', type: 'radio' }

  const up = makeEvent('ArrowUp', radio)
  onKey(up)
  assert.equal(up.defaultPrevented, false)
  assert.deepEqual(calls, [])

  const down = makeEvent('ArrowDown', radio)
  onKey(down)
  assert.equal(down.defaultPrevented, false)
  assert.deepEqual(calls, [])
})

test('ArrowUp/ArrowDown still step lesions when focus is outside sliders/inputs', () => {
  const { onKey, calls } = loadKeyHandler()

  const down = makeEvent('ArrowDown', { tagName: 'BODY' })
  onKey(down)
  assert.equal(down.defaultPrevented, true)

  const up = makeEvent('ArrowUp', { tagName: 'BUTTON' })
  onKey(up)
  assert.equal(up.defaultPrevented, true)

  assert.deepEqual(calls, [['step', 1], ['step', -1]])
})

test('n/p and other non-arrow shortcuts still work when a range slider is focused', () => {
  const { onKey, calls } = loadKeyHandler()
  const slider = { tagName: 'INPUT', type: 'range', id: 'thr' }

  onKey(makeEvent('n', slider))
  onKey(makeEvent('p', slider))
  onKey(makeEvent(']', slider))
  onKey(makeEvent(' ', slider, { code: 'Space' }))

  assert.deepEqual(calls, [
    ['step', 1],
    ['step', -1],
    ['thr.dispatchEvent', 'input', 0.55],
    ['setHold', true]
  ])
})

test('text inputs, textareas, and selects still suppress all shortcuts', () => {
  const { onKey, calls } = loadKeyHandler()
  for (const target of [
    { tagName: 'INPUT', type: 'text' },
    { tagName: 'TEXTAREA' },
    { tagName: 'SELECT' }
  ]) {
    onKey(makeEvent('ArrowDown', target))
    onKey(makeEvent('n', target))
  }
  assert.deepEqual(calls, [])
})

test('Escape and ? close the open shortcuts dialog and run no other shortcut', () => {
  const { onKey, calls, elements } = loadKeyHandler()
  for (const key of ['Escape', '?']) {
    elements['#help'].hidden = false
    onKey(makeEvent(key))
    assert.equal(elements['#help'].hidden, true, `${key} must close the shortcuts dialog`)
  }
  elements['#help'].hidden = false
  onKey(makeEvent('n'))
  assert.deepEqual(calls, [['closeHelp'], ['closeHelp']])
})

test('Tab with any modifier keeps focus in the open shortcuts dialog (Safari Option-Tab)', () => {
  const { onKey, calls, elements } = loadKeyHandler()
  elements['#help'].hidden = false
  for (const mod of [{}, { altKey: true }, { shiftKey: true }]) {
    const ev = makeEvent('Tab', { tagName: 'BUTTON' }, mod)
    onKey(ev)
    assert.equal(ev.defaultPrevented, true, `Tab ${JSON.stringify(mod)} must not move focus out of the dialog`)
  }
  assert.deepEqual(calls, [['helpClose.focus'], ['helpClose.focus'], ['helpClose.focus']])
})
