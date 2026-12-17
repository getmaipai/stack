---
title: "Run the pose and action bench"
type: how-to
audience: developer
---
This bench picks the body keypoint finder and the way to tell similar actions apart. It needs clips of a person acting and one command.

## Record the clips

Use one folder outside the repository. One person is enough; two different rooms are better than one. A safe staged fall ends lying still on a soft surface, and only that still part is recorded.

- `posture/standing`, `posture/sitting`, `posture/lying`, `posture/fall`: at least 10 seconds of video each.
- `actions/<first>-vs-<second>/<first>/` and `.../<second>/`: at least three short clips per action.

Ten pairs: drinking-vs-phoning, eating-vs-brushing, reading-vs-texting, waving-vs-stretching, sweeping-vs-vacuuming, typing-vs-writing, sitting-down-vs-standing-up, dancing-vs-exercising, putting-on-vs-taking-off, picking-up-vs-putting-down.

## Run it

1. Set `MAIPAI_STACK_KEY` to a Stack key.
2. Run `bun run bench:pose -- --run /path/to/folder`.
3. Commit `docs/pose-bench.json`. `bun run bench:pose -- --verify` then prints the choice.
