#!/usr/bin/env python3
"""Generate a SYNTHETIC DEMO longitudinal MS-like FLAIR pair (t0/t1).

Background anatomy : MNI ICBM152 2009c nonlinear asymmetric template (via templateflow),
                     converted to a FLAIR-like contrast (T2w with CSF suppressed).
                     Falls back to a procedural brain phantom if the download fails.
Lesions            : fully procedural (noisy ellipsoids in white matter).
Everything written here is SYNTHETIC and NOT for clinical use.

Outputs (in --out, default data/):
  t0.nii.gz, t1.nii.gz            uint8 FLAIR-like images (t1 re-registered to t0 space)
  gt_change.nii.gz                uint8 labels 1 new, 2 enlarged, 3 shrunk, 4 vanished, 5 stable
  lesion_id.nii.gz                uint8 lesion index (1..N) over union(t0,t1) mask
  pred_prob.nii.gz                uint8 simulated model probability, percent (0-100)
  pred_id.nii.gz                  uint8 id of simulated prediction blob (1..N GT, N+1.. false pos.)
  diff.nii.gz                     int16 t1 - t0, smoothed, zero outside eroded brain mask
  lesions.json                    lesion manifest (+ simulated AI results)
  meshes.json                     marching-cubes meshes (mm coordinates) for the 3D view
"""
import argparse, json, os, sys, time
import numpy as np
import nibabel as nib
from nibabel.processing import resample_to_output
from scipy import ndimage as ndi
from scipy.optimize import minimize
from skimage.measure import marching_cubes

GEN_VERSION = "1.0.0"
VOX = 1.5  # mm, working resolution
TYPES = {1: "new", 2: "enlarged", 3: "shrunk", 4: "vanished", 5: "stable"}
ENL_TH, SHR_TH = 25.0, -25.0  # % volume change thresholds


# ----------------------------------------------------------------------------- anatomy
def load_template(cache):
    """Return dict of float arrays (brain mask, wm, gm, csf, t2) at 1.5 mm + affine."""
    os.environ.setdefault("TEMPLATEFLOW_HOME", cache)
    import templateflow.api as tf
    get = lambda **kw: str(tf.get("MNI152NLin2009cAsym", extension="nii.gz", resolution=1, **kw))
    paths = dict(
        t2=get(suffix="T2w"), mask=get(desc="brain", suffix="mask"),
        wm=get(label="WM", suffix="probseg"), gm=get(label="GM", suffix="probseg"),
        csf=get(label="CSF", suffix="probseg"))
    out = {}
    for k, p in paths.items():
        im = resample_to_output(nib.load(p), VOX, order=1)
        out[k] = np.asarray(im.dataobj, dtype=np.float32)
        aff = im.affine
    return out, aff, "MNI152NLin2009cAsym (ICBM 152 2009c) via TemplateFlow"


def phantom(shape=(130, 150, 130)):
    """Procedural fallback: ellipsoidal brain with ventricles + cortex ribbon."""
    z = np.stack(np.meshgrid(*[np.arange(s) - s / 2 for s in shape], indexing="ij"))
    r = np.sqrt((z[0] / 55) ** 2 + (z[1] / 68) ** 2 + (z[2] / 50) ** 2)
    mask = (r < 1).astype(np.float32)
    vent = (np.sqrt((np.abs(z[0]) - 9) ** 2 / 100 + (z[1] + 5) ** 2 / 400 + z[2] ** 2 / 100) < 1).astype(np.float32)
    gm = ((r > 0.88) & (r < 1)).astype(np.float32)
    csf = vent
    wm = np.clip(mask - gm - csf, 0, 1)
    rng = np.random.default_rng(1)
    tex = ndi.gaussian_filter(rng.normal(size=shape), 1.5).astype(np.float32)
    t2 = (0.6 * gm + 0.45 * wm + 1.2 * csf + 0.5 * tex * 0.1) * mask
    aff = np.diag([VOX, VOX, VOX, 1.0]); aff[:3, 3] = -np.array(shape) * VOX / 2
    return dict(t2=t2, mask=mask, wm=wm, gm=gm, csf=csf), aff, "PROCEDURAL PHANTOM (template download failed)"


