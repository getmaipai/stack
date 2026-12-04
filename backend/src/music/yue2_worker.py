# The Stack's song-with-words worker (YUE2-STACK-01, owner decision 2026-12-04). JSON lines on stdin and stdout, no port, the same
# line protocol as music_worker.py, so one service class drives both. It makes one song and exits: the model (about 9 GB resident)
# is loaded for that song and its memory goes back to the computer the moment the song is saved.
#
# Runtime: YuE2-3B, the 8-bit MLX port, in the music-gen environment (MLX, numpy, tiktoken, soundfile, mlx-whisper). The port's own
# three source files (generate.py, yue2_model.py, yue2_vae.py) are pinned model files in the model folder and are imported as shipped.
# This file adds only what the Stack needs around them:
#   1. no network: the Stack installs the pinned folder first, nothing is fetched here;
#   2. memory: MLX is limited to 36 GB and its buffer cache to 2 GB before anything loads (an uncapped run peaked at 61 GB, 2026-12-04);
#   3. progress by stage (load, plan, music, mix, save) from the port's own log lines;
#   4. the same AAC file every song is written as (48 kHz stereo, 256 kbps, faststart, no metadata) and the same sung-word check.
# Nothing is logged with a description, lyrics or audio: stderr carries the stage, a code and an exception type only.
import gc
import json
import math
import os
import re
import shutil
import subprocess
import sys
import tempfile
import threading
import time
from contextlib import redirect_stderr, redirect_stdout

os.environ.setdefault("HF_HUB_OFFLINE", "1")
os.environ.setdefault("TRANSFORMERS_OFFLINE", "1")
os.environ.setdefault("HF_HUB_DISABLE_TELEMETRY", "1")

SAMPLE_RATE = 48000
AAC_BITRATE = "256k"
MAX_TEXT_CHARS = 4000
FRAME_SECONDS = 0.04  # one semantic codec frame
MAX_FRAMES = 4500  # 180 s: the longest song this model is asked for
GIB = 1024 ** 3
MEMORY_LIMIT_GB = float(os.environ.get("YUE2_MEMORY_LIMIT_GB", "36"))
CACHE_LIMIT_GB = float(os.environ.get("YUE2_CACHE_LIMIT_GB", "2"))
PACKAGE = "8bit"

_real_out = sys.stdout
_current = {"id": None, "stage": None, "frames": MAX_FRAMES}


class TranscriptUnavailable(RuntimeError):
    pass


def emit(obj):
    _real_out.write(json.dumps(obj, separators=(",", ":")) + "\n")
    _real_out.flush()


def stage(name, fraction=None):
    event = {"id": _current["id"], "event": "stage", "stage": name}
    if fraction is not None:
        event["fraction"] = round(max(0.0, min(1.0, float(fraction))), 3)
    _current["stage"] = name
    emit(event)


_TOKENS = re.compile(r"^\[(abc|semantic)\] (\d+) tokens")
_STEP = re.compile(r"^\[nar\] step (\d+)/(\d+)")


def progress_from_log(message):
    """Turns one of the port's log lines into a stage event. The text of a line is never kept."""
    if message.startswith("[plan]"):
        stage("plan", 0.0)
        return
    found = _TOKENS.match(message)
    if found:
        count = int(found.group(2))
        if found.group(1) == "abc":
            stage("plan", min(0.95, count / 1500.0))
        else:
            stage("music", min(0.99, count / float(_current["frames"])))
        return
    if message.startswith("[semantic] prefix"):
        stage("plan", 1.0)
        return
    found = _STEP.match(message)
    if found:
        stage("mix", int(found.group(1)) / float(found.group(2)) * 0.9)
        return
    if message.startswith("[vae]"):
        stage("mix", 0.95)


def _text(value, name):
    text = (value or "").strip() if isinstance(value, str) else ""
    if len(text) > MAX_TEXT_CHARS:
        raise ValueError("%s is longer than %d characters" % (name, MAX_TEXT_CHARS))
    return text


def background_argv(argv):
    if os.path.exists("/usr/sbin/taskpolicy"):
        return ["/usr/sbin/taskpolicy", "-b", *argv]
    if shutil.which("nice"):
        return ["nice", "-n", "19", *argv]
    return argv


def _encode(wav_path, out_path, ffmpeg, title=None):
    args = [ffmpeg, "-nostdin", "-loglevel", "error", "-y", "-i", wav_path, "-map_metadata", "-1", "-vn", "-ac", "2", "-ar", str(SAMPLE_RATE), "-c:a", "aac", "-b:a", AAC_BITRATE, "-movflags", "+faststart"]
    if title:
        args += ["-metadata", "title=" + title[:200]]
    subprocess.run(background_argv(args + [out_path]), check=True)


def _transcribe(path, model_dir, language=None):
    if not model_dir or not os.path.isdir(model_dir) or not os.path.isfile(os.path.join(model_dir, "weights.npz")):
        raise TranscriptUnavailable("transcript unavailable")
    result_box = {}
    error_box = {}

    def infer():
        try:
            with open(os.devnull, "w") as quiet, redirect_stdout(quiet), redirect_stderr(quiet):
                import mlx_whisper

                result_box["result"] = mlx_whisper.transcribe(
                    path, path_or_hf_repo=model_dir, language=(language if isinstance(language, str) and language not in ("", "unknown") else None), word_timestamps=True,
                    condition_on_previous_text=False, hallucination_silence_threshold=2.0,
                    compression_ratio_threshold=2.0, no_speech_threshold=0.6,
                )
        except BaseException as error:  # noqa: BLE001
            error_box["error"] = error

    thread = threading.Thread(target=infer, daemon=True)
    thread.start()
    thread.join(120)
    if thread.is_alive() or error_box:
        raise TranscriptUnavailable("transcript unavailable")
    result = result_box.get("result")
    if not isinstance(result, dict) or not isinstance(result.get("text"), str) or not result["text"].strip():
        raise TranscriptUnavailable("transcript unavailable")
    return result["text"].strip()


