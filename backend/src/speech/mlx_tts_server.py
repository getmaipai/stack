#!/usr/bin/env python3
"""The Stack's MLX voice engine (VOICE-STUDIO-01): one small server that speaks
the same wire as Pocket TTS, so Home's voice session needs no change.

  GET  /health   {"status": "ok"} once the model is loaded AND primed (the first
                 synthesis compiles kernels and costs 6 to 14 s; "ok" never
                 means a cold engine), {"status": "loading"} with 503 before.
  GET  /tags     {"engine": ..., "tags": [...]} the tags the engine honors.
  POST /tts      multipart form: text (required), voice_url, voice_text,
                 temperature, pitch_semitones (optional). The reply
                 is chunked audio/wav, 24 kHz mono 16-bit, the header written with
                 the placeholder data size Pocket TTS writes, then PCM as it is
                 generated (first chunk about 0.45 s on an M5 Max).

Engines are classes in ENGINES; a further MLX voice is one more class with
`load`, `stream` and the `tags` list. `--engine voxcpm2` serves VoxCPM2
(VOICE-VOXCPM2-01) from its own environment (mlx-audio 0.6.x): same form, same
chunked 24 kHz WAV; the optional `voice_text` field carries the reference clip's
words (without it the engine transcribes the clip once and remembers it). Runs offline: the Stack placed every
file in the hub cache, and the VoxCPM2 engine sets HF_HUB_OFFLINE=1 itself. All MLX work happens on one
worker thread (MLX streams are per thread); the HTTP threads only queue jobs
and write chunks, so /health answers while a synthesis runs.
"""
import argparse
import collections
import hashlib
import json
import os
import queue
import struct
import sys
import tempfile
import shutil
import threading
import time
import urllib.error
import urllib.request
from email.parser import BytesParser
from email.policy import HTTP
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import numpy as np

import engine_guard

SAMPLE_RATE = 24000
DEFAULT_STREAM_INTERVAL_SECONDS = 0.6
STREAM_INTERVAL_MIN = 0.4
STREAM_INTERVAL_MAX = 2.0


def stream_interval_from_env(env=None) -> float:
    """Seconds of audio per streamed chunk (mlx-audio turns it into max(10, int(interval * 25)) tokens). 0.6 s (15 tokens)
    measured 0.22 s to first audio byte for a short sentence against 0.52 s at 1.0 s. MAIPAI_TTS_STREAM_INTERVAL_SECONDS
    overrides it (clamped to 0.4..2.0; anything that is not a finite number keeps the default), so rollback is one variable."""
    raw = (os.environ if env is None else env).get("MAIPAI_TTS_STREAM_INTERVAL_SECONDS")
    if raw is None:
        return DEFAULT_STREAM_INTERVAL_SECONDS
    try:
        value = float(raw)
    except ValueError:
        return DEFAULT_STREAM_INTERVAL_SECONDS
    if value != value or value in (float("inf"), float("-inf")):
        return DEFAULT_STREAM_INTERVAL_SECONDS
    return min(STREAM_INTERVAL_MAX, max(STREAM_INTERVAL_MIN, value))


STREAM_INTERVAL_SECONDS = stream_interval_from_env()

DEFAULT_FIRST_CHUNK_TOKENS = 15
DEFAULT_LATER_CHUNK_TOKENS = 50
FIRST_CHUNK_TOKENS_RANGE = (10, 25)
LATER_CHUNK_TOKENS_RANGE = (15, 100)


def chunk_tokens_from_env(name: str, default: int, bounds: tuple[int, int], env=None) -> int:
    """A token count from the environment, clamped to bounds; anything that is not a whole number keeps the default."""
    raw = (os.environ if env is None else env).get(name)
    if raw is None:
        return default
    try:
        value = int(raw.strip())
    except ValueError:
        return default
    return min(bounds[1], max(bounds[0], value))


def chunk_plan_from_env(env=None) -> tuple[int, int]:
    """(first, later) speech tokens per streamed chunk, 25 tokens per second of audio. The first chunk is the original 1.0 s size (a 15-token first chunk sounded choppy), so the first
    audio byte comes fast; later ones are larger so there are fewer audible joins (each chunk re-converts every token so far).
    MAIPAI_TTS_FIRST_CHUNK_TOKENS (10..25) and MAIPAI_TTS_LATER_CHUNK_TOKENS (15..100) override; later is never below first."""
    first = chunk_tokens_from_env("MAIPAI_TTS_FIRST_CHUNK_TOKENS", DEFAULT_FIRST_CHUNK_TOKENS, FIRST_CHUNK_TOKENS_RANGE, env)
    later = chunk_tokens_from_env("MAIPAI_TTS_LATER_CHUNK_TOKENS", DEFAULT_LATER_CHUNK_TOKENS, LATER_CHUNK_TOKENS_RANGE, env)
    return first, max(first, later)


class StagedChunkSize:
    """Stands in for the integer chunk_size of mlx-audio's inference_turbo_stream, whose loop ends each chunk with
    `len(chunk_tokens) >= chunk_size`. The first test that passes uses the first size, every later one the later size.
    One instance per call, so every text segment starts small."""

    def __init__(self, first: int, later: int):
        self.first, self.later, self.needed = first, later, first

    def __le__(self, length):  # `length >= self` falls through to this reflected comparison
        if length >= self.needed:
            self.needed = self.later
            return True
        return False


def staging_supported(t3) -> bool:
    """True only when the installed library's streaming loop has exactly the comparison StagedChunkSize replaces."""
    import inspect
    try:
        source = inspect.getsource(t3.inference_turbo_stream)
    except (OSError, TypeError, AttributeError):
        return False
    return "len(chunk_tokens) >= chunk_size" in source and source.count("chunk_size") <= 4