def crop(d, margin=4):
    idx = np.argwhere(d["mask"] > 0.5)
    lo = np.maximum(idx.min(0) - margin, 0); hi = idx.max(0) + margin + 1
    sl = tuple(slice(a, b) for a, b in zip(lo, hi))
    return {k: v[sl] for k, v in d.items()}, lo


def make_base(d):
    """FLAIR-like: T2w with CSF suppressed, skull-stripped, uint8-range float."""
    mask = d["mask"] > 0.5
    csf = np.clip(d["csf"], 0, 1)
    flair = d["t2"] * (1 - 0.93 * csf)
    flair = np.where(mask, flair, 0)
    wm_med = np.median(flair[(d["wm"] > 0.9) & mask])
    flair = flair / wm_med * 78.0  # WM ~ 78/255
    return np.clip(flair, 0, 255).astype(np.float32), mask


# ----------------------------------------------------------------------------- lesions
class Lesion:
    """Noisy ellipsoid: voxel inside if (d - amp*n) < s, d = normalised ellipsoid distance."""

    def __init__(self, rng, center, axes, shape, noise_amp=0.22):
        self.c = np.asarray(center, float); self.ax = np.asarray(axes, float)
        half = int(np.ceil(self.ax.max() * 1.9 / VOX)) + 3
        c = np.round(self.c).astype(int)
        self.lo = np.maximum(c - half, 0); self.hi = np.minimum(c + half + 1, shape)
        lshape = tuple(self.hi - self.lo)
        a = rng.uniform(0, np.pi, 3)
        cx, sx, cy, sy, cz, sz = np.cos(a[0]), np.sin(a[0]), np.cos(a[1]), np.sin(a[1]), np.cos(a[2]), np.sin(a[2])
        Rx = np.array([[1, 0, 0], [0, cx, -sx], [0, sx, cx]]); Ry = np.array([[cy, 0, sy], [0, 1, 0], [-sy, 0, cy]])
        Rz = np.array([[cz, -sz, 0], [sz, cz, 0], [0, 0, 1]]); rot = Rz @ Ry @ Rx
        g = np.stack(np.meshgrid(*[np.arange(l, h) for l, h in zip(self.lo, self.hi)], indexing="ij"), -1)
        p = ((g - self.c) * VOX) @ rot  # coordinates in lesion frame (mm)
        self.d = np.sqrt(((p / self.ax) ** 2).sum(-1))
        n = ndi.gaussian_filter(rng.normal(size=lshape), 1.6); n /= n.std() + 1e-6
        self.d = self.d - noise_amp * np.clip(n, -2, 2)
        self.sl = tuple(slice(l, h) for l, h in zip(self.lo, self.hi))

    def mask(self, s):
        """Boolean mask in local box for relative scale s (0 -> empty)."""
        return (self.d < s) if s > 0 else np.zeros(self.d.shape, bool)


def sample_sites(rng, d, mask, n_pv, n_jc, n_other):
    """Pick lesion centres: periventricular / juxtacortical in white matter."""
    wm = d["wm"] > 0.85
    inner = ndi.distance_transform_edt(mask, sampling=VOX)
    vent = (d["csf"] > 0.6) & (inner > 18)
    dvent = ndi.distance_transform_edt(~vent, sampling=VOX)
    dgm = ndi.distance_transform_edt(~(d["gm"] > 0.5), sampling=VOX)
    pv = np.argwhere(wm & (dvent < 5) & (dvent > 1.5))
    jc = np.argwhere(wm & (dgm < 3.5) & (dvent > 25))
    dw = np.argwhere(wm & (dvent > 8) & (dgm > 6) & (dvent < 30))
    chosen, kinds = [], []
    wmprob = ndi.uniform_filter(d["wm"], 5)

    def pick(pool, kind, n):
        tries = 0
        k = 0
        while k < n and tries < 5000:
            tries += 1
            v = pool[rng.integers(len(pool))].astype(float)
            # alternate hemispheres, keep separation, require surrounding WM
            if any(np.linalg.norm((v - c) * VOX) < 15 for c in chosen): continue
            if wmprob[tuple(v.astype(int))] < (0.55 if kind != "periventricular" else 0.4): continue
            hemi = np.sign(v[0] - d["mask"].shape[0] / 2)
            if (len(chosen) % 2 == 0) != (hemi > 0) and tries < 2500: continue
            chosen.append(v); kinds.append(kind); k += 1

    pick(pv, "periventricular", n_pv); pick(jc, "juxtacortical", n_jc); pick(dw, "deep_white_matter", n_other)
    return chosen, kinds


