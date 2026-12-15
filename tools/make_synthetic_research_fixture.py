#!/usr/bin/env python3
"""Write the deterministic Research Mode fixture. Every voxel is synthetic; no patient data is read."""
import argparse
import shutil
from pathlib import Path

import numpy as np
from scipy import ndimage

from export_dosematte_review import (
    CONN26, RULE_ID, asset_meta, build_manifest, classify, condition_record, overlap_record, retrieval_cmd,
    sensitivity, sha256_file, size_bin, target_geometry, write_json, write_nifti)

DIMS = (32, 32, 24)
RUN1, RUN2 = "synthetic_stage1_v1", "synthetic_stage2_v1"
MODELS = [{"id": "model_alpha", "label": "Model Alpha (synthetic)", "version": "synthetic-1",
           "confidence_available": False},
          {"id": "model_beta", "label": "Model Beta (synthetic)", "version": "synthetic-1",
           "confidence_available": False}]


def box(x, y, z):
    """Boolean volume; each argument is an inclusive (first, last) index range."""
    m = np.zeros(DIMS, dtype=bool)
    m[x[0]:x[1] + 1, y[0]:y[1] + 1, z[0]:z[1] + 1] = True
    return m


def moved(m, dx=0, dy=0):
    return np.roll(m, (dx, dy), axis=(0, 1))


FAR = box((2, 4), (2, 2), (2, 2))  # false positive away from every target, so a miss is not an empty file


def brain(rng, lesions, gain):
    """Smooth quantised background (compresses well) plus bright lesions."""
    x, y, z = np.meshgrid(*[np.linspace(-1, 1, n) for n in DIMS], indexing="ij")
    phase = rng.uniform(0, np.pi, 3)
    img = 90 + 12 * np.sin(2 * x + phase[0]) + 10 * np.cos(2 * y + phase[1]) + 6 * np.sin(2 * z + phase[2])
    img[x ** 2 + y ** 2 + z ** 2 > 1.5] = 0
    img = np.round(img / 4) * 4
    img[lesions] = 170 * gain
    return np.round(img).astype(np.uint8)


def split_prediction(pred, targets, spacing=(1.0, 1.0, 1.0)):
    """Label 26-connected components; one touching several lesions is split by physical distance.

    Returns the part-label map, {lesion: part id} and the lesions that shared a raw component.
    """
    raw, n = ndimage.label(pred, structure=CONN26)
    parts, owner, shared, next_id = np.zeros(DIMS, np.uint8), {}, set(), 1
    for i in range(1, n + 1):
        comp = raw == i
        touched = [k for k, t in targets.items() if (comp & t).any()]
        if len(touched) < 2:
            regions = [(touched[0] if touched else None, comp)]
        else:
            dist = np.stack([ndimage.distance_transform_edt(~targets[k], sampling=spacing) for k in touched])
            nearest = dist.argmin(axis=0)  # a tie goes to the first lesion
            regions = [(k, comp & (nearest == j)) for j, k in enumerate(touched)]
            shared.update(touched)
        for k, region in regions:
            parts[region] = next_id
            if k is not None:
                assert k not in owner, "fixture lesions are touched by at most one component"
                owner[k] = next_id
            next_id += 1
    return parts, owner, shared


