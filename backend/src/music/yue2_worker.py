# The Stack's song-with-words worker (YUE2-STACK-01, owner decision 2026-12-04; YUE2CPP-01 moved it from the MLX port to yue2.cpp). JSON lines on
# stdin and stdout, no port, the same line protocol as music_worker.py, so one service class drives both. It makes one song and exits: the model
# (about 8 GB at its peak) is held by a child process for that song and its memory goes back to the computer the moment the song is saved.
#
# Runtime: yue2.cpp's `yue-synth` (GGUF Q8_0 backbone, F32 VAE), built from pinned source (packs/yue2-3b-q8-gguf/yue2cpp.ts). Everything that is
# specific to the model (the style line and its heavy-genre hint, the request file, the argument list) is made by the Stack's TypeScript and
# arrives as `synth` in the request: this file only runs it. It adds what the Stack needs around the tool:
#   1. no network: nothing is fetched here, the Stack installed and checked every file first;
#   2. memory: the tool runs under `/usr/bin/time -l`, whose "peak memory footprint" line is the number reported back (the governor's admission is
#      measured against it);
#   3. progress by stage (plan, music, mix, save) from the tool's own log lines;
#   4. the same AAC file every song is written as (48 kHz stereo, 256 kbps, faststart, no metadata) and the same sung-word check (mlx-whisper).
# Nothing is logged with a description, lyrics or audio: stderr carries the stage, a code and an exception type only.
import json
import os
import re
import shutil
import subprocess
import sys
import threading
import time
import wave
from contextlib import redirect_stderr, redirect_stdout
from finish_audio import finish_encode

os.environ.setdefault("HF_HUB_OFFLINE", "1")
os.environ.setdefault("TRANSFORMERS_OFFLINE", "1")
os.environ.setdefault("HF_HUB_DISABLE_TELEMETRY", "1")

SAMPLE_RATE = 48000
AAC_BITRATE = "256k"

_real_out = sys.stdout
_current = {"id": None, "stage": None}


class TranscriptUnavailable(RuntimeError):
    pass


class SynthFailed(RuntimeError):
    def __init__(self, code, message):
        RuntimeError.__init__(self, message)
        self.code = code


def emit(obj):
    _real_out.write(json.dumps(obj, separators=(",", ":")) + "\n")
    _real_out.flush()


def stage(name, fraction=None):
    event = {"id": _current["id"], "event": "stage", "stage": name}
    if fraction is not None:
        event["fraction"] = round(max(0.0, min(1.0, float(fraction))), 3)
    _current["stage"] = name
    emit(event)


_SCORE = re.compile(r"^\[AR\] Score (\d+)/(\d+)")
_SCORE_DONE = re.compile(r"^\[AR\] Score song \d+: \d+ tokens")
_SEMANTIC = re.compile(r"^\[AR\] Semantic (\d+)/(\d+)")
_NAR_STEP = re.compile(r"^\[NAR\] Step (\d+)/(\d+)")


def progress_from_log(message):
    """Turns one of yue2.cpp's log lines into a stage event. The text of a line is never kept."""
    found = _SCORE.match(message)
    if found:
        stage("plan", min(0.95, int(found.group(1)) / float(max(1, int(found.group(2)))) * 0.95))
        return
    if _SCORE_DONE.match(message):
        stage("plan", 1.0)
        return
    found = _SEMANTIC.match(message)
    if found:
        stage("music", min(0.99, int(found.group(1)) / float(max(1, int(found.group(2))))))
        return
    found = _NAR_STEP.match(message)
    if found:
        stage("mix", int(found.group(1)) / float(max(1, int(found.group(2)))) * 0.9)
        return
    if message.startswith("[VAE] Tiled decode"):
        stage("mix", 0.95)


_PEAK = re.compile(r"^\s*(\d+)\s+peak memory footprint", re.M)


def peak_from_time_output(text):
    """The process's peak memory footprint in bytes from `/usr/bin/time -l`'s report, or None when the report has no such line."""
    found = _PEAK.search(text or "")
    return int(found.group(1)) if found else None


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
    return finish_encode(wav_path, out_path, ffmpeg, _current.get("finish"), args, background_argv)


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