def render(shape, lesions, scales, deltas):
    """Lesion intensity delta image (smoothed for partial volume) for given scales."""
    vol = np.zeros(shape, np.float32); masks = []
    for L, s, dl in zip(lesions, scales, deltas):
        m = L.mask(s); masks.append(m)
        part = ndi.gaussian_filter(m.astype(np.float32), 0.7) * dl
        vol[L.sl] = np.maximum(vol[L.sl], part)
    return vol, masks


# ----------------------------------------------------------------------------- registration
def rigid_params_to_affine(p, center, vox=VOX):
    """p = (rx,ry,rz deg, tx,ty,tz mm). Returns 4x4 in voxel units about `center` (voxels)."""
    rx, ry, rz = np.deg2rad(p[:3])
    Rx = np.array([[1, 0, 0], [0, np.cos(rx), -np.sin(rx)], [0, np.sin(rx), np.cos(rx)]])
    Ry = np.array([[np.cos(ry), 0, np.sin(ry)], [0, 1, 0], [-np.sin(ry), 0, np.cos(ry)]])
    Rz = np.array([[np.cos(rz), -np.sin(rz), 0], [np.sin(rz), np.cos(rz), 0], [0, 0, 1]])
    R = Rz @ Ry @ Rx
    M = np.eye(4); M[:3, :3] = R
    M[:3, 3] = center - R @ center + np.asarray(p[3:]) / vox
    return M


def warp(img, M, order=1):
    return ndi.affine_transform(img, M[:3, :3], M[:3, 3], order=order, mode="constant", cval=0)


def register_rigid(fixed, moving, mask):
    """Coarse-to-fine rigid registration (NCC, Powell). Returns 4x4 map fixed->moving voxel coords."""
    center = (np.array(fixed.shape) - 1) / 2.0
    p = np.zeros(6)
    for zoom, maxiter in [(0.5, 6), (1.0, 3)]:
        f = ndi.zoom(ndi.gaussian_filter(fixed, 1.0), zoom, order=1)
        m = ndi.zoom(ndi.gaussian_filter(moving, 1.0), zoom, order=1)
        mk = ndi.zoom(mask.astype(np.float32), zoom, order=0) > 0.5
        def cost(q):
            Mz = rigid_params_to_affine(q, center * zoom, vox=VOX / zoom)
            w = warp(m, Mz)
            a, b = f[mk], w[mk]
            a = a - a.mean(); b = b - b.mean()
            return -float((a * b).sum() / (np.sqrt((a * a).sum() * (b * b).sum()) + 1e-9))

        r = minimize(cost, p, method="Powell", options=dict(maxiter=maxiter, xtol=1e-2, ftol=1e-5,
                     direc=np.diag([1.0, 1.0, 1.0, 1.5, 1.5, 1.5])))
        p = r.x
    return rigid_params_to_affine(p, center), p


# ----------------------------------------------------------------------------- misc helpers
def smooth_field(rng, shape, sigma):
    f = ndi.gaussian_filter(rng.normal(size=shape).astype(np.float32), sigma)
    return f / (np.abs(f).max() + 1e-6)


def rician(rng, img, sigma, region):
    n1 = rng.normal(0, sigma, img.shape); n2 = rng.normal(0, sigma, img.shape)
    out = np.sqrt((img + n1) ** 2 + n2 ** 2)
    return np.where(region, out, 0)


def mesh_of(mask_full, lo_off, aff, step=1):
    """Marching cubes on a local mask; returns vertices (mm, RAS) and faces."""
    pad = np.pad(ndi.gaussian_filter(mask_full.astype(np.float32), 0.6), 1)
    if pad.max() < 0.5: return None
    v, f, _, _ = marching_cubes(pad, 0.5, step_size=step)
    v = v - 1 + lo_off
    mm = nib.affines.apply_affine(aff, v)
    return {"v": np.round(mm, 1).ravel().tolist(), "f": f.astype(int).ravel().tolist()}


def stats(masks, img):
    return float(img[masks].mean()) if masks.any() else None


