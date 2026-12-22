"""FIND-01: open-vocabulary OWLv2 worker on ONNX Runtime. JPEG and results are framed over stdin/stdout in memory; nothing is written or logged about a picture.

Framing, both ways: request = 4 bytes header length, 4 bytes JPEG length, JSON header, JPEG bytes; reply = 4 bytes length, JSON.
The header names the model file and its tokenizer.json; queries are tokenized here with CLIP's byte-level BPE (queries are letters,
spaces and hyphens only, which the route enforces), so no torch or tokenizers package is needed.
"""
from __future__ import annotations

import json
import re
import struct
import sys
import time

import cv2
import numpy as np
import onnxruntime as ort

SIZE = 960
MEAN = np.array([0.48145466, 0.4578275, 0.40821073], dtype=np.float32)
STD = np.array([0.26862954, 0.26130258, 0.27577711], dtype=np.float32)
MAX_TOKENS = 16

_session = None
_session_path = None
_bpe = None
_bpe_path = None


def read_exact(stream, size):
    parts = []
    while size:
        part = stream.read(size)
        if not part:
            return None
        parts.append(part)
        size -= len(part)
    return b"".join(parts)


class ClipBpe:
    """CLIP's tokenizer for ASCII letter words: lowercase, split on words, BPE with a '</w>' end marker."""

    def __init__(self, path):
        with open(path, encoding="utf-8") as handle:
            model = json.load(handle)["model"]
        self.vocab = model["vocab"]
        merges = [tuple(m.split(" ")) if isinstance(m, str) else tuple(m) for m in model["merges"]]
        self.ranks = {pair: index for index, pair in enumerate(merges)}
        self.start = self.vocab["<|startoftext|>"]
        self.end = self.vocab["<|endoftext|>"]
        self.cache = {}

    def word(self, text):
        if text in self.cache:
            return self.cache[text]
        parts = list(text[:-1]) + [text[-1] + "</w>"]
        while len(parts) > 1:
            pairs = [(self.ranks.get((parts[i], parts[i + 1]), 1 << 30), i) for i in range(len(parts) - 1)]
            rank, index = min(pairs)
            if rank == 1 << 30:
                break
            parts = parts[:index] + [parts[index] + parts[index + 1]] + parts[index + 2:]
        ids = [self.vocab[p] for p in parts if p in self.vocab]
        self.cache[text] = ids
        return ids

    def encode(self, text):
        ids = [self.start]
        for token in re.findall(r"[a-z]+|-", re.sub(r"\s+", " ", text.lower())):
            ids.extend(self.word(token))
        return (ids[: MAX_TOKENS - 1]) + [self.end]


def session_for(path):
    global _session, _session_path
    if _session_path != path:
        options = ort.SessionOptions()
        options.intra_op_num_threads = 8
        # CoreML cannot run this graph (measured 2026-12-22); CUDA when present, else CPU.
        providers = [p for p in ("CUDAExecutionProvider", "CPUExecutionProvider") if p in ort.get_available_providers()]
        _session = ort.InferenceSession(path, options, providers=providers)
        _session_path = path
    return _session


def bpe_for(path):
    global _bpe, _bpe_path
    if _bpe_path != path:
        _bpe = ClipBpe(path)
        _bpe_path = path
    return _bpe


def pixels(frame):
    """OWLv2's preprocessing: pad to a square at the bottom right with gray, resize to 960, normalize."""
    height, width = frame.shape[:2]
    side = max(height, width)
    square = np.full((side, side, 3), 128, dtype=np.uint8)
    square[:height, :width] = cv2.cvtColor(frame, cv2.COLOR_BGR2RGB)
    resized = cv2.resize(square, (SIZE, SIZE), interpolation=cv2.INTER_LINEAR).astype(np.float32) / 255.0
    return ((resized - MEAN) / STD).transpose(2, 0, 1)[None].astype(np.float32), side


def run(header, raw):
    started = time.perf_counter()
    frame = cv2.imdecode(np.frombuffer(raw, dtype=np.uint8), cv2.IMREAD_COLOR)
    if frame is None:
        return {"ok": False, "code": "not_jpeg"}
    queries = header["queries"]
    bpe = bpe_for(header["tokenizer"])
    ids = np.zeros((len(queries), MAX_TOKENS), dtype=np.int64)
    mask = np.zeros_like(ids)
    for row, query in enumerate(queries):
        encoded = bpe.encode(query)
        ids[row, : len(encoded)] = encoded
        mask[row, : len(encoded)] = 1
    values, side = pixels(frame)
    logits, boxes = session_for(header["model"]).run(["logits", "pred_boxes"], {"input_ids": ids, "pixel_values": values, "attention_mask": mask})
    scores = 1.0 / (1.0 + np.exp(-logits[0]))
    floor = float(header.get("min_score", 0.15))
    height, width = frame.shape[:2]
    objects = []
    for patch, query_index in zip(*np.nonzero(scores >= floor)):
        cx, cy, w, h = (float(v) * side for v in boxes[0, patch])
        box = [max(0.0, cx - w / 2), max(0.0, cy - h / 2), min(float(width), cx + w / 2), min(float(height), cy + h / 2)]
        if box[2] <= box[0] or box[3] <= box[1]:
            continue
        objects.append({"query": queries[int(query_index)], "score": float(scores[patch, query_index]), "box": box})
    objects.sort(key=lambda o: o["score"], reverse=True)
    return {"ok": True, "objects": objects[:200], "width": int(width), "height": int(height), "ms": (time.perf_counter() - started) * 1000}


def main():
    stream = sys.stdin.buffer
    while True:
        sizes = read_exact(stream, 8)
        if sizes is None:
            break
        header_length, image_length = struct.unpack(">II", sizes)
        head, image = read_exact(stream, header_length), read_exact(stream, image_length)
        if head is None or image is None:
            break
        try:
            reply = run(json.loads(head), image)
        except Exception:
            reply = {"ok": False, "code": "failed"}
        encoded = json.dumps(reply, separators=(",", ":"), allow_nan=False).encode()
        sys.stdout.buffer.write(struct.pack(">I", len(encoded)) + encoded)
        sys.stdout.buffer.flush()


if __name__ == "__main__":
    main()
