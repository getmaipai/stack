---
type: how-to
audience: developer
---

# Run the Higgs voice engine

Higgs Audio v3 TTS 4B is an optional voice engine that copies a voice from a 6 to 30 second recording plus the words spoken in it. Install it from the engines page, set `stack.voice.engine` to `higgs-v3`, and send each clip with `voice_text`.

## Install it

1. Open the engines page and install the row named Higgs Audio v3. It fetches about 10 GB: the model, its two loader files, and the audio codec. Every file is pinned by revision and sha256.
2. Wait for the Python environment to build. It is separate from both mlx-audio environments and needs macOS 14 or later on Apple silicon.
3. Set `stack.voice.engine` to `higgs-v3` and restart the voice engine. Expect about 10 GB resident and two to five seconds for a short line.

## Speak a copied voice

`POST /stack/v1/speech` takes the usual form. For a clip, send `voice_url` (a WAV, MP3 or FLAC address) and `voice_text`, the exact words in the clip. Without `voice_text` the engine refuses the clip and says to add the words.

- Sampling is fixed at temperature 0.6 and top_p 0.95, the values the listening test chose. The request's own `temperature` is ignored.
- Long text is spoken a sentence group at a time, so audio starts before the whole reply is made.
- No starter voices are listed: their clips carry no words.
- The built-in voice entry carries `clips: true`, which tells Home to offer recording voices beside this engine.

## Know the limits

- Quality depends on the reference. A cleaned 20 to 25 second clip with one steady speaker worked best in the bake-off; short punchy clips washed out the speaker's manner.
- A fixed random seed does not carry from one line to the next, so takes vary. Best-of-N sampling is not built.
- Copying a voice from a recording needs the speaker's consent. Never commit a reference recording.
