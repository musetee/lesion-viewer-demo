#!/usr/bin/env python3
"""Package existing DoseMatte evidence as a `research-review/1.0` review (docs/research-mode-contract.md).

Read-only with respect to its inputs: it never runs inference, recovers masks or edits a frozen table.
Evidence that does not exist is exported as `missing` together with a read-only lookup hint.
The helpers in the first half are shared with make_synthetic_research_fixture.py.
"""
import argparse
import collections
import csv
import gzip
import hashlib
import json
import math
import shutil
import sys
from pathlib import Path

import nibabel as nib
import numpy as np
from scipy import ndimage

SCHEMA = "research-review/1.0"
RULE_ID = "overlap_ge_1vox_26conn_voronoi"
CONN26 = np.ones((3, 3, 3), dtype=np.uint8)
OUTCOMES = ("both_hit", "orig_only", "recon_only", "both_miss")
SIZE_BINS = [
    {"id": "lt50", "label": "Micro (<50 mm³)", "min_mm3": 0, "max_mm3": 50},
    {"id": "50_200", "label": "Medium (50–<200 mm³)", "min_mm3": 50, "max_mm3": 200},
    {"id": "ge200", "label": "Large (≥200 mm³)", "min_mm3": 200, "max_mm3": None},
]
REQUEST_TEMPLATE = ("python3 tools/request_case.py --run {frozen_run_id} --case {scan_id} "
                    "--lesion {lesion_id} --model {model_id}")
GATE_COLUMNS = ("legacy_verdict", "revised_mcnemar_p001_verdict", "composite_mcnemar_gt5pp_verdict")


# ---------------------------------------------------------------- shared helpers
def sha256_file(path):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for block in iter(lambda: f.read(1 << 20), b""):
            h.update(block)
    return h.hexdigest()


def write_json(path, obj, compact=False):
    path.parent.mkdir(parents=True, exist_ok=True)
    kw = {"separators": (",", ":")} if compact else {"indent": 1}
    path.write_text(json.dumps(obj, ensure_ascii=False, allow_nan=False, **kw) + "\n", encoding="utf-8")


def write_nifti(path, array, affine=None):
    """Write a byte-reproducible .nii.gz (gzip mtime 0) in mm."""
    affine = np.eye(4) if affine is None else np.asarray(affine, dtype=float)
    img = nib.Nifti1Image(array, affine)
    img.header.set_xyzt_units("mm")
    img.set_qform(affine, code=1)
    img.set_sform(affine, code=1)
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(gzip.compress(img.to_bytes(), 9, mtime=0))


def asset_meta(root, path, role):
    img = nib.load(path)
    return {
        "path": path.relative_to(root).as_posix(),
        "role": role,
        "sha256": sha256_file(path),
        "dims": [int(v) for v in img.shape],
        "pixDims": [round(float(v), 6) for v in img.header.get_zooms()[:3]],
        "affine": [[round(float(v), 6) for v in r] for r in img.affine],
        "spatial_units": "mm",
        "format": "nifti",
    }


def target_geometry(mask, affine):
    """Integer centre, exact centroid and inclusive bounding box of a boolean target mask."""
    pts = np.argwhere(mask)
    centroid = pts.mean(axis=0)
    center = [int(v) for v in np.floor(centroid + 0.5)]
    mm = np.asarray(affine, dtype=float) @ np.array([*center, 1.0])
    return {
        "target_center_vox": center,
        "target_center_mm": [round(float(v), 4) for v in mm[:3]],
        "target_centroid_vox": [round(float(v), 4) for v in centroid],
        "target_bbox_vox": [[int(v) for v in pts.min(axis=0)], [int(v) for v in pts.max(axis=0)]],
    }


def classify(orig_hit, recon_hit):
    if orig_hit is None or recon_hit is None:
        return "unknown"
    return OUTCOMES[(0 if orig_hit else 2) + (0 if recon_hit else 1)]