def install_staged_chunks(t3, first: int, later: int) -> bool:
    """Wrap t3.inference_turbo_stream so each call gets a StagedChunkSize. Returns False (and logs one line) when the library
    does not look like the version this was written for, leaving the fixed streaming_interval in force."""
    if not staging_supported(t3):
        print("mlx-tts: staged chunk sizes unavailable (mlx-audio streaming loop differs); using the fixed streaming interval", file=sys.stderr, flush=True)
        return False
    original = t3.inference_turbo_stream

    def staged(*args, **kwargs):
        kwargs["chunk_size"] = StagedChunkSize(first, later)
        return original(*args, **kwargs)

    t3.inference_turbo_stream = staged
    print(f"mlx-tts: streaming chunks of {first} tokens first, then {later}", file=sys.stderr, flush=True)
    return True
PRIME_TEXT = "Hello there. This is the voice, warming up."
MAX_CLIP_BYTES = 20 * 1024 * 1024


def clip_extension(data: bytes) -> str | None:
    """The file extension the decoder needs, read from the bytes (a name without one is refused by the decoder). Only the
    formats it reads without ffmpeg, which this machine does not have: WAV, MP3 and FLAC."""
    if data[:4] == b"RIFF" and data[8:12] == b"WAVE":
        return "wav"
    if data[:4] == b"fLaC":
        return "flac"
    if data[:3] == b"ID3" or (len(data) > 1 and data[0] == 0xFF and data[1] & 0xE0 == 0xE0):
        return "mp3"
    return None


class ClipError(Exception):
    """A reference voice request the person can fix and retry."""


def wav_header(sample_rate: int) -> bytes:
    """A streaming WAV header: the data size is a placeholder, as Pocket TTS writes."""
    return (b"RIFF" + struct.pack("<I", 2_000_000_036) + b"WAVEfmt " + struct.pack("<IHHIIHH", 16, 1, 1, sample_rate, sample_rate * 2, 2, 16)
            + b"data" + struct.pack("<I", 2_000_000_000))


def to_pcm16(samples) -> bytes:
    audio = np.asarray(samples, dtype=np.float32).reshape(-1)
    return (np.clip(audio, -1.0, 1.0) * 32767.0).astype("<i2").tobytes()