def stage1_cases():
    """One entry per scan: targets, predictions per model as (original, reconstructed), and extras."""
    c1 = box((14, 16), (15, 15), (12, 12))
    p1 = box((16, 18), (15, 15), (12, 12))
    c2 = box((12, 19), (12, 18), (10, 14))
    c3 = box((13, 18), (13, 17), (10, 13))
    c4 = box((13, 17), (14, 17), (11, 13))
    c5 = box((14, 16), (14, 16), (11, 13))
    c6 = box((15, 16), (15, 16), (11, 12))
    c7 = box((13, 18), (13, 18), (10, 14))
    c8 = box((13, 17), (13, 17), (10, 13))
    c9 = box((7, 10), (14, 17), (11, 13))
    c10 = box((17, 21), (13, 17), (11, 13))
    c11 = box((12, 18), (12, 18), (10, 14))
    c12 = box((13, 17), (13, 17), (10, 12))
    merged = box((8, 19), (15, 16), (12, 12))

    def beta(c, outcome):
        return (moved(c, 1) if outcome in ("both_hit", "orig_only") else FAR,
                moved(c, -1) if outcome in ("both_hit", "recon_only") else FAR)

    def scan(sid, targets, alpha, beta_masks, **extra):
        return {"scan": sid, "targets": targets, "pred": {"model_alpha": alpha, "model_beta": beta_masks}, **extra}

    return [
        scan("syn_scan_01", {"syn_01": c1}, (p1, p1), (FAR, FAR)),
        scan("syn_scan_02", {"syn_02": c2}, (c2, c2), beta(c2, "both_hit")),
        scan("syn_scan_03", {"syn_03": c3}, (box((13, 14), (13, 17), (10, 13)), box((17, 18), (13, 17), (10, 13))),
             beta(c3, "orig_only")),
        scan("syn_scan_04", {"syn_04": c4}, (moved(c4, 1), FAR), beta(c4, "recon_only"),
             majority={"syn_04": {"model_alpha": (True, True)}}),  # seed 0 differs from the 3-seed majority
        scan("syn_scan_05", {"syn_05": c5}, (FAR, moved(c5, 1)), beta(c5, "both_hit")),
        scan("syn_scan_06", {"syn_06": c6}, (FAR, FAR), beta(c6, "orig_only")),
        scan("syn_scan_07", {"syn_07": c7}, (c7, moved(c7, 1)), beta(c7, "both_hit"),
             missing={("model_alpha", "reconstructed")}),
        scan("syn_scan_08", {"syn_08": c8}, (box((13, 21), (13, 17), (10, 13)), box((13, 17), (13, 21), (10, 13))),
             beta(c8, "both_hit")),
        scan("syn_scan_09", {"syn_09": c9, "syn_10": c10}, (merged, moved(c9, 1) | moved(c10, 1)),
             (moved(c9, 1), moved(c9, -1))),
        scan("syn_scan_11", {"syn_11": c11}, (c11, moved(c11, 1)), beta(c11, "recon_only"),
             replayed={("model_alpha", "reconstructed"), ("model_beta", "reconstructed")}),
        scan("syn_scan_12", {"syn_12": c12}, (c12, moved(c12, 0, 1)), beta(c12, "both_hit"),
             change={"syn_12": ("enlarged", -25.0)}),
    ]


NOTES = {
    "syn_01": "3-voxel target and 3-voxel prediction share one voxel: hit, reference Dice 0.333",
    "syn_02": "identical paired predictions: 3D Dice 1",
    "syn_03": "disjoint paired predictions, both touching the target: 3D Dice 0",
    "syn_04": "original-only hit; the 3-seed majority differs from seed 0",
    "syn_05": "reconstruction-only hit",
    "syn_06": "missed in both",
    "syn_07": "paired hit, reconstruction mask missing: 3D Dice unavailable",
    "syn_08": "paired predictions extend outside the target: full 3D Dice differs from target-clipped Dice",
    "syn_09": "original prediction is one component merged with syn_10, split by physical distance",
    "syn_10": "original prediction is one component merged with syn_09, split by physical distance",
    "syn_11": "reconstruction mask was replayed, original mask is original",
    "syn_12": "change label says enlarged while the recorded volume change is -25 mm3",
}


def score(part, target):
    """(hit, overlap voxels, Dice against the target, predicted volume) for one assigned part."""
    overlap = int((part & target).sum())
    vol = int(part.sum())
    return overlap >= 1, overlap, round(2 * overlap / (vol + int(target.sum())), 6) if overlap else 0.0, vol


