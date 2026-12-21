"""Voice conversion after speech: a long-lived worker that changes a rendered line into a trained voice (RVC, through the
Applio engine at a pinned commit). The models load once; each job is one line of JSON on stdin and one line of JSON on stdout.

  argv: <engine root>            (holds `rvc/` and `rvc/models/{predictors,embedders}` with the pinned weights)
  job:  {"id","input","output","model","index"|null,"index_rate","protect","pitch"}   (all paths absolute)
  out:  {"ready":true} once, then {"id","ok":true} or {"id","ok":false,"error"} per job

The output WAV keeps the input's sample rate (16-bit mono), so it can replace the engine's audio in place. The voice model
file is loaded with torch's weights-only loader (Applio's `load_model`), so a model file cannot run code."""
import json
import os
import sys


def main() -> None:
    root = os.path.abspath(sys.argv[1])
    # The libraries print progress to stdout; keep the real stdout for the protocol alone.
    protocol = os.fdopen(os.dup(1), "w", buffering=1)
    os.dup2(2, 1)
    sys.stdout = sys.stderr
    os.chdir(root)
    sys.path.insert(0, root)

    import soundfile
    import soxr
    from rvc.infer.infer import VoiceConverter

    converter = VoiceConverter()
    protocol.write(json.dumps({"ready": True}) + "\n")
    for line in sys.stdin:
        if not line.strip():
            continue
        job = {}
        try:
            job = json.loads(line)
            rate = soundfile.info(job["input"]).samplerate
            if os.path.exists(job["output"]):
                os.remove(job["output"])
            converter.convert_audio(
                job["input"], job["output"], job["model"], job.get("index") or "",
                pitch=int(job.get("pitch", 0)), f0_method="rmvpe",
                index_rate=float(job.get("index_rate", 0.5)), protect=float(job.get("protect", 0.33)),
            )
            # Applio reports a failed conversion by printing it and writing nothing.
            if not os.path.exists(job["output"]):
                raise RuntimeError("the voice model could not convert this line")
            audio, converted_rate = soundfile.read(job["output"], dtype="float32", always_2d=True)
            mono = audio.mean(axis=1)
            if converted_rate != rate:
                mono = soxr.resample(mono, converted_rate, rate)
            soundfile.write(job["output"], mono, rate, subtype="PCM_16", format="WAV")
            protocol.write(json.dumps({"id": job["id"], "ok": True}) + "\n")
        except Exception as error:  # one bad job never ends the worker
            protocol.write(json.dumps({"id": job.get("id"), "ok": False, "error": str(error)[:300]}) + "\n")


if __name__ == "__main__":
    main()
