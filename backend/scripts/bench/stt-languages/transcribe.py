#!/usr/bin/env python3
"""Transcribe the PERCEPT-02 speech bench clips with one engine.

Loads the model once, runs it over every wav in the audio directory and prints a
single JSON object to stdout: { "<file>.wav": { "text", "language", "seconds" } }.
Progress and warnings go to stderr so stdout stays clean JSON.

Usage: python transcribe.py <parakeet|whisper> [audio_dir] [hf_home]
Default audio_dir is ~/scratch/maipai-weights/percept-stt/audio
Default hf_home is the per-engine cache used by the bench (see below).
"""

import json
import os
import sys
import time
from pathlib import Path


def main() -> int:
    if len(sys.argv) < 2 or sys.argv[1] not in ("parakeet", "whisper"):
        print("usage: transcribe.py <parakeet|whisper> [audio_dir] [hf_home]", file=sys.stderr)
        return 2
    engine = sys.argv[1]
    root = Path(sys.argv[2]) if len(sys.argv) > 2 else Path.home() / "scratch/maipai-weights/percept-stt/audio"
    default_hf = str(Path.home() / ".cache/huggingface") if engine == "whisper" else str(root.parent / "hf")
    hf_home = sys.argv[3] if len(sys.argv) > 3 else default_hf
    os.environ.setdefault("HF_HOME", hf_home)

    clips = sorted(root.glob("*.wav"))
    if not clips:
        print(f"no wav files under {root}", file=sys.stderr)
        return 1
    print(f"{engine}: loading model from {hf_home}", file=sys.stderr)

    results: dict[str, dict[str, object]] = {}
    if engine == "parakeet":
        from parakeet_mlx import from_pretrained

        model = from_pretrained("mlx-community/parakeet-tdt-0.6b-v3")
        for clip in clips:
            started = time.time()
            output = model.transcribe(str(clip))
            results[clip.name] = {
                "text": output.text.strip(),
                "language": None,
                "seconds": round(time.time() - started, 3),
            }
            print(f"{clip.name} done in {results[clip.name]['seconds']}s", file=sys.stderr)
    else:
        import mlx_whisper

        for clip in clips:
            started = time.time()
            output = mlx_whisper.transcribe(
                str(clip), path_or_hf_repo="mlx-community/whisper-large-v3-turbo"
            )
            results[clip.name] = {
                "text": str(output["text"]).strip(),
                "language": output.get("language"),
                "seconds": round(time.time() - started, 3),
            }
            print(f"{clip.name} done in {results[clip.name]['seconds']}s", file=sys.stderr)

    json.dump(results, sys.stdout, ensure_ascii=False)
    print("", file=sys.stderr)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())