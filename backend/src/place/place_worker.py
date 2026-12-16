"""The Stack's place fingerprint worker (PLACE-01): one long-lived process, pictures in over stdin, fingerprints out.

Framing, both ways in memory, nothing on disk (the same as the Look worker):
  request: 4 bytes header length, 4 bytes JPEG length, the JSON header, the JPEG bytes
           header: {"model": path, "box": [l, t, r, b] or null, "masks": [[l, t, r, b], ...]}
  reply:   4 bytes length, the JSON reply
The worker logs nothing about what it sees. It exits when stdin closes (the Stack stops it when idle).
"""
from __future__ import annotations

import json
import os
import struct
import sys
import time

import cv2
import numpy as np
import onnxruntime as ort

# The Stack starts the worker with -I (isolated), which leaves its own folder off the path.
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import place_core as core  # noqa: E402

_session = None
_session_path = None


def read_exact(stream, size):
    chunks = []
    remaining = size
    while remaining:
        part = stream.read(remaining)
        if not part:
            return None
        chunks.append(part)
        remaining -= len(part)
    return b"".join(chunks)


def session_for(path):
    global _session, _session_path
    if _session_path != path:
        _session = None
        options = ort.SessionOptions()
        options.intra_op_num_threads = 1
        options.inter_op_num_threads = 1
        options.log_severity_level = 3
        session = ort.InferenceSession(path, options, providers=["CPUExecutionProvider"])
        _session = (session, session.get_inputs()[0].name)
        _session_path = path
    return _session


def place(header, jpeg):
    started = time.perf_counter()
    frame = cv2.imdecode(np.frombuffer(jpeg, dtype=np.uint8), cv2.IMREAD_COLOR)
    if frame is None:
        return {"ok": False, "code": "not_jpeg"}
    try:
        box = core.parse_box(header["box"]) if header.get("box") is not None else None
        masks = [core.parse_box(item) for item in header.get("masks") or []]
    except ValueError:
        return {"ok": False, "code": "bad_box"}
    blob, content = core.preprocess(frame, box, masks)
    session, input_name = session_for(header["model"])
    tokens = session.run(None, {input_name: blob})[0]
    if tokens.ndim != 3 or tokens.shape[1] != 1 + len(core.patch_keep(content)):
        raise ValueError(f"Unsupported fingerprint output layout {tokens.shape}")
    vector = core.fingerprint(tokens, core.patch_keep(content))
    return {"ok": True, "vector_b64": core.encode(vector), "dims": int(vector.shape[0]), "ms": (time.perf_counter() - started) * 1000}


def main():
    stream = sys.stdin.buffer
    while True:
        sizes = read_exact(stream, 8)
        if sizes is None:
            return
        header_length, jpeg_length = struct.unpack(">II", sizes)
        header = read_exact(stream, header_length)
        jpeg = read_exact(stream, jpeg_length)
        if header is None or jpeg is None:
            return
        try:
            reply = place(json.loads(header), jpeg)
        except Exception:
            reply = {"ok": False, "code": "failed"}
        payload = json.dumps(reply, separators=(",", ":"), allow_nan=False).encode()
        sys.stdout.buffer.write(struct.pack(">I", len(payload)) + payload)
        sys.stdout.buffer.flush()


if __name__ == "__main__":
    main()
