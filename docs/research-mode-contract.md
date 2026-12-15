# Lesion Viewer — Research Mode Contract (`research-review/1.0`)

Single source of truth shared by Owners A, B, C, D and Coordinator on branch `feat/research-mode` (base `9bbbb8c9fea6138b4db4768945eb511f02b0f2ea`).

## 1. Non-Negotiable Principles
- **Config-driven**: Never hardcode model count, model names, condition names, directory names (`Inputs`/`Outputs`/`Validations`), or expected protocol numbers.
- **Deterministic & offline**: Zero LLM calls, zero inference, zero external scripts/analytics, zero network requests during review.
- **Existing modes intact**: Longitudinal demo (`SYNTHETIC_DEMO: true`) and manual Local NIfTI import (`LOCAL_MODE: true`) must remain fully functional (except the intentional §5.1 local binary confidence fix).
- **Provenance vs availability**: Keep `provenance` (`"original" | "replayed" | "none"`) strictly separate from `availability` (`"present" | "missing" | "invalid"`).
- **Per-model review independence**: Reviewing or flagging `(pair_id, model_id)` never marks another model reviewed.
- **No silent mutations**: Never silently truncate >200 components, resample mismatched affines, reassign IDs, or overwrite frozen evidence.

## 2. Manifest Schema (`review.json` — `schema: "research-review/1.0"`)

```json
{
  "schema": "research-review/1.0",
  "experiment_id": "dosematte-stage1-shifts",
  "frozen_run_id": "dosematte_stage1_frozen_v1",
  "protocol_version": "DoseMatte-Stage1-v1",
  "title": "DoseMatte Stage 1 — Reconstruction Detection & Mask Overlap",
  "question": "Does DoseMatte alpha=1 reconstruction preserve lesion detection and 3D mask overlap?",
  "handoff_readme": "../README.md",
  "comparison_mode": "co_located",
  "source_tables": [
    { "path": "tables/layer1_per_lesion.csv", "sha256": "...", "role": "per_lesion_decisions", "rows": 2661 }
  ],
  "conditions": [
    { "id": "original", "label": "Original FLAIR", "role": "baseline" },
    { "id": "reconstructed", "label": "DoseMatte α=1 (seed 0)", "role": "comparison" }
  ],
  "models": [
    { "id": "shifts_unet3d", "label": "Shifts 3D U-Net", "version": "3-net ensemble thr=0.35 min_vox=9", "confidence_available": false },
    { "id": "wmh_synthseg", "label": "WMH-SynthSeg", "version": "v1", "confidence_available": false },
    { "id": "wmh_seg_invivo", "label": "wmh_seg (in vivo)", "version": "v1", "confidence_available": false }
  ],
  "size_bins": [
    { "id": "lt50", "label": "Micro (<50 mm³)", "min_mm3": 0, "max_mm3": 50 },
    { "id": "50_200", "label": "Medium (50–<200 mm³)", "min_mm3": 50, "max_mm3": 200 },
    { "id": "ge200", "label": "Large (≥200 mm³)", "min_mm3": 200, "max_mm3": null }
  ],
  "viewing_layout": {
    "crop_mm": 40,
    "default_plane": "axial",
    "shared_window": true,
    "enable_difference_pane": true,
    "link_mode": "same_world_coord",
    "primary_seed": 0
  },
  "metrics": {
    "detection_rule_id": "overlap_ge_1vox_26conn_voronoi",
    "min_overlap_vox": 1,
    "sensitivity_coverages": [0.10, 0.25],
    "primary_overlap_metric": "3d_dice_pred_vs_pred",
    "gate_verdicts": {
      "wmh_synthseg": { "lt50": "PASS", "50_200": "PASS", "ge200": "PASS" }
    }
  },
  "evidence_coverage": {
    "per_model_condition": {
      "wmh_synthseg": {
        "original": { "present": 0, "missing": 2661, "invalid": 0, "original": 0, "replayed": 0 },
        "reconstructed": { "present": 0, "missing": 2661, "invalid": 0, "original": 0, "replayed": 0 }
      }
    }
  },
  "request_case": {
    "supported": true,
    "read_only": true,
    "instructions_template": "python3 tools/request_case.py --run {frozen_run_id} --case {scan_id} --lesion {lesion_id} --model {model_id}"
  },
  "assets": {
    "asset_id": {
      "path": "assets/case01_orig.nii.gz",
      "role": "image",
      "sha256": "64-hex-chars",
      "dims": [64, 64, 48],
      "pixDims": [1, 1, 1],
      "affine": [[1,0,0,0],[0,1,0,0],[0,0,1,0],[0,0,0,1]],
      "spatial_units": "mm",
      "format": "nifti"
    }
  },
  "rows_file": "rows.json",
  "rows": []
}
```

