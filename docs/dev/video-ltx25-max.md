# LTX-2.5 Max pack and recipes

LTX-2.5 Max uses the pinned bf16 distilled MLX pack and a 12-step recipe. The pack serves 1024x576 clips up to 10 seconds; a separate Full HD recipe is declared for 1920x1088 input, then crops the result to 1920x1080 and sharpens it.

## Recipes

The pack marks the 1024x576 Max recipe **Better**. It uses 12 steps: eight in stage one and four in stage two (`ltx-distilled-8-4`). Its measured OS footprint is 48.6 GB for a 10-second clip. Admission adds five percent headroom.

The **Full HD** recipe uses the same schedule, then crops and sharpens the frame. It has a 77.7 GB memory floor. Its 1920x1088, 5-second measurement is unverified outside the Stack, at about 74 GB and 6.5 to 8 minutes. The final clip is 1920x1080. The q8 Standard and Boost recipes use 11 steps, eight plus three (`ltx-distilled-8-3`), at their declared sizes and time limits.

The Max pack includes the video transformer, connector, VAE encoder and decoder, audio VAE, vocoder, spatial upscaler and Gemma text encoder. The optional audio-driven transformer is a separate 42 GB file. It is not installer-pinned because its verified checksum is unavailable from the gated source. The video status reports `audio_to_video: true` only after that file is installed.

## Clip request fields

The generation route accepts these LTX-related fields:

- `anchor_to_shot_1` asks the worker to anchor a later shot to shot 1. Give it `anchor_image_path` in the worker request. If the image path is missing, the worker refuses the request.
- `keep_context` passes Home's continuous-take hint to the LTX worker. It defaults to false.
- `keep_latents` asks the worker to save the video latent data. When it does, the result includes `latent_path`.
- `audio_file` is a local WAV, MP3 or M4A path. It needs `ltx25-max` and a start image, with no end image. The audio duration sets the clip length on LTX's frame rule. The worker uses the optional dev transformer and muxes the original audio into the result. Without that transformer, the route reports that the audio-to-video model part is not installed.

The `preview` request field defaults to true. During the long frame-building stage, the job can expose a JPEG of the first frame. This is one preview, not a new image every N motion steps. Job status separately reports the current motion step and total steps.

## Media checks and joined clips

`media.check` checks a media file and returns findings with a status and a message. For example, it can report that a file has no video, cannot be read, or has no sound where sound is expected. If a check cannot run, its finding says what could not be checked. Fix the file or its path, then submit the check again.

When `media.edit` joins clips, its result gives one `seam_reasons` entry per join. `stream_copy_boundary` means the clips can be joined as-is; `format_normalized` means the Stack had to re-encode them to a common format. The edit result also reports each operation and action. Sound in a joined edit is normalized to the mix loudness target, -16 LUFS by default, with a limiter.

See [video take records](video-takes.md) and [reference clip sheets](video-reference-clip.md) for related video paths.
