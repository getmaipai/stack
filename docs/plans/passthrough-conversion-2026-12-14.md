# Headset passthrough conversion (plan, 2026-12-14)

Status: proposed, nothing built in the Stack or Home. Asked by Jesse 2026-12-14.

## Bottom line

A person picks a video and gets a file that shows its people over their own room in a
VR headset. The Stack does the work as one more media job; Home shows the Stack's
screen. A prototype outside the product already does this on an NVIDIA Linux machine.
The open question is where it runs, so phase 1 measures before anything is built.

## What the prototype showed

| Input | Result |
|---|---|
| 8K VR180 side by side, 51 minutes | 1 h 47 min, two consumer NVIDIA cards |
| 1080p 2D, about 22 minutes (converted to 3D first) | 4 to 5 hours, estimated from the first pieces |

Output: 190 degree fisheye, side by side, 10-bit HEVC, the matte packed into the unused
corners in red. DeoVR and HereSphere read this layout; a normal player and a web
browser show it as a plain fisheye picture.

Known limits: the person wearing the camera is not removed on purpose; soft edges and
hair are weaker than a studio matte.

## Where it lives

- **Stack:** one job kind, `media.passthrough`, submitted through `/stack/v1/jobs` on the
  existing idle lane, like the other `media.*` kinds.
- **Input:** `source_video`, an absolute path inside a media folder Home declared, resolved
  by the same rule as `media.edit`. The Stack reads it and never changes it.
  `kind` is `auto`, `2d` or `vr180`.
- **Output:** `output { dir?, name }`, as `media.edit` does.
- **Progress:** percent, stage and time left on the job and the event feed. The job can be
  cancelled, and finished pieces are reused when it is run again.
- **Screen:** one kit page, `commons/ui` `src/stack/StackConvertPage.tsx`, copying the job
  list of `StackActivityPage`, added to `commons/spec/stack/screens.json`. Stack admin and
  Home mount the same page. Home gets no record, forwarder or screen of its own.
- **People:** none in the Stack. Who may open the page, and which folders are shared, stay
  Home's decisions, including the age bands.

No folder watching in the first version. A watched inbox would follow the media watches
pattern later, if picking files by hand turns out to be a chore.

## Engines and licences

Each is pinned by revision and checksum, downloaded on demand, never vendored.

| Part | Used for | Licence |
|---|---|---|
| Robust Video Matting, ResNet-50 | matte | GPL-3.0 |
| MatAnyone 2 | cleaner matte for 2D sources | NTU S-Lab 1.0, non-commercial only |
| Depth Anything V2 Large | 2D to 3D | CC-BY-NC-4.0, non-commercial only |
| Depth Anything V2 Small | lighter option | Apache-2.0 |
| PyNvVideoCodec | video decode and encode on NVIDIA | MIT |

The two non-commercial parts are the decision to take before a public release. The
proposed default is Apache or GPL parts only (ResNet-50 matte, Small depth model), with
the other two as choices a person turns on after reading the licence. Their effect on
quality is not measured.

## Where it runs

The prototype needs CUDA and NVDEC. The Stack is Mac first and runs on one machine.

| Option | What it takes | Trade |
|---|---|---|
| A. Mac engine | Port to the Apple GPU and VideoToolbox | Fits the product as it is; speed unknown, possibly several times slower |
| B. Stack on the Linux machine, Home talks to two Stacks | Remote Stacks in Home, not built | Fast; a large change for one feature |
| C. Stays outside the product | Nothing | No screen in Home |

Phase 1 decides between A and C. B is worth it only if remote Stacks are wanted for
other reasons.

## Phases

1. **Measure on the Mac.** Run matte, depth and the fisheye pack on a one minute clip of
   each input type. Done when seconds per minute of video are written here, with a
   side by side check of the output against the prototype's.
2. **Spec and job.** The job shape in `commons/spec` first, then the Stack job, engine
   rows, memory admission (it queues behind chat and voice) and tests. Done when a job on
   a test clip produces a file a headset player shows with passthrough.
3. **Screen.** The kit page and the menu entry. Done when it starts and follows a job from
   Stack admin and from Home.
4. **2D sources.** Depth and 3D conversion as a second stage of the same job.

## Not in this plan

A headset player, streaming to the headset, automatic folder watching, removing the
camera wearer, and any use of people's settings inside the Stack.