### Stage 2 Site-Comparison Configuration (NO viewer fork!)
Set:
- `comparison_mode: "site_comparison"`
- `conditions`: e.g. `[{ id: "deep_wm", label: "Deep WM", role: "baseline" }, { id: "periventricular", label: "Periventricular", role: "comparison" }]`
- `viewing_layout`: `{ crop_mm: 40, default_plane: "axial", shared_window: true, enable_difference_pane: false, link_mode: "relative_target_offset", primary_seed: 0 }`
- Each row's `conditions[cond_id]` carries its own `target_center_vox`, `target_center_mm`, `target_mask_asset_id`.
- `overlap_3d_dice`: `{ value: null, status: "disabled", reason: "different_physical_sites" }`.

## 3. Row Record Contract (`rows.json` array elements or `review.json.rows`)

```json
{
  "pair_id": "scan_01|comp_5|s0",
  "participant_id": "participant_01",
  "scan_id": "scan_01",
  "lesion_id": "5",
  "seed": 0,
  "size_bin": "50_200",
  "gt_vol_mm3": 98.0,
  "change_label": null,
  "recorded_vol_delta_mm3": null,
  "source_row_keys": {
    "wmh_synthseg": "stage1:scan_01:wmh_synthseg:0:alpha_1.00:5"
  },
  "conditions": {
    "original": {
      "image_asset_id": "img_orig_scan01",
      "target_mask_asset_id": "gt_scan01",
      "target_label_id": 5,
      "target_center_vox": [110, 120, 75],
      "target_center_mm": [110, 120, 75],
      "target_bbox_vox": [[106,116,72],[114,124,78]]
    },
    "reconstructed": {
      "image_asset_id": "img_recon_scan01",
      "target_mask_asset_id": "gt_scan01",
      "target_label_id": 5,
      "target_center_vox": [110, 120, 75],
      "target_center_mm": [110, 120, 75],
      "target_bbox_vox": [[106,116,72],[114,124,78]]
    }
  },
  "models": {
    "wmh_synthseg": {
      "model_version": "v1",
      "rule_id": "overlap_ge_1vox_26conn_voronoi",
      "conditions": {
        "original": {
          "pred_mask_asset_id": null,
          "matched_comp_id": null,
          "reported_hit": true,
          "overlap_vox": 3,
          "ref_dice": 0.0594,
          "pred_vol_mm3": null,
          "confidence_available": false,
          "max_prob": null,
          "mean_prob": null,
          "provenance": "none",
          "availability": "missing",
          "invalid_reason": null,
          "retrieval_cmd": "python3 tools/request_case.py --run dosematte_stage1_frozen_v1 --case scan_01 --lesion 5 --model wmh_synthseg --condition original"
        },
        "reconstructed": {
          "pred_mask_asset_id": null,
          "matched_comp_id": null,
          "reported_hit": false,
          "overlap_vox": 0,
          "ref_dice": 0.0,
          "pred_vol_mm3": null,
          "confidence_available": false,
          "max_prob": null,
          "mean_prob": null,
          "provenance": "none",
          "availability": "missing",
          "invalid_reason": null,
          "retrieval_cmd": "python3 tools/request_case.py --run dosematte_stage1_frozen_v1 --case scan_01 --lesion 5 --model wmh_synthseg --condition reconstructed"
        }
      },
      "detection_outcome": "orig_only",
      "single_voxel_hit": false,
      "majority_3seed_decision": {
        "orig_hit": true,
        "recon_hit": false,
        "outcome": "orig_only",
        "seeds_used": [0, 1, 2],
        "has_single_mask": false
      },
      "sensitivity": {
        "cov10_outcome": "both_miss",
        "cov25_outcome": "both_miss",
        "req_vox_10pct": 10,
        "req_vox_25pct": 25
      },
      "overlap_3d_dice": {
        "value": null,
        "status": "ineligible",
        "reason": "orig_only",
        "intersection_vox": null,
        "vol_a_vox": null,
        "vol_b_vox": null,
        "extends_outside_target": null
      },
      "discrepancies": []
    }
  }
}
```

