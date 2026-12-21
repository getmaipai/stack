"""HUM-95: screen motion and wall art in Look. Run: uv run --with numpy --with opencv-python-headless python -m unittest test_look_art (in this folder)."""
import unittest

import cv2
import numpy as np

import look_core as lc

W, H = 640, 480


def wall(value=205):
    return np.full((H, W, 3), value, dtype=np.uint8)


def framed(frame, x, y, w, h, textured=True, seed=1):
    cv2.rectangle(frame, (x, y), (x + w, y + h), (30, 30, 30), 8)
    if textured:
        rng = np.random.default_rng(seed)
        patch = rng.integers(0, 255, (h - 16, w - 16, 3), dtype=np.uint8)
        patch = cv2.GaussianBlur(patch, (9, 9), 0)
        frame[y + 8:y + h - 8, x + 8:x + w - 8] = cv2.normalize(patch, None, 20, 235, cv2.NORM_MINMAX)
    else:
        frame[y + 8:y + h - 8, x + 8:x + w - 8] = 205
    return frame


class ScreenMotionTests(unittest.TestCase):
    def test_signature_is_a_small_grid_and_identical_pictures_do_not_move(self):
        frame = framed(wall(), 100, 100, 200, 150)
        a = lc.screen_signature(frame, [100 / W, 100 / H, 200 / W, 150 / H])
        b = lc.screen_signature(frame.copy(), [100 / W, 100 / H, 200 / W, 150 / H])
        self.assertEqual(len(a), 64)
        self.assertEqual(lc.signature_motion(a, b), 0.0)

    def test_a_changed_picture_moves_and_a_dark_screen_does_not_look_playing(self):
        box = [100 / W, 100 / H, 200 / W, 150 / H]
        left, right = framed(wall(), 100, 100, 200, 150), framed(wall(), 100, 100, 200, 150)
        left[108:242, 108:292] = np.linspace(20, 235, 184, dtype=np.uint8)[None, :, None]
        right[108:242, 108:292] = np.linspace(235, 20, 184, dtype=np.uint8)[None, :, None]
        a, b = lc.screen_signature(left, box), lc.screen_signature(right, box)
        self.assertGreater(lc.signature_motion(a, b), 0.1)
        self.assertEqual(lc.signature_motion([0] * 64, [0] * 64), 0.0)

    def test_a_bad_box_gives_no_signature(self):
        self.assertIsNone(lc.screen_signature(wall(), [0.5, 0.5, 0.0, 0.0]))


class WallArtTests(unittest.TestCase):
    def test_a_framed_textured_rectangle_is_a_painting(self):
        art = lc.wall_art(framed(wall(), 220, 120, 200, 150), [])
        self.assertEqual([item["label"] for item in art], ["painting"])
        x, y, w, h = art[0]["box"]
        self.assertAlmostEqual(x + w / 2, 320 / W, delta=0.05)

    def test_a_small_person_inside_the_frame_makes_it_a_family_photo(self):
        person = {"label": "person", "score": 0.7, "box": [300 / W, 160 / H, 40 / W, 70 / H]}
        art = lc.wall_art(framed(wall(), 220, 120, 200, 150), [person])
        self.assertEqual([item["label"] for item in art], ["family photo"])

    def test_a_plain_framed_wall_patch_is_nothing(self):
        self.assertEqual(lc.wall_art(framed(wall(), 220, 120, 200, 150, textured=False), []), [])

    def test_a_bare_wall_is_nothing(self):
        self.assertEqual(lc.wall_art(wall(), []), [])

    def test_a_rectangle_that_is_a_detected_screen_is_not_art(self):
        tv = {"label": "tv", "score": 0.9, "box": [220 / W, 120 / H, 200 / W, 150 / H]}
        self.assertEqual(lc.wall_art(framed(wall(), 220, 120, 200, 150), [tv]), [])


if __name__ == "__main__":
    unittest.main()
