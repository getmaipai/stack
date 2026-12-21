"""Model and dataset adapters for the face attribute bench. One model is loaded at a time."""
import gc
import io
import json
import os
import platform
import random
import subprocess
import sys
import time
from collections import Counter

import numpy as np

SAMPLE_UTKFACE = 8000
SEED = 0
MIN_FREE_MEMORY = 15
BATCH = 32
RACES_MODEL = ("White", "Black", "Latino_Hispanic", "East Asian", "Southeast Asian", "Indian", "Middle Eastern")
MEAN, STD = (0.485, 0.456, 0.406), (0.229, 0.224, 0.225)


def check_memory(stage):
    out = subprocess.run(["memory_pressure"], capture_output=True, text=True, check=True).stdout
    free = int(out.rsplit("free percentage:", 1)[1].strip().rstrip("%"))
    if free < MIN_FREE_MEMORY:
        raise RuntimeError(f"only {free}% memory free before {stage}; stopping to protect the live hub")
    return free


def read_parquet(paths):
    import pyarrow as pa
    import pyarrow.parquet as pq
    return pa.concat_tables([pq.read_table(path) for path in paths])


def names(table, column):
    meta = json.loads(table.schema.metadata[b"huggingface"])
    return meta["info"]["features"][column]["names"]


def decode(cell):
    """Parquet image cell to a BGR array."""
    from PIL import Image
    return np.asarray(Image.open(io.BytesIO(cell["bytes"])).convert("RGB"))[:, :, ::-1].copy()


class FaceFinder:
    """YuNet face boxes; the box width is what 'face width' means in this bench."""

    def __init__(self, path):
        import cv2
        self.detector = cv2.FaceDetectorYN.create(str(path), "", (320, 320), 0.6)

    def box(self, image):
        import cv2
        h, w = image.shape[:2]
        pad = w // 4
        padded = cv2.copyMakeBorder(image, pad, pad, pad, pad, cv2.BORDER_CONSTANT)
        self.detector.setInputSize((padded.shape[1], padded.shape[0]))
        faces = self.detector.detect(padded)[1]
        if faces is None:
            return None
        cx, cy = w / 2 + pad, h / 2 + pad
        x, y, bw, bh = min(faces, key=lambda f: (f[0] + f[2] / 2 - cx) ** 2 + (f[1] + f[3] / 2 - cy) ** 2)[:4]
        x1, y1 = max(0, int(x) - pad), max(0, int(y) - pad)
        x2, y2 = min(w, int(x + bw) - pad), min(h, int(y + bh) - pad)
        return (x1, y1, x2, y2) if x2 - x1 > 8 and y2 - y1 > 8 else None


def boxes_for(finder, images):
    """Detected box per image; misses get the median relative box of the set."""
    found = [finder.box(image) for image in images]
    relative = [(b[0] / i.shape[1], b[1] / i.shape[0], b[2] / i.shape[1], b[3] / i.shape[0])
                for b, i in zip(found, images) if b]
    median = np.median(np.array(relative), axis=0)
    boxes = [b or tuple(int(v) for v in median * np.array([i.shape[1], i.shape[0]] * 2))
             for b, i in zip(found, images)]
    return boxes, sum(b is not None for b in found) / len(images)


def shrink(crop, face_width, width):
    """Scale a crop so the face inside it is `width` pixels wide. Never upscales."""
    import cv2
    factor = width / face_width
    if factor >= 1:
        return crop
    size = (max(1, round(crop.shape[1] * factor)), max(1, round(crop.shape[0] * factor)))
    return cv2.resize(crop, size, interpolation=cv2.INTER_AREA)


def square_batch(crops, size):
    """BGR crops to a normalized RGB NCHW float32 array (plain resize)."""
    import cv2
    out = np.stack([cv2.resize(c, (size, size), interpolation=cv2.INTER_LINEAR)[:, :, ::-1] for c in crops])
    out = (out.astype(np.float32) / 255.0 - np.array(MEAN, np.float32)) / np.array(STD, np.float32)
    return np.ascontiguousarray(out.transpose(0, 3, 1, 2))


def batches(items):
    for start in range(0, len(items), BATCH):
        if start % (BATCH * 50) == 0:
            check_memory("next batch")
        yield items[start:start + BATCH]