## 4. Module Interfaces & Ownership Boundaries

### Owner A (`src/research/schema.js`, `src/local_loader.js`, `tools/export_dosematte_review.py`, `tools/make_synthetic_research_fixture.py`, `tests/research_schema.test.mjs`)
- Exports from `src/research/schema.js`:
  - `RESEARCH_SCHEMA_VERSION = 'research-review/1.0'`
  - `normalizeRelPath(p)` / `isPathContained(rootRel, targetRel)` — rejects `..`, absolute paths, Windows drive prefixes.
  - `discoverManifests(fileMap)` — given `Map<relPath, File|Uint8Array|string>`, finds all `review.json` files (including nested under `Results/`), resolves `rows_file` and `assets` strictly within each manifest's parent dir, returns `{ experiments, warnings }`.
  - `validateExperiment(manifest, rows, options)` — validates schema version, frozen_run_id, duplicate `pair_id`, ambiguous IDs, wrong model/run references, missing/invalid asset pointers, conflicting `change_label` vs `recorded_vol_delta_mm3` (flag without mutating source!), computes per-model-by-size counts & denominators directly from `rows` (never hardcoded), detects any discrepancy against optional table summary.
  - `classifyDetectionOutcome(origHit, reconHit)` -> `'both_hit' | 'orig_only' | 'recon_only' | 'both_miss' | 'unknown'`
  - `computeModelSizeSummary(manifest, rows)` -> per model × size_bin table (`N`, `both_hit`, `orig_only`, `recon_only`, `both_miss`, `unknown`, `dice_eligible`, `dice_recovered`, `dice_median`, `single_vox_hits`, `majority_counts`, `sensitivity_counts`, `missing_masks`, `replayed_masks`, `gate_verdict`).
  - `verifyAssetBytes(bytes, assetMeta, sha256Fn)` -> checks SHA-256 hash mismatch and all-zero mask detection.
- Fix in `src/local_loader.js`:
  - For binary local imports (`buildLocalDataset`): NEVER set `confidence = dice` or `confidence = 0.85` for unmatched AI components! Instead set `confidence: null, confidence_available: false, ref_dice: <3-decimal dice>` for matched binary lesions (and `confidence: null, confidence_available: false` for unmatched AI components). Keep `prob` array `100` for present binary mask voxels when no continuous probability exists, and ensure default threshold cannot turn a 1-voxel binary hit into a miss! Remove silent 200-component truncation (support >200 components cleanly and expose `component_count` / `truncated: false`; use `Uint16Array`/`Int32Array` for `lid`/`pid` when count > 255!). Preserve demo mode probabilities untouched.

