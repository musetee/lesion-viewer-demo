// Browser-local NIfTI loader (zero network upload). Research use only.
// Pure helpers are exported separately so node:test can verify them without a DOM.

const TYPE_KEYS = { 1: 'new', 2: 'enlarged', 3: 'shrunk', 4: 'vanished', 5: 'stable' }

export function shapeOfHdr(hdr) {
  return [hdr.dims[1], hdr.dims[2], hdr.dims[3]]
}

export function voxVolOfHdr(hdr) {
  const dx = Math.abs(hdr.pixDims?.[1] || 1)
  const dy = Math.abs(hdr.pixDims?.[2] || 1)
  const dz = Math.abs(hdr.pixDims?.[3] || 1)
  return dx * dy * dz
}

function sameShape(a, b) {
  return a[0] === b[0] && a[1] === b[1] && a[2] === b[2]
}

export function validateSameGrid(hdrA, hdrB) {
  const dims = shapeOfHdr(hdrA)
  if (!sameShape(dims, shapeOfHdr(hdrB))) return false

  // Niivue resolves hdr.affine when loading each file; compare the transforms the viewer actually uses.
  const a = hdrA.affine, b = hdrB.affine
  const unitsA = (hdrA.xyzt_units & 7) || 2, unitsB = (hdrB.xyzt_units & 7) || 2
  if (unitsA !== unitsB) return false
  const mmPerUnit = unitsA === 1 ? 1000 : unitsA === 3 ? 0.001 : 1

  // Allow 0.001 mm of rounding at the grid corners without allowing small coefficient errors to accumulate.
  const delta = [0, 1, 2].map((row) => [0, 1, 2, 3].map((col) => a?.[row]?.[col] - b?.[row]?.[col]))
  const [x, y, z] = dims.map((size) => Math.max(1, size - 1))
  for (const i of [0, x]) {
    for (const j of [0, y]) {
      for (const k of [0, z]) {
        const dist = Math.hypot(...delta.map(([dx, dy, dz, offset]) => dx * i + dy * j + dz * k + offset))
        if (!(dist * mmPerUnit <= 1e-3)) return false
      }
    }
  }
  return true
}

export function robustWindowLevel(img) {
  const n = img.length
  const step = Math.max(1, Math.floor(n / 65536))
  const pos = []
  for (let i = 0; i < n; i += step) {
    const v = img[i]
    if (Number.isFinite(v) && v > 0) pos.push(v)
  }
  if (!pos.length) return { min: 0, max: 135, flairMin: 22, flairMax: 112 }
  pos.sort((a, b) => a - b)
  const q = (p) => pos[Math.min(pos.length - 1, Math.max(0, Math.floor(p * (pos.length - 1))))]
  const lo = q(0.01), hi = q(0.995)
  const span = Math.max(hi - lo, 1e-3)
  return {
    min: lo,
    max: lo + span,
    flairMin: q(0.15),
    flairMax: Math.max(q(0.15) + 1e-3, q(0.985))
  }
}

export function computeNormalizedDiff(t0Img, t1Img) {
  const n = t0Img.length
  const raw = new Float32Array(n)
  const step = Math.max(1, Math.floor(n / 65536))
  const absSample = []
  for (let i = 0; i < n; i++) {
    const a = t0Img[i], b = t1Img[i]
    const d = (a > 0 || b > 0) && Number.isFinite(a) && Number.isFinite(b) ? (b - a) : 0
    raw[i] = d
    if (i % step === 0 && d !== 0) absSample.push(Math.abs(d))
  }
  absSample.sort((a, b) => a - b)
  const scale = absSample.length ? Math.max(absSample[Math.floor(0.99 * (absSample.length - 1))], 1e-5) : 1
  const out = new Int16Array(n)
  for (let i = 0; i < n; i++) {
    const v = Math.round((raw[i] / scale) * 90)
    out[i] = v > 127 ? 127 : v < -127 ? -127 : v
  }
  return out
}

function voxToMm(vox, hdr) {
  const m = hdr?.affine
  if (Array.isArray(m) && m.length >= 3 && Array.isArray(m[0])) {
    return [0, 1, 2].map((r) => m[r][0] * vox[0] + m[r][1] * vox[1] + m[r][2] * vox[2] + m[r][3])
  }
  const dx = hdr?.pixDims?.[1] || 1, dy = hdr?.pixDims?.[2] || 1, dz = hdr?.pixDims?.[3] || 1
  return [vox[0] * dx, vox[1] * dy, vox[2] * dz]
}

function normalizeLabelCode(rawVal) {
  const r = Math.round(rawVal)
  if (r <= 0) return 0
  return r >= 1 && r <= 5 ? r : 1
}

// Smallest label array that can hold ids up to maxId without wrapping.
function labelArray(size, maxId) {
  return maxId <= 255 ? new Uint8Array(size) : maxId <= 65535 ? new Uint16Array(size) : new Int32Array(size)
}