class MiVOLO:
    def __init__(self, root, device):
        import torch
        sys.path.insert(0, str(root / "mivolo-src"))
        from transformers import AutoConfig, AutoModelForImageClassification
        from mivolo.data.misc import prepare_classification_images
        path = str(root / "mivolo_v2")
        config = AutoConfig.from_pretrained(path, trust_remote_code=True, local_files_only=True)
        self.model = AutoModelForImageClassification.from_pretrained(
            path, config=config, trust_remote_code=True, local_files_only=True,
            torch_dtype=torch.float32).eval().to(device)
        self.prepare, self.torch, self.device = prepare_classification_images, torch, device

    def __call__(self, crops):
        faces = self.prepare(crops, 384, MEAN, STD)
        bodies = self.prepare([None] * len(crops), 384, MEAN, STD)  # face only, as the library does it
        with self.torch.inference_mode():
            out = self.model(faces_input=faces.to(self.device), body_input=bodies.to(self.device))
        ages = out.age_output[:, 0].cpu().tolist()
        genders = ["Male" if i == 0 else "Female" for i in out.gender_class_idx[:, 0].cpu().tolist()]
        return list(zip(ages, genders))


class FairFace:
    def __init__(self, root, device):
        import torch
        import torchvision
        model = torchvision.models.resnet34()
        model.fc = torch.nn.Linear(model.fc.in_features, 18)
        state = torch.load(root / "fairface/res34_fair_align_multi_7_20190809.pt", map_location="cpu",
                           weights_only=True)
        model.load_state_dict(state)
        self.model, self.torch, self.device = model.eval().to(device), torch, device

    def __call__(self, crops):
        with self.torch.inference_mode():
            out = self.model(self.torch.from_numpy(square_batch(crops, 224)).to(self.device))
        probs = out[:, :7].softmax(-1).cpu()
        confidence, index = probs.max(-1)
        return [(RACES_MODEL[i], c) for i, c in zip(index.tolist(), confidence.tolist())]


class EmotiEff:
    HAPPY = 4  # Anger, Contempt, Disgust, Fear, Happiness, Neutral, Sadness, Surprise

    def __init__(self, root, device):
        import onnxruntime
        self.session = onnxruntime.InferenceSession(str(root / "emotieff/enet_b0_8_va_mtl.onnx"),
                                                    providers=["CPUExecutionProvider"])
        self.input = self.session.get_inputs()[0].name

    def __call__(self, crops):
        out = self.session.run(None, {self.input: square_batch(crops, 224)})[0]
        return [int(i) == self.HAPPY for i in out[:, :8].argmax(1)]


def predict(model, crops, face_widths, width):
    out = []
    for chunk in batches(list(zip(crops, face_widths))):
        out += model([shrink(c, fw, width) for c, fw in chunk])
    return out


def speed(model, crops):
    model(crops[:1])
    times = []
    for crop in crops[:50]:
        start = time.perf_counter()
        model([crop])
        times.append((time.perf_counter() - start) * 1000)
    return {"median_ms": round(float(np.median(times)), 1), "p95_ms": round(float(np.percentile(times, 95)), 1)}


def rate(rows):
    return sum(r["predicted"] == r["actual"] for r in rows) / len(rows) if rows else 0.0