def pitch_shift(audio, sample_rate: int, semitones: float):
    """Shift the pitch of mono float audio by `semitones` (negative lowers), keeping the formants (the vocal-tract
    resonances) where they were, so a voice sounds like the same person at another pitch. Same length as the input."""
    if abs(semitones) <= 0.001:
        return audio
    from fractions import Fraction
    from scipy.signal import resample_poly

    x = np.asarray(audio, dtype=np.float64).reshape(-1)
    n = len(x)
    n_fft, hop, lifter = 2048, 512, 40
    half = n_fft // 2 + 1
    ratio = 2.0 ** (semitones / 12.0)
    window = np.hanning(n_fft + 1)[:n_fft]
    expected = 2.0 * np.pi * np.arange(half) * hop / n_fft  # phase a bin advances per hop

    def stft(signal):
        padded = np.concatenate([np.zeros(n_fft // 2), signal, np.zeros(n_fft)])
        count = (len(padded) - n_fft) // hop + 1
        index = np.arange(n_fft)[None, :] + hop * np.arange(count)[:, None]
        return np.fft.rfft(padded[index] * window, axis=1)

    def istft(spectrum, length):
        count = spectrum.shape[0]
        out = np.zeros(hop * (count - 1) + n_fft)
        weight = np.zeros_like(out)
        frames = np.fft.irfft(spectrum, n_fft, axis=1) * window
        for m in range(count):
            out[m * hop:m * hop + n_fft] += frames[m]
            weight[m * hop:m * hop + n_fft] += window ** 2
        out = out / np.maximum(weight, 1e-8)
        return out[n_fft // 2:n_fft // 2 + length]

    def envelope(spectrum):
        # Cepstral liftering: keeping only the first quefrencies leaves the smooth resonance shape, not the harmonics.
        log_mag = np.log(np.abs(spectrum) + 1e-10)
        cepstrum = np.fft.irfft(log_mag, n_fft, axis=1)
        cepstrum[:, lifter:n_fft - lifter + 1] = 0.0
        return np.exp(np.fft.rfft(cepstrum, axis=1).real)

    # Phase-vocoder time stretch by `ratio`, then play it back `ratio` times faster: the pitch moves by `ratio`, the length returns.
    source = stft(x)
    frames_in = source.shape[0]
    stretched_len = int(round(n * ratio))
    frames_out = max(2, stretched_len // hop + 2)
    spectrum = np.empty((frames_out, half), dtype=np.complex128)
    phase = np.angle(source[0])
    for m in range(frames_out):
        position = min(m / ratio, frames_in - 1.0001)
        a = int(position)
        frac = position - a
        magnitude = (1.0 - frac) * np.abs(source[a]) + frac * np.abs(source[a + 1])
        if m:
            delta = np.angle(source[a + 1]) - np.angle(source[a]) - expected
            phase = phase + expected + (delta + np.pi) % (2.0 * np.pi) - np.pi
        spectrum[m] = magnitude * np.exp(1j * phase)
    stretched = istft(spectrum, stretched_len)
    fraction = Fraction(ratio).limit_denominator(1000)
    shifted = resample_poly(stretched, fraction.denominator, fraction.numerator)
    shifted = np.pad(shifted, (0, max(0, n - len(shifted))))[:n]

    # Put the original resonances back: scale each frame so its smooth envelope matches the original's at the same moment.
    moved = stft(shifted)
    gain = np.clip(envelope(source[:moved.shape[0]]) / envelope(moved[:source.shape[0]]), 0.25, 4.0)
    count = min(len(gain), moved.shape[0])
    moved[:count] *= gain[:count]
    out = istft(moved, n)
    return np.clip(out, -1.0, 1.0).astype(np.float32)


class ChatterboxTurbo:
    """Chatterbox Turbo 350M through the mlx-audio port (MIT code; the weights card
    says Apache-2.0, upstream MIT). Tags are plain bracketed words in the text."""
    id = "chatterbox-turbo"
    # The tags the tokenizer knows AND the model renders as sound (measured, see
    # docs/design/studio-voice-2026-10-17.md); the Stack reads this list, never guesses.
    tags = ["[laugh]", "[chuckle]", "[cough]", "[sigh]", "[clear throat]", "[gasp]"]

    def load(self, repo: str) -> None:
        from mlx_audio.tts.utils import load_model
        self.model = load_model(repo)
        self.sample_rate = int(getattr(self.model, "sample_rate", SAMPLE_RATE))
        self.default_conds = getattr(self.model, "_conds", None)
        if os.environ.get("MAIPAI_TTS_FIXED_INTERVAL") != "1" and getattr(self.model, "t3", None) is not None:
            try:
                install_staged_chunks(self.model.t3, *chunk_plan_from_env())
            except Exception as error:  # never let the speed-up stop the voice from loading
                print(f"mlx-tts: staged chunk sizes not installed ({error}); using the fixed streaming interval", file=sys.stderr, flush=True)
        self.clips = collections.OrderedDict()
        configured_clip_dir = os.environ.get("MLX_TTS_CLIP_DIR")
        if configured_clip_dir:
            self.clip_dir = configured_clip_dir
            os.makedirs(self.clip_dir, exist_ok=True)
        else:
            # Older system-temp folders are outside Stack data and are not swept.
            self.clip_dir = tempfile.mkdtemp(prefix="mlx-tts-clips-")
        self.cloner_ready = self.cloner_in_cache()

    def cloner_in_cache(self) -> bool:
        try:
            from huggingface_hub import try_to_load_from_cache
            return isinstance(try_to_load_from_cache("mlx-community/S3TokenizerV2", "model.safetensors"), str)
        except Exception:
            return False

    def ensure_tokenizer(self) -> None:
        if self.cloner_ready:
            return
        try:
            from huggingface_hub import hf_hub_download
            import mlx.core as mx
            path = hf_hub_download("mlx-community/S3TokenizerV2", "model.safetensors", local_files_only=True)
            weights = mx.load(path)
            if hasattr(self.model._s3tokenizer, "sanitize"):
                weights = self.model._s3tokenizer.sanitize(weights)
            self.model._s3tokenizer.load_weights(list(weights.items()), strict=False)
            mx.eval(self.model._s3tokenizer.parameters())
            self.cloner_ready = True
        except Exception as error:
            raise ClipError("Voice cloning is not ready: the speech helper file is missing. Restart the voice engine, then try the voice again.") from error

    def fetch_clip(self, address: str) -> bytes:
        try:
            with urllib.request.urlopen(address, timeout=15) as response:
                data = response.read(MAX_CLIP_BYTES + 1)
        except (urllib.error.URLError, OSError) as error:
            raise ClipError("The reference recording could not be fetched from Home. Check that Home is running, then try the voice again.") from error
        if not data:
            raise ClipError("The reference recording is empty. Choose a recording between 6 and 30 seconds long.")
        if len(data) > MAX_CLIP_BYTES:
            raise ClipError("The reference recording is too large. Choose a recording under 20 MB.")
        return data

    def clip_seconds(self, path: str) -> float:
        from mlx_audio.utils import load_audio
        return len(load_audio(path, sample_rate=SAMPLE_RATE)) / SAMPLE_RATE

    def stream(self, text: str, voice: str | None, temperature: float | None = None, pitch: float = 0.0, voice_text: str | None = None):
        try:
            if voice and (voice.startswith("http://") or voice.startswith("https://")):
                data = self.fetch_clip(voice)
                key = hashlib.sha256(data).hexdigest()
                if key in self.clips:
                    self.clips.move_to_end(key)
                else:
                    extension = clip_extension(data)
                    if extension is None:
                        raise ClipError("This recording is not a WAV, MP3 or FLAC file. Save it as one of those and choose it again.")
                    path = os.path.join(self.clip_dir, f"{key}.{extension}")
                    with open(path, "wb") as clip_file:
                        clip_file.write(data)
                    seconds = self.clip_seconds(path)
                    if seconds < 6.0 or seconds > 30.0:
                        raise ClipError(f"The reference recording must be 6 to 30 seconds long; this one is {seconds:.1f} seconds.")
                    self.ensure_tokenizer()
                    self.model.prepare_conditionals(path)
                    self.clips[key] = self.model._conds
                    if len(self.clips) > 8:
                        old_key, _ = self.clips.popitem(last=False)
                        for extension in ("wav", "mp3", "flac"):
                            try:
                                os.remove(os.path.join(self.clip_dir, f"{old_key}.{extension}"))
                                break
                            except FileNotFoundError:
                                pass
                self.model._conds = self.clips[key]

            generate_options = {"text": text, "stream": True, "streaming_interval": STREAM_INTERVAL_SECONDS}
            if temperature is not None:
                generate_options["temperature"] = temperature
            if abs(pitch) < 0.001:
                for result in self.model.generate(**generate_options):
                    yield np.array(result.audio).reshape(-1)
            else:
                chunks = [np.array(result.audio).reshape(-1) for result in self.model.generate(**generate_options)]
                audio = np.concatenate(chunks) if chunks else np.array([], dtype=np.float32)
                yield pitch_shift(audio, self.sample_rate, pitch)
        finally:
            self.model._conds = self.default_conds


# ---- VoxCPM2 (VOICE-VOXCPM2-01) ------------------------------------------------------------------
# The voice lab's chunked streaming wrapper (voxcpm_stream.py, beside this file): the package returns a whole clip at once,
# so the wrapper repeats its loop and decodes after 1, then 2, then 4 patches (one patch is 160 ms of audio). 300 ms of
# silence follows the reference clip and a space sits between its transcript and the new text: without them a casual
# reference teaches the model to start with "um" (lab: 39 of 40 lines word-exact with them, 16 of 40 without).
VOX_SCHEDULE = (1, 2, 4)
VOX_PATCH_SECONDS = 0.16
VOX_REFERENCE_TAIL_SECONDS = 0.3
VOX_DEFAULT_TIMESTEPS = 6
VOX_TIMESTEPS_RANGE = (4, 10)
VOX_CFG_VALUE = 2.0
VOX_CHARS_PER_SECOND = 14.0
VOX_RUNAWAY_FACTOR = 2.2
VOX_MIN_SECONDS = 1.5
STT_REPO = "mlx-community/parakeet-tdt-0.6b-v2"


def vox_timesteps_from_env(env=None) -> int:
    """Diffusion steps per audio patch (fewer is faster, more is cleaner); the lab picked 6. MAIPAI_TTS_VOX_TIMESTEPS (4..10)
    overrides it; anything that is not a whole number keeps the default."""
    raw = (os.environ if env is None else env).get("MAIPAI_TTS_VOX_TIMESTEPS")
    if raw is None:
        return VOX_DEFAULT_TIMESTEPS
    try:
        value = int(raw.strip())
    except ValueError:
        return VOX_DEFAULT_TIMESTEPS
    return min(VOX_TIMESTEPS_RANGE[1], max(VOX_TIMESTEPS_RANGE[0], value))


def vox_piece_plan(total_patches: int, schedule=VOX_SCHEDULE) -> list[int]:
    """How many patches each streamed piece holds for a reply of `total_patches`: the schedule's sizes in order (the last repeats),
    then whatever is left. 7 patches give [1, 2, 4]; 1 gives [1]; 0 gives []."""
    plan, left, index = [], max(0, total_patches), 0
    while left > 0:
        size = min(left, schedule[min(index, len(schedule) - 1)])
        plan.append(size)
        left -= size
        index += 1
    return plan


def vox_runaway_limit_seconds(text: str) -> float:
    """Audio longer than this for the text is a runaway (the model lost the end of the sentence): 2.2 times a length estimate of
    14 characters a second, at least 1.5 s. Nothing looks at the audio itself."""
    return VOX_RUNAWAY_FACTOR * max(VOX_MIN_SECONDS, len(text.strip()) / VOX_CHARS_PER_SECOND)


def trim_silence(audio, sample_rate: int, pad_seconds: float = 0.05, db: float = -45.0):
    """Cut the quiet before and after the speech of a reference clip (relative to its peak), keeping a little padding."""
    audio = np.asarray(audio, dtype=np.float32).reshape(-1)
    if not len(audio):
        return audio
    threshold = 10 ** (db / 20) * max(float(np.abs(audio).max()), 1e-6)
    loud = np.where(np.abs(audio) > threshold)[0]
    if not len(loud):
        return audio[:0]
    pad = int(pad_seconds * sample_rate)
    return audio[max(0, loud[0] - pad): loud[-1] + pad]


def loudness_normalize(audio, target_db: float = -20.0, peak: float = 0.95):
    """Scale a clip so its speech (frames within 40 dB of the loudest) has an RMS of target_db, without clipping."""
    audio = np.asarray(audio, dtype=np.float32).reshape(-1)
    frame = 480
    if len(audio) < frame * 2:
        return audio
    frames = np.lib.stride_tricks.sliding_window_view(audio, frame)[:: frame // 2]
    energy = np.sqrt((frames ** 2).mean(1))
    active = energy > 10 ** (-40 / 20) * energy.max()
    rms = np.sqrt((frames[active] ** 2).mean()) if active.any() else energy.max()
    gain = min(10 ** (target_db / 20) / max(float(rms), 1e-6), peak / max(float(np.abs(audio).max()), 1e-6))
    return (audio * gain).astype(np.float32)


class Resampler:
    """Streaming sample-rate change: each piece is filtered with a little of the one before it in front, so piece borders do not click."""

    def __init__(self, source: int, target: int = SAMPLE_RATE):
        from math import gcd
        self.source, self.target = source, target
        divisor = gcd(source, target)
        self.up, self.down = target // divisor, source // divisor
        self.context = np.zeros(0, np.float32)
        self.keep = self.down * 4  # input samples kept as context: a multiple of `down`, so the dropped part is exact

    def __call__(self, audio):
        audio = np.asarray(audio, dtype=np.float32).reshape(-1)
        if self.source == self.target:
            return audio
        from scipy.signal import resample_poly
        joined = np.concatenate([self.context, audio])
        out = resample_poly(joined, self.up, self.down).astype(np.float32)
        drop = len(self.context) * self.up // self.down
        self.context = joined[-self.keep:]
        return out[drop:]


class SpeechShaper:
    """Cuts the dead air a model adds: leading silence goes, trailing silence is capped at 80 ms, silence inside the speech stays. The
    trailing silence of a piece is held back until the next piece shows whether speech follows (the lab's Shaper)."""
    SILENCE = 10 ** (-45 / 20)
    FIRST_MIN = int(0.08 * SAMPLE_RATE)

    def __init__(self):
        self.started = False
        self.buffer = np.zeros(0, np.float32)
        self.pending = np.zeros(0, np.float32)

    def span(self, audio, frame: int = 120):
        count = len(audio) // frame
        if count == 0:
            return None
        rms = np.sqrt((audio[:count * frame].reshape(count, frame) ** 2).mean(1))
        loud = np.where(rms > self.SILENCE)[0]
        if not len(loud):
            return None
        return loud[0] * frame, min(len(audio), (loud[-1] + 1) * frame)

    def feed(self, audio):
        audio = np.asarray(audio, dtype=np.float32).reshape(-1)
        if not self.started:
            self.buffer = np.concatenate([self.buffer, audio])
            found = self.span(self.buffer)
            if found is None or found[1] - found[0] < self.FIRST_MIN:
                return None  # silence, or a few ms of sound: wait for the next piece rather than emit a click
            self.started, audio = True, self.buffer[max(0, found[0] - int(0.01 * SAMPLE_RATE)):]
        found = self.span(audio)
        if found is None:
            self.pending = np.concatenate([self.pending, audio])
            return None
        out = np.concatenate([self.pending, audio[:found[1]]])
        self.pending = audio[found[1]:]
        return out

    def finish(self):
        return self.pending[:int(0.08 * SAMPLE_RATE)] if self.started else None


class VoxCPM2:
    """VoxCPM2 2B (OpenBMB, Apache-2.0) through mlx-audio 0.6.x and the lab's streaming wrapper. Native 48 kHz, sent as 24 kHz. The
    voice is the reference clip: its two latent encodings plus its transcript, prepared once per clip and cached (8 clips). With no clip
    the model speaks zero-shot in a voice of its own choosing."""
    id = "voxcpm2"
    tags: list[str] = []
    min_clip_seconds, max_clip_seconds = 6.0, 30.0

    def load(self, repo: str) -> None:
        from mlx_audio.tts.utils import load_model
        self.model = load_model(repo)
        self.native_rate = int(getattr(self.model, "sample_rate", 48000))
        self.sample_rate = SAMPLE_RATE
        self.timesteps = vox_timesteps_from_env()
        self.clips = collections.OrderedDict()
        configured_clip_dir = os.environ.get("MLX_TTS_CLIP_DIR")
        if configured_clip_dir:
            self.clip_dir = configured_clip_dir
            os.makedirs(self.clip_dir, exist_ok=True)
        else:
            self.clip_dir = tempfile.mkdtemp(prefix="mlx-tts-clips-")
        self.cloner_ready = True  # nothing to fetch: the clip is encoded by the model's own audio encoder

    fetch_clip = ChatterboxTurbo.fetch_clip

    def read_clip(self, path: str):
        """The clip as 24 kHz mono float32 (WAV, MP3 or FLAC)."""
        from mlx_audio.utils import load_audio
        audio = np.asarray(load_audio(path, sample_rate=SAMPLE_RATE), dtype=np.float32).reshape(-1)
        return audio

    def stt_installed(self) -> bool:
        """Whether the pinned listening model's weights are in the hub cache (the Stack placed them with the voice)."""
        try:
            from huggingface_hub import try_to_load_from_cache
            return isinstance(try_to_load_from_cache(STT_REPO, "model.safetensors"), str)
        except Exception:
            return False

    def transcribe(self, path: str) -> str:
        """The clip's words, when the request did not bring them: recognized once with the pinned speech-to-text model from the
        hub cache, which is then freed. The prepared clip is cached, so this runs once per clip. Offline always: files the Stack did not
        place are a clear error, never a download."""
        if not self.stt_installed():
            raise ClipError("This voice needs the words of its recording and the listening helper that reads them is not installed. Install the VoxCPM2 voice again from the engines page, or add the words to the voice.")
        try:
            import gc
            import mlx.core as mx
            from mlx_audio.stt import load
            recognizer = load(STT_REPO)
            try:
                text = str(recognizer.generate(path).text).strip()
            finally:
                del recognizer
                gc.collect()
                mx.clear_cache()
        except Exception as error:
            raise ClipError("This voice needs the words of its recording and they were not sent. Add the words to the voice, then try it again.") from error
        if not text:
            raise ClipError("No words could be read from the recording. Choose a clearer recording, or add its words to the voice.")
        return text

    def prepare(self, audio, text: str):
        """Encode the clip (with 300 ms of silence after it) into the two latent forms the streaming loop needs."""
        from scipy.io import wavfile
        from voxcpm_stream import encode_reference
        tail = np.zeros(int(VOX_REFERENCE_TAIL_SECONDS * SAMPLE_RATE), np.float32)
        padded = np.concatenate([np.asarray(audio, dtype=np.float32), tail])
        path = os.path.join(self.clip_dir, f"prep-{os.getpid()}-{threading.get_ident()}.wav")
        wavfile.write(path, SAMPLE_RATE, (np.clip(padded, -1, 1) * 32767).astype(np.int16))
        try:
            prompt, reference = encode_reference(self.model, path)
        finally:
            try:
                os.remove(path)
            except OSError:
                pass
        return {"prompt_feat": prompt, "ref_feat": reference, "text": text}

    def pieces(self, text: str, prepared, noise: float):
        """The streamed audio pieces (native rate, float32). One place the model is touched, so a test stands in a fake here."""
        from voxcpm_stream import stream_patches
        if prepared is None:
            return stream_patches(self.model, text, {"text": ""}, mode="none", cfg_value=VOX_CFG_VALUE, timesteps=self.timesteps, noise=noise, schedule=VOX_SCHEDULE)
        return stream_patches(self.model, text, prepared, mode="cont", cfg_value=VOX_CFG_VALUE, timesteps=self.timesteps, noise=noise, schedule=VOX_SCHEDULE, sep=" ")

    def prepared_for(self, voice: str | None, voice_text: str | None):
        """The prepared clip for a clip address (from the cache, else fetched, checked and encoded); None when the request has no clip."""
        if not (voice and (voice.startswith("http://") or voice.startswith("https://"))):
            return None
        data = self.fetch_clip(voice)
        words = (voice_text or "").strip()
        key = hashlib.sha256(data + b"\0" + words.encode()).hexdigest()
        if key in self.clips:
            self.clips.move_to_end(key)
            return self.clips[key]
        extension = clip_extension(data)
        if extension is None:
            raise ClipError("This recording is not a WAV, MP3 or FLAC file. Save it as one of those and choose it again.")
        path = os.path.join(self.clip_dir, f"{key}.{extension}")
        with open(path, "wb") as clip_file:
            clip_file.write(data)
        try:
            audio = self.read_clip(path)
            seconds = len(audio) / SAMPLE_RATE
            if seconds < self.min_clip_seconds or seconds > self.max_clip_seconds:
                raise ClipError(f"The reference recording must be 6 to 30 seconds long; this one is {seconds:.1f} seconds.")
            audio = loudness_normalize(trim_silence(audio, SAMPLE_RATE))
            if len(audio) / SAMPLE_RATE < 1.0:
                raise ClipError("The reference recording is almost all silence. Choose a recording where someone is talking.")
            if not words:
                words = self.transcribe(path)
            prepared = self.prepare(audio, words)
        finally:
            try:
                os.remove(path)
            except OSError:
                pass
        self.clips[key] = prepared
        if len(self.clips) > 8:
            self.clips.popitem(last=False)
        return prepared

    def stream(self, text: str, voice: str | None, temperature: float | None = None, pitch: float = 0.0, voice_text: str | None = None):
        prepared = self.prepared_for(voice, voice_text)
        noise = 1.0 if temperature is None else float(temperature)
        resample, shaper = Resampler(self.native_rate, SAMPLE_RATE), SpeechShaper()
        room = int(vox_runaway_limit_seconds(text) * SAMPLE_RATE)
        kept = []
        generator = self.pieces(text, prepared, noise)
        try:
            for piece in generator:
                audio = resample(piece)
                if len(audio) > room:
                    audio, room = audio[:max(room, 0)], 0
                else:
                    room -= len(audio)
                out = shaper.feed(audio)
                if out is not None and len(out):
                    if abs(pitch) < 0.001:
                        yield out
                    else:
                        kept.append(out)
                if room <= 0:
                    break
            tail = shaper.finish()
            if tail is not None and len(tail):
                if abs(pitch) < 0.001:
                    yield tail
                else:
                    kept.append(tail)
            if kept:
                yield pitch_shift(np.concatenate(kept), SAMPLE_RATE, pitch)
        finally:
            generator.close()


class HiggsV3:
    """Higgs Audio v3 TTS 4B (Boson AI) through the transformers port (torch on the Apple GPU, bf16). It copies a voice from a
    reference clip PLUS the words spoken in it (`voice_text`, required here: the clone is markedly worse without them). Output is
    24 kHz mono and is sent a sentence at a time. Sampling is temperature 0.6 and top_p 0.95 (what the blind listening test
    chose); the request's own temperature is ignored because other engines read it on a different scale. With no clip the model
    speaks zero-shot in a voice of its own choosing."""
    id = "higgs-v3"
    tags: list[str] = []
    min_clip_seconds, max_clip_seconds = 6.0, 30.0
    temperature, top_p = 0.6, 0.95

    def load(self, repo: str) -> None:
        import torch
        from transformers import AutoModelForCausalLM, AutoTokenizer
        self.torch = torch
        self.device = "mps" if torch.backends.mps.is_available() else "cpu"
        self.tokenizer = AutoTokenizer.from_pretrained(repo)
        self.model = AutoModelForCausalLM.from_pretrained(repo, trust_remote_code=True, dtype=torch.bfloat16).to(self.device).eval()
        self.sample_rate = SAMPLE_RATE
        self.clips = collections.OrderedDict()
        self.cloner_ready = True  # the clip is encoded by the model's own codec, already in the hub cache

    fetch_clip = ChatterboxTurbo.fetch_clip

    def read_clip(self, data: bytes):
        """The clip as (mono float32 tensor, sample rate); WAV, MP3 or FLAC."""
        import io
        import soundfile
        audio, rate = soundfile.read(io.BytesIO(data), dtype="float32", always_2d=True)
        return self.torch.from_numpy(audio.mean(axis=1)).unsqueeze(0), int(rate)

    def prepared_for(self, voice: str | None, voice_text: str | None):
        if not (voice and (voice.startswith("http://") or voice.startswith("https://"))):
            return None
        words = " ".join((voice_text or "").split())
        if not words:
            raise ClipError("This voice needs the words spoken in its recording. Add them to the voice, then try it again.")
        data = self.fetch_clip(voice)
        key = hashlib.sha256(data + b"\0" + words.encode()).hexdigest()
        if key in self.clips:
            self.clips.move_to_end(key)
            return self.clips[key]
        if clip_extension(data) is None:
            raise ClipError("This recording is not a WAV, MP3 or FLAC file. Save it as one of those and choose it again.")
        try:
            wave, rate = self.read_clip(data)
        except Exception as error:
            raise ClipError("This recording could not be read. Save it as a WAV, MP3 or FLAC file and choose it again.") from error
        seconds = wave.shape[-1] / rate
        if seconds < self.min_clip_seconds or seconds > self.max_clip_seconds:
            raise ClipError(f"The reference recording must be 6 to 30 seconds long; this one is {seconds:.1f} seconds.")
        prepared = [wave, rate, words, None]
        if callable(getattr(self.model, "_encode_reference", None)):
            prepared[3] = self.model._encode_reference(wave, rate)
        prepared = tuple(prepared)
        self.clips[key] = prepared
        if len(self.clips) > 8:
            self.clips.popitem(last=False)
        return prepared

    def stream(self, text: str, voice: str | None, temperature: float | None = None, pitch: float = 0.0, voice_text: str | None = None):
        prepared = self.prepared_for(voice, voice_text)
        for sentence in split_sentences(text):
            kwargs = {"temperature": self.temperature, "top_p": self.top_p}
            if prepared is not None:
                if prepared[3] is None:
                    kwargs.update(reference_audio=prepared[0], reference_sample_rate=prepared[1], reference_text=prepared[2])
                else:
                    kwargs.update(reference_codes=prepared[3], reference_text=prepared[2])
            if abs(pitch) >= 0.001:
                with self.torch.no_grad():
                    out = self.model.generate_speech(sentence, self.tokenizer, **kwargs)
                audio = np.asarray(out.float().cpu().numpy(), dtype=np.float32).reshape(-1)
                audio = pitch_shift(audio, SAMPLE_RATE, pitch)
                if len(audio):
                    yield audio
                continue
            module = sys.modules.get(type(self.model).__module__)
            names = ("apply_delay_pattern", "_SamplerState", "_sampler_step", "reverse_delay_pattern")
            internals = {name: getattr(module, name, None) for name in names} if module else {}
            needed = ("_build_prompt_ids", "_prefill_embeds", "audio_head", "audio_embedding", "_decode_codes")
            if not all(callable(internals.get(name)) for name in names) or not all(callable(getattr(self.model, name, None)) for name in needed):
                print("mlx-tts: Higgs streaming internals unavailable; using full-sentence generation", file=sys.stderr, flush=True)
                with self.torch.no_grad():
                    out = self.model.generate_speech(sentence, self.tokenizer, **kwargs)
                audio = np.asarray(out.float().cpu().numpy(), dtype=np.float32).reshape(-1)
                if len(audio):
                    yield audio
                continue
            with self.torch.no_grad():
                model = self.model
                reference_codes = kwargs.pop("reference_codes", None)
                delayed_ref = internals["apply_delay_pattern"](reference_codes.to(self.torch.long)) if reference_codes is not None else None
                prompt_ids = model._build_prompt_ids(self.tokenizer, sentence,
                    num_ref_tokens=0 if delayed_ref is None else delayed_ref.shape[0], reference_text=kwargs.pop("reference_text", None))
                inputs_embeds = model._prefill_embeds(prompt_ids, delayed_ref)
                out = model.model(inputs_embeds=inputs_embeds, use_cache=True)
                past, hidden_last = out.past_key_values, out.last_hidden_state[:, -1, :]
                position, state = inputs_embeds.shape[1], internals["_SamplerState"](num_codebooks=model.num_codebooks)
                rows, emitted_frames = [], 0
                first, later = chunk_plan_from_env()
                max_new_tokens = 2048
                try:
                    for _ in range(max_new_tokens):
                        logits = model.audio_head(hidden_last).to(self.torch.float32)[0]
                        codes = internals["_sampler_step"](logits, state, temperature=kwargs["temperature"], top_p=kwargs["top_p"], top_k=None)
                        if state.generation_done:
                            break
                        rows.append(codes.cpu())
                        complete = len(rows) - model.num_codebooks + 1
                        threshold = first if emitted_frames == 0 else later
                        if complete >= 0 and complete - emitted_frames >= threshold:
                            context = min(2, emitted_frames)
                            raw = internals["reverse_delay_pattern"](self.torch.stack(rows, dim=0))
                            window_start = emitted_frames - context
                            decoded = np.asarray(model._decode_codes(raw[window_start:complete]).float().cpu().numpy(), dtype=np.float32).reshape(-1)
                            new_samples = (complete - emitted_frames) * (SAMPLE_RATE // 25)
                            context_samples = context * (SAMPLE_RATE // 25)
                            expected = context_samples + new_samples
                            decoded = np.pad(decoded, (0, max(0, expected - len(decoded))))[:expected]
                            if context_samples:
                                fade = min(240, context_samples, new_samples)
                                if fade:
                                    ramp = np.linspace(0.0, 1.0, fade, dtype=np.float32)
                                    decoded[context_samples:context_samples + fade] = decoded[context_samples:context_samples + fade] * ramp + decoded[context_samples - fade:context_samples] * (1 - ramp)
                            yield decoded[context_samples:]
                            emitted_frames = complete
                        step_embed = model.audio_embedding(codes.unsqueeze(0)).unsqueeze(1)
                        cache_pos = self.torch.tensor([position], device=model.device)
                        out = model.model(inputs_embeds=step_embed.to(inputs_embeds.dtype), past_key_values=past, use_cache=True, cache_position=cache_pos)
                        past, hidden_last, position = out.past_key_values, out.last_hidden_state[:, -1, :], position + 1
                except GeneratorExit:
                    return
                if rows:
                    all_codes = internals["reverse_delay_pattern"](self.torch.stack(rows, dim=0))
                    complete = len(all_codes)
                    context = min(2, emitted_frames)
                    window_start = emitted_frames - context
                    decoded = np.asarray(model._decode_codes(all_codes[window_start:complete]).float().cpu().numpy(), dtype=np.float32).reshape(-1)
                    context_samples = context * (SAMPLE_RATE // 25)
                    expected = (complete - window_start) * (SAMPLE_RATE // 25)
                    decoded = np.pad(decoded, (0, max(0, expected - len(decoded))))[:expected]
                    if len(decoded) > context_samples:
                        yield decoded[context_samples:]


def split_sentences(text: str, limit: int = 220) -> list[str]:
    """The text in pieces the model speaks well: whole sentences, joined while a piece stays under `limit` characters."""
    import re
    parts = [part.strip() for part in re.split(r"(?<=[.!?])\s+", text.strip()) if part.strip()]
    pieces: list[str] = []
    for part in parts:
        if pieces and len(pieces[-1]) + 1 + len(part) <= limit:
            pieces[-1] += " " + part
        else:
            pieces.append(part)
    return pieces or ([text.strip()] if text.strip() else [])


ENGINES = {ChatterboxTurbo.id: ChatterboxTurbo, VoxCPM2.id: VoxCPM2, HiggsV3.id: HiggsV3}


class Job:
    def __init__(self, text: str, voice: str | None, temperature: float | None = None, pitch: float = 0.0, voice_text: str | None = None):
        self.text = text
        self.voice = voice
        self.voice_text = voice_text
        self.temperature = temperature
        self.pitch = pitch
        self.out: "queue.Queue" = queue.Queue()
        self.cancelled = threading.Event()


JOBS: "queue.Queue[Job | None]" = queue.Queue()
STATE = {"ready": False, "engine": None, "error": None}


def release_cache() -> None:
    """Hand MLX's buffer cache back after a synthesis so the process footprint the
    Stack's governor watches stays near the weights, not the largest request seen."""
    try:
        import mlx.core as mx
        mx.clear_cache()
    except Exception:
        pass
    try:
        import torch
        if torch.backends.mps.is_available():
            torch.mps.empty_cache()
    except Exception:
        pass


def worker(engine_id: str, repo: str) -> None:
    try:
        engine = ENGINES[engine_id]()
        started = time.time()
        engine.load(repo)
        loaded = time.time()
        for _ in engine.stream(PRIME_TEXT, None):
            pass
        print(f"mlx-tts: {engine_id} loaded in {loaded - started:.1f}s, primed in {time.time() - loaded:.1f}s", file=sys.stderr, flush=True)
        STATE["engine"] = engine
        STATE["ready"] = True
    except Exception as error:  # the Stack reads stderr when the process exits before health
        STATE["error"] = f"{type(error).__name__}: {error}"
        print(f"mlx-tts: could not start: {STATE['error']}", file=sys.stderr, flush=True)
        os._exit(3)  # the Stack sees the exit before health and reads this line
    while True:
        job = JOBS.get()
        if job is None:
            return
        try:
            for chunk in engine.stream(job.text, job.voice, job.temperature, job.pitch, job.voice_text):
                if job.cancelled.is_set():
                    break
                job.out.put(to_pcm16(chunk))
            job.out.put(None)
        except Exception as error:
            job.out.put(error)
        release_cache()


def read_form(handler: BaseHTTPRequestHandler) -> dict:
    length = int(handler.headers.get("Content-Length") or 0)
    body = handler.rfile.read(length) if length else b""
    kind = handler.headers.get("Content-Type", "")
    if kind.startswith("application/json"):
        return json.loads(body or b"{}")
    if kind.startswith("multipart/form-data"):
        message = BytesParser(policy=HTTP).parsebytes(b"Content-Type: " + kind.encode() + b"\r\nMIME-Version: 1.0\r\n\r\n" + body)
        fields = {}
        for part in message.iter_parts():
            name = part.get_param("name", header="content-disposition")
            if name:
                fields[name] = part.get_payload(decode=True).decode("utf-8", "replace")
        return fields
    from urllib.parse import parse_qs
    return {key: values[0] for key, values in parse_qs(body.decode("utf-8", "replace")).items()}


def parse_job_fields(form: dict) -> tuple[float | None, float]:
    temperature_value = form.get("temperature")
    temperature = None
    if temperature_value is not None and str(temperature_value).strip():
        try:
            temperature = float(temperature_value)
        except (TypeError, ValueError):
            temperature = None
        if temperature is None or not 0.1 <= temperature <= 2.0:
            raise ClipError("The sampling temperature must be a number from 0.1 to 2.0.")
    pitch_value = form.get("pitch_semitones")
    pitch = 0.0
    if pitch_value is not None and str(pitch_value).strip():
        try:
            pitch = float(pitch_value)
        except (TypeError, ValueError):
            pitch = None
        if pitch is None or not -12.0 <= pitch <= 12.0:
            raise ClipError("The pitch offset must be a number from -12 to 12 semitones.")
    return temperature, pitch


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, *_args) -> None:
        pass

    def reply_json(self, status: int, payload: dict) -> None:
        body = json.dumps(payload).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Connection", "close")
        self.end_headers()
        self.wfile.write(body)
        self.close_connection = True

    def refused(self, method: str) -> bool:
        """ISOLATION-04b: Host, Origin and the Stack's launch key (engine_guard); True when the caller was answered with a refusal."""
        bad = engine_guard.refusal(method, self.path, self.headers.get("Host"), self.headers.get("Origin"), self.headers.get("Authorization"))
        if bad is None:
            return False
        status, code, message = bad
        self.reply_json(status, {"detail": message, "code": code})
        return True

    def do_GET(self) -> None:
        if self.refused("GET"):
            return
        if self.path == "/health":
            if STATE["ready"]:
                return self.reply_json(200, {"status": "ok", "cloning": bool(STATE["engine"].cloner_ready)})
            return self.reply_json(503, {"status": "loading" if not STATE["error"] else "failed", "error": STATE["error"]})
        if self.path == "/tags":
            engine = STATE["engine"]
            return self.reply_json(200, {"engine": engine.id if engine else None, "tags": engine.tags if engine else []})
        self.reply_json(404, {"detail": "Not found."})

    def do_POST(self) -> None:
        if self.refused("POST"):
            return
        if self.path != "/tts":
            return self.reply_json(404, {"detail": "Not found."})
        if not STATE["ready"]:
            return self.reply_json(503, {"detail": "The voice engine is still loading."})
        try:
            form = read_form(self)
        except Exception as error:
            return self.reply_json(400, {"detail": f"The request could not be read: {error}"})
        text = str(form.get("text") or "").strip()
        if not text:
            return self.reply_json(400, {"detail": "text is required."})
        try:
            temperature, pitch = parse_job_fields(form)
        except ClipError as error:
            return self.reply_json(400, {"detail": str(error)})
        voice = form.get("voice_url") or None
        if voice and not (str(voice).startswith("http://") or str(voice).startswith("https://")):
            voice = None
        voice_text = str(form.get("voice_text") or "").strip()[:2000] or None
        job = Job(text, voice, temperature, pitch, voice_text)
        JOBS.put(job)
        first = job.out.get()
        if isinstance(first, Exception):
            status = 400 if isinstance(first, ClipError) else 500
            detail = str(first) if isinstance(first, ClipError) else f"{type(first).__name__}: {first}"
            return self.reply_json(status, {"detail": detail})
        self.send_response(200)
        self.send_header("Content-Type", "audio/wav")
        self.send_header("Transfer-Encoding", "chunked")
        self.send_header("Connection", "close")
        self.end_headers()
        self.close_connection = True

        def write(data: bytes) -> None:
            self.wfile.write(f"{len(data):x}\r\n".encode() + data + b"\r\n")
            self.wfile.flush()

        try:
            write(wav_header(STATE["engine"].sample_rate))
            item = first
            while item is not None and not isinstance(item, Exception):
                write(item)
                item = job.out.get()
            self.wfile.write(b"0\r\n\r\n")
            self.wfile.flush()
        except (BrokenPipeError, ConnectionResetError):
            job.cancelled.set()


def offline_for(engine: str, env=None) -> None:
    """VoxCPM2 never reaches Hugging Face: a file missing from the hub cache is an error, not a download (zero
    phone-home). Set before the first huggingface_hub import, which reads it once. Chatterbox keeps the environment
    the Stack gave it."""
    if engine in (VoxCPM2.id, HiggsV3.id):
        (os.environ if env is None else env)["HF_HUB_OFFLINE"] = "1"


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, required=True)
    parser.add_argument("--engine", default=ChatterboxTurbo.id, choices=sorted(ENGINES))
    parser.add_argument("--repo", required=True, help="the Hugging Face repository the Stack placed in the hub cache")
    args = parser.parse_args()
    offline_for(args.engine)
    threading.Thread(target=worker, args=(args.engine, args.repo), daemon=True).start()
    server = ThreadingHTTPServer((args.host, args.port), Handler)
    server.daemon_threads = True
    server.serve_forever()


if __name__ == "__main__":
    main()
