#!/usr/bin/env python3
"""Run the face attribute benchmark or verify recorded results."""
import argparse
import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

WIDTHS = (32, 48, 64, 96, 160)
ATTRIBUTES = ("age", "gender", "race", "expression")
RESULTS = Path(__file__).resolve().parents[4] / "data-scratch/face-attributes/RESULTS.md"
WEIGHTS = Path.home() / "scratch/maipai-weights/face-attributes"


def score_age(rows):
    minors = [r for r in rows if r["actual_age"] < 18]
    adults = [r for r in rows if r["actual_age"] > 30]
    minor_bad = sum(r["predicted_age"] >= 25 for r in minors) / len(minors) if minors else 1.0
    adult_bad = sum(r["predicted_age"] < 25 for r in adults) / len(adults) if adults else 1.0
    return {"minor_25_plus_rate": minor_bad, "adult_under_25_rate": adult_bad,
            "pass": minor_bad <= 0.03 and adult_bad <= 0.10}


def score_accuracy(rows, minimum=0.93):
    accuracy = sum(r["predicted"] == r["actual"] for r in rows) / len(rows) if rows else 0.0
    return {"accuracy": accuracy, "pass": accuracy >= minimum}


def race_threshold(scores, labels, target_precision=0.85):
    """Highest coverage threshold meeting target precision; returns threshold and coverage."""
    if len(scores) != len(labels) or not scores:
        return None, 0.0
    ordered = sorted(zip(scores, labels), key=lambda pair: -pair[0])
    best, correct = (None, 0.0), 0
    for count, (score, label) in enumerate(ordered, 1):
        correct += bool(label)
        if count < len(ordered) and ordered[count][0] == score:
            continue
        if correct / count >= target_precision:
            best = (score, count / len(ordered))
    return best


def score_race(rows):
    accuracy = sum(r["predicted"] == r["actual"] for r in rows) / len(rows) if rows else 0.0
    threshold, coverage = race_threshold([r["confidence"] for r in rows],
                                         [r["predicted"] == r["actual"] for r in rows])
    return {"accuracy": accuracy, "confidence_threshold": threshold, "coverage_at_85_precision": coverage,
            "pass": accuracy >= 0.70 and threshold is not None}


def score_expression(rows):
    tp = sum(r["predicted"] and r["actual"] for r in rows)
    fp = sum(r["predicted"] and not r["actual"] for r in rows)
    fn = sum(not r["predicted"] and r["actual"] for r in rows)
    denom = 2 * tp + fp + fn
    f1 = 2 * tp / denom if denom else 0.0
    return {"f1": f1, "pass": f1 >= 0.85}


def verdicts(metrics):
    """Reduce per-width metric records to attribute verdicts."""
    return {attribute: {width: bool(metrics.get(width, {}).get(attribute, {}).get("pass", False))
                        for width in WIDTHS} for attribute in ATTRIBUTES}


def verify_results(results):
    def passed(attr, width):
        row = results.get(attr, {})
        return bool(row.get(width, row.get(str(width), False)))  # JSON keys are strings

    return any(all(passed(attr, width) for attr in ATTRIBUTES) for width in WIDTHS)


def download_models():
    """Fetch every pinned model and dataset file and check its sha256."""
    import assets
    return assets.fetch_all(WEIGHTS)


def score_datasets(models):
    """Return (verdicts, report text, extra JSON) for the fetched assets."""
    import adapters
    return adapters.score(WEIGHTS, models, sys.modules[__name__])


def run_benchmark():
    models = download_models()
    return score_datasets(models)


def render(results, details="No benchmark data scored."):
    lines = ["# Face attribute bench results", "", details, "", "| Attribute | " + " | ".join(map(str, WIDTHS)) + " |", "|---|" + "---:|" * len(WIDTHS)]
    for attribute in ATTRIBUTES:
        lines.append("| " + attribute + " | " + " | ".join("PASS" if results.get(attribute, {}).get(width, False) else "FAIL" for width in WIDTHS) + " |")
    for width in WIDTHS:
        for attribute in ATTRIBUTES:
            status = "PASS" if results.get(attribute, {}).get(width, False) else "FAIL"
            lines.append(f"Verdict: {status} {attribute} {width}")
    return "\n".join(lines) + "\n"


def main(argv=None):
    parser = argparse.ArgumentParser()
    parser.add_argument("--verify", action="store_true")
    parser.add_argument("--results", type=Path, default=RESULTS)
    args = parser.parse_args(argv)
    if args.verify:
        try:
            data = json.loads(args.results.with_suffix(".json").read_text())
        except (OSError, json.JSONDecodeError):
            return 1
        return 0 if verify_results(data) else 1
    try:
        scores, details, extra = run_benchmark()
    except Exception as exc:
        print(f"Benchmark stopped: {exc}", file=sys.stderr)
        return 2
    text = render(scores, details)
    args.results.parent.mkdir(parents=True, exist_ok=True)
    args.results.write_text(text)
    args.results.with_suffix(".json").write_text(json.dumps({**scores, **extra}, indent=2) + "\n")
    print(text, end="")
    return 0 if verify_results(scores) else 1


if __name__ == "__main__":
    raise SystemExit(main())