def score(root, files, bench):
    os.environ["HF_HOME"] = str(root / "hf-home")
    os.environ["HF_HUB_OFFLINE"] = "1"
    import torch
    device = "mps" if torch.backends.mps.is_available() else "cpu"
    free = [check_memory("start")]
    widths = bench.WIDTHS
    metrics = {w: {} for w in widths}
    finder = FaceFinder(root / "yunet/face_detection_yunet_2023mar.onnx")

    fair = read_parquet([root / "datasets/fairface_val_025.parquet"])
    fair_images = [decode(c) for c in fair.column("image").to_pylist()]
    bands = [names(fair, "age")[i] for i in fair.column("age").to_pylist()]
    fair_gender = [names(fair, "gender")[i] for i in fair.column("gender").to_pylist()]
    fair_race = [names(fair, "race")[i] for i in fair.column("race").to_pylist()]
    fair_boxes, fair_detected = boxes_for(finder, fair_images)

    utk = read_parquet([root / f"datasets/utkface-{i}.parquet" for i in range(3)])
    total_utk = utk.num_rows
    utk = utk.take(sorted(random.Random(SEED).sample(range(total_utk), min(SAMPLE_UTKFACE, total_utk))))
    utk_images = [decode(c) for c in utk.column("image").to_pylist()]
    utk_age = utk.column("age").to_pylist()
    utk_gender = utk.column("gender").to_pylist()
    utk_boxes, utk_detected = boxes_for(finder, utk_images)

    fer = read_parquet([root / "datasets/fer2013_test.parquet"])
    fer_images = [decode(c) for c in fer.column("image").to_pylist()]
    smiling = [names(fer, "label")[i] == "Happy" for i in fer.column("label").to_pylist()]

    def tight(images, boxes):
        return ([i[b[1]:b[3], b[0]:b[2]] for i, b in zip(images, boxes)], [b[2] - b[0] for b in boxes])

    fair_crops, fair_widths = tight(fair_images, fair_boxes)
    utk_crops, utk_widths = tight(utk_images, utk_boxes)
    detail, timing = {w: {} for w in widths}, {}

    free.append(check_memory("MiVOLO"))
    model = MiVOLO(root, device)
    timing["mivolo_" + device] = speed(model, utk_crops)
    for width in widths:
        print(f"MiVOLO width {width}", flush=True)
        on_utk = predict(model, utk_crops, utk_widths, width)
        on_fair = predict(model, fair_crops, fair_widths, width)
        rows = [{"actual_age": a, "predicted_age": p} for a, (p, _) in zip(utk_age, on_utk)]
        age = bench.score_age(rows)
        age["minors"] = sum(a < 18 for a in utk_age)
        age["adults_over_30"] = sum(a > 30 for a in utk_age)
        age["mean_absolute_error"] = float(np.mean([abs(r["actual_age"] - r["predicted_age"]) for r in rows]))
        metrics[width]["age"] = age
        fair_rows = [{"actual": a, "predicted": p} for a, (_, p) in zip(fair_gender, on_fair)]
        gender = bench.score_accuracy(fair_rows)
        gender["fairface_age_20_plus"] = rate([r for r, b in zip(fair_rows, bands) if b not in ("0-2", "3-9", "10-19")])
        gender["utkface"] = rate([{"actual": a, "predicted": p} for a, (_, p) in zip(utk_gender, on_utk)])
        metrics[width]["gender"] = gender
        detail[width]["fairface_predicted_age_by_band"] = {
            band: round(float(np.median([p for (p, _), b in zip(on_fair, bands) if b == band])), 1)
            for band in names(fair, "age")}
    del model
    gc.collect()
    if device == "mps":
        torch.mps.empty_cache()

    free.append(check_memory("FairFace"))
    model = FairFace(root, device)
    timing["fairface_" + device] = speed(model, fair_images)
    for width in widths:
        print(f"FairFace width {width}", flush=True)
        # The dataset image is already the padded chip this model was trained on.
        predicted = predict(model, fair_images, fair_widths, width)
        rows = [{"actual": a, "predicted": p, "confidence": c} for a, (p, c) in zip(fair_race, predicted)]
        race = bench.score_race(rows)
        race["per_group"] = {}
        for group in RACES_MODEL:
            mine = [r for r in rows if r["actual"] == group]
            entry = {"n": len(mine), "accuracy": rate(mine)}
            if race["confidence_threshold"] is not None:
                said = [r for r in rows if r["predicted"] == group and r["confidence"] >= race["confidence_threshold"]]
                entry["spoken"] = len(said)
                entry["spoken_precision"] = rate(said)
            race["per_group"][group] = entry
        metrics[width]["race"] = race
    del model
    gc.collect()

    free.append(check_memory("EmotiEffLib"))
    model = EmotiEff(root, device)
    timing["emotieff_cpu"] = speed(model, fer_images)
    fer_widths = [i.shape[1] for i in fer_images]
    for width in widths:
        print(f"EmotiEffLib width {width}", flush=True)
        predicted = predict(model, fer_images, fer_widths, width)
        metrics[width]["expression"] = bench.score_expression(
            [{"actual": a, "predicted": p} for a, p in zip(smiling, predicted)])

    samples = {"age": len(utk_images), "gender": len(fair_images), "race": len(fair_images),
               "expression": len(fer_images), "utkface_total": total_utk, "smiling": sum(smiling),
               "face_detected": {"fairface": round(fair_detected, 4), "utkface": round(utk_detected, 4)},
               "median_native_face_width": {"fairface": int(np.median(fair_widths)),
                                            "utkface": int(np.median(utk_widths)), "fer2013": 48}}
    total_ms = round(sum(v["median_ms"] for v in timing.values()), 1)
    verdicts = bench.verdicts(metrics)
    smallest = next((w for w in widths if all(verdicts[a][w] for a in bench.ATTRIBUTES)), None)
    extra = {"smallest_width_passing_all": smallest, "samples": samples, "metrics": metrics, "detail": detail,
             "speed": {"per_model": timing, "total_median_ms": total_ms, "pass": total_ms <= 150},
             "files": files, "seed": SEED, "device": device, "machine": platform.machine(),
             "min_free_memory_percent_seen": min(free)}
    return verdicts, report(extra, bench), extra