export function extractConnectedComponents(maskImg, dims, hdr, maxComponents = Infinity) {
  const [nx, ny, nz] = dims
  const sy = nx, sz = nx * ny, N = nx * ny * nz
  const gt = new Uint8Array(N)
  if (!maskImg) return { gt, lid: new Uint8Array(N), components: [], component_count: 0, truncated: false }

  const visited = new Uint8Array(N)
  const queue = new Int32Array(Math.min(N, 65536))
  const voxVol = voxVolOfHdr(hdr)
  const comps = []

  for (let i = 0; i < N; i++) {
    if (visited[i]) continue
    const code = normalizeLabelCode(maskImg[i])
    if (!code) continue
    visited[i] = 1
    let qh = 0, qt = 0
    let dynQueue = null
    queue[qt++] = i
    const voxels = []
    let sx = 0, sySum = 0, szSum = 0

    while (qh < qt) {
      const cur = dynQueue ? dynQueue[qh++] : queue[qh++]
      voxels.push(cur)
      const z = Math.floor(cur / sz)
      const rem = cur - z * sz
      const y = Math.floor(rem / sy)
      const x = rem - y * sy
      sx += x; sySum += y; szSum += z

      const push = (ni) => {
        if (visited[ni] || normalizeLabelCode(maskImg[ni]) !== code) return
        visited[ni] = 1
        if (dynQueue) { dynQueue.push(ni); qt = dynQueue.length }
        else if (qt < queue.length) { queue[qt++] = ni }
        else { dynQueue = Array.from(queue); dynQueue.push(ni); qt = dynQueue.length }
      }
      if (x > 0) push(cur - 1)
      if (x + 1 < nx) push(cur + 1)
      if (y > 0) push(cur - sy)
      if (y + 1 < ny) push(cur + sy)
      if (z > 0) push(cur - sz)
      if (z + 1 < nz) push(cur + sz)
    }

    const cnt = voxels.length
    const cvox = [sx / cnt, sySum / cnt, szSum / cnt]
    const cmm = voxToMm(cvox, hdr)
    comps.push({ code, voxels, count: cnt, volMm3: cnt * voxVol, centroid_vox: cvox, centroid_mm: cmm })
  }

  comps.sort((a, b) => b.count - a.count)
  const kept = comps.slice(0, maxComponents)
  const lid = labelArray(N, kept.length)
  kept.forEach((c, idx) => {
    const idNum = idx + 1
    c.index = idNum
    for (const vi of c.voxels) {
      gt[vi] = c.code
      lid[vi] = idNum
    }
  })
  return { gt, lid, components: kept, component_count: comps.length, truncated: kept.length < comps.length }
}

export function buildLocalDataset({ caseId, hdr, expertImg, aiImg }) {
  const dims = shapeOfHdr(hdr)
  const N = dims[0] * dims[1] * dims[2]
  const exp = extractConnectedComponents(expertImg, dims, hdr)
  const ai = extractConnectedComponents(aiImg, dims, hdr)

  const prob = new Uint8Array(N)
  // Every AI component is either matched to an expert lesion or listed after them, which bounds the ids.
  const pid = labelArray(N, exp.components.length + ai.components.length)
  const aiUsed = new Set()

  const lesions = exp.components.map((c) => {
    let bestAi = null, bestOverlap = 0
    if (aiImg) {
      const counts = new Map()
      for (const vi of c.voxels) {
        const aiIdx = ai.lid[vi]
        if (aiIdx) counts.set(aiIdx, (counts.get(aiIdx) || 0) + 1)
      }
      for (const [aiIdx, ov] of counts.entries()) {
        if (ov > bestOverlap) { bestOverlap = ov; bestAi = ai.components[aiIdx - 1] }
      }
    }
    let aiRec
    if (bestAi) {
      aiUsed.add(bestAi.index)
      const dice = (2 * bestOverlap) / (c.count + bestAi.count)
      // A binary mask carries no probability: 100 keeps every predicted voxel above any display threshold.
      for (const vi of bestAi.voxels) { prob[vi] = 100; pid[vi] = c.index }
      aiRec = { confidence: null, confidence_available: false, ref_dice: Math.round(dice * 1000) / 1000, pred_type: TYPE_KEYS[bestAi.code] || 'new', pred_type_code: bestAi.code, detected: true }
    } else {
      aiRec = { confidence: null, confidence_available: false, ref_dice: 0, pred_type: null, pred_type_code: 0, detected: false }
    }
    return {
      id: `L${String(c.index).padStart(2, '0')}`,
      index: c.index,
      region: '',
      type: TYPE_KEYS[c.code] || 'new',
      type_code: c.code,
      volume_mm3: Math.round(c.volMm3 * 10) / 10,
      centroid_vox: c.centroid_vox.map((x) => Math.round(x * 10) / 10),
      centroid_mm: c.centroid_mm.map((x) => Math.round(x * 10) / 10),
      ai: aiRec
    }
  })

  const fps = []
  let nextIdx = lesions.length + 1
  for (const ac of ai.components) {
    if (aiUsed.has(ac.index)) continue
    const idx = nextIdx++
    for (const vi of ac.voxels) { prob[vi] = 100; pid[vi] = idx }
    fps.push({
      id: `AI${String(fps.length + 1).padStart(2, '0')}`,
      index: idx,
      volume_mm3: Math.round(ac.volMm3 * 10) / 10,
      centroid_vox: ac.centroid_vox.map((x) => Math.round(x * 10) / 10),
      centroid_mm: ac.centroid_mm.map((x) => Math.round(x * 10) / 10),
      ai: { confidence: null, confidence_available: false, pred_type: TYPE_KEYS[ac.code] || 'new', pred_type_code: ac.code, detected: true }
    })
  }

  return {
    manifest: {
      SYNTHETIC_DEMO: false,
      LOCAL_MODE: true,
      case_id: caseId || 'LOCAL-CASE',
      followup_interval_months: null,
      generator: 'browser-local-nifti',
      generator_version: '1.0.0',
      seed: null,
      background: 'local NIfTI (browser-only)',
      voxel_size_mm: Math.round((hdr?.pixDims?.[1] || 1) * 100) / 100,
      shape: dims,
      lesions,
      ai_false_positives: fps
    },
    arrs: { gt: exp.gt, lid: exp.lid, prob, pid }
  }
}