# ----------------------------------------------------------------------------- main
def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--out", default="data"); ap.add_argument("--seed", type=int, default=20260101)
    ap.add_argument("--template-cache", default="_work/tpl"); ap.add_argument("--phantom", action="store_true")
    a = ap.parse_args()
    t_start = time.time(); os.makedirs(a.out, exist_ok=True)
    rng = np.random.default_rng(a.seed)

    # --- anatomy
    try:
        if a.phantom: raise RuntimeError("forced phantom")
        d, aff, bg_name = load_template(os.path.abspath(a.template_cache))
    except Exception as e:
        print("Template unavailable:", repr(e)[:200], "-> procedural phantom", file=sys.stderr)
        d, aff, bg_name = phantom()
    d, lo = crop(d); aff = aff.copy(); aff[:3, 3] = aff[:3, :3] @ lo + aff[:3, 3]
    base, mask = make_base(d); shape = base.shape
    print("grid", shape, "background:", bg_name)

    # --- lesion plan: (type, scale0, scale1, region group)
    plan = (["new"] * 4 + ["enlarged"] * 4 + ["shrunk"] * 3 + ["vanished"] * 3 + ["stable"] * 5 + ["contrast"])
    rng.shuffle(plan)
    sites, kinds = sample_sites(rng, d, mask, n_pv=9, n_jc=7, n_other=4)
    n = min(len(plan), len(sites)); plan = plan[:n]
    assert n == 20, f"only {n} sites found"
    lesions, s0s, s1s, dl0, dl1 = [], [], [], [], []
    for t, c in zip(plan, sites):
        axes = np.array([rng.uniform(2.6, 5.5), rng.uniform(2.4, 4.5), rng.uniform(2.4, 4.5)])
        if t in ("enlarged", "vanished") and rng.random() < .5: axes *= 1.25
        L = Lesion(rng, c, axes, shape); lesions.append(L)
        s0, s1 = {"new": (0, 1.0), "enlarged": (1.0, rng.uniform(1.35, 1.6)), "shrunk": (1.0, rng.uniform(.55, .7)),
                  "vanished": (1.0, 0), "stable": (1.0, rng.uniform(.96, 1.05)), "contrast": (1.0, 1.0)}[t]
        s0s.append(s0); s1s.append(s1)
        peak = rng.uniform(80, 110)
        dl0.append(peak); dl1.append(peak * (0.45 if t == "contrast" else 1.0))
    les0, m0 = render(shape, lesions, s0s, dl0)
    les1, m1 = render(shape, lesions, s1s, dl1)

    clean0 = np.clip(base + les0 * (mask), 0, 255) * mask
    clean1 = np.clip(base * 1.03 + les1 * (mask), 0, 255) * mask

    # --- t1 acquisition: rigid misalignment, bias field, noise; then register back
    center = (np.array(shape) - 1) / 2.0
    p_true = np.array([2.2, -1.6, 2.8, 2.4, -1.8, 1.5])  # deg, deg, deg, mm, mm, mm
    M_fwd = rigid_params_to_affine(p_true, center)
    t1_mis = warp(clean1, M_fwd)
    region = ndi.binary_dilation(mask, iterations=1)
    region_mis = warp(region.astype(np.float32), M_fwd) > 0.5
    bias0 = np.exp(0.14 * smooth_field(rng, shape, 28)); bias1 = np.exp(0.14 * smooth_field(rng, shape, 28))
    t0 = rician(rng, clean0 * bias0, 2.6, region)
    t1_raw = rician(rng, t1_mis * bias1, 2.6, region_mis)
    print("registering t1 -> t0 ...")
    M_est, p_est = register_rigid(t0, t1_raw, mask)
    t1 = warp(t1_raw, M_est) * region  # re-registered into t0 space
    # residual misregistration: displacement of brain voxels under M_est after M_fwd
    comp = M_est @ M_fwd
    pts = np.argwhere(mask)[::500].astype(float)
    res = np.linalg.norm((pts @ comp[:3, :3].T + comp[:3, 3] - pts) * VOX, axis=1)
    reg_info = dict(true_rigid_deg_mm=p_true.tolist(), estimated_rigid_deg_mm=np.round(p_est, 3).tolist(),
                    residual_mean_mm=round(float(res.mean()), 3), residual_max_mm=round(float(res.max()), 3))
    print("registration residual (mm):", reg_info["residual_mean_mm"], reg_info["residual_max_mm"])
    t0u = np.clip(t0, 0, 255).astype(np.uint8); t1u = np.clip(t1, 0, 255).astype(np.uint8)

    # --- GT maps + manifest
    gt = np.zeros(shape, np.uint8); lid = np.zeros(shape, np.uint8)
    vv = VOX ** 3; items = []; cen = lambda m: ndi.center_of_mass(m)
    full0, full1 = [], []
    for i, (L, k, mm0, mm1) in enumerate(zip(lesions, kinds, m0, m1), 1):
        f0 = np.zeros(shape, bool); f1 = np.zeros(shape, bool); f0[L.sl] = mm0; f1[L.sl] = mm1
        full0.append(f0); full1.append(f1)
        v0, v1 = float(f0.sum() * vv), float(f1.sum() * vv)
        if v0 == 0: code = 1
        elif v1 == 0: code = 4
        else:
            dp = (v1 - v0) / v0 * 100
            code = 2 if dp > ENL_TH else 3 if dp < SHR_TH else 5
        un = f0 | f1
        gt[un & (gt == 0)] = code; lid[un & (lid == 0)] = i
        c = np.array(cen(un)); cmm = nib.affines.apply_affine(aff, c)
        items.append(dict(id=f"L{i:02d}", index=i, region=k, type=TYPES[code], type_code=code,
                          planned_type=plan[i - 1], contrast_change=plan[i - 1] == "contrast",
                          t0_volume_mm3=round(v0, 1), t1_volume_mm3=round(v1, 1),
                          delta_pct=None if v0 == 0 else round((v1 - v0) / v0 * 100, 1),
                          centroid_vox=np.round(c, 1).tolist(), centroid_mm=np.round(cmm, 1).tolist(),
                          mean_flair_t0=stats(f0, t0u), mean_flair_t1=stats(f1, t1u)))
        if items[-1]["planned_type"] not in ("contrast", items[-1]["type"]):
            print("note: planned", plan[i - 1], "-> measured", items[-1]["type"], items[-1]["delta_pct"])

    # --- simulated model prediction (GT + perturbation, 1 miss, 2 FP, 1 type error)
    prob = np.zeros(shape, np.float32); pid = np.zeros(shape, np.uint8)
    order = rng.permutation(n)
    missed = order[0]
    # borderline-confidence lesions make the threshold slider interesting
    conf = np.clip(rng.normal(0.86, 0.07, n), 0.6, 0.99)
    conf[order[1]] = 0.42; conf[order[2]] = 0.57; conf[order[3]] = 0.68
    conf[missed] = 0.0
    type_err = [i for i, it in enumerate(items) if it["type"] == "enlarged" and i != missed][-1]
    for i, it in enumerate(items):
        if i == missed:
            it["ai"] = dict(confidence=0.0, pred_type=None, pred_type_code=0, detected=False); continue
        shift = rng.integers(-1, 2, 3)
        un = ndi.shift((full0[i] | full1[i]).astype(np.float32), shift, order=0) > 0.5
        g = ndi.gaussian_filter(un.astype(np.float32), 1.0)
        pr = conf[i] * np.clip(g * 1.5, 0, 1) + rng.normal(0, 0.015, shape) * (g > 0.05)
        pr = np.clip(pr, 0, 1); reg = g > 0.2
        prob[reg] = np.maximum(prob[reg], pr[reg]); pid[reg & (pid == 0)] = it["index"]
        pc = it["type_code"]
        if i == type_err: pc = 5  # deliberate model type error (enlarged called stable)
        it["ai"] = dict(confidence=round(float(prob[reg].max()), 3), pred_type=TYPES[pc], pred_type_code=pc, detected=True)
    fps = []
    wmc = np.argwhere((d["wm"] > 0.9) & ndi.binary_erosion(mask, iterations=6))
    taken = [np.array(it["centroid_vox"]) for it in items]
    for j, (fc, ftype) in enumerate([(0.74, 1), (0.36, 2)]):
        while True:
            c = wmc[rng.integers(len(wmc))].astype(float)
            if all(np.linalg.norm((c - t) * VOX) > 14 for t in taken): break
        taken.append(c)
        Lf = Lesion(rng, c, [rng.uniform(2.5, 3.8)] * 3, shape); mf = np.zeros(shape, bool); mf[Lf.sl] = Lf.mask(1.0)
        idx = n + 1 + j
        g = ndi.gaussian_filter(mf.astype(np.float32), 1.0)
        pr = fc * np.clip(g * 1.5, 0, 1); reg = g > 0.2
        prob[reg] = np.maximum(prob[reg], pr[reg]); pid[reg & (pid == 0)] = idx
        cmm = nib.affines.apply_affine(aff, np.array(cen(mf)))
        fps.append(dict(id=f"FP{j + 1}", index=idx, volume_mm3=round(float(mf.sum() * vv), 1),
                        centroid_vox=np.round(cen(mf), 1).tolist(), centroid_mm=np.round(cmm, 1).tolist(),
                        ai=dict(confidence=round(float(prob[reg].max()), 3), pred_type=TYPES[ftype], pred_type_code=ftype, detected=True),
                        mask_t1=mf))
    prob_u8 = np.round(prob * 100).astype(np.uint8)

    # --- meshes for the 3D view
    meshes = {"brain": mesh_of(mask, np.zeros(3), aff, step=2), "lesions": {}}
    for i, it in enumerate(items):
        ent = {}
        for tag, f in (("t0", full0[i]), ("t1", full1[i])):
            sl = tuple(slice(max(l - 2, 0), h + 2) for l, h in zip(*[np.argwhere(f).min(0), np.argwhere(f).max(0)])) if f.any() else None
            ent[tag] = mesh_of(f[sl], np.array([s.start for s in sl]), aff) if sl else None
        meshes["lesions"][it["id"]] = ent
    for fp in fps:
        f = fp.pop("mask_t1"); ix = np.argwhere(f)
        sl = tuple(slice(max(l - 2, 0), h + 3) for l, h in zip(ix.min(0), ix.max(0)))
        meshes["lesions"][fp["id"]] = {"t0": None, "t1": mesh_of(f[sl], np.array([s.start for s in sl]), aff)}

    # --- write
    def save(arr, name, dtype):
        img = nib.Nifti1Image(arr.astype(dtype), aff); img.header.set_data_dtype(dtype)
        img.header["descrip"] = b"SYNTHETIC DEMO - not for clinical use"
        nib.save(img, os.path.join(a.out, name))
    save(t0u, "t0.nii.gz", np.uint8); save(t1u, "t1.nii.gz", np.uint8)
    save(gt, "gt_change.nii.gz", np.uint8); save(lid, "lesion_id.nii.gz", np.uint8)
    save(prob_u8, "pred_prob.nii.gz", np.uint8); save(pid, "pred_id.nii.gz", np.uint8)
    # subtraction image: lightly smoothed, zeroed outside an eroded brain mask (removes edge/resampling artefacts)
    dmask = ndi.binary_erosion(mask, iterations=3)
    dsm = ndi.gaussian_filter(t1u.astype(np.float32) - t0u.astype(np.float32), 0.8) * dmask
    save(np.clip(np.round(dsm), -127, 127), "diff.nii.gz", np.int16)
    manifest = dict(
        SYNTHETIC_DEMO=True, notice="SYNTHETIC DEMO - lesions are procedurally generated; not for clinical use",
        case_id="SYNTH-001", followup_interval_months=12, interval_note="synthetic (fictitious) follow-up interval", generator="make_synthetic_pair.py", generator_version=GEN_VERSION, seed=a.seed,
        background=bg_name, voxel_size_mm=VOX, shape=list(shape), affine=np.round(aff, 4).tolist(),
        type_codes={str(k): v for k, v in TYPES.items()},
        thresholds=dict(enlarged_pct=ENL_TH, shrunk_pct=SHR_TH), registration=reg_info,
        lesions=items, ai_false_positives=fps, ai_missed_ids=[items[missed]["id"]],
        ai_note="Simulated model output: GT + perturbation, 1 missed lesion, 2 false positives, 1 type error")
    json.dump(manifest, open(os.path.join(a.out, "lesions.json"), "w"), indent=1)
    json.dump(meshes, open(os.path.join(a.out, "meshes.json"), "w"), separators=(",", ":"))
    from collections import Counter
    print(Counter(it["type"] for it in items), "done in %.0fs" % (time.time() - t_start))


if __name__ == "__main__":
    main()
