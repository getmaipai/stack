"""FIND-01 bench: run the OWLv2 worker over a folder of labeled JPEGs and report precision, recall and timing per query.

Usage: python -I find-bench.py <model.onnx> <tokenizer.json> <folder with labels.json> [--min-score 0.3] [--verify]
labels.json: { "<file>.jpg": { "packages": <count>, "van": true|false }, ... }. No pictures are committed; the folder is an argument.
--verify exits 1 when package precision (pictures with a package found that have one) is under 0.8.
"""
import json, os, statistics, sys

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "src", "find"))
import objects_worker as worker  # noqa: E402

QUERIES = {"packages": ["a cardboard box", "a parcel", "a padded envelope"], "van": ["a delivery van", "a mail truck"]}


def main(argv):
    model, tokenizer, folder = argv[1], argv[2], argv[3]
    min_score = float(argv[argv.index("--min-score") + 1]) if "--min-score" in argv else 0.3
    labels = json.load(open(os.path.join(folder, "labels.json")))
    queries = QUERIES["packages"] + QUERIES["van"]
    tally = {kind: {"tp": 0, "fp": 0, "fn": 0, "tn": 0} for kind in QUERIES}
    times = []
    for name, truth in labels.items():
        raw = open(os.path.join(folder, name), "rb").read()
        reply = worker.run({"model": model, "tokenizer": tokenizer, "queries": queries, "min_score": min_score}, raw)
        if not reply.get("ok"):
            print(f"{name}: unreadable", file=sys.stderr)
            continue
        times.append(reply["ms"])
        found = {o["query"] for o in reply["objects"]}
        for kind, words in QUERIES.items():
            has = bool(truth.get(kind)) if kind == "van" else truth.get("packages", 0) > 0
            hit = any(w in found for w in words)
            tally[kind]["tp" if has and hit else "fp" if hit else "fn" if has else "tn"] += 1
    report = {"pictures": len(times), "min_score": min_score, "median_ms": round(statistics.median(times)) if times else None}
    for kind, t in tally.items():
        precision = t["tp"] / (t["tp"] + t["fp"]) if t["tp"] + t["fp"] else None
        recall = t["tp"] / (t["tp"] + t["fn"]) if t["tp"] + t["fn"] else None
        report[kind] = {**t, "precision": precision, "recall": recall}
    print(json.dumps(report, indent=2))
    if "--verify" in argv:
        p = report["packages"]["precision"]
        sys.exit(0 if p is not None and p >= 0.8 else 1)


if __name__ == "__main__":
    main(sys.argv)