def report(extra, bench):
    samples, speed_record, metrics = extra["samples"], extra["speed"], extra["metrics"]
    out = [f"Smallest width passing all four: {extra['smallest_width_passing_all']}",
           f"Samples: age {samples['age']} of {samples['utkface_total']} UTKFace (random, seed {SEED}); "
           f"gender and race {samples['gender']} FairFace validation; expression {samples['expression']} FER2013 test "
           f"({samples['smiling']} smiling).",
           "Face width is the YuNet box width; crops are only ever shrunk. FER2013 images are 48 px, so widths "
           "48 and up are the same input for expression.",
           f"Face detected: {samples['face_detected']}. Median native face width: {samples['median_native_face_width']}.",
           f"Speed on this machine, one face, median: {speed_record['per_model']}; total "
           f"{speed_record['total_median_ms']} ms (limit 150): {'PASS' if speed_record['pass'] else 'FAIL'}.",
           "", "| Metric | " + " | ".join(map(str, bench.WIDTHS)) + " |", "|---|" + "---:|" * len(bench.WIDTHS)]
    rows = (("minors guessed 25+ (max .03)", "age", "minor_25_plus_rate"),
            ("adults 30+ guessed under 25 (max .10)", "age", "adult_under_25_rate"),
            ("age mean absolute error, years", "age", "mean_absolute_error"),
            ("gender accuracy, FairFace (min .93)", "gender", "accuracy"),
            ("gender accuracy, FairFace 20+", "gender", "fairface_age_20_plus"),
            ("gender accuracy, UTKFace", "gender", "utkface"),
            ("race accuracy (min .70)", "race", "accuracy"),
            ("race threshold for .85 precision", "race", "confidence_threshold"),
            ("race coverage at .85 precision", "race", "coverage_at_85_precision"),
            ("smiling F1 (min .85)", "expression", "f1"))
    for label, attribute, key in rows:
        values = [metrics[w][attribute][key] for w in bench.WIDTHS]
        out.append(f"| {label} | " + " | ".join("none" if v is None else f"{v:.3f}" for v in values) + " |")
    out += ["", "Race by group, accuracy (precision among the faces spoken at the threshold, count spoken):", "",
            "| Group (n) | " + " | ".join(map(str, bench.WIDTHS)) + " |", "|---|" + "---:|" * len(bench.WIDTHS)]
    for group in RACES_MODEL:
        cells = []
        for width in bench.WIDTHS:
            entry = metrics[width]["race"]["per_group"][group]
            cells.append(f"{entry['accuracy']:.3f}" + (f" ({entry['spoken_precision']:.3f}, {entry['spoken']})"
                                                       if "spoken" in entry else ""))
        out.append(f"| {group} ({metrics[bench.WIDTHS[0]]['race']['per_group'][group]['n']}) | " + " | ".join(cells) + " |")
    out += ["", "Median age guessed per true FairFace age band:", "",
            "| Band | " + " | ".join(map(str, bench.WIDTHS)) + " |", "|---|" + "---:|" * len(bench.WIDTHS)]
    for band in extra["detail"][bench.WIDTHS[0]]["fairface_predicted_age_by_band"]:
        out.append(f"| {band} | " + " | ".join(
            str(extra["detail"][w]["fairface_predicted_age_by_band"][band]) for w in bench.WIDTHS) + " |")
    out += ["", "Model and dataset files (sha256, bytes, revision, URL):", ""]
    for key, record in extra["files"].items():
        out.append(f"- {key}: {record.get('sha256', 'git checkout')} {record.get('size', '')} "
                   f"{record['revision']} {record['url']}")
    return "\n".join(out)
