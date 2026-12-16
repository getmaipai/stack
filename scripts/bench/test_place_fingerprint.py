"""The pure parts of the place fingerprint bench. No model and no real picture is used."""
import json
import tempfile
import unittest
from pathlib import Path

import cv2
import numpy as np

from place_fingerprint import fingerprint, preprocess, sweep_fingerprints


class PlaceFingerprintTests(unittest.TestCase):
    def test_preprocess_gives_the_model_shape_in_rgb_order(self):
        blue = np.zeros((720, 1280, 3), dtype=np.uint8)
        blue[:, :, 0] = 255                                  # BGR: pure blue
        out = preprocess(blue)
        self.assertEqual(out.shape, (1, 3, 252, 448))
        self.assertEqual(out.dtype, np.float32)
        self.assertGreater(out[0, 2].mean(), out[0, 0].mean())   # blue is the third channel after the swap

    def test_fingerprint_joins_class_and_mean_patch_tokens_at_unit_length(self):
        tokens = np.array([[[3.0, 0.0], [0.0, 2.0], [0.0, 6.0]]])    # class token, then two patches
        out = fingerprint(tokens)
        self.assertEqual(out.shape, (4,))
        np.testing.assert_allclose(out, np.array([3.0, 0.0, 0.0, 4.0]) / 5.0, rtol=1e-6)

    def test_sweep_fingerprints_follow_the_manifest_order(self):
        folder = Path(tempfile.mkdtemp())
        for name, level in (("view_0.jpg", 10), ("view_2.jpg", 200)):
            cv2.imwrite(str(folder / name), np.full((72, 128, 3), level, dtype=np.uint8))
        (folder / "manifest.json").write_text(json.dumps({"views": [{"file": "view_2.jpg"}, {"file": "view_0.jpg"}]}))
        run = lambda pixels: np.array([[[float(pixels.mean()), 1.0], [0.0, 0.0]]])
        out = sweep_fingerprints(folder, run)
        self.assertEqual(out.shape, (2, 4))
        self.assertGreater(out[0, 0], out[1, 0])             # the bright view came first


if __name__ == "__main__":
    unittest.main()
