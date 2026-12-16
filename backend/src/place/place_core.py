"""The pure, in-memory pieces of the Stack's place fingerprint (PLACE-01).

A place fingerprint is what makes one camera view recognisable across days: crop a picture to the
view, grey out the moving parts, scale it into the model's input, and join the class token with the
average of the patch tokens. Nothing here reads or writes a file, and nothing here logs.
"""
from __future__ import annotations

import base64

import cv2
import numpy as np

INPUT_W, INPUT_H = 448, 252
GREY = 114
MEAN = np.array([0.485, 0.456, 0.406], dtype=np.float32)
STD = np.array([0.229, 0.224, 0.225], dtype=np.float32)
PATCH = 14

_BOX_ERROR = (
    "A box must be [left, top, right, bottom] as fractions of the picture, with right greater than "
    "left and bottom greater than top. Send boxes like [0.1, 0.2, 0.5, 0.6]."
)


def parse_box(box):
    """One box as four floats between 0 and 1, or a ValueError that says what to send."""
    if isinstance(box, (str, bytes)) or box is None:
        raise ValueError(_BOX_ERROR)
    if not isinstance(box, (list, tuple)):
        raise ValueError(f"{_BOX_ERROR} Got {type(box).__name__}.")
    if len(box) != 4:
        raise ValueError(f"{_BOX_ERROR} Got {len(box)} numbers.")
    try:
        left, top, right, bottom = (float(value) for value in box)
    except (TypeError, ValueError) as caught:
        raise ValueError(f"{_BOX_ERROR} One entry is not a number: {caught}") from caught
    for name, value in (("left", left), ("top", top), ("right", right), ("bottom", bottom)):
        if not 0.0 <= value <= 1.0:
            raise ValueError(f"{_BOX_ERROR} The {name} is {value}, outside 0 to 1.")
    if right <= left:
        raise ValueError(f"{_BOX_ERROR} The right edge {right} is not past the left edge {left}.")
    if bottom <= top:
        raise ValueError(f"{_BOX_ERROR} The bottom edge {bottom} is not past the top edge {top}.")
    return left, top, right, bottom


def crop(frame, box):
    """The boxed part of a BGR uint8 frame, never smaller than one pixel."""
    left, top, right, bottom = parse_box(box)
    height, width = frame.shape[:2]
    x0 = max(0, min(width - 1, int(np.floor(left * width))))
    y0 = max(0, min(height - 1, int(np.floor(top * height))))
    x1 = max(x0 + 1, min(width, int(np.ceil(right * width))))
    y1 = max(y0 + 1, min(height, int(np.ceil(bottom * height))))
    return frame[y0:y1, x0:x1]


def mask(frame, boxes):
    """A copy of the frame with each box filled with grey; the input stays untouched."""
    out = frame.copy()
    height, width = out.shape[:2]
    for box in boxes:
        left, top, right, bottom = parse_box(box)
        x0 = max(0, int(np.floor(left * width)))
        y0 = max(0, int(np.floor(top * height)))
        x1 = min(width, int(np.ceil(right * width)))
        y1 = min(height, int(np.ceil(bottom * height)))
        if x1 > x0 and y1 > y0:
            out[y0:y1, x0:x1] = GREY
    return out


def letterbox(frame):
    """Scale the frame into the input keeping its shape, padded with grey at the top left."""
    height, width = frame.shape[:2]
    scale = min(INPUT_W / width, INPUT_H / height)
    new_w = max(1, min(width, int(round(width * scale))))
    new_h = max(1, min(height, int(round(height * scale))))
    small = cv2.resize(frame, (new_w, new_h), interpolation=cv2.INTER_AREA)
    canvas = np.full((INPUT_H, INPUT_W, 3), GREY, dtype=np.uint8)
    canvas[:new_h, :new_w] = small
    rgb = cv2.cvtColor(canvas, cv2.COLOR_BGR2RGB).astype(np.float32) / 255.0
    blob = ((rgb - MEAN) / STD).transpose(2, 0, 1)[None].astype(np.float32)
    return blob, (new_w, new_h)


def preprocess(frame, box=None, masks=()):
    """Crop, then mask the crop, then letterbox; the same return as letterbox."""
    out = crop(frame, parse_box(box)) if box is not None else frame
    out = mask(out, masks)
    return letterbox(out)


def patch_keep(content):
    """Row major booleans over the 18 x 32 grid: true where the whole cell sits inside the content."""
    content_w, content_h = content
    cols = max(1, content_w // PATCH)
    rows = max(1, content_h // PATCH)
    grid_cols, grid_rows = INPUT_W // PATCH, INPUT_H // PATCH
    keep = np.zeros((grid_rows, grid_cols), dtype=bool)
    keep[:rows, :cols] = True
    return keep.reshape(-1)


def fingerprint(tokens, keep=None):
    """The class token joined with the mean patch token, scaled to unit length."""
    batch = tokens[0]
    patches = batch[1:] if keep is None else batch[1:][np.asarray(keep, dtype=bool)]
    joined = batch[0] if not patches.size else np.concatenate([batch[0], patches.mean(axis=0)])
    length = float(np.linalg.norm(joined))
    return joined.astype(np.float32) if length == 0 else (joined / length).astype(np.float32)


def encode(vector):
    """The vector as base64 text of little-endian float32 bytes."""
    return base64.b64encode(np.asarray(vector, dtype="<f4").tobytes()).decode("ascii")


def decode(text):
    """The vector behind the base64 text, or a ValueError when the bytes are broken."""
    raw = base64.b64decode(text)
    if len(raw) % 4:
        raise ValueError(
            f"The vector is broken: its length is {len(raw)} bytes, which is not a multiple of 4 "
            "bytes. Ask for a new fingerprint."
        )
    return np.frombuffer(raw, dtype="<f4").astype(np.float32)
