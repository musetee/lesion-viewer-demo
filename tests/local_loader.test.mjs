import test from 'node:test'
import assert from 'node:assert/strict'
import {
  shapeOfHdr,
  validateSameGrid,
  robustWindowLevel,
  computeNormalizedDiff,
  extractConnectedComponents,
  buildLocalDataset,
  wireLocalLoader
} from '../src/local_loader.js'
import { DICTS, setLang, t } from '../src/i18n.js'

function mockHdr(nx, ny, nz, vox = 1.0) {
  return {
    dims: [3, nx, ny, nz, 1, 1, 1, 1],
    pixDims: [1, vox, vox, vox, 1, 1, 1, 1],
    affine: [
      [vox, 0, 0, 0],
      [0, vox, 0, 0],
      [0, 0, vox, 0],
      [0, 0, 0, 1]
    ]
  }
}

test('validateSameGrid checks 3D dimensions strictly', () => {
  assert.equal(validateSameGrid(mockHdr(10, 12, 14), mockHdr(10, 12, 14)), true)
  assert.equal(validateSameGrid(mockHdr(10, 12, 14), mockHdr(10, 12, 15)), false)
  assert.deepEqual(shapeOfHdr(mockHdr(8, 9, 10)), [8, 9, 10])
})

test('validateSameGrid tolerates affine rounding but rejects accumulated drift and flipped axes', () => {
  const baseline = mockHdr(256, 12, 14)
  const rounded = mockHdr(256, 12, 14)
  rounded.affine[0][3] = 0.0002
  rounded.affine[0][0] += 0.000002
  assert.equal(validateSameGrid(baseline, rounded), true)
  rounded.affine[0][0] += 0.0001
  assert.equal(validateSameGrid(baseline, rounded), false)

  const flipped = mockHdr(256, 12, 14)
  flipped.affine[0][0] = -1
  assert.equal(validateSameGrid(baseline, flipped), false)
})

function localLoadFixture(shiftedInput) {
  const elements = new Map()
  const $ = (id) => {
    if (!elements.has(id)) elements.set(id, {})
    return elements.get(id)
  }
  const dialog = $('#localDlg')
  dialog.showModal = () => { dialog.open = true }
  dialog.close = () => { dialog.open = false }
  dialog.hasAttribute = (attr) => attr === 'open' && dialog.open
  for (const id of ['locT0', 'locT1', 'locExpert', 'locAi']) $(`#${id}`).files = [{ name: `${id}.nii`, id }]
  const loads = []
  const loader = wireLocalLoader({
    $, t,
    NVImage: { async loadFromFile({ file }) {
      const hdr = mockHdr(2, 2, 2)
      if (file.id === shiftedInput) hdr.affine[0][3] = 40
      return { hdr, img: new Uint8Array(8) }
    } },
    onLoadLocal(caseData) { loads.push(caseData) }
  })
  $('#localBtn').onclick()
  return { $, loader, loads }
}

test('local loader rejects a 40 mm X-origin mismatch in t1, expert mask, or AI mask', async (ctx) => {
  for (const [input, key] of [['locT1', 'local.err.affine'], ['locExpert', 'local.err.mask_affine'], ['locAi', 'local.err.mask_affine']]) {
    for (const lang of ['en', 'de', 'zh']) {
      await ctx.test(`${input} (${lang})`, async () => {
        const { $, loader, loads } = localLoadFixture(input)
        setLang(lang)
        try {
          await $('#locApplyBtn').onclick()
          assert.equal(loads.length, 0)
          assert.equal(loader.isOpen(), true)
          assert.equal($('#locErr').hidden, false)
          assert.ok(DICTS[lang][key])
          assert.equal($('#locErr').textContent, DICTS[lang][key].replace('{file}', `${input}.nii`))
          assert.equal($('#locApplyBtn').disabled, false)
        } finally {
          setLang('en')
        }
      })
    }
  }
})

test('local loader accepts a co-registered pair and masks', async () => {
  const { $, loader, loads } = localLoadFixture()
  await $('#locApplyBtn').onclick()
  assert.equal(loads.length, 1)
  assert.equal(loads[0].hasExpert, true)
  assert.equal(loads[0].hasAi, true)
  assert.equal(loader.isOpen(), false)
  assert.equal($('#locErr').hidden, true)
})

test('robustWindowLevel calibrates arbitrary float/int16 intensity ranges', () => {
  const arr = new Float32Array(2000)
  for (let i = 0; i < 1000; i++) arr[i] = 0
  for (let i = 1000; i < 2000; i++) arr[i] = 100 + (i - 1000) * 2
  const wl = robustWindowLevel(arr)
  assert.ok(wl.min >= 100 && wl.min < 150)
  assert.ok(wl.max > 1900 && wl.max <= 2100)
  assert.ok(wl.flairMin < wl.flairMax)
})

test('computeNormalizedDiff scales t1-t0 into [-127, 127] and preserves zeros outside brain', () => {
  const t0 = new Float32Array([0, 0, 100, 100, 100, 100])
  const t1 = new Float32Array([0, 0, 100, 200, 50, 100])
  const diff = computeNormalizedDiff(t0, t1)
  assert.equal(diff[0], 0)
  assert.equal(diff[2], 0)
  assert.ok(diff[3] > 0 && diff[3] <= 127)
  assert.ok(diff[4] < 0 && diff[4] >= -127)
})

test('extractConnectedComponents and buildLocalDataset match Expert vs AI masks accurately', () => {
  const dims = [6, 6, 6]
  const hdr = mockHdr(6, 6, 6, 1.5)
  const N = 6 * 6 * 6
  const idx = (x, y, z) => x + y * 6 + z * 36
  const expert = new Uint8Array(N)
  const ai = new Uint8Array(N)

  // Lesion 1 (new = 1): 2 voxels, matched by AI
  expert[idx(1, 1, 1)] = 1
  expert[idx(2, 1, 1)] = 1
  ai[idx(1, 1, 1)] = 1
  ai[idx(2, 1, 1)] = 1

  // Lesion 2 (enlarged = 2): 1 voxel, missed by AI
  expert[idx(4, 4, 4)] = 2

  // AI-only FP (binary value 9 -> normalized to 1)
  ai[idx(0, 5, 5)] = 9

  const cc = extractConnectedComponents(expert, dims, hdr)
  assert.equal(cc.components.length, 2)

  const ds = buildLocalDataset({ caseId: 'TEST-01', hdr, expertImg: expert, aiImg: ai })
  assert.equal(ds.manifest.LOCAL_MODE, true)
  assert.equal(ds.manifest.SYNTHETIC_DEMO, false)
  assert.equal(ds.manifest.lesions.length, 2)
  assert.equal(ds.manifest.lesions[0].ai.detected, true)
  assert.equal(ds.manifest.lesions[0].ai.confidence, null)
  assert.equal(ds.manifest.lesions[0].ai.confidence_available, false)
  assert.equal(ds.manifest.lesions[0].ai.ref_dice, 1)
  assert.equal(ds.manifest.lesions[1].ai.detected, false)
  assert.equal(ds.manifest.ai_false_positives.length, 1)
  assert.equal(ds.manifest.ai_false_positives[0].id, 'AI01')
})
