"""Place fingerprints for recorded robot sweeps (bench for the planned `tool-place` component).

Proof of concept: it answers "which ONNX model tells one room from another" before a component is built.
It reads the JPEG views of each sweep under RECORDINGS and writes one vector file per sweep and model,
`fp-<model>.npy` (one row per view, in manifest order). Pictures are read, never copied or logged.
Runs in the image tools' own runtime (onnxruntime, numpy, opencv); it adds no dependency.

Usage: python place_fingerprint.py --model PATH.onnx --name dinov2-small --recordings DIR
"""
from __future__ import annotations

import argparse
import json
from pathlib import Path

import numpy as np

WIDTH, HEIGHT = 448, 252            # 16:9 like the robot's camera; both are multiples of the 14 pixel patch
MEAN = np.array([0.485, 0.456, 0.406], dtype=np.float32)
STD = np.array([0.229, 0.224, 0.225], dtype=np.float32)


def preprocess(bgr: np.ndarray) -> np.ndarray:
    """One BGR picture to the model's input: RGB, 448 x 252, ImageNet scaling, shape (1, 3, 252, 448)."""
    import cv2
    rgb = cv2.cvtColor(cv2.resize(bgr, (WIDTH, HEIGHT), interpolation=cv2.INTER_AREA), cv2.COLOR_BGR2RGB)
    scaled = (rgb.astype(np.float32) / 255.0 - MEAN) / STD
    return scaled.transpose(2, 0, 1)[None]


def fingerprint(tokens: np.ndarray) -> np.ndarray:
    """The model's tokens (1, 1 + patches, dims) to one unit vector: the class token joined with the mean patch token."""
    class_token, patches = tokens[0, 0], tokens[0, 1:].mean(axis=0)
    vector = np.concatenate([class_token, patches]).astype(np.float32)
    length = float(np.linalg.norm(vector))
    return vector / length if length else vector


def sweep_fingerprints(folder: Path, run) -> np.ndarray:
    """One row per view of a sweep, in manifest order. `run` maps a model input to tokens."""
    import cv2
    manifest = json.loads((folder / "manifest.json").read_text())
    rows = []
    for view in manifest["views"]:
        picture = cv2.imread(str(folder / view["file"]))
        if picture is None:
            raise SystemExit(f"{folder.name}/{view['file']} is not a readable JPEG. Record that sweep again.")
        rows.append(fingerprint(run(preprocess(picture))))
    return np.stack(rows)


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--model", required=True)
    parser.add_argument("--name", required=True)
    parser.add_argument("--recordings", required=True)
    args = parser.parse_args()
    import onnxruntime
    session = onnxruntime.InferenceSession(args.model, providers=["CPUExecutionProvider"])
    feed = session.get_inputs()[0].name
    run = lambda pixels: session.run(None, {feed: pixels})[0]
    sweeps = sorted(p.parent for p in Path(args.recordings).glob("*/manifest.json"))
    if not sweeps:
        raise SystemExit(f"No sweeps under {args.recordings}. Record one first, then run this again.")
    for folder in sweeps:
        vectors = sweep_fingerprints(folder, run)
        np.save(folder / f"fp-{args.name}.npy", vectors)
        print(f"{folder.name}: {vectors.shape[0]} views, {vectors.shape[1]} numbers each")


if __name__ == "__main__":
    main()
