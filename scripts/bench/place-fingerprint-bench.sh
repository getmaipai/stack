#!/usr/bin/env bash
# Fingerprint every recorded sweep with each candidate place model (bench for the planned `tool-place` component).
# Usage: bash scripts/bench/place-fingerprint-bench.sh RECORDINGS_DIR
# The runtime is the image tools' pinned requirements; models are exact revisions with a checked sha256.
set -euo pipefail
REC="${1:?Give the recordings folder (one folder per sweep, each with manifest.json)}"
HERE="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "$HERE/../.." && pwd)"
WORK="${PLACE_BENCH_DIR:-$ROOT/data-scratch/place-bench}"
mkdir -p "$WORK/models"
if [ ! -x "$WORK/venv/bin/python" ]; then
  uv venv -q --python 3.12 "$WORK/venv"
  uv pip install -q --python "$WORK/venv/bin/python" --require-hashes -r "$ROOT/backend/src/imagetools/image-tools.darwin-arm64.requirements.txt"
fi
(cd "$HERE" && "$WORK/venv/bin/python" -m unittest -q test_place_fingerprint 2>&1 | tail -1)
# name | Hugging Face repo | revision | file | sha256 (measured 2026-12-15; a different file is refused)
MODELS="
dinov2-small|onnx-community/dinov2-small|8b1f705a3a7f6f062f6bdd21986c1583d3ef105d|onnx/model.onnx|f22797eabf810a75e41de68d378541ebea372122b25c4ce3ef25ff618250c20a
dinov2-base|onnx-community/dinov2-base|31ef06cac16d5d301c5930d147002a058c85a5e4|onnx/model.onnx|320d1012a6fc65b101fc85ca30ee7a47b2e4f6a2e8bd78fb9d7036def0e30cb0
"
echo "$MODELS" | while IFS='|' read -r name repo rev file sha; do
  [ -n "$name" ] || continue
  out="$WORK/models/$name.onnx"
  [ -s "$out" ] || curl -fsSL -o "$out" "https://huggingface.co/$repo/resolve/$rev/$file"
  got="$(shasum -a 256 "$out" | cut -d' ' -f1)"
  if [ -n "$sha" ] && [ "$sha" != "$got" ]; then echo "$name: the file's sha256 is $got, not the pinned $sha. Delete $out and run this again." >&2; exit 1; fi
  echo "$name sha256 $got"
  "$WORK/venv/bin/python" "$HERE/place_fingerprint.py" --model "$out" --name "$name" --recordings "$REC"
done
