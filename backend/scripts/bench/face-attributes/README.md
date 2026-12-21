# Face attribute bench

Run from the Stack root with a Python 3.12 environment that has `requirements.txt`, kept outside the checkout:

```
uv venv -p 3.12 ~/scratch/maipai-weights/face-attributes/venv
VIRTUAL_ENV=~/scratch/maipai-weights/face-attributes/venv uv pip install -r backend/scripts/bench/face-attributes/requirements.txt
~/scratch/maipai-weights/face-attributes/venv/bin/python backend/scripts/bench/face-attributes/run.py
```

The first run downloads about 2 GB of pinned public files (no account or token) to `~/scratch/maipai-weights/face-attributes/`; `assets.py` holds the URLs, revisions and model hashes. MiVOLO v2 loads with `trust_remote_code` from the pinned local copy, with `local_files_only`; read the code again before moving a pin. The run stops if less than 15% of memory is free.

Face width means the width of the YuNet face box. Crops are shrunk to that width, never enlarged, then resized to each model's input. MiVOLO gets the face box only (no body), FairFace the dataset's padded chip, EmotiEffLib the face box. Age is scored on a seeded random 8000 UTKFace faces; gender and race on the whole FairFace validation set; expression on the FER2013 test set.

The bench must score resized crops at 32, 48, 64, 96, and 160 pixels. Acceptance criteria from H5 section 2: age flags true minors estimated 25+ at most 3% and adults over 30 estimated under 25 at most 10%; gender accuracy at least 93%; race accuracy at least 70% overall and each group is printed, plus the highest coverage threshold achieving 85% precision; expression smiling-vs-not F1 at least 0.85 on FER2013 test (48-pixel input). Speed target is 150 ms per face.

`--verify` reads `data-scratch/face-attributes/RESULTS.json` and exits zero only if all four attributes pass at the same width. Normal mode writes the human-readable table and verdict lines to `data-scratch/face-attributes/RESULTS.md` and the machine-readable metrics alongside it. No weights, datasets or results are checked in.
