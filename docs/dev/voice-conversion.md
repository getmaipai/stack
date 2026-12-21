---
type: how-to
audience: developer
---

# Convert speech into a trained voice

The speech endpoint can convert finished TTS audio into a trained RVC voice after any installed TTS engine speaks. The optional Voice conversion component installs Applio RVC source, its pinned predictor and content embedder files, and a Python environment on macOS arm64.

## Install the component

Install **Voice conversion** from the Stack components list. It is optional and is not selected by itself. The component installs the verified Applio source and three verified Hugging Face files, then builds the pinned Python environment. Plan for about 1 GB for the environment and 0.6 GB for the other files, and about 2 GB of memory while conversion is loaded.

## Convert a line

Send `POST /v1/audio/speech` as multipart form data with the usual `text` field and `conversion_url`, the household-hosted `.pth` voice model. The optional `conversion_index_url` names its index file. Both addresses follow the same household-address rules as `voice_url`, and each file is capped at 500 MB.

`conversion_index_rate` ranges from 0 to 1 and defaults to 0.5. `conversion_protect` ranges from 0 to 0.5 and defaults to 0.33. `conversion_pitch` is an integer from -24 to 24 and defaults to 0. When conversion succeeds the endpoint returns the converted WAV with `x-maipai-conversion: applied`. If conversion is unavailable or fails, it returns the spoken WAV with `unavailable` or `failed`. A request without `conversion_url` keeps the streaming path.

Voice model bytes are cached under their content hash with a bounded oldest-first cache. The worker handles one request at a time, has a 90 second job limit, and exits after five idle minutes or when the Stack shuts down. Voice entries include `converts: true` when the component is installed.