### Owner B (`src/research/imaging.js`, `tests/research_imaging.test.mjs`)
- Exports from `src/research/imaging.js`:
  - `RESEARCH_LABEL_CODES`: `{ BG: 0, REF: 1, PRED_A: 2, PRED_B: 3, DIFF_A_ONLY: 4, DIFF_B_ONLY: 5, DIFF_COMMON: 6, SEL_OUTLINE: 7 }`
  - `researchLabelColorMap()` — raw Niivue ColorMap with distinct colors for Reference `C`, Original pred `R`, Recon pred `S`, Diff A-only, Diff B-only, Diff Common, Selection outline.
  - `createPaneState()` — independent overlay switches `{ showRef, showPredA, showPredB, showDiff, diffMode: 'prediction'|'intensity', imageOnly, holdHide, style: 'outline'|'fill', opacity }`.
  - `composeResearchLabels({ dims, refMask, predAMask, predBMask, paneState, selectedTargetMask })` -> returns `{ paneA: Uint8Array, paneB: Uint8Array, paneDiff: Uint8Array }`. Guarantees:
    - Asymmetric mask in A never appears in B (and vice versa).
    - Toggling or selecting never mutates or erases visible mask voxels (selection uses distinct outline/crosshair).
    - `paneDiff` strictly separates `DIFF_A_ONLY`, `DIFF_B_ONLY`, `DIFF_COMMON`.
    - `imageOnly` or `holdHide` zeros all overlays cleanly.
  - `computePredictionOverlap3D({ refMask, predAMask, predBMask, dims, comparisonMode })` -> computes exact 3D voxel counts (`intersectionVox`, `volAVox`, `volBVox`, `dice3d`, `origHit`, `reconHit`, `origOverlapVox`, `reconOverlapVox`, `extendsOutsideTarget`) directly on raw native-grid masks without clipping to `C` and without scoring only the visible slice! Returns `status: 'disabled', reason: 'different_physical_sites'` when `comparisonMode === 'site_comparison'`.
  - `computeFixedCropBox({ targetCenterVox, dims, pixDims, cropMm, plane, predMask })` -> fixed physical crop centered strictly on reference target `C` (never centered on prediction!), returns `{ sliceIndex, xMin, xMax, yMin, yMax, extendsOutsideCrop, fullExtentBox }` for edge indicator + `fit-to-extent` action.
  - `linkCrosshairCoords({ sourceVox, sourceTargetVox, targetTargetVox, linkMode, dims })` -> `same_world_coord` (Stage 1) OR `relative_target_offset` (`targetTargetVox + (sourceVox - sourceTargetVox)`, clamped to dims, Stage 2!).
  - `createVolumeCache({ maxBytes, loader })` — bounded LRU cache with per-request cancellation tokens (`AbortSignal`/request generation ID) and `prefetch(assetIds)` helper so rapid model switching or scrolling never displays stale volumes.
  - `makeThumbnailKey({ assetHashA, assetHashB, maskHashA, maskHashB, refHash, targetCenterVox, plane, wlMin, wlMax, overlayFlags, cropMm })` — deterministic string key.
  - `renderCropThumbnailRGBA({ imgVol, refMask, predMask, dims, pixDims, targetCenterVox, plane, cropMm, wlMin, wlMax, showRef, showPred, predColorRgb, refColorRgb })` -> fast 2D RGBA `Uint8ClampedArray` crop renderer for Batch Review lazy thumbnails.

### Owner C (`src/research/store.js`, `src/research/ui.js`, `src/research/research.css`, `tests/research_ui_store.test.mjs`)
- Exports from `src/research/store.js`:
  - `REVIEW_NOTES_SCHEMA = 'lesion-research-review/1.0'`
  - `DISCREPANCY_CATEGORIES = ['pairing', 'geometry', 'segmentation', 'metric']`
  - `createReviewStore({ storage, reviewerId, experiment })`:
    - Keys entries by `${reviewerId}::${frozen_run_id}::${pair_id}::${model_id}` (per-model isolation!).
    - Save-on-edit with explicit error capture (`lastSaveError`, `onSaveError` callback) — never silently swallows `QuotaExceededError` or storage failure.
    - `exportNotesJSON()` and `importNotesJSON(raw)` with strict version / `frozen_run_id` mismatch isolation (`{ accepted, quarantined, versionMismatch, runMismatch }` for explicit reconciliation!).
  - `filterResearchRows(rows, filters, reviewStore, manifest)` — supports `model`, `sizeBin`, `outcome` (`both_hit|orig_only|recon_only|both_miss|unknown`), `singleVoxelOnly`, `lowOverlapMax` (browsing filter only, applies among paired hits), `missingEvidenceOnly`, `replayedOnly`, `flaggedOnly`, `unreviewedOnly`, plus reproducible seeded random sample (`sampleSize`, `sampleSeed` via deterministic Mulberry32 PRNG). Returns `{ rows, subsetCount, fullDenominator }` — never alters study verdict!
