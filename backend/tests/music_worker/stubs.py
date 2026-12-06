"""Stubs that let the REAL music_worker.py run without ACE-Step, MLX or a speech model (used by the Python test and by the Bun route test).

Faked, and only these: acestep.inference (generate_music writes a stub file), mlx.core, mlx_whisper.transcribe (returns the text the
caller sets, or raises), and music_worker's checkpoint loader, audio reader and AAC encoder. Everything else is music_worker's own code.
"""
import importlib.util
import os
import sys
import types

SRC = os.path.join(os.path.dirname(__file__), "..", "..", "src", "music")
sys.path.insert(0, SRC)


class _Audio:
    shape = (48000, 2)


def load_worker(whisper_text, quiet=True):
    """Fresh music_worker with the model, MLX and whisper stubs in place; returns (module, whisper_calls)."""
    calls = []
    acestep = types.ModuleType("acestep")
    inference = types.ModuleType("acestep.inference")

    class _Params:
        def __init__(self, **kwargs):
            self.__dict__.update(kwargs)
            self.vocal_language = kwargs.get("vocal_language", "en")

    class _Config(_Params):
        pass

    def generate_music(dit, llm, params, config, save_dir=None, progress=None):
        path = os.path.join(save_dir, "stub.wav")
        open(path, "wb").write(b"RIFFstub")
        return types.SimpleNamespace(success=True, audios=[{"path": path, "params": {"seed": 7}}], extra_outputs={})

    inference.GenerationParams, inference.GenerationConfig, inference.generate_music = _Params, _Config, generate_music
    acestep.inference = inference
    mlx = types.ModuleType("mlx")
    core = types.ModuleType("mlx.core")
    core.reset_peak_memory = lambda: None
    core.get_peak_memory = lambda: 123
    core.clear_cache = lambda: None
    mlx.core = core
    whisper = types.ModuleType("mlx_whisper")

    def transcribe(path, **kwargs):
        calls.append(path)
        if isinstance(whisper_text, BaseException):
            raise whisper_text
        return {"text": whisper_text}

    whisper.transcribe = transcribe
    sys.modules.update({"acestep": acestep, "acestep.inference": inference, "mlx": mlx, "mlx.core": core, "mlx_whisper": whisper})
    spec = importlib.util.spec_from_file_location("music_worker_under_test", os.path.join(SRC, "music_worker.py"))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    module._ensure_models = lambda *a, **k: None
    module._handlers.update({"dit": object(), "llm": object()})
    module._read = lambda path: _Audio()
    module._encode = lambda wav, out, ffmpeg, title=None: open(out, "wb").write(b"m4a") and None
    if quiet:
        module.emit = lambda obj: None
    return module, calls