export function wireLocalLoader({ $, t, NVImage, onLoadLocal, onResetDemo }) {
  const dlg = $('#localDlg')
  const backdrop = $('#localBackdrop')
  const btn = $('#localBtn')
  if (!dlg || !btn) return { isOpen: () => false, close: () => {} }

  const hasShowModal = typeof dlg.showModal === 'function'
  let retFocus = null
  const isOpen = () => dlg.hasAttribute('open')
  const setErr = (msg) => { const el = $('#locErr'); el.textContent = msg || ''; el.hidden = !msg }

  function rejectsGrid(reference, candidate, file, isMask) {
    if (validateSameGrid(reference, candidate)) return false
    const a = shapeOfHdr(reference), b = shapeOfHdr(candidate)
    if (sameShape(a, b)) {
      setErr(t(isMask ? 'local.err.mask_affine' : 'local.err.affine', { file: file.name }))
    } else {
      setErr(t(isMask ? 'local.err.mask_grid' : 'local.err.grid', { a: a.join('×'), b: b.join('×') }))
    }
    return true
  }

  function open() {
    setErr('')
    if (hasShowModal) dlg.showModal()
    else { retFocus = document.activeElement; dlg.setAttribute('open', ''); backdrop.hidden = false; $('#localClose').focus() }
  }
  function close() {
    if (hasShowModal) { if (dlg.open) dlg.close() }
    else { dlg.removeAttribute('open'); backdrop.hidden = true; retFocus?.focus(); retFocus = null }
  }

  btn.onclick = open
  $('#localClose').onclick = close
  backdrop.onclick = close
  dlg.onclick = (e) => {
    if (e.target !== dlg) return
    const { top, right, bottom, left } = dlg.getBoundingClientRect()
    if (e.clientX < left || e.clientX >= right || e.clientY < top || e.clientY >= bottom) close()
  }

  $('#locResetBtn').onclick = () => { close(); onResetDemo() }

  $('#locApplyBtn').onclick = async () => {
    const f0 = $('#locT0').files?.[0]
    const f1 = $('#locT1').files?.[0]
    const fExp = $('#locExpert').files?.[0] || null
    const fAi = $('#locAi').files?.[0] || null
    if (!f0 || !f1) { setErr(t('local.err.need_pair')); return }
    setErr('')
    const applyBtn = $('#locApplyBtn')
    applyBtn.disabled = true
    try {
      const img0 = await NVImage.loadFromFile({ file: f0 })
      const img1 = await NVImage.loadFromFile({ file: f1 })
      if (rejectsGrid(img0.hdr, img1.hdr, f1, false)) return
      let imgExp = null, imgAi = null
      if (fExp) {
        imgExp = await NVImage.loadFromFile({ file: fExp })
        if (rejectsGrid(img0.hdr, imgExp.hdr, fExp, true)) return
      }
      if (fAi) {
        imgAi = await NVImage.loadFromFile({ file: fAi })
        if (rejectsGrid(img0.hdr, imgAi.hdr, fAi, true)) return
      }
      const caseId = ($('#locCaseId').value || '').trim() || f0.name.replace(/\.nii(\.gz)?$/i, '')
      const wl = robustWindowLevel(img0.img)
      const diffArr = computeNormalizedDiff(img0.img, img1.img)
      const dataset = buildLocalDataset({
        caseId, hdr: img0.hdr,
        expertImg: imgExp ? imgExp.img : null,
        aiImg: imgAi ? imgAi.img : null
      })
      await onLoadLocal({ img0, img1, wl, diffArr, dataset, hasExpert: !!imgExp, hasAi: !!imgAi })
      close()
    } catch (err) {
      setErr(t('local.err.read', { msg: err?.message || String(err) }))
    } finally {
      applyBtn.disabled = false
    }
  }

  return { isOpen, close }
}