def build_stage1(root, rng):
    assets, rows = {}, []
    conds = ("original", "reconstructed")

    def save(name, data, role):
        path = root / "assets" / f"{name}.nii.gz"
        write_nifti(path, data)
        assets[name] = asset_meta(root, path, role)
        return name

    for case in stage1_cases():
        scan, targets = case["scan"], case["targets"]
        labels = np.zeros(DIMS, np.uint8)
        for i, t in enumerate(targets.values(), 1):
            assert not labels[t].any()
            labels[t] = i
        state = rng.bit_generator.state
        images = {}
        for cond, gain in zip(conds, (1.0, 0.94)):
            rng.bit_generator.state = state  # same anatomy in both conditions
            images[cond] = save(f"{scan}_{cond}", brain(rng, labels > 0, gain), "image")
        ref = save(f"{scan}_target", labels, "target_mask")
        preds = {}
        for model, masks in case["pred"].items():
            for cond, mask in zip(conds, masks):
                parts, owner, shared = split_prediction(mask, targets)
                missing = (model, cond) in case.get("missing", ())
                asset = None if missing else save(f"{scan}_{model}_{cond}", parts, "prediction_mask")
                preds[model, cond] = parts, owner, shared, asset
        for label, (lesion, target) in enumerate(targets.items(), 1):
            n_vox = int(target.sum())
            models = {}
            for model in case["pred"]:
                recs, regions, overlaps, hits = {}, [], [], []
                for cond in conds:
                    parts, owner, shared, asset = preds[model, cond]
                    part_id = owner.get(lesion)
                    region = parts == part_id if part_id else np.zeros(DIMS, bool)
                    hit, overlap, dice, vol = score(region, target)
                    rec = condition_record(
                        hit, overlap, dice, mask_asset=asset, comp_id=part_id if asset else None,
                        vol_mm3=float(vol) if hit and asset else None,
                        provenance="replayed" if (model, cond) in case.get("replayed", ()) else "original",
                        cmd=retrieval_cmd(RUN1, scan, lesion, model, cond))
                    if lesion in shared:
                        rec["merged_with_lesions"] = sorted(shared - {lesion})
                    recs[cond] = rec
                    regions.append(region)
                    overlaps.append(overlap)
                    hits.append(hit)
                outcome = classify(*hits)
                if outcome != "both_hit":
                    dice3d = overlap_record(status="ineligible", reason=outcome)
                elif any(r["availability"] == "missing" for r in recs.values()):
                    dice3d = overlap_record(status="unavailable", reason="missing_mask")
                else:
                    a, b = regions
                    inter, va, vb = int((a & b).sum()), int(a.sum()), int(b.sum())
                    dice3d = overlap_record(round(2 * inter / (va + vb), 6), "computed", None, inter, va, vb,
                                            bool(((a | b) & ~target).any()))
                major = case.get("majority", {}).get(lesion, {}).get(model, hits)
                models[model] = {
                    "model_version": "synthetic-1", "rule_id": RULE_ID, "conditions": recs,
                    "detection_outcome": outcome,
                    "single_voxel_hit": any(h and o == 1 for h, o in zip(hits, overlaps)),
                    "majority_3seed_decision": {"orig_hit": major[0], "recon_hit": major[1],
                                                "outcome": classify(*major), "seeds_used": [0, 1, 2],
                                                "has_single_mask": False},
                    "sensitivity": sensitivity(*overlaps, n_vox),
                    "overlap_3d_dice": dice3d,
                    "discrepancies": [],
                }
            change = case.get("change", {}).get(lesion, (None, None))
            geo = target_geometry(target, np.eye(4))
            rows.append({
                "pair_id": f"{scan}|{lesion}|s0", "participant_id": f"synthetic_{scan[-2:]}", "scan_id": scan,
                "lesion_id": lesion, "seed": 0, "size_bin": size_bin(n_vox), "gt_vol_mm3": float(n_vox),
                "change_label": change[0], "recorded_vol_delta_mm3": change[1],
                "fixture_note": NOTES[lesion],
                "source_row_keys": {m: f"SYNTHETIC:{scan}:{m}:0:{lesion}" for m in models},
                "conditions": {c: {"image_asset_id": images[c], "target_mask_asset_id": ref,
                                   "target_label_id": label, **geo} for c in conds},
                "models": models,
            })
    check_stage1({r["lesion_id"]: r for r in rows})
    manifest = build_manifest(
        experiment_id="synthetic-stage1-colocated", run_id=RUN1, protocol="Synthetic-Stage1-v1",
        title="Synthetic Stage 1 — Detection & Mask Overlap",
        question="Synthetic check: are detection and 3D mask overlap preserved after reconstruction?",
        readme="../README.md", mode="co_located",
        conditions=[{"id": "original", "label": "Original (synthetic)", "role": "baseline"},
                    {"id": "reconstructed", "label": "Reconstructed (synthetic)", "role": "comparison"}],
        models=MODELS, rows=rows, assets=assets, synthetic=True,
        gates={"model_alpha": {"lt50": "QUARANTINE", "50_200": "PASS", "ge200": "PASS"},
               "model_beta": {"lt50": "QUARANTINE", "50_200": "QUARANTINE", "ge200": "PASS"}})
    write_json(root / "rows.json", rows)
    write_json(root / "review.json", manifest)


