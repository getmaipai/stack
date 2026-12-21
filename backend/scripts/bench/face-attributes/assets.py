"""Pinned model and dataset files. Every file is public and needs no account or token."""
import hashlib
import shutil
import subprocess
import urllib.request

HF = "https://huggingface.co"
MIVOLO_REV = "e8bdd8aec21ae468cbfe73b41f52550105ad8fbf"
MIVOLO_SRC_REV = "37475e3f8818b5f22448003feec3e64b01bfb188"
EMOTIEFF_REV = "8de2d590c5d6174cd6c381848db64da54daff46f"
YUNET_REV = "48b10fa505aeb51fbd127fc60a5c660040e823b7"
FAIRFACE_DATA_REV = "54d573cdb8b5af490ba8da9da2799628f6e5c496"
UTKFACE_REV = "ecceea6bbfaed3c9dd287e9cc034d0c6bfcd82d5"
FER_REV = "9c0267afc93fa4d4bfc05d7ff1108a04f72e8392"
# Official link from the authors' repository (joojs/fairface README).
FAIRFACE_DRIVE_ID = "11y0Wi3YQf21a_VcspUV4FwqzhMcfaVAB"

MIVOLO_FILES = ("config.json", "configuration_mivolo.py", "modeling_mivolo.py",
                "mivolo_image_processor.py", "preprocessor_config.json", "model.safetensors")

# key: (local path, url, revision, kind)
FILES = {
    **{f"mivolo/{name}": (f"mivolo_v2/{name}", f"{HF}/iitolstykh/mivolo_v2/resolve/{MIVOLO_REV}/{name}",
                          MIVOLO_REV, "model") for name in MIVOLO_FILES},
    "fairface": ("fairface/res34_fair_align_multi_7_20190809.pt",
                 f"https://drive.google.com/uc?id={FAIRFACE_DRIVE_ID}", FAIRFACE_DRIVE_ID, "model"),
    "emotieff": ("emotieff/enet_b0_8_va_mtl.onnx",
                 f"https://raw.githubusercontent.com/sb-ai-lab/EmotiEffLib/{EMOTIEFF_REV}/models/affectnet_emotions/onnx/enet_b0_8_va_mtl.onnx",
                 EMOTIEFF_REV, "model"),
    "yunet": ("yunet/face_detection_yunet_2023mar.onnx",
              f"https://media.githubusercontent.com/media/opencv/opencv_zoo/{YUNET_REV}/models/face_detection_yunet/face_detection_yunet_2023mar.onnx",
              YUNET_REV, "model"),
    "data/fairface": ("datasets/fairface_val_025.parquet",
                      f"{HF}/datasets/HuggingFaceM4/FairFace/resolve/{FAIRFACE_DATA_REV}/0.25/validation-00000-of-00001-951dbd63c8724ee1.parquet",
                      FAIRFACE_DATA_REV, "dataset"),
    **{f"data/utkface{i}": (f"datasets/utkface-{i}.parquet",
                            f"{HF}/datasets/nu-delta/utkface/resolve/{UTKFACE_REV}/data/train-{i:05d}-of-00003.parquet",
                            UTKFACE_REV, "dataset") for i in range(3)},
    "data/fer2013": ("datasets/fer2013_test.parquet",
                     f"{HF}/datasets/AutumnQiu/fer2013/resolve/{FER_REV}/data/test-00000-of-00001.parquet",
                     FER_REV, "dataset"),
}

# sha256 of the model files as first downloaded; a different file stops the run.
MODEL_SHA256 = {
    "mivolo/config.json": "aa273722873361e4e77b0cea20d02311eb5bf39e521d8a09c66a5365d4ec4e9c",
    "mivolo/configuration_mivolo.py": "57f3d4192625d1d1d73c60ba8777de24a1a868455e90e889e68eeb84c4b14ff9",
    "mivolo/modeling_mivolo.py": "051b3b83cc1829d1d646dde2a0d65b73847afb34841c27cf61dfbdd79c7c8f4b",
    "mivolo/mivolo_image_processor.py": "2e553f2b7f80223061f957e6d0ad6df009d5c5904b81836777701dce622d6311",
    "mivolo/preprocessor_config.json": "e89b04cf5516faf28a434f5ee098281ef5d0e52c942b5d85b240bf89be32c567",
    "mivolo/model.safetensors": "96efb47051c038ebeec74b73b4253c5fd000433e5afcab7deee0bd8f3fa7bf18",
    "fairface": "37f2e74c0e7da196f8edd7dae0c88cffdbef7923beebebcc27381f0ad0fdb2c1",
    "emotieff": "c43e056ad388d4a8dc911832b8291435b2af537f967e5870ebd731574ec7e812",
    "yunet": "8f2383e4dd3cfbb4553ea8718107fc0423210dc964f9f4280604804ed2552fa4",
}


def sha256(path):
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for block in iter(lambda: handle.read(1 << 20), b""):
            digest.update(block)
    return digest.hexdigest()


def fetch(url, target):
    target.parent.mkdir(parents=True, exist_ok=True)
    partial = target.with_name(target.name + ".part")
    if "drive.google.com" in url:
        import gdown
        if not gdown.download(url, str(partial), quiet=True):
            raise RuntimeError(f"Google Drive refused {url}; try again later")
    else:
        with urllib.request.urlopen(url, timeout=120) as response, partial.open("wb") as out:
            shutil.copyfileobj(response, out)
    partial.replace(target)


def fetch_source(root):
    """The MiVOLO library the model code imports, checked out at one commit."""
    source = root / "mivolo-src"
    if not source.exists():
        subprocess.run(["git", "clone", "-q", "https://github.com/WildChlamydia/MiVOLO.git", str(source)], check=True)
    subprocess.run(["git", "-C", str(source), "checkout", "-q", "--detach", MIVOLO_SRC_REV], check=True)
    return {"url": "https://github.com/WildChlamydia/MiVOLO", "revision": MIVOLO_SRC_REV, "kind": "source"}


def fetch_all(root):
    records = {"mivolo-src": fetch_source(root)}
    for key, (relative, url, revision, kind) in FILES.items():
        target = root / relative
        if not target.exists():
            print(f"downloading {key}", flush=True)
            fetch(url, target)
        found = sha256(target)
        if MODEL_SHA256.get(key, found) != found:
            raise RuntimeError(f"{target} does not match its pinned sha256; delete it and run again")
        records[key] = {"url": url, "revision": revision, "kind": kind, "path": relative,
                        "size": target.stat().st_size, "sha256": found}
    return records
