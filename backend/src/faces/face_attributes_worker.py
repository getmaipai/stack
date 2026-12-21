"""Local, framed face attribute inference worker. No image is written to disk."""
from __future__ import annotations
import json, struct, sys, time
from pathlib import Path
import cv2
import numpy as np
import torch
import torchvision

MEAN = np.array((.485,.456,.406), np.float32)
STD = np.array((.229,.224,.225), np.float32)
RACES = ("White", "Black", "Latino_Hispanic", "East Asian", "Southeast Asian", "Indian", "Middle Eastern")
_models = None

def read_exact(stream, size):
    parts=[]
    while size:
        part=stream.read(size)
        if not part:return None
        parts.append(part); size-=len(part)
    return b"".join(parts)

def padded_crop(frame, box, margin=.20):
    h,w=frame.shape[:2]; x,y,bw,bh=box
    left=max(0,int(x-bw*margin)); top=max(0,int(y-bh*margin))
    right=min(w,int(x+bw*(1+margin))); bottom=min(h,int(y+bh*(1+margin)))
    return frame[top:bottom,left:right].copy()

def crop_quality(crop):
    if crop.size == 0 or min(crop.shape[:2]) < 32:return "small", 0.0
    gray=cv2.cvtColor(crop,cv2.COLOR_BGR2GRAY)
    variance=float(cv2.Laplacian(gray,cv2.CV_64F).var())
    return ("blurred" if variance < 40 else "ok"),variance

def shrink(crop, face_width):
    target=160
    factor=min(1.0,target/max(1,face_width))
    if factor < 1:
        crop=cv2.resize(crop,(max(1,round(crop.shape[1]*factor)),max(1,round(crop.shape[0]*factor))),interpolation=cv2.INTER_AREA)
    return crop

def mivolo_tensor(crop, size=384):
    """MiVOLO's own input preparation (letterbox on black, RGB, ImageNet normalize); None is the absent body."""
    canvas=np.zeros((size,size,3),np.uint8)
    if crop is not None:
        h,w=crop.shape[:2]; r=min(size/h,size/w); nw,nh=max(1,round(w*r)),max(1,round(h*r))
        top,left=int(round((size-nh)/2-.1)),int(round((size-nw)/2-.1))
        canvas[top:top+nh,left:left+nw]=cv2.resize(crop,(nw,nh),interpolation=cv2.INTER_LINEAR)
    # The library feeds an all-zero image through the same normalization for a missing body.
    rgb=cv2.cvtColor(canvas,cv2.COLOR_BGR2RGB).astype(np.float32)/255 if crop is not None else np.zeros((size,size,3),np.float32)
    return torch.from_numpy(np.ascontiguousarray(((rgb-MEAN)/STD).transpose(2,0,1))).unsqueeze(0)

def square(crop):
    rgb=cv2.resize(crop,(224,224),interpolation=cv2.INTER_LINEAR)[:,:,::-1].copy().astype(np.float32)/255
    return np.ascontiguousarray(((rgb-MEAN)/STD).transpose(2,0,1))

def load_models(models):
    global _models
    if _models and _models[0] == models:return _models[1:]
    root=Path(models["face"]).parent
    # MiVOLO's model file imports the MiVOLO package: the pinned source archive, extracted, one folder deep.
    source=Path(models["source"])
    inner=[p for p in source.iterdir() if (p/"mivolo").is_dir()]
    sys.path.insert(0,str(inner[0] if inner else source))
    from transformers import AutoConfig, AutoModelForImageClassification
    torch.set_num_threads(1)
    config=AutoConfig.from_pretrained(root,trust_remote_code=True,local_files_only=True)
    age_model=AutoModelForImageClassification.from_pretrained(root,config=config,trust_remote_code=True,local_files_only=True,torch_dtype=torch.float32).eval()
    race_model=torchvision.models.resnet34()
    race_model.fc=torch.nn.Linear(race_model.fc.in_features,18)
    race_model.load_state_dict(torch.load(models["race"],map_location="cpu",weights_only=True))
    race_model.eval()
    _models=(models,age_model,race_model)
    return _models[1:]

def infer(header, jpeg):
    started=time.perf_counter(); frame=cv2.imdecode(np.frombuffer(jpeg,np.uint8),cv2.IMREAD_COLOR)
    if frame is None:return {"ok":False,"code":"not_jpeg"}
    age_model,race_model=load_models(header["models"]); guesses=[]
    for box in header["boxes"]:
        crop=padded_crop(frame,box); quality,_=crop_quality(crop)
        if quality != "ok": guesses.append({"quality":quality,"age":None,"gender":None,"race":None}); continue
        crop=shrink(crop,box[2]); face=mivolo_tensor(crop); body=mivolo_tensor(None)
        with torch.inference_mode():
            out=age_model(faces_input=face,body_input=body)
            ages=out.age_output[:,0].tolist(); gender_idx=out.gender_class_idx[:,0].tolist(); gender_conf=out.gender_probs[:,0].tolist()
            race_out=race_model(torch.from_numpy(square(crop)).unsqueeze(0)); probs=race_out[:,:7].softmax(-1)[0]; confidence,index=probs.max(0)
        guesses.append({"quality":"ok","age":float(ages[0]),"gender":{"label":"man" if int(gender_idx[0])==0 else "woman","confidence":float(gender_conf[0])},"race":{"label":RACES[int(index)],"confidence":float(confidence)}})
    return {"ok":True,"guesses":guesses,"ms":(time.perf_counter()-started)*1000}

def main():
    stream=sys.stdin.buffer
    while True:
        sizes=read_exact(stream,8)
        if sizes is None:return
        hlen,ilen=struct.unpack(">II",sizes); h=read_exact(stream,hlen); image=read_exact(stream,ilen)
        if h is None or image is None:return
        try: result=infer(json.loads(h),image)
        except Exception: result={"ok":False,"code":"failed","guesses":[]}
        payload=json.dumps(result,separators=(",",":"),allow_nan=False).encode()
        sys.stdout.buffer.write(struct.pack(">I",len(payload))+payload);sys.stdout.buffer.flush()

if __name__=="__main__":main()
