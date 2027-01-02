"""Splits 16 kHz mono speech into two voices with MossFormer2_SS_16K. Audio is framed over stdin/stdout in memory; nothing is written or logged.

Framing, both ways: 4 bytes JSON length, 4 bytes audio length, JSON, audio (little-endian float32).
A request's JSON names the verified checkpoint file; a reply's audio is the two streams one after the other.
"""
from __future__ import annotations

import importlib.util
import json
import os
import struct
import sys
import time
import types

RATE = 16000
# The model's shortest pass, as upstream pads it: 2 seconds.
MIN_SAMPLES = 2 * RATE

_model = None
_model_path = None
_device = None


def read_exact(stream, size):
    parts = []
    while size:
        part = stream.read(size)
        if not part:
            return None
        parts.append(part)
        size -= len(part)
    return b"".join(parts)


def network():
    """The MossFormer2 network alone: a bare package keeps clearvoice's own __init__ (audio and video tools) from loading."""
    found = importlib.util.find_spec("clearvoice")
    package = types.ModuleType("clearvoice")
    package.__path__ = list(found.submodule_search_locations)
    sys.modules["clearvoice"] = package
    from clearvoice.models.mossformer2_ss.mossformer2 import MossFormer2_SS_16K

    # config/inference/MossFormer2_SS_16K.yaml in the same wheel.
    args = types.SimpleNamespace(encoder_embedding_dim=512, mossformer_sequence_dim=512, num_mossformer_layer=24, encoder_kernel_size=16, num_spks=2)
    return MossFormer2_SS_16K(args).model


def model_for(path):
    global _model, _model_path, _device
    if _model_path != path:
        import torch

        _device = os.environ.get("VOICE_SEPARATE_DEVICE") or ("mps" if torch.backends.mps.is_available() else "cpu")
        saved = torch.load(path, map_location="cpu", weights_only=True)
        state = saved.get("model", saved)
        net = network()
        net.load_state_dict({key.removeprefix("module."): value for key, value in state.items()})
        _model = net.to(_device).eval()
        _model_path = path
    return _model


def run(header, raw):
    started = time.perf_counter()
    model = model_for(header["model"])
    import numpy as np
    import torch

    audio = np.frombuffer(raw, dtype="<f4").astype(np.float32)
    length = len(audio)
    level = float(np.sqrt(np.mean(audio**2)))
    padded = np.pad(audio, (0, max(0, MIN_SAMPLES - length)))
    # One pass over the whole clip (15 s at most): upstream's 2 s windows can swap the two speakers between windows.
    with torch.inference_mode():
        outputs = model(torch.from_numpy(padded[None]).to(_device))
        streams = [output[0].float().cpu().numpy() for output in outputs]
    del outputs
    # A warm worker should hold the weights, not the last clip's working memory.
    if _device == "mps":
        torch.mps.empty_cache()
    parts = []
    for stream in streams:
        scale = float(np.sqrt(np.mean(stream**2)))
        stream = stream[:length] * (level / scale if scale > 0 else 0.0)
        peak = float(np.max(np.abs(stream))) if length else 0.0
        if peak > 0.99:
            stream = stream * (0.99 / peak)
        parts.append(np.nan_to_num(stream).astype("<f4").tobytes())
    return {"ok": True, "device": _device, "ms": round((time.perf_counter() - started) * 1000)}, b"".join(parts)


def main():
    stream = sys.stdin.buffer
    # Replies own stdout; anything a library prints goes to stderr.
    replies = os.fdopen(os.dup(1), "wb")
    os.dup2(2, 1)
    while True:
        sizes = read_exact(stream, 8)
        if sizes is None:
            break
        header_length, audio_length = struct.unpack(">II", sizes)
        head, raw = read_exact(stream, header_length), read_exact(stream, audio_length)
        if head is None or raw is None:
            break
        try:
            reply, audio = run(json.loads(head), raw)
        except Exception:
            reply, audio = {"ok": False, "code": "failed"}, b""
        encoded = json.dumps(reply, separators=(",", ":")).encode()
        replies.write(struct.pack(">II", len(encoded), len(audio)) + encoded + audio)
        replies.flush()


if __name__ == "__main__":
    main()
