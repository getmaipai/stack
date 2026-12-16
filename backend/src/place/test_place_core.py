"""The pure parts of the Stack's place fingerprint (PLACE-01). Run: python -m unittest test_place_core (in this folder). No model is used."""
import unittest

import numpy as np

import place_core as pc


def frame(width=1280, height=720, value=50):
    return np.full((height, width, 3), value, dtype=np.uint8)


class BoxTests(unittest.TestCase):
    def test_a_good_box_is_returned_as_four_floats(self):
        self.assertEqual(pc.parse_box([0.1, 0.2, 0.5, 0.6]), (0.1, 0.2, 0.5, 0.6))

    def test_bad_boxes_say_what_to_send(self):
        for bad in ([0.1, 0.2, 0.5], [0.5, 0.2, 0.1, 0.6], [0.1, 0.6, 0.5, 0.2], [-0.1, 0.0, 0.5, 0.5], [0.0, 0.0, 1.5, 0.5], "box", None):
            with self.assertRaises(ValueError) as caught:
                pc.parse_box(bad)
            self.assertIn("fractions of the picture", str(caught.exception))
            self.assertIn("Send boxes like", str(caught.exception))


class PixelTests(unittest.TestCase):
    def test_crop_takes_the_boxed_part(self):
        pic = frame()
        pic[100:200, 320:640] = 255
        out = pc.crop(pic, (0.25, 100 / 720, 0.5, 200 / 720))
        self.assertEqual(out.shape, (100, 320, 3))
        self.assertTrue((out == 255).all())

    def test_crop_never_returns_an_empty_picture(self):
        out = pc.crop(frame(100, 100), (0.5, 0.5, 0.5001, 0.5001))
        self.assertGreaterEqual(out.shape[0], 1)
        self.assertGreaterEqual(out.shape[1], 1)

    def test_mask_greys_the_boxes_and_leaves_the_input_alone(self):
        pic = frame(value=10)
        out = pc.mask(pic, [(0.0, 0.0, 0.5, 0.5)])
        self.assertTrue((out[:360, :640] == pc.GREY).all())
        self.assertTrue((out[360:, 640:] == 10).all())
        self.assertTrue((pic == 10).all())

    def test_a_16_by_9_picture_fills_the_whole_input_in_rgb_order(self):
        blue = np.zeros((720, 1280, 3), dtype=np.uint8)
        blue[:, :, 0] = 255                                   # BGR: pure blue
        blob, content = pc.letterbox(blue)
        self.assertEqual(blob.shape, (1, 3, 252, 448))
        self.assertEqual(blob.dtype, np.float32)
        self.assertEqual(content, (448, 252))
        self.assertGreater(blob[0, 2].mean(), blob[0, 0].mean())   # blue is the third channel after the swap

    def test_a_tall_picture_keeps_its_shape_and_is_padded_with_grey(self):
        blob, content = pc.letterbox(frame(100, 400))
        self.assertEqual(blob.shape, (1, 3, 252, 448))
        self.assertEqual(content[1], 252)
        self.assertLess(content[0], 448)
        grey = (pc.GREY / 255.0 - pc.MEAN[0]) / pc.STD[0]    # the red channel after RGB scaling
        self.assertAlmostEqual(float(blob[0, 0, 0, 447]), float(grey), places=4)

    def test_preprocess_crops_first_then_masks_the_crop(self):
        pic = frame(value=0)
        pic[:, 640:] = 255
        blob, _ = pc.preprocess(pic, box=(0.5, 0.0, 1.0, 1.0), masks=[(0.0, 0.0, 0.5, 1.0)])
        left, right = blob[0, 0, :, :110], blob[0, 0, :, 114:222]    # content is placed top left: 224 pixels wide here
        self.assertLess(float(left.mean()), float(right.mean()))         # the masked half is grey, the rest is white


class FingerprintTests(unittest.TestCase):
    def test_keep_marks_only_patches_inside_the_content(self):
        keep = pc.patch_keep((448, 252))
        self.assertEqual(keep.shape, (18 * 32,))
        self.assertTrue(keep.all())
        narrow = pc.patch_keep((224, 252))
        self.assertEqual(int(narrow.sum()), 18 * 16)
        grid = narrow.reshape(18, 32)
        self.assertTrue(grid[:, :16].all())
        self.assertFalse(grid[:, 16:].any())

    def test_fingerprint_joins_class_token_and_mean_patch_at_unit_length(self):
        tokens = np.array([[[3.0, 0.0], [0.0, 2.0], [0.0, 6.0]]])
        np.testing.assert_allclose(pc.fingerprint(tokens), np.array([3.0, 0.0, 0.0, 4.0]) / 5.0, rtol=1e-6)

    def test_fingerprint_averages_only_the_kept_patches(self):
        tokens = np.array([[[3.0, 0.0], [0.0, 2.0], [0.0, 6.0], [100.0, 100.0]]])
        keep = np.array([True, True, False])
        np.testing.assert_allclose(pc.fingerprint(tokens, keep), np.array([3.0, 0.0, 0.0, 4.0]) / 5.0, rtol=1e-6)

    def test_encode_round_trips_exactly(self):
        vector = pc.fingerprint(np.random.default_rng(1).normal(size=(1, 577, 768)))
        text = pc.encode(vector)
        self.assertIsInstance(text, str)
        np.testing.assert_array_equal(pc.decode(text), vector.astype(np.float32))
        self.assertEqual(len(pc.decode(text)), 1536)

    def test_decode_refuses_a_broken_vector(self):
        with self.assertRaises(ValueError) as caught:
            pc.decode("AAAA")
        self.assertIn("multiple of 4", str(caught.exception))


if __name__ == "__main__":
    unittest.main()
