"""In-memory, framed MediaPipe hand landmark worker."""
import json, struct, sys, time
import cv2
import numpy as np
import mediapipe as mp

_landmarker = None
def read_exact(stream, size):
    parts=[]
    while size:
        part=stream.read(size)
        if not part: return None
        parts.append(part); size-=len(part)
    return b"".join(parts)

def infer(model_path, jpeg):
    global _landmarker
    started=time.perf_counter()
    image=cv2.imdecode(np.frombuffer(jpeg, np.uint8), cv2.IMREAD_COLOR)
    if image is None: return {"ok":False,"code":"not_jpeg"}
    if _landmarker is None:
        from mediapipe.tasks import python
        from mediapipe.tasks.python import vision
        options=vision.HandLandmarkerOptions(base_options=python.BaseOptions(model_asset_path=model_path, delegate=python.BaseOptions.Delegate.CPU), running_mode=vision.RunningMode.IMAGE, num_hands=2)
        _landmarker=vision.HandLandmarker.create_from_options(options)
    rgb=cv2.cvtColor(image, cv2.COLOR_BGR2RGB)
    result=_landmarker.detect(mp.Image(image_format=mp.ImageFormat.SRGB, data=rgb))
    hands=[]
    for i, landmarks in enumerate(result.hand_landmarks[:2]):
        points=[[min(1.0,max(0.0,float(point.x))),min(1.0,max(0.0,float(point.y)))] for point in landmarks]
        score=float(result.handedness[i][0].score) if i < len(result.handedness) and result.handedness[i] else 0.0
        hands.append({"points":points,"score":score})
    return {"ok":True,"hands":hands,"ms":(time.perf_counter()-started)*1000}

def main():
    stream=sys.stdin.buffer
    while True:
        sizes=read_exact(stream,8)
        if sizes is None:return
        hlen,ilen=struct.unpack(">II",sizes); header=read_exact(stream,hlen); image=read_exact(stream,ilen)
        if header is None or image is None:return
        try: reply=infer(json.loads(header)["model"],image)
        except Exception: reply={"ok":False,"code":"failed"}
        payload=json.dumps(reply,separators=(",",":"),allow_nan=False).encode()
        sys.stdout.buffer.write(struct.pack(">I",len(payload))+payload);sys.stdout.buffer.flush()
if __name__=="__main__": main()
