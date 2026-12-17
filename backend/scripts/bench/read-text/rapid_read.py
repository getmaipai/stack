#!/usr/bin/env python3
"""Read pictures with RapidOCR for the PERCEPT-05 text reader bench.

Prints one recognized line per picture, separated by a line holding only
---IMAGE--- so the TypeScript runner can split results per file.

Usage: python rapid_read.py <image_dir> [model_root_dir]

Recognition model: latin_PP-OCRv5_rec_mobile (PP-OCRv5). It is the RapidOCR
recognition model trained for Latin scripts and handles accented characters
(ñ á é ã ç õ) used in Spanish and Brazilian Portuguese. Model files are
downloaded into model_root_dir when missing; default is
~/scratch/maipai-weights/percept-read-text/models/.
"""

import sys
from pathlib import Path


def main() -> None:
    if len(sys.argv) < 2:
        sys.stderr.write(
            "rapid_read: usage: rapid_read.py <image_dir> [model_root_dir]. "
            "Pass the folder that holds the bench PNGs first.\n")
        sys.exit(1)

    image_dir = Path(sys.argv[1])
    model_root = Path(sys.argv[2]) if len(sys.argv) > 2 else (
        Path.home() / "scratch/maipai-weights/percept-read-text/models")
    model_root.mkdir(parents=True, exist_ok=True)

    images = sorted(image_dir.glob("*.png"))
    if not images:
        sys.stderr.write(
            f"rapid_read: no PNG files found in {image_dir}. "
            "Run make_images.py first to generate the bench pictures.\n")
        sys.exit(1)

    try:
        from rapidocr import RapidOCR
        from rapidocr.utils.typings import ModelType, OCRVersion
    except ImportError as exc:
        sys.stderr.write(
            f"rapid_read: could not import rapidocr ({exc}). "
            "Install it into the bench venv: pip install rapidocr onnxruntime\n")
        sys.exit(1)

    engine = RapidOCR(params={
        "Global.model_root_dir": str(model_root),
        "Rec.lang_type": "latin",
        "Rec.ocr_version": OCRVersion.PPOCRV5,
        "Rec.model_type": ModelType.MOBILE,
    })

    for img_path in images:
        print(f"---IMAGE---{img_path.name}")
        try:
            result = engine(str(img_path))
        except Exception as exc:  # noqa: BLE001 - report and continue
            sys.stderr.write(
                f"rapid_read: OCR failed on {img_path.name}: {exc}. "
                "Check the file is a valid PNG and the model downloaded fully.\n")
            continue
        txts = getattr(result, "txts", None) or ()
        for line in txts:
            print(line)


if __name__ == "__main__":
    main()