def check_stage1(rows):
    """Fail generation if a case stops demonstrating what its note claims."""
    a = {k: r["models"]["model_alpha"] for k, r in rows.items()}
    dice = {k: m["overlap_3d_dice"] for k, m in a.items()}
    first = a["syn_01"]["conditions"]["original"]
    assert first["reported_hit"] and first["overlap_vox"] == 1 and first["ref_dice"] == 0.333333
    assert a["syn_01"]["single_voxel_hit"] and not first["confidence_available"]
    assert dice["syn_02"]["value"] == 1 and dice["syn_02"]["intersection_vox"] == dice["syn_02"]["vol_a_vox"]
    assert dice["syn_03"]["value"] == 0 and dice["syn_03"]["status"] == "computed"
    for k, outcome in (("syn_04", "orig_only"), ("syn_05", "recon_only"), ("syn_06", "both_miss")):
        assert a[k]["detection_outcome"] == outcome and dice[k]["status"] == "ineligible"
    gone = a["syn_07"]["conditions"]["reconstructed"]
    assert dice["syn_07"]["status"] == "unavailable" and gone["availability"] == "missing" and gone["retrieval_cmd"]
    assert dice["syn_08"]["extends_outside_target"] and dice["syn_08"]["value"] < 1  # clipped Dice would be 1
    for k in ("syn_09", "syn_10"):
        assert a[k]["conditions"]["original"]["merged_with_lesions"] and a[k]["detection_outcome"] == "both_hit"
    assert [c["provenance"] for c in a["syn_11"]["conditions"].values()] == ["original", "replayed"]
    assert {r["size_bin"] for r in rows.values()} == {"lt50", "50_200", "ge200"}


def build_edge_assets(root):
    """Masks that must be rejected or handled explicitly. Kept out of the manifest so the main review is valid."""
    edge = root / "edge_assets"
    target = box((13, 17), (13, 17), (10, 13)).astype(np.uint8)
    shifted = np.eye(4)
    shifted[0, 3] = 40
    many = np.zeros(DIMS, np.uint8)
    grid = [(x, y, z) for z in range(0, DIMS[2], 2) for y in range(0, DIMS[1], 2) for x in range(0, DIMS[0], 2)]
    for p in grid[:205]:
        many[p] = 1
    assert ndimage.label(many, structure=CONN26)[1] == 205
    cases = []
    for name, data, affine, expect in (
            ("all_zero_mask", np.zeros(DIMS, np.uint8), None, "all_zero_mask"),
            ("shifted_affine_mask", target, shifted, "affine_mismatch"),
            ("changed_hash_mask", target, None, "sha256_mismatch"),
            ("many_205_components", many, None, "205_components_not_truncated")):
        path = edge / f"{name}.nii.gz"
        write_nifti(path, data, affine)
        meta = asset_meta(root, path, "prediction_mask")
        entry = {"id": name, "expected": expect, "asset": meta}
        if name == "changed_hash_mask":
            # Declare the hash the file had before one voxel changed.
            entry["actual_sha256"] = None
            changed = data.copy()
            changed[13, 13, 10] = 0
            write_nifti(path, changed, affine)
            entry["actual_sha256"] = sha256_file(path)
            assert entry["actual_sha256"] != meta["sha256"]
        cases.append(entry)
    write_json(edge / "edge_cases.json", {"reference_affine": np.eye(4).tolist(), "reference_dims": list(DIMS),
                                          "cases": cases})


