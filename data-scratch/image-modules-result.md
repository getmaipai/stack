# Image worker module deployment result

- Code commit: `e66fd86fd8892b20409c35c2b2eb8962945f0981` (`Deploy image worker sibling modules`)
- Image deployment now copies every `*.py` sibling of `mflux_worker.py` into the versioned engine directory. The regression test confirms `mask_blend.py` is deployed and checks all local Python imports in `mflux_worker.py` against the deployed set.
- Startup exit before `{"ready": true}` now immediately returns `worker_stopped` with the requested plain message and logs `image.worker_start_failed` with up to six sanitized stderr lines.

## Other worker launchers checked

- `music_worker.py` and `yue2_worker.py`: both import `finish_audio`; their launchers write `finish_audio.py` beside the worker.
- `ltx25_worker.py`, `video_worker.py`, `image_tools_worker.py`, `beats_worker.py`, `mask_worker.py`, `composite_swap_worker.py`, and `sfx_worker.py`: no local sibling Python-module imports found.
- The other launchers in `recordedSpeech`, `voiceConvert`, `align`, `stems`, `look`, `score`, speech, and audio-enhance were checked for copy-only deployment patterns; no missing sibling Python module was found.

## Verification

- `bun test tests/imageGen.test.ts tests/imageMaskBlend.test.ts`: 57 passed.
- `bash scripts/wt.sh check`: completed typecheck, generated-doc drift checks, standards checks, and the selected test tiers successfully.
