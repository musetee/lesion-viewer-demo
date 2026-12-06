import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'
import { cmapper } from '@niivue/niivue'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const mainSrc = fs.readFileSync(path.join(root, 'src/main.js'), 'utf8')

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
