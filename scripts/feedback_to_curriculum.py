#!/usr/bin/env python3
"""Turn exported reader-feedback JSON (lesion-change-feedback/1.0) into curriculum hints.

Output (JSON) is meant to be consumed by the synthetic generator / a training loop:
  sample_weights   per reference lesion: 1.0 default, up-weighted if the reader disagreed with the AI
  extra_positives  AI-missed lesions marked by readers (centroid in voxel + mm) -> add as GT / hard positives
  hard_negatives   AI-only candidates the reader rejected -> negative mask seeds
  type_confusion   counts of (ai_pred_type -> reader_type) for corrected types
  generator_hint   how many extra lesions of each change type to synthesise next round
Usage: python scripts/feedback_to_curriculum.py feedback1.json [feedback2.json ...] -o hints.json
"""
import argparse, collections, json


def main():
    ap = argparse.ArgumentParser(); ap.add_argument("files", nargs="+"); ap.add_argument("-o", default="curriculum_hints.json")
    a = ap.parse_args()
    w, pos, neg = {}, [], []
    conf = collections.Counter(); hard_types = collections.Counter(); cases = set()
    for f in a.files:
        fb = json.load(open(f)); assert fb["schema"] == "lesion-change-feedback/1.0", f
        cases.add(fb["case_id"])
        for l in fb["lesion_feedback"]:
            key = f'{fb["case_id"]}/{l["lesion_id"]}'
            if l["kind"] == "reference_lesion":
                w[key] = max(w.get(key, 1.0), 2.0 if l["verdict"] == "disagree" else 1.0)
                if l["verdict"] == "disagree": hard_types[l["reference_type"]] += 1
                if l["reader_type"] and l["ai_decision"]["pred_type"]:
                    conf[f'{l["ai_decision"]["pred_type"]}->{l["reader_type"]}'] += 1
            elif l["verdict"] == "disagree":
                neg.append(dict(case_id=fb["case_id"], id=l["lesion_id"], centroid_vox=l["centroid_vox"], centroid_mm=l["centroid_mm"], comment=l["comment"]))
        for m in fb["missed_lesions"]:
            pos.append(dict(case_id=fb["case_id"], reader=fb["reader"]["id"], centroid_vox=m["centroid_vox"], centroid_mm=m["centroid_mm"], comment=m["comment"]))
    hints = dict(cases=sorted(cases), sample_weights=w, extra_positives=pos, hard_negatives=neg, type_confusion=dict(conf),
                 generator_hint={t: 2 * n for t, n in hard_types.items()} | ({"missed_detection_extra_lesions": len(pos)} if pos else {}))
    json.dump(hints, open(a.o, "w"), indent=1); print(json.dumps(hints, indent=1)[:800])


if __name__ == "__main__":
    main()