def build_stage2(root, rng):
    beds = ("deep_wm", "periventricular")
    half = {"site_01": (1, 1, 1), "site_02": (2, 2, 1), "site_03": (3, 3, 2)}
    centers = {"site_01": ((9, 20, 12), (18, 13, 11)), "site_02": ((10, 21, 13), (19, 14, 10)),
               "site_03": ((9, 19, 12), (20, 12, 12))}
    hits = {"site_01": {"model_alpha": (1, 0), "model_beta": (0, 0)},
            "site_02": {"model_alpha": (1, 1), "model_beta": (1, 0)},
            "site_03": {"model_alpha": (1, 1), "model_beta": (0, 1)}}
    assets, rows = {}, []

    def save(name, data, role):
        path = root / "assets" / f"{name}.nii.gz"
        write_nifti(path, data)
        assets[name] = asset_meta(root, path, role)
        return name

    for lesion, h in half.items():
        scan = f"syn_{lesion}"
        state = rng.bit_generator.state
        conds, recs, overlaps = {}, {m["id"]: {} for m in MODELS}, {m["id"]: [] for m in MODELS}
        for i, bed in enumerate(beds):
            target = box(*[(c - r, c + r) for c, r in zip(centers[lesion][i], h)])
            rng.bit_generator.state = state
            conds[bed] = {"image_asset_id": save(f"{scan}_{bed}", brain(rng, target, 1.0), "image"),
                          "target_mask_asset_id": save(f"{scan}_{bed}_target", target.astype(np.uint8), "target_mask"),
                          "target_label_id": 1, **target_geometry(target, np.eye(4))}
            for m in recs:
                found = hits[lesion][m][i]
                pred = moved(target, 1) if found else FAR
                hit, overlap, dice, vol = score(pred, target)
                assert hit == bool(found)
                asset = save(f"{scan}_{bed}_{m}", pred.astype(np.uint8), "prediction_mask")
                recs[m][bed] = condition_record(hit, overlap, dice, mask_asset=asset, comp_id=1 if hit else None,
                                                vol_mm3=float(vol) if hit else None, provenance="original")
                overlaps[m].append(overlap)
        n_vox = int(np.prod([2 * r + 1 for r in h]))
        rows.append({
            "pair_id": f"{scan}|deep_wm_vs_periventricular|r0", "participant_id": f"synthetic_{lesion}",
            "scan_id": scan, "lesion_id": lesion, "seed": 0, "size_bin": size_bin(n_vox), "gt_vol_mm3": float(n_vox),
            "change_label": None, "recorded_vol_delta_mm3": None,
            "source_row_keys": {m: f"SYNTHETIC:{scan}:{m}:r0" for m in recs},
            "conditions": conds,
            "models": {m: {
                "model_version": "synthetic-1", "rule_id": RULE_ID, "conditions": recs[m],
                "detection_outcome": classify(*[r["reported_hit"] for r in recs[m].values()]),
                "single_voxel_hit": any(r["reported_hit"] and r["overlap_vox"] == 1 for r in recs[m].values()),
                "majority_3seed_decision": {"orig_hit": None, "recon_hit": None, "outcome": "unknown",
                                            "seeds_used": [], "has_single_mask": False},
                "sensitivity": sensitivity(*overlaps[m], n_vox),
                "overlap_3d_dice": overlap_record(status="disabled", reason="different_physical_sites"),
                "discrepancies": []} for m in recs},
        })
    manifest = build_manifest(
        experiment_id="synthetic-stage2-location", run_id=RUN2, protocol="Synthetic-Stage2-v1",
        title="Synthetic Stage 2 — Deep WM vs Periventricular",
        question="Synthetic check: does detection of the same lesion depend on where it is placed?",
        readme="../README.md", mode="site_comparison",
        conditions=[{"id": "deep_wm", "label": "Deep WM", "role": "baseline"},
                    {"id": "periventricular", "label": "Periventricular", "role": "comparison"}],
        models=MODELS, rows=rows, assets=assets, synthetic=True)
    write_json(root / "rows.json", rows)
    write_json(root / "review.json", manifest)


def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("--out", type=Path, default=Path("fixtures/research_synthetic"))
    results = p.parse_args().out / "Results"
    if results.exists():
        if "Synthetic Research Mode fixture" not in (results / "README.md").read_text(encoding="utf-8"):
            raise SystemExit(f"{results} is not a generated fixture: refusing to replace it")
        shutil.rmtree(results)
    results.mkdir(parents=True)
    rng = np.random.default_rng(20261215)
    build_stage1(results / "01_Stage1_CoLocated", rng)
    build_edge_assets(results / "01_Stage1_CoLocated")
    build_stage2(results / "02_Stage2_Location", rng)
    (results / "README.md").write_text("\n".join([
        "# Synthetic Research Mode fixture", "",
        "All images and masks are computer-generated shapes. No patient data.",
        "Regenerate with `python tools/make_synthetic_research_fixture.py --out fixtures/research_synthetic`.", "",
        "## `01_Stage1_CoLocated/`: same lesion, original vs reconstructed", "",
        "Cases below describe Model Alpha; Model Beta has its own outcomes.", "",
        *[f"- `{k}`: {v}" for k, v in NOTES.items()], "",
        "Prediction masks store part labels: a component merged across two lesions keeps touching voxels but "
        "carries one label per lesion, and `matched_comp_id` names that label.",
        "`edge_assets/edge_cases.json` lists invalid or extreme masks and what each should trigger.", "",
        "## `02_Stage2_Location/`: same lesion shape at two different sites", "",
        "Prediction-vs-prediction Dice is disabled because the sites differ.", ""]), encoding="utf-8")
    files = [f for f in results.rglob("*") if f.is_file()]
    print(f"Wrote {len(files)} files, {sum(f.stat().st_size for f in files) / 1000:.1f} kB to {results}")


if __name__ == "__main__":
    main()
