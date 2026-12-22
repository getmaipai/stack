---
type: reference
audience: developer
---

# Make a converted voice

The Stack turns a person's recordings into a trained speech converter in two calls: `POST /v1/voice/prepare` cleans and splits the recordings, and `POST /v1/voice/train` trains a model and index from the result. Both need the speech conversion engine installed. Home attaches the finished files to a voice; the Stack never learns whose voice it is.

## Prepare recordings

`POST /v1/voice/prepare` takes a multipart form with one or more `file` fields (any audio, up to 40 files of 60 MB) and `isolate=true` to keep only the voice and drop music and noise. It returns when the work is done:

| Field | Meaning |
|---|---|
| `dataset` | The id to train from (`ds-` and 16 hex characters). |
| `pieces` | How many pieces of speech were kept. |
| `clean_seconds`, `needed_seconds`, `more_seconds`, `enough` | The clean speech found, the amount a converter needs, and how much more to send. |
| `reference_seconds`, `reference_text` | A 3 to 30 second reference built from the longest pieces, and its exact words. |
| `isolated`, `skipped` | Whether voice isolation ran, and how many files could not be read. |

Steps: every file becomes a 44.1 kHz stereo WAV; the optional isolation keeps the voice; the speech is cut at pauses; each piece's words come from the speech-to-text role (a piece with no words is dropped); the kept pieces are saved at 40 kHz for training; the reference is built at 24 kHz with the longest pieces first. `GET /v1/voice/prepare/{id}` reads a dataset again, `GET /v1/voice/prepare/{id}/reference` returns the reference WAV, and `DELETE /v1/voice/prepare/{id}` removes it. The reference and its words suit any engine that copies a voice from a clip.

## Train a converter

`POST /v1/voice/train` with `{"dataset": "ds-..."}` answers 202 with a job. One training runs at a time; a second answers 503 with code `busy`.

- `GET /v1/voice/train/{job}` returns `state`, `progress` (0 to 100), `stage_label` (cutting the speech, measuring the voice, learning the voice, building the index), `error`, and on success `result` with the rounds trained and the saved checkpoints.
- `DELETE /v1/voice/train/{job}` stops a running job, or deletes a finished converter.
- `GET /v1/voice/train/{job}/model` and `/index` download the files. `?epoch=N` on `model` picks an earlier checkpoint.
- `GET /v1/voice/train` lists the converters kept on this Stack.

Finished converters live in the Stack's models directory under `voice-converters/{job}/`: `model.pth`, `model.index`, every checkpoint, and `meta.json`. Home uploads them to the household's voice with its existing conversion attach call.

## Settings

Every limit is a setting; none is in code.

| Key | Default | Meaning |
|---|---|---|
| `stack.voice.training.epochs` | 100 | Rounds of learning. |
| `stack.voice.training.save_every` | 20 | Rounds between saved checkpoints. |
| `stack.voice.training.batch_size` | 4 | Pieces learned at once. |
| `stack.voice.training.min_clean_minutes` | 10 | Clean speech Home asks for. |
| `stack.voice.training.max_hours` | 6 | A longer training is stopped. |
| `stack.voice.prep.*` | see Settings | Silence level, pause length, piece lengths and reference lengths. |

## Install and fresh installs

The work runs in the `voice-conversion` engine (version 1.1.0). A new install fetches the pinned Applio source, the pinned weights (the pitch model, the voice embedder, the two base training models, and the voice-isolation model), and builds a hashed Python environment on demand. Nothing is read from a developer's folder. The engine's worker is `voice_training_worker.py`; it holds every model-specific step.
