"""One-shot worker for the voice-conversion environment: voice isolation and converter training.

Run as `python -s voice_training_worker.py '<json job>'`. Every line on stdout that starts with `{` is one JSON message
(`{"event": "phase" | "progress" | "done" | "error", ...}`); anything else is noise. The job names the action:

  isolate  {"action": "isolate", "inputs": [wav...], "outputs": [wav...]}
           Keeps only the voice of each 44.1 kHz stereo wav (the htdemucs weights come from TORCH_HOME).
  train    {"action": "train", "source": dir, "work": dir, "name": str, "dataset": dir, "sample_rate": int, "epochs": int,
            "save_every": int, "batch_size": int, "pretrain_g": path, "pretrain_d": path, "cores": int}
           Runs the engine's own preprocess, extract, train and index steps in `work` and prints the result.

Nothing here knows a person's or a voice's name: the caller picks every value.
"""
import json
import os
import re
import shutil
import subprocess
import sys


def say(**message):
    print(json.dumps(message), flush=True)


def isolate(job):
    import soundfile as sf
    import torch
    from demucs.apply import apply_model
    from demucs.pretrained import get_model

    model = get_model("htdemucs")
    model.eval()
    vocals = model.sources.index("vocals")
    total = len(job["inputs"])
    for index, (source, target) in enumerate(zip(job["inputs"], job["outputs"])):
        say(event="progress", phase="isolate", fraction=index / max(total, 1))
        data, rate = sf.read(source, always_2d=True, dtype="float32")
        wav = torch.from_numpy(data.T)
        if wav.shape[0] == 1:
            wav = wav.repeat(2, 1)
        ref = wav.mean(0)
        wav = (wav - ref.mean()) / (ref.std() + 1e-8)
        with torch.no_grad():
            out = apply_model(model, wav[None], device="cpu", split=True, overlap=0.25, progress=False)[0]
        voice = (out[vocals] * (ref.std() + 1e-8) + ref.mean()).numpy().T
        sf.write(target, voice, rate, subtype="PCM_16")
    say(event="done")


def link(source, work):
    os.makedirs(os.path.join(work, "logs"), exist_ok=True)
    # The engine finds its logs beside the code it runs from, so the code is copied into the job's folder (it is small);
    # only the weights are linked.
    rvc = os.path.join(work, "rvc")
    if not os.path.exists(rvc):
        shutil.copytree(os.path.join(source, "rvc"), rvc, symlinks=True, ignore=shutil.ignore_patterns("models", "__pycache__"))
        os.symlink(os.path.join(source, "rvc", "models"), os.path.join(rvc, "models"))
    os.makedirs(os.path.join(work, "assets"), exist_ok=True)
    template = os.path.join(work, "assets", "config_template.json")
    if not os.path.exists(template):
        os.symlink(os.path.join(source, "assets", "config_template.json"), template)
    for name in ("mute", "mute_spin", "mute_spin-v2"):
        target = os.path.join(work, "logs", name)
        if not os.path.exists(target):
            os.symlink(os.path.join(source, "logs", name), target)


def run_step(args, work, phase, on_line=None):
    env = dict(os.environ, TORCH_FORCE_NO_WEIGHTS_ONLY_LOAD="1", KMP_DUPLICATE_LIB_OK="TRUE", PYTORCH_ENABLE_MPS_FALLBACK="1", PYTHONUNBUFFERED="1")
    say(event="phase", phase=phase)
    child = subprocess.Popen([sys.executable, "-s", *args], cwd=work, env=env, stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
    tail = []
    buffer = b""
    while True:
        chunk = child.stdout.read1(4096)
        if not chunk:
            break
        buffer += chunk
        parts = re.split(rb"[\r\n]", buffer)
        buffer = parts.pop()
        for part in parts:
            line = part.decode("utf-8", "replace").strip()
            if not line:
                continue
            tail.append(line)
            del tail[:-12]
            if on_line:
                on_line(line)
    if child.wait() != 0:
        raise RuntimeError("The %s step failed: %s" % (phase, " | ".join(tail[-4:])[:600]))


def train(job):
    work, name, source = job["work"], job["name"], job["source"]
    link(source, work)
    exp = os.path.join("logs", name)
    os.makedirs(os.path.join(work, exp), exist_ok=True)
    rate, cores, epochs = str(job["sample_rate"]), str(job["cores"]), int(job["epochs"])
    run_step(["rvc/train/preprocess/preprocess.py", exp, job["dataset"], rate, cores, "Automatic", "False", "3.0", "0.3", "none"], work, "preprocess")
    run_step(["rvc/train/extract/extract.py", exp, "rmvpe", cores, "0", rate, "contentvec", "None", "2"], work, "extract")

    last = [0]

    def progress(line):
        found = re.search(r"epoch=(\d+)", line)
        if found and int(found.group(1)) > last[0]:
            last[0] = int(found.group(1))
            say(event="progress", phase="train", fraction=min(last[0] / epochs, 1.0))

    run_step(["rvc/train/train.py", name, str(job["save_every"]), str(epochs), job["pretrain_g"], job["pretrain_d"], "0", str(job["batch_size"]), rate, "False", "True", "False", "False", "HiFi-GAN", "False"], work, "train", progress)
    run_step(["rvc/train/process/extract_index.py", exp, "Auto"], work, "index")
    folder = os.path.join(work, exp)
    checkpoints = []
    for file in os.listdir(folder):
        found = re.fullmatch(re.escape(name) + r"_(\d+)e_(\d+)s\.pth", file)
        if found:
            checkpoints.append({"epoch": int(found.group(1)), "file": os.path.join(folder, file)})
    checkpoints.sort(key=lambda item: item["epoch"])
    index = os.path.join(folder, name + ".index")
    if not checkpoints or not os.path.exists(index):
        raise RuntimeError("Training finished without a model file.")
    say(event="done", checkpoints=checkpoints, index=index)


def main():
    job = json.loads(sys.argv[1])
    try:
        {"isolate": isolate, "train": train}[job["action"]](job)
    except Exception as error:  # the caller shows this text to a person
        say(event="error", message=str(error)[:800])
        sys.exit(1)


main()
