import importlib.util
import json
import tempfile
import unittest
from pathlib import Path

SCRIPT = Path(__file__).parents[1] / "scripts/bench/face-attributes/run.py"
spec = importlib.util.spec_from_file_location("face_attributes", SCRIPT)
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)


class ScoringTest(unittest.TestCase):
    def test_age_criteria(self):
        rows = ([{"actual_age": 10, "predicted_age": 12}] * 97 +
                [{"actual_age": 10, "predicted_age": 25}] * 3 +
                [{"actual_age": 40, "predicted_age": 20}] * 10 +
                [{"actual_age": 40, "predicted_age": 40}] * 90)
        self.assertTrue(module.score_age(rows)["pass"])

    def test_gender_accuracy(self):
        self.assertTrue(module.score_accuracy([{"actual": 1, "predicted": 1}] * 93 +
                                              [{"actual": 1, "predicted": 0}] * 7)["pass"])

    def test_race_accuracy_and_precision_threshold(self):
        rows = [{"actual": "a", "predicted": "a", "confidence": .9}] * 70 + [
            {"actual": "a", "predicted": "b", "confidence": .2}] * 30
        result = module.score_race(rows)
        self.assertTrue(result["pass"])
        self.assertEqual(result["coverage_at_85_precision"], .7)

    def test_expression_f1(self):
        rows = ([{"actual": True, "predicted": True}] * 85 +
                [{"actual": False, "predicted": False}] * 15)
        self.assertTrue(module.score_expression(rows)["pass"])


class VerifyResultsTest(unittest.TestCase):
    def test_all_four_pass_at_one_width(self):
        rows = {name: {width: False for width in module.WIDTHS} for name in module.ATTRIBUTES}
        for name in module.ATTRIBUTES:
            rows[name][64] = True
        self.assertTrue(module.verify_results(rows))

    def test_split_widths_fail(self):
        rows = {name: {width: False for width in module.WIDTHS} for name in module.ATTRIBUTES}
        for name, width in zip(module.ATTRIBUTES, module.WIDTHS):
            rows[name][width] = True
        self.assertFalse(module.verify_results(rows))

    def test_recorded_json_with_string_widths_passes(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "RESULTS.md"
            path.with_suffix(".json").write_text(json.dumps({name: {64: True} for name in module.ATTRIBUTES}))
            self.assertEqual(module.main(["--verify", "--results", str(path)]), 0)

    def test_default_results_are_in_the_stack_checkout(self):
        self.assertEqual(module.RESULTS.parents[2], Path(__file__).parents[2])

    def test_missing_file_exits_one(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "RESULTS.md"
            self.assertEqual(module.main(["--verify", "--results", str(path)]), 1)


if __name__ == "__main__":
    unittest.main()