- Exports from `src/research/ui.js`:
  - `mountResearchMode({ container, onExitToDemo, niivueCtor, nvImageCtor, fileLoader })` — mounts the 3-screen Research Mode UI:
    1. **Experiment Screen**: Folder picker (`webkitdirectory` + `showDirectoryPicker` fallback + warning if single JSON selected), discovered experiments selector, scientific question + link to `Results/README.md`, model × size-bin clickable counts matrix (clicking any count such as `7` opens Batch Review filtered to those exact keyed rows!), mask coverage & provenance table, review progress bar, import/export notes buttons.
    2. **Batch Review Screen**: Filter bar + reproducible random sample controls + `subset / denominator` counter + virtualized/lazy row table (one row per paired lesion, one column per model; aligned original & recon crop thumbnails side-by-side with contours, table-only badges when masks missing, discrepancy/reviewed indicators, row click -> Detail).
    3. **Detail Screen**: Compact header (`case_id`, `lesion_id`, `model`, `seed`, `condition`, provenance/availability badge, slice indicator), 2 linked full-volume panes + optional 3rd Difference pane (`prediction diff` vs separately labeled `intensity subtraction`), independent switches (`Reference C`, `Orig Pred`, `Recon Pred`, `Diff`, `Image-only`, `Fit to extent`, `Space` hold-to-hide), out-of-crop edge badge, stored vs independently-recomputed Dice comparison on disagreement, 1-click Evidence Paths / Row Keys / read-only `request-case` drawer, visible Flag controls (`pairing`, `geometry`, `segmentation`, `metric`) + brief note + Mark Reviewed, `N`/`P`/`U`/`Space` keyboard shortcuts, and `Back` button restoring exact row, active model, filters, and scroll position!

### Owner D (`tests/independent_oracle.mjs`, `tests/research_e2e_bench.mjs`)
- **ZERO imports** from `src/research/schema.js`, `src/research/imaging.js`, `src/research/store.js`, or `src/local_loader.js` inside the oracle computation!
- Independently implements 26-connected component labeling, physical-distance Voronoi split for merged predictions, detection outcome classification, 10%/25% coverage sensitivity, and 3D Dice `2|R∩S|/(|R|+|S|)` directly on raw NIfTI/JSON fixture files.
- Cross-checks all 5 regression suites from `Lesion-Viewer-Research-Mode-Plan.md §5`:
  1. Detection & confidence (3-vox C + 3-vox pred sharing 1 vox -> hit, ref Dice 0.333, confidence unavailable, no default threshold turns it into a miss; demo probabilities preserved).
  2. Identity & geometry (all-zero, missing, shifted affine, wrong model, duplicate ID, changed hash, merged lesion, >200 components, conflicting change label & volume like demo L02).
  3. Independent overlap (identical, disjoint paired hits -> 0, one-sided, double miss, missing paired-hit mask, mask extending outside C, stored vs recomputed disagreement side-by-side).
  4. Scale & continuity (index-first load, bounded cache, stale-load cancellation, thumbnail key invalidation, rapid scroll, 100 consecutive transitions, switching models mid-load; prints machine, data size, initial load ms, median & p95 transition ms, peak RSS/heap MB, stale image count = 0).
  5. Resume & portability (per-model key isolation, save-on-edit & save-failure surfacing, JSON round-trip, version mismatch rejection/isolation, zero network requests / zero external scripts in `viewer_standalone.html`).
