# /// script
# requires-python = ">=3.11,<3.14"
# dependencies = ["numpy", "pillow", "onnxruntime", "torch", "transformers>=4.49", "scipy"]
# ///
"""PERCEPT-04 runners for MoveNet Lightning and ViTPose+ base. One JSON line per picture: {width, height, keypoints}.

Weights: $MAIPAI_POSE_WEIGHTS (default ~/scratch/maipai-weights) with movenet/ and vitpose-plus-base/.
"""
import json
import os
import sys

import numpy
from PIL import Image

NAMES = ("nose left_eye right_eye left_ear right_ear left_shoulder right_shoulder left_elbow right_elbow left_wrist right_wrist "
         "left_hip right_hip left_knee right_knee left_ankle right_ankle").split()
WEIGHTS = os.environ.get("MAIPAI_POSE_WEIGHTS", os.path.expanduser("~/scratch/maipai-weights"))


def movenet():
    import onnxruntime

    session = onnxruntime.InferenceSession(os.path.join(WEIGHTS, "movenet/onnx/model.onnx"), providers=["CPUExecutionProvider"])
    spec = session.get_inputs()[0]
    kind = numpy.int32 if "int32" in spec.type else numpy.float32

    def find(image):
        side = max(image.size)
        square = Image.new("RGB", (side, side))
        left, top = (side - image.width) // 2, (side - image.height) // 2
        square.paste(image, (left, top))
        data = numpy.asarray(square.resize((192, 192)))[None].astype(kind)
        rows = session.run(None, {spec.name: data})[0].reshape(17, 3)
        return [((x * side - left) / image.width, (y * side - top) / image.height, score) for y, x, score in rows]

    return find


def vitpose():
    import torch
    from transformers import AutoProcessor, VitPoseForPoseEstimation

    folder = os.path.join(WEIGHTS, "vitpose-plus-base")
    processor = AutoProcessor.from_pretrained(folder)
    model = VitPoseForPoseEstimation.from_pretrained(folder).eval()

    def find(image):
        boxes = [[[0, 0, image.width, image.height]]]
        inputs = processor(image, boxes=boxes, return_tensors="pt")
        with torch.no_grad():
            outputs = model(**inputs, dataset_index=torch.tensor([0]))
        person = processor.post_process_pose_estimation(outputs, boxes=boxes)[0][0]
        return [(float(x) / image.width, float(y) / image.height, float(score)) for (x, y), score in zip(person["keypoints"], person["scores"])]

    return find


def main():
    find = {"movenet": movenet, "vitpose": vitpose}[sys.argv[1]]()
    for path in sys.argv[2:]:
        image = Image.open(path).convert("RGB")
        keypoints = {name: {"x": float(x), "y": float(y), "confidence": float(s)} for name, (x, y, s) in zip(NAMES, find(image))}
        print(json.dumps({"width": image.width, "height": image.height, "keypoints": keypoints}), flush=True)


if __name__ == "__main__":
    main()
