---
title: "Every engine and model is pinned, kept beside the previous build, and proven to roll back"
type: decision
status: accepted
date: 2026-09-20
audience: developer
---
The Stack pins each engine build and model by tag and recorded checksum, keeps the previous build, and swaps through a drain and a post-load check. A live proof (STACK-96) showed the swap and rollback work.

## Context
The org rule is "download, don't vendor". An outside update must never break the Stack. A first proof run showed the swap flipped a link that nothing read, so a broken build still looked fine.

## Decision
- Third-party code arrives through the package manager with a committed lockfile, and the gate installs it frozen.
- Each library sits behind one adapter module: `lib/hf.ts` for `@huggingface/hub`, `lib/gguf.ts` for `@huggingface/gguf`. A breaking change then touches one file.
- Engines and models are pinned by tag and a checksum we recorded. A new build is an update we choose, kept beside the old one.
- Never a submodule, a vendored tree or a fork we maintain.
- The supervisor launches the build the `current` link names, and only once that build finished installing.
- A swap needs the ready marker. A link at an unready build refuses to start and does not fall back. A staged tag that exists with a different checksum is refused (409).
- A failed swap relinks the previous tag, raises the `failed-swap` critical item, and offers the `rollback_update` fix.
- Identity headers carry the host and build, the model file, and the model's pinned revision.
- Temporary files are swept at start and every 10 minutes, and at once when `data/tmp` passes 2 GB.

## Consequences
`scripts/prove-pin-rollback.sh` reruns the whole proof through the public routes. Run 3 on a 24 GB laptop (tier `p16`) swapped builds in 14.95 s including the drain and check. A rollback took 0.07 s. A truncated build was refused, `current` relinked, and chat answered again at once. A wrong checksum left no ready marker, and removing the current build returned HTTP 400. STACK-96 is closed by that run.

Run 2 failed for a good reason: chat waited at queue position 1 because free memory minus the estimate fell under the 4 GB working margin. We did not loosen the margin for the proof.

## Alternatives we turned down
- Vendoring or forking a library, which would leave us maintaining it.
- Falling back to the machine pin's binary when the link names an unready build. Run 1 showed this hid a broken build, because the old one kept running.

## Where to read more
The full working notes are in the [design log](../dev.md), section "Pin and rollback, proven live (STACK-96, 2026-09-20)".
