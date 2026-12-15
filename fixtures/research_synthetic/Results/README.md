# Synthetic Research Mode fixture

All images and masks are computer-generated shapes. No patient data.
Regenerate with `python tools/make_synthetic_research_fixture.py --out fixtures/research_synthetic`.

## `01_Stage1_CoLocated/`: same lesion, original vs reconstructed

Cases below describe Model Alpha; Model Beta has its own outcomes.

- `syn_01`: 3-voxel target and 3-voxel prediction share one voxel: hit, reference Dice 0.333
- `syn_02`: identical paired predictions: 3D Dice 1
- `syn_03`: disjoint paired predictions, both touching the target: 3D Dice 0
- `syn_04`: original-only hit; the 3-seed majority differs from seed 0
- `syn_05`: reconstruction-only hit
- `syn_06`: missed in both
- `syn_07`: paired hit, reconstruction mask missing: 3D Dice unavailable
- `syn_08`: paired predictions extend outside the target: full 3D Dice differs from target-clipped Dice
- `syn_09`: original prediction is one component merged with syn_10, split by physical distance
- `syn_10`: original prediction is one component merged with syn_09, split by physical distance
- `syn_11`: reconstruction mask was replayed, original mask is original
- `syn_12`: change label says enlarged while the recorded volume change is -25 mm3

Prediction masks store part labels: a component merged across two lesions keeps touching voxels but carries one label per lesion, and `matched_comp_id` names that label.
`edge_assets/edge_cases.json` lists invalid or extreme masks and what each should trigger.

## `02_Stage2_Location/`: same lesion shape at two different sites

Prediction-vs-prediction Dice is disabled because the sites differ.