def run_synth(synth):
    """Runs the tool the Stack described and returns its peak memory in bytes (None when the platform has no reader). The tool's log is read line by line
    for stages and dropped; only its last line is kept, to tell a full memory from any other failure."""
    argv = synth["argv"]
    if not isinstance(argv, list) or not argv or not all(isinstance(item, str) for item in argv):
        raise ValueError("no song engine was named")
    if not os.path.isfile(argv[2] if argv[0].endswith("/time") else argv[0]):
        raise FileNotFoundError("song engine")
    child = subprocess.Popen(argv, cwd=synth.get("workdir") or None, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE, text=True, errors="replace")
    tail = []
    report = []
    in_report = False
    for line in child.stderr:
        line = line.rstrip("\n")
        # `/usr/bin/time -l` writes its report after the tool exits: the first line of it is "<n> real <n> user <n> sys".
        if in_report or re.match(r"^\s*[\d.]+\s+real\s+[\d.]+\s+user", line):
            in_report = True
            report.append(line)
            continue
        progress_from_log(line)
        if line.strip():
            tail.append(line)
            del tail[:-3]
    code = child.wait()
    if code != 0:
        text = " ".join(tail).lower()
        if "out of memory" in text or "insufficient memory" in text or "failed to allocate" in text or "kiogpucommandbuffercallbackerror" in text:
            raise MemoryError("out of memory")
        raise SynthFailed("failed", "The song could not be made (the song engine exited with code %d). Try again; if it keeps failing, restart the Stack." % code)
    return peak_from_time_output("\n".join(report))


def wav_seconds(path):
    with wave.open(path, "rb") as source:
        return source.getnframes() / float(source.getframerate())


def generate(request, workdir):
    if request.get("task") != "text2music" or request.get("instrumental"):
        raise ValueError("this engine makes new songs with words only")
    synth = request.get("synth")
    if not isinstance(synth, dict):
        raise ValueError("no song engine was named")
    wav = synth["out"]
    stage("load")
    peak = run_synth(synth)
    if not os.path.isfile(wav):
        raise SynthFailed("failed", "The song could not be made (the song engine wrote no sound). Try again; if it keeps failing, restart the Stack.")
    stage("save")
    duration = wav_seconds(wav)
    loudness = _encode(wav, request["output"], request["ffmpeg"], request.get("title"))
    transcript = None
    if request.get("transcribe"):
        transcript = _transcribe(request["output"], request.get("whisper_dir"), request.get("language"))
    return {"duration_s": round(duration, 2), "seed": request.get("seed"), "task": "text2music", "lrc": None, "peak_bytes": peak, **({"lufs": loudness["lufs"], "true_peak_db": loudness["true_peak_db"]} if loudness else {}), **({"transcript": transcript} if transcript is not None else {})}


def run(request):
    started = time.time()
    _current["finish"] = request.get("finish")
    workdir = (request.get("synth") or {}).get("workdir")
    try:
        out = generate(request, workdir)
        out["ms"] = int((time.time() - started) * 1000)
        return out
    finally:
        # The request file holds the song's words: it goes with the folder the moment the song is saved or has failed.
        if workdir:
            shutil.rmtree(workdir, ignore_errors=True)


def classify(error):
    text = str(error)
    lowered = text.lower()
    if isinstance(error, MemoryError) or "out of memory" in lowered or "insufficient memory" in lowered:
        return "out_of_memory", "The computer ran out of memory while making the song. Close other big apps and try again."
    if isinstance(error, FileNotFoundError):
        return "model_missing", "The song model is not installed. Install it in Settings, Models and storage, then try again."
    if isinstance(error, ValueError):
        return "bad_request", text
    if isinstance(error, SynthFailed):
        return error.code, text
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
    # The tool's text goes to a pipe this file reads; keep the protocol channel clean.
    sys.stdout = sys.stderr
    main()
