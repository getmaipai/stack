"""Shared two-pass ffmpeg loudness finish for Stack song workers."""
import json
import re
import subprocess


_MEASUREMENT = re.compile(r"\{\s*\"input_i\".*?\}", re.S)


def finish_encode(wav_path, out_path, ffmpeg, target, encode_args, background_argv):
    """Encode with a pack target; with no target run the original encode args unchanged."""
    if not isinstance(target, dict) or target.get("lufs") is None or target.get("true_peak_db") is None:
        subprocess.run(background_argv(encode_args + [out_path]), check=True)
        return None

    lufs = float(target["lufs"])
    peak = float(target["true_peak_db"])
    prefix = [ffmpeg, "-nostdin", "-hide_banner", "-loglevel", "info", "-y", "-i", wav_path]  # loudnorm prints its report at info level
    measured = subprocess.run(
        background_argv(prefix + ["-af", "loudnorm=I=%g:TP=%g:LRA=11:print_format=json" % (lufs, peak), "-f", "null", "-"]),
        check=True, capture_output=True, text=True,
    )
    match = _MEASUREMENT.search(measured.stderr)
    if not match:
        raise RuntimeError("loudnorm printed no measurement")
    values = json.loads(match.group(0))
    filt = ("loudnorm=I=%g:TP=%g:LRA=11:measured_I=%s:measured_TP=%s:measured_LRA=%s:measured_thresh=%s:offset=%s:linear=true:print_format=json"
            % (lufs, peak, values["input_i"], values["input_tp"], values["input_lra"], values["input_thresh"], values["target_offset"]))
    encode = list(encode_args[0:7]) + ["-af", filt] + list(encode_args[7:])
    encode[encode.index("-loglevel") + 1] = "info"  # the final measurement is printed at info level
    done = subprocess.run(background_argv(encode + [out_path]), check=True, capture_output=True, text=True)
    final_match = _MEASUREMENT.search(done.stderr)
    final = json.loads(final_match.group(0)) if final_match else values
    return {"lufs": round(float(final["output_i"]), 2), "true_peak_db": round(float(final["output_tp"]), 2)}