def required_vox(n_vox, percent):
    """Exact integer ceil(percent/100 * n_vox), never below one voxel."""
    return max(1, -(-int(n_vox) * percent // 100))


def sensitivity(overlap_a, overlap_b, n_vox_a, n_vox_b=None):
    n_vox_b = n_vox_a if n_vox_b is None else n_vox_b
    out = {}
    for pct in (10, 25):
        ra, rb = required_vox(n_vox_a, pct), required_vox(n_vox_b, pct)
        ha = None if overlap_a is None else overlap_a >= ra
        hb = None if overlap_b is None else overlap_b >= rb
        out[f"cov{pct}_outcome"] = classify(ha, hb)
        out[f"req_vox_{pct}pct"] = ra
        if rb != ra:
            out[f"req_vox_{pct}pct_comparison"] = rb
    return out


def overlap_record(value=None, status="unavailable", reason=None, inter=None, va=None, vb=None, outside=None):
    return {"value": value, "status": status, "reason": reason, "intersection_vox": inter,
            "vol_a_vox": va, "vol_b_vox": vb, "extends_outside_target": outside}


def retrieval_cmd(run, scan, lesion, model, cond):
    base = REQUEST_TEMPLATE.format(frozen_run_id=run, scan_id=scan, lesion_id=lesion, model_id=model)
    return f"{base} --condition {cond}"


def condition_record(hit, overlap_vox, ref_dice, *, mask_asset=None, comp_id=None, vol_mm3=None,
                     provenance="none", cmd=None):
    return {
        "pred_mask_asset_id": mask_asset,
        "matched_comp_id": comp_id,
        "reported_hit": hit,
        "overlap_vox": overlap_vox,
        "ref_dice": ref_dice,
        "pred_vol_mm3": vol_mm3,
        "confidence_available": False,
        "max_prob": None,
        "mean_prob": None,
        "provenance": provenance if mask_asset else "none",
        "availability": "present" if mask_asset else "missing",
        "invalid_reason": None,
        "retrieval_cmd": None if mask_asset else cmd,
    }


def evidence_coverage(rows, model_ids, cond_ids):
    """Count prediction masks per model and condition directly from the rows."""
    cov = {m: {c: dict.fromkeys(("present", "missing", "invalid", "original", "replayed"), 0)
               for c in cond_ids} for m in model_ids}
    for row in rows:
        for m, rec in row["models"].items():
            for c, cond in rec["conditions"].items():
                cov[m][c][cond["availability"]] += 1
                if cond["provenance"] != "none":
                    cov[m][c][cond["provenance"]] += 1
    return {"per_model_condition": cov}


def build_manifest(*, experiment_id, run_id, protocol, title, question, readme, mode, conditions, models, rows,
                   assets, source_tables=(), gates=None, **extra):
    site = mode == "site_comparison"
    return {
        "schema": SCHEMA,
        "experiment_id": experiment_id,
        "frozen_run_id": run_id,
        "protocol_version": protocol,
        "title": title,
        "question": question,
        "handoff_readme": readme,
        "comparison_mode": mode,
        "source_tables": list(source_tables),
        "conditions": conditions,
        "models": models,
        "size_bins": SIZE_BINS,
        "viewing_layout": {
            "crop_mm": 40,
            "default_plane": "axial",
            "shared_window": True,
            "enable_difference_pane": not site,
            "link_mode": "relative_target_offset" if site else "same_world_coord",
            "primary_seed": 0,
        },
        "metrics": {
            "detection_rule_id": RULE_ID,
            "min_overlap_vox": 1,
            "sensitivity_coverages": [0.10, 0.25],
            "primary_overlap_metric": None if site else "3d_dice_pred_vs_pred",
            "gate_verdicts": gates or {},
        },
        "evidence_coverage": evidence_coverage(rows, [m["id"] for m in models], [c["id"] for c in conditions]),
        "request_case": {"supported": True, "read_only": True, "instructions_template": REQUEST_TEMPLATE},
        "assets": assets,
        "rows_file": "rows.json",
        "rows": [],
        **extra,
    }


# ---------------------------------------------------------------- DoseMatte export
def read_table(path, delimiter=","):
    with open(path, newline="", encoding="utf-8-sig") as f:
        return list(csv.DictReader(f, delimiter=delimiter))


def number(text):
    """float, or None for blank / non-finite cells."""
    try:
        v = float(text)
    except (TypeError, ValueError):
        return None
    return v if math.isfinite(v) else None


def flag(text):
    t = str(text).strip().lower()
    if t in ("1", "1.0", "true", "yes"):
        return True
    if t in ("0", "0.0", "false", "no"):
        return False
    return None


def integer(text):
    v = number(text)
    return None if v is None else int(round(v))


def natural(text):
    return (0, int(text), "") if str(text).isdigit() else (1, 0, str(text))


def size_bin(volume):
    return "lt50" if volume < 50 else "50_200" if volume < 200 else "ge200"


def copy_table(src, root, role, n_rows, **extra):
    dst = root / "tables" / Path(src).name
    dst.parent.mkdir(parents=True, exist_ok=True)
    shutil.copyfile(src, dst)
    return {"path": f"tables/{dst.name}", "sha256": sha256_file(dst), "role": role, "rows": n_rows, **extra}


def print_coverage(title, manifest):
    print(f"\n[{title}] prediction-mask coverage as found, before any recovery")
    for m, conds in manifest["evidence_coverage"]["per_model_condition"].items():
        for c, n in conds.items():
            print(f"  {m:18s} {c:18s} " + " ".join(f"{k}={v}" for k, v in n.items()))


def print_counts(title, rows, model_ids):
    print(f"\n[{title}] primary outcome counts: N, both_hit/orig_only/recon_only/both_miss")
    counts = collections.Counter((m, r["size_bin"], rec["detection_outcome"])
                                 for r in rows for m, rec in r["models"].items())
    for m in model_ids:
        for b in (s["id"] for s in SIZE_BINS):
            vals = [counts[m, b, o] for o in OUTCOMES]
            unknown = counts[m, b, "unknown"]
            print(f"  {m:18s} {b:7s} N={sum(vals) + unknown:<5d} {'/'.join(map(str, vals))}"
                  + (f" unknown={unknown}" if unknown else ""))


def load_stage1_npz_case(npz_path, scan, root, affine, assets):
    """Convert one Stage 1 paired NPZ volume to NIfTI. Returns {comp_id: (geometry, voxel count)} and the asset ids."""
    with np.load(npz_path, allow_pickle=False) as z:
        arrays = {k: z[k] for k in ("orig_lf", "mask", "a1_00")}
    if len({a.shape for a in arrays.values()}) != 1 or arrays["mask"].ndim != 3:
        raise SystemExit(f"{npz_path}: orig_lf, mask and a1_00 must share one 3D grid")
    labels, n = ndimage.label(arrays["mask"] > 0, structure=CONN26)
    ids = {}
    for kind, data, role in (("orig", arrays["orig_lf"].astype(np.float32), "image"),
                             ("recon", arrays["a1_00"].astype(np.float32), "image"),
                             ("gt", labels.astype(np.uint16 if n < 65536 else np.int32), "target_mask")):
        path = root / "assets" / f"{scan}_{kind}.nii.gz"
        write_nifti(path, data, affine)
        ids[kind] = f"{kind}_{scan}"
        assets[ids[kind]] = asset_meta(root, path, role)
    comps = {}
    for i, box in enumerate(ndimage.find_objects(labels), 1):
        local = labels[box] == i
        shift = np.eye(4)
        shift[:3, 3] = [s.start for s in box]
        geo = target_geometry(local, affine @ shift)  # mm already includes the crop offset
        off = [s.start for s in box]
        geo["target_center_vox"] = [a + b for a, b in zip(geo["target_center_vox"], off)]
        geo["target_centroid_vox"] = [round(a + b, 4) for a, b in zip(geo["target_centroid_vox"], off)]
        geo["target_bbox_vox"] = [[a + b for a, b in zip(p, off)] for p in geo["target_bbox_vox"]]
        comps[str(i)] = (geo, int(local.sum()))
    return comps, ids


def gate_tables(path, editor, detectors):
    by_rule = {c: {} for c in GATE_COLUMNS}
    for r in read_table(path):
        if r["cohort_editor"] != editor or r["detector"] not in detectors or r["size_bin"] == "all":
            continue
        for c in GATE_COLUMNS:
            by_rule[c].setdefault(r["detector"], {})[r["size_bin"]] = r[c]
    if not by_rule[GATE_COLUMNS[0]]:
        raise SystemExit(f"{path}: no rows for cohort_editor={editor!r}")
    return by_rule


def export_stage1(args, root, run_id):
    all_rows = read_table(args.layer1_csv)
    table = [r for r in all_rows if r["condition"] == args.condition]
    if not table:
        raise SystemExit(f"No rows with condition == {args.condition!r}")
    detectors = list(dict.fromkeys(r["detector"] for r in table))
    index = {}
    for r in table:
        key = (r["case_id"], r["comp_id"], r["detector"], int(r["seed"]))
        if key in index:
            raise SystemExit(f"Duplicate source row {key}: refusing to choose one")
        index[key] = r
    subject_rows = read_table(args.subject_map_csv)
    subjects = {r["case_id"]: r["subject_id"] for r in subject_rows}
    affine = np.array(args.npz_affine, dtype=float).reshape(4, 4) if args.npz_affine else np.eye(4)
    voxel_mm3 = abs(float(np.linalg.det(affine[:3, :3])))

    pairs = sorted({k[:2] for k in index}, key=lambda k: (k[0], natural(k[1])))
    assets, cases, rows, unmapped = {}, {}, [], set()
    if args.stage1_npz_dir:
        for scan in dict.fromkeys(p[0] for p in pairs):
            npz = args.stage1_npz_dir / f"{scan}.npz"
            if npz.is_file():
                cases[scan] = load_stage1_npz_case(npz, scan, root, affine, assets)

    for scan, comp in pairs:
        primary = {d: index[scan, comp, d, 0] for d in detectors if (scan, comp, d, 0) in index}
        if not primary:
            raise SystemExit(f"{scan} component {comp}: no seed-0 row")
        facts = {(r["gt_vol_mm3"], r["size_bin"]) for r in primary.values()}
        if len(facts) != 1:
            raise SystemExit(f"{scan} component {comp}: detectors disagree on lesion volume or size bin")
        vol_text, bin_id = facts.pop()
        volume = float(vol_text)
        n_vox = int(round(volume / voxel_mm3))
        comps, image_ids = cases.get(scan, ({}, {}))
        geo, measured_vox = comps.get(comp, (None, None))
        row_issues = []
        if image_ids and measured_vox != n_vox:
            # Never show a component that is not the one the table scored.
            row_issues.append({"category": "pairing", "code": "component_volume_mismatch",
                               "table_vox": n_vox, "mask_vox": measured_vox})
            geo = None
        if scan not in subjects:
            unmapped.add(scan)
        conds = {}
        for cid, kind in (("original", "orig"), ("reconstructed", "recon")):
            conds[cid] = {
                "image_asset_id": image_ids.get(kind),
                "target_mask_asset_id": image_ids.get("gt") if geo else None,
                "target_label_id": int(comp) if comp.isdigit() else comp,
                **(geo or {"target_center_vox": None, "target_center_mm": None, "target_bbox_vox": None}),
            }
        models = {}
        for det, r in primary.items():
            hits, overlaps, out_conds, issues = {}, {}, {}, []
            for cid, pre in (("original", "orig"), ("reconstructed", "synth")):
                hits[cid] = flag(r[f"{pre}_detected_binary"])
                overlaps[cid] = integer(r[f"{pre}_overlap_vox"])
                dice = number(r[f"{pre}_comp_dice"])
                out_conds[cid] = condition_record(hits[cid], overlaps[cid], None if dice is None else round(dice, 6),
                                                  cmd=retrieval_cmd(run_id, scan, comp, det, cid))
                if None not in (hits[cid], overlaps[cid]) and hits[cid] != (overlaps[cid] >= 1):
                    issues.append({"category": "metric", "code": "reported_hit_vs_overlap", "condition": cid})
            outcome = classify(hits["original"], hits["reconstructed"])
            seeds = [s for s in (0, 1, 2) if (scan, comp, det, s) in index]
            majority = {}
            for name, col in (("orig", "orig_detected_binary"), ("recon", "synth_detected_binary")):
                votes = [flag(index[scan, comp, det, s][col]) for s in seeds]
                majority[name] = sum(votes) >= 2 if len(votes) == 3 and None not in votes else None
            models[det] = {
                "model_version": args.model_version,
                "rule_id": RULE_ID,
                "conditions": out_conds,
                "detection_outcome": outcome,
                "single_voxel_hit": any(hits[c] and overlaps[c] == 1 for c in hits),
                "majority_3seed_decision": {
                    "orig_hit": majority["orig"], "recon_hit": majority["recon"],
                    "outcome": classify(majority["orig"], majority["recon"]),
                    "seeds_used": seeds, "has_single_mask": False},
                "sensitivity": sensitivity(overlaps["original"], overlaps["reconstructed"], n_vox),
                "overlap_3d_dice": (overlap_record(status="unavailable", reason="missing_mask")
                                    if outcome in ("both_hit", "unknown")
                                    else overlap_record(status="ineligible", reason=outcome)),
                "discrepancies": issues + row_issues,
            }
        rows.append({
            "pair_id": f"{scan}|comp_{comp}|s0",
            "participant_id": subjects.get(scan),
            "scan_id": scan,
            "lesion_id": comp,
            "seed": 0,
            "size_bin": bin_id,
            "gt_vol_mm3": volume,
            "change_label": None,
            "recorded_vol_delta_mm3": None,
            "source_row_keys": {d: f"{args.run_tag}:{scan}:{d}:0:{args.condition}:{comp}" for d in primary},
            "conditions": conds,
            "models": models,
        })

    gates = gate_tables(args.gate_audit_csv, args.cohort_editor, detectors)
    manifest = build_manifest(
        experiment_id="dosematte-stage1-shifts", run_id=run_id, protocol="DoseMatte-Stage1-v1",
        title="DoseMatte Stage 1 — Reconstruction Detection & Mask Overlap",
        question="Does DoseMatte alpha=1 reconstruction preserve lesion detection and 3D mask overlap?",
        readme="../README.md", mode="co_located",
        conditions=[{"id": "original", "label": "Original FLAIR", "role": "baseline"},
                    {"id": "reconstructed", "label": "DoseMatte α=1 (seed 0)", "role": "comparison"}],
        models=[{"id": d, "label": d, "version": args.model_version, "confidence_available": False}
                for d in detectors],
        rows=rows, assets=assets, gates=gates[args.gate_column],
        source_tables=[
            copy_table(args.layer1_csv, root, "per_lesion_decisions", len(all_rows),
                       rows_used=len(table), filter={"condition": args.condition}),
            copy_table(args.subject_map_csv, root, "subject_mapping", len(subject_rows)),
            copy_table(args.gate_audit_csv, root, "gate_audit", len(read_table(args.gate_audit_csv)),
                       filter={"cohort_editor": args.cohort_editor})],
    )
    manifest["metrics"]["gate_verdict_rule"] = args.gate_column
    manifest["metrics"]["gate_verdicts_by_rule"] = gates
    manifest["evidence_coverage"]["images"] = {
        "scans": len({p[0] for p in pairs}), "scans_with_images": len(cases),
        "lesions_with_reference_mask": sum(r["conditions"]["original"]["target_mask_asset_id"] is not None
                                           for r in rows)}
    write_json(root / "rows.json", rows, compact=True)
    write_json(root / "review.json", manifest)
    print_coverage("Stage 1", manifest)
    print(f"  images: {manifest['evidence_coverage']['images']}")
    if unmapped:
        print(f"  WARNING: no subject mapping for {len(unmapped)} scan(s); participant_id is null")
    mismatched = sum(any(d["code"] == "component_volume_mismatch" for d in m["discrepancies"])
                     for r in rows for m in list(r["models"].values())[:1])
    if mismatched:
        print(f"  WARNING: {mismatched} lesion(s) have a mask component that does not match the table volume")
    print_counts("Stage 1", rows, detectors)
    return manifest, rows


def load_qc(qc_dir, scan, group, repeat, bed, root, assets):
    """Wrap one 2D QC slice as a (nx, ny, 5) volume. Only z=2 holds data; other slices stay zero."""
    name = f"{scan}__{group}__r{repeat}__{bed}"
    path = qc_dir / f"{name}.npz" if qc_dir else None
    if not path or not path.is_file():
        return None
    with np.load(path, allow_pickle=False) as z:
        edited, core = z["edited"].astype(np.float32), z["core"] > 0
        spacing = [float(v) for v in z["spacing_mm"]]
        origin = [float(v) for v in np.ravel(z["origin_xy"])]
    if edited.shape != (49, 49) or core.shape != edited.shape:
        raise SystemExit(f"{path}: expected 49x49 arrays")
    affine = np.diag([*spacing, 1.0])
    out = {}
    for kind, data, role in (("edited", edited, "image"), ("core", core.astype(np.uint8), "target_mask")):
        vol = np.zeros((49, 49, 5), dtype=data.dtype)
        vol[:, :, 2] = data
        dst = root / "assets" / f"{name}_{kind}.nii.gz"
        write_nifti(dst, vol, affine)
        out[kind] = f"{kind}_{name}"
        assets[out[kind]] = asset_meta(root, dst, role)
    pts = np.argwhere(core)
    bbox = None if not len(pts) else [[*map(int, pts.min(0)), 2], [*map(int, pts.max(0)), 2]]
    return {"image_asset_id": out["edited"], "target_mask_asset_id": out["core"] if len(pts) else None,
            "target_label_id": 1, "target_center_vox": [24, 24, 2],
            "target_center_mm": [round(24 * spacing[0], 4), round(24 * spacing[1], 4), round(2 * spacing[2], 4)],
            "target_bbox_vox": bbox, "qc_origin_xy": origin, "evidence_note": "single 2D QC slice stored at z=2"}


def export_stage2(args, root, readme, table, total_rows, other_bed, label):
    """One baseline-vs-comparison package. A pair is kept only if the match is unambiguous."""
    beds = ("deep_wm", other_bed)
    run_id = args.stage2_run_id
    # A pair_id shared across beds identifies the matched placement, so it belongs in the key.
    spans = collections.defaultdict(set)
    for r in table:
        spans[r["pair_id"]].add(r["bed"])
    keys = ["cohort", "subject_id", "scan_id", "repeat_id", "target_d_mm", "alpha", "group", "donor_id"]
    if any(p and set(beds) <= b for p, b in spans.items()):
        keys.append("pair_id")
    groups = collections.defaultdict(lambda: collections.defaultdict(list))
    for r in table:
        if r["bed"] in beds:
            groups[tuple(r[k] for k in keys)][r["model"], r["bed"]].append(r)
    model_ids = list(dict.fromkeys(r["model"] for r in table))
    rows, assets, skipped = [], {}, collections.Counter()
    for key in sorted(groups):
        cells, k = groups[key], dict(zip(keys, key))
        if any(len(v) > 1 for v in cells.values()):
            skipped["ambiguous"] += 1
            continue
        paired = [m for m in model_ids if all((m, b) in cells for b in beds)]
        if not paired:
            skipped["unpaired"] += 1
            continue
        site = {b: cells[paired[0], b][0] for b in beds}
        geom_cols = ("anchor_x", "anchor_y", "anchor_z", "site_n_vox", "site_vol_mm3")
        if any(cells[m, b][0][c] != site[b][c] for m in paired for b in beds for c in geom_cols):
            skipped["site_geometry_disagrees_between_models"] += 1
            continue
        lesion = "|".join([k["group"], f"r{k['repeat_id']}", f"d{k['target_d_mm']}", f"a{k['alpha']}",
                           f"donor_{k['donor_id']}"] + ([k["pair_id"]] if "pair_id" in k else []))
        conds = {}
        for b in beds:
            s = site[b]
            conds[b] = load_qc(args.stage2_qc_dir, k["scan_id"], k["group"], k["repeat_id"], b, root, assets) or {
                "image_asset_id": None, "target_mask_asset_id": None, "target_label_id": None,
                "target_center_vox": None, "target_center_mm": None, "target_bbox_vox": None}
            conds[b]["source_anchor_vox"] = [number(s[f"anchor_{a}"]) for a in "xyz"]
            conds[b]["target_vol_mm3"] = number(s["site_vol_mm3"])
        n_vox = [integer(site[b]["site_n_vox"]) for b in beds]
        models = {}
        for m in paired:
            src = [cells[m, b][0] for b in beds]
            hits, overlaps = [flag(s["detected"]) for s in src], [integer(s["overlap_vox"]) for s in src]
            dices = [number(s["comp_dice"]) for s in src]
            models[m] = {
                "model_version": args.model_version,
                "rule_id": RULE_ID,
                "conditions": {b: condition_record(h, o, None if d is None else round(d, 6),
                                                   cmd=retrieval_cmd(run_id, k["scan_id"], f"'{lesion}'", m, b))
                               for b, h, o, d in zip(beds, hits, overlaps, dices)},
                "detection_outcome": classify(*hits),
                "single_voxel_hit": any(h and o == 1 for h, o in zip(hits, overlaps)),
                "majority_3seed_decision": {"orig_hit": None, "recon_hit": None, "outcome": "unknown",
                                            "seeds_used": [], "has_single_mask": False},
                "sensitivity": sensitivity(*overlaps, *n_vox) if None not in n_vox else None,
                "overlap_3d_dice": overlap_record(status="disabled", reason="different_physical_sites"),
                "discrepancies": [{"category": "metric", "code": "reported_hit_vs_overlap", "condition": b}
                                  for b, h, o in zip(beds, hits, overlaps)
                                  if None not in (h, o) and h != (o >= 1)],
            }
        volume = number(site["deep_wm"]["site_vol_mm3"])
        if volume is None:
            skipped["no_site_volume"] += 1
            continue
        rows.append({
            "pair_id": f"{k['cohort']}|{k['scan_id']}|{lesion}|deep_wm_vs_{other_bed}",
            "participant_id": k["subject_id"], "scan_id": k["scan_id"], "lesion_id": lesion,
            "seed": integer(k["repeat_id"]), "size_bin": size_bin(volume), "gt_vol_mm3": volume,
            "change_label": None, "recorded_vol_delta_mm3": None,
            "source_row_keys": {m: ":".join([args.stage2_run_tag, k["scan_id"], m, *map(str, key[3:]), "+".join(beds)])
                                for m in paired},
            "source_pair_ids": {b: site[b]["pair_id"] for b in beds},
            "conditions": conds, "models": models,
        })
    manifest = build_manifest(
        experiment_id=f"dosematte-stage2-deep_wm-vs-{other_bed}", run_id=run_id, protocol="DoseMatte-Stage2-v1",
        title=f"DoseMatte Stage 2 — Deep WM vs {label}",
        question=f"Does detection of the same inserted lesion differ between deep white matter and {label.lower()}?",
        readme=readme, mode="site_comparison",
        conditions=[{"id": "deep_wm", "label": "Deep WM", "role": "baseline"},
                    {"id": other_bed, "label": label, "role": "comparison"}],
        models=[{"id": m, "label": m, "version": args.model_version, "confidence_available": False}
                for m in model_ids],
        rows=rows, assets=assets,
        source_tables=[copy_table(args.stage2_tsv, root, "per_site_decisions", total_rows)],
        pairing={"matched_on": keys, "pairs": len(rows), "skipped": dict(skipped)})
    write_json(root / "rows.json", rows, compact=True)
    write_json(root / "review.json", manifest)
    name = f"Stage 2 deep_wm vs {other_bed}"
    print_coverage(name, manifest)
    print(f"  pairs={len(rows)} skipped={dict(skipped)} matched_on={keys}")
    print_counts(name, rows, model_ids)
    return manifest


def write_readme(results, args, manifest, stage2):
    gates = manifest["metrics"]["gate_verdicts_by_rule"]
    chosen = gates[args.gate_column]
    differ = [f"{m} / {b}: " + ", ".join(f"{c}={gates[c][m][b]}" for c in GATE_COLUMNS)
              for m in chosen for b in chosen[m] if len({gates[c][m][b] for c in GATE_COLUMNS}) > 1]
    img = manifest["evidence_coverage"]["images"]
    lines = ["# DoseMatte review package", "",
             "Open this folder in Lesion Viewer Research Mode. It was assembled from existing tables only.", "",
             "## Contents", "", "- `01_Generation_Reliability/`: original vs reconstructed scan, same lesion"]
    lines += [f"- `{p}`: {t}" for p, t in stage2]
    lines += ["", "## Evidence limits", "",
              f"- Frozen run: `{manifest['frozen_run_id']}`",
              f"- Images available for {img['scans_with_images']} of {img['scans']} scans.",
              "- Detector prediction masks are not in the source tables, so every one is marked missing "
              "and prediction-vs-prediction 3D Dice is unavailable.",
              "- Source probability columns stay in `tables/`; they are not shown as detection confidence.",
              "- Retrieval commands are read-only lookup hints; nothing was run to recover masks.", "",
              f"## Gate verdicts shown: `{args.gate_column}`", ""]
    lines += ["The audit rules disagree for:", ""] + [f"- {d}" for d in differ] if differ else ["All audit rules agree."]
    (results / "README.md").write_text("\n".join(lines) + "\n", encoding="utf-8")


def main():
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("--layer1-csv", type=Path, required=True)
    p.add_argument("--subject-map-csv", type=Path, required=True)
    p.add_argument("--gate-audit-csv", type=Path, required=True)
    p.add_argument("--out-dir", type=Path, required=True)
    p.add_argument("--stage1-npz-dir", type=Path)
    p.add_argument("--stage2-tsv", type=Path)
    p.add_argument("--stage2-qc-dir", type=Path)
    p.add_argument("--frozen-run-id", help="default: run folder name above the layer-1 CSV")
    p.add_argument("--stage2-run-id", help="default: run folder name above the Stage 2 TSV")
    p.add_argument("--run-tag", default="stage1", help="prefix used in Stage 1 source_row_keys")
    p.add_argument("--stage2-run-tag", default="stage2", help="prefix used in Stage 2 source_row_keys")
    p.add_argument("--condition", default="alpha_1.00")
    p.add_argument("--cohort-editor", default="Shifts / DoseMatte")
    p.add_argument("--gate-column", choices=GATE_COLUMNS, default="legacy_verdict")
    p.add_argument("--model-version", default="unspecified in source table")
    p.add_argument("--npz-affine", type=float, nargs=16, help="row-major 4x4 affine (default: 1 mm identity)")
    args = p.parse_args()
    if args.stage2_qc_dir and not args.stage2_tsv:
        p.error("--stage2-qc-dir needs --stage2-tsv")
    for path in filter(None, (args.stage1_npz_dir, args.stage2_qc_dir)):
        if not path.is_dir():
            p.error(f"not a directory: {path}")
    results = args.out_dir / "Results"
    if results.exists():
        sys.exit(f"{results} already exists: choose a new --out-dir (existing evidence is never overwritten)")

    def run_name(path):
        parents = path.resolve().parents
        return (parents[1] if parents[0].name == "outputs" else parents[0]).name

    run_id = args.frozen_run_id or run_name(args.layer1_csv)
    manifest, _ = export_stage1(args, results / "01_Generation_Reliability", run_id)
    stage2 = []
    if args.stage2_tsv:
        args.stage2_run_id = args.stage2_run_id or run_name(args.stage2_tsv)
        table = read_table(args.stage2_tsv, "\t")
        # Two-condition manifests keep the two contrasts separate; no triplets are formed.
        base = results / "02_Model_Sensitivity" / "Lesion_Location"
        for sub, readme, bed, label in (("", "../../README.md", "periventricular", "Periventricular"),
                                        ("Deep_WM_vs_Juxtacortical", "../../../README.md",
                                         "juxtacortical", "Juxtacortical")):
            export_stage2(args, base / sub, readme, table, len(table), bed, label)
            stage2.append(((base / sub).relative_to(results).as_posix() + "/", f"Deep WM vs {label}"))
    write_readme(results, args, manifest, stage2)
    print(f"\nWrote {results}")


if __name__ == "__main__":
    main()