def limit_memory():
    import mlx.core as mx

    mx.set_memory_limit(int(MEMORY_LIMIT_GB * GIB))
    mx.set_cache_limit(int(CACHE_LIMIT_GB * GIB))
    return mx


def style_of(request):
    """The port's [Tags] line: the caption as given, with tempo and key added only when the request names them and the caption does not."""
    caption = _text(request.get("caption"), "the description")
    extra = []
    if request.get("bpm") and not re.search(r"\bbpm\b", caption, re.I):
        extra.append("%d BPM" % int(request["bpm"]))
    if request.get("key") and request["key"].lower() not in caption.lower():
        extra.append(str(request["key"]))
    language = request.get("language")
    if isinstance(language, str) and language not in ("", "unknown") and language.lower() not in caption.lower():
        extra.append(language)
    return ", ".join([part for part in [caption] + extra if part])


def generate(request, workdir):
    if request.get("task") != "text2music" or request.get("instrumental"):
        raise ValueError("this engine makes new songs with words only")
    lyrics = _text(request.get("lyrics"), "the lyrics")
    style = style_of(request)
    if not lyrics or not style:
        raise ValueError("Describe the music (its style and mood), and give the lyrics.")
    root = request["ckpt_dir"]
    package = os.path.join(root, PACKAGE)
    if not os.path.isfile(os.path.join(root, "generate.py")) or not os.path.isfile(os.path.join(package, "model.safetensors")):
        raise FileNotFoundError("song model")
    seconds = float(request.get("duration_s") or 60)
    frames = max(250, min(MAX_FRAMES, int(math.ceil(seconds / FRAME_SECONDS))))
    _current["frames"] = frames
    stage("load")
    sys.path.insert(0, root)
    mx = limit_memory()
    import generate as port  # the pinned port, as shipped

    def log(message):
        progress_from_log(str(message))

    pipe = port.Yue2Pipeline(package, log=log)
    sampling = port.Sampling(**{**pipe.semantic_sampling.__dict__, "max_tokens": frames, "min_tokens": min(pipe.semantic_sampling.min_tokens, frames)})
    seed = int(request["seed"]) if request.get("seed") is not None else 831001
    stage("plan", 0.0)
    audio, _info = pipe(style, lyrics, cot="full", seed=seed, semantic_sampling=sampling)
    stage("save")
    wav = os.path.join(workdir, "song.wav")
    port.write_wav(wav, audio)
    duration = float(audio.shape[0]) / SAMPLE_RATE
    del audio, pipe
    gc.collect()
    mx.clear_cache()
    _encode(wav, request["output"], request["ffmpeg"], request.get("title"))
    transcript = None
    if request.get("transcribe"):
        transcript = _transcribe(request["output"], request.get("whisper_dir"), request.get("language"))
    return {"duration_s": round(duration, 2), "seed": seed, "task": "text2music", "lrc": None, **({"transcript": transcript} if transcript is not None else {})}


def run(request):
    started = time.time()
    workdir = tempfile.mkdtemp(prefix="yue2-", dir=request.get("workdir") or None)
    try:
        out = generate(request, workdir)
        import mlx.core as mx

        out.update(ms=int((time.time() - started) * 1000), peak_bytes=int(mx.get_peak_memory()))
        return out
    finally:
        shutil.rmtree(workdir, ignore_errors=True)


def classify(error):
    text = str(error)
    lowered = text.lower()
    if isinstance(error, MemoryError) or "out of memory" in lowered or "insufficient memory" in lowered or "kiogpucommandbuffercallbackerror" in lowered or "memory limit" in lowered:
        return "out_of_memory", "The computer ran out of memory while making the song. Close other big apps and try again."
    if isinstance(error, FileNotFoundError):
        return "model_missing", "The song model is not installed. Install it in Settings, Models and storage, then try again."
    if isinstance(error, ValueError):
        return "bad_request", text
    if isinstance(error, subprocess.CalledProcessError):
        return "failed", "The song could not be saved as a sound file. Try again; if it keeps failing, restart the Stack."
    return "failed", "The song could not be made (%s). Try again; if it keeps failing, restart the Stack." % type(error).__name__


def main():
    emit({"ready": True})
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            request = json.loads(line)
        except ValueError:
            continue
        if request.get("op") == "quit":
            break
        _current["id"] = request.get("id")
        try:
            emit({"id": request["id"], "ok": True, **run(request)})
        except BaseException as error:  # noqa: BLE001 - every failure becomes a reply
            if isinstance(error, (KeyboardInterrupt, SystemExit)):
                raise
            if isinstance(error, TranscriptUnavailable):
                code, message = "transcript_unavailable", "The song could not be checked. Make it again."
                try:
                    if os.path.exists(request.get("output", "")):
                        os.remove(request["output"])
                except OSError:
                    pass
            else:
                code, message = classify(error)
            sys.stderr.write("song worker: %s (%s) at %s\n" % (code, type(error).__name__, _current["stage"]))
            sys.stderr.flush()
            emit({"id": request.get("id"), "ok": False, "code": code, "error": message})
        # One song per process: the model's memory goes back as soon as the reply is out.
        break


if __name__ == "__main__":
    # The port prints to stdout in places; keep the protocol channel clean.
    sys.stdout = sys.stderr
    main()
