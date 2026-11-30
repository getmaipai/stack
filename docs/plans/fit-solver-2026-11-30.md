# Fit solver: templates generated from the hardware (plan, 2026-11-30)

Status: phases 1 to 3 built (solver, per-card probe, preview and apply routes); 4 and 5 follow. Proposed by Jesse in chat on 2026-11-30 after the Stack first ran on a Linux laptop with an
8 GB laptop GPU, 32 GB of RAM and an optional 8 GB eGPU. Both cards are NVIDIA.

## Goal

A person ticks the features they want and the Stack answers, on every click, which model each feature gets and where it
runs. Plugging in a bigger eGPU (say 24 GB) or unplugging one changes the answer with no new template and no code change.
The fixed tiers (p16, p32, p64, p128) stop being inputs and become one possible output.

## What is wrong today

- `sizeMachine` adds up CUDA VRAM and picks the highest tier whose minimum fits. The laptop alone has 8 GB, below p16
  (16 GB), so it gets no tier. Two 8 GB cards add up to 16 GB and land on p16, which wrongly treats them as one pool.
- Tier rows (`rows/templateRows.json`) fix which roles are resident for each size, so a new machine shape needs a new row.
- A model never splits across the Thunderbolt link in practice, so a summed pool overstates what fits.

## What already exists and is reused

- `buildFitPlan` (`lib/fitPlan.ts`) already decides, for one model, whether it fits given per-device byte budgets, and
  `largestAdmittedContext` finds the biggest context that fits. The solver calls these. It does not re-derive memory.
- Measured peaks and the governor (`lib/governor`, `lib/admission.ts`) stay the source of truth at run time.
- The pinned model catalog (`rows/modelCatalog.json`) supplies the candidates for each role.

## Inputs

1. **Devices.** Each CUDA card (and the CPU as a pool backed by system RAM): usable bytes
   `M = total - OS and display reserve - margin`, a memory bandwidth figure, and a `volatile` flag. A card is volatile
   when it is external (Thunderbolt, USB4 or OCuLink). The first internal card is the anchor.
2. **Selected roles.** Each has a class, `critical` or `optional`, and a priority.
   - Critical: everything a general chat assistant does except images. Chat, vision, STT, TTS, embed, search, judge.
   - Optional: image, video, music. Optional roles never take memory from a critical role while a volatile device
     could hold them.
3. **Candidates per role.** An ordered ladder from smallest to best from the catalog. Each has
   `need = weights + KV cache at the chosen context + compute buffer + margin`. Use the measured peak when one exists.
   Use the file-size estimate (gguf-parser) with a pad until then.
4. **Speed floor per role.** `tokens per second is roughly memory bandwidth divided by weights`. A candidate placed
   where it falls under the role's floor is rejected. This keeps a large model off the CPU.
5. **Pins.** A model the person chose by hand. It becomes a fixed cost and the rest re-solves around it.

## The solve

1. **Floor.** Put every selected role on its smallest candidate. Place critical roles on non-volatile devices only.
   If the floor does not fit, return the exact shortfall and the options (untick a role, add memory).
2. **Resident and on-demand costs.** Resident roles add up on their device. On-demand roles (image, video, music) do not
   all load together. They reserve one block of headroom on their device equal to the largest on-demand `need` among
   those selected. That reserve is subtracted from the device budget before any upgrade, which is how ticking image
   generation can shrink chat on a one-card machine.
3. **One model, one device.** A model is never split across the external link. Splitting is allowed only between
   internal devices, and only when the model fits on neither alone.
4. **Upgrade greedily.** Repeatedly take the single upgrade with the best
   `priority-weighted quality gain / extra bytes` that still fits, until none fits. Ladders are short and the role
   count is under ten, so an exact search is also cheap if greedy proves wrong in tests.
5. **Optional roles use the volatile device first.** With an eGPU attached, image goes there and costs the critical set
   nothing. Without it, image reserves headroom on the anchor (step 2) and the reason line says so.
6. **Two solves per plan.** One with the volatile devices removed (the guaranteed plan) and one with them present (the
   bonus plan). The guaranteed plan is what stays running through an unplug.
7. **Output.** Per role: model, device, context, state (resident, on demand, unavailable), and one plain reason line,
   for example "Chat 27B to 8B: image generation reserves 9 GB on this card".

## Default suite

Add roles in priority order while the guaranteed solve still fits at the floor, then run step 4. Image generation is not
in the default suite. This is the preset the screen opens with.

## Hot-plug

Hardware detection runs at start and on a device change. A change re-runs both solves. Roles that moved are drained,
restarted on their new device, and reported on the event feed with the reason. Critical roles on the anchor keep
running through an unplug.

## Where the screen goes

It copies the Models page: a kit page in `commons/ui` `src/stack/` that takes a `StackClient` (the pattern of
`StackModelsPage`; see `shared-ai-models-page-2026-11-21.md`). It is added to `commons/spec/stack/screens.json`, so Stack
admin and Home mount the same component. Home gets no screen, record or forwarder. A tick, untick or pin calls one
preview route that returns the plan without applying it, and one apply route. Both live under `/stack/v1/*`.

## Recommended setup shows the memory allocation (Jesse, 2026-11-30)

The "Recommended setup" panel (`commons/ui` `src/stack/StackRecommended.tsx`, on the Models page) lists what would change
("Chat Standard: will use Qwen3 8B"). It gains the memory picture the solver produced, so a person sees why each choice
fits. The panel is extended, not duplicated: the solver replaces the tier lookup behind it, and the change list stays.

1. **Per device.** One bar for each card and for system RAM: usable size, then stacked segments for each role placed there
   (model, context, buffer), the on-demand reserve in a hatched segment, and the free margin. Each device shows its name
   and whether it is internal or external.
2. **Several external cards.** Each eGPU gets its own bar, since models never split across the link. A summary line above
   the bars gives the totals across all devices (used, reserved, free) and says "pooled memory is not shared across
   cards" when the cards differ. Internal cards are the one case where a model may span two devices, and that bar pair is
   drawn joined.
3. **Each change row names its device.** "Chat Standard: Qwen3 8B on the laptop GPU, 6.4 of 7.2 GB". Hovering a segment
   shows the cost split into weights, context and buffer.
4. **Guaranteed and bonus.** A toggle switches between "with everything plugged in" and "if the external cards are
   removed", driven by the two solves, so a person sees what survives an unplug.
5. **Live.** Ticking a feature or pinning a model re-requests the preview route and animates the bars. A reason line
   explains any model that moved to a smaller one.
6. **Data.** The preview route returns, per device, `{ id, name, kind, usableBytes, segments[] }` plus the totals, so
   Home and Stack admin draw the same view from one definition. The shape goes in `commons/spec` first.

## Phases

1. **Pure solver** in `backend/src/lib/`, with fixture tests: laptop only, laptop plus 8 GB eGPU, laptop plus 24 GB
   eGPU, a Mac, CPU only, an unplug mid-run. It reads devices and candidates and returns the plan. No routes yet.
2. **Hardware probe.** Report each CUDA device separately with its bus kind (internal or external), and the volatile flag.
   Today only the summed VRAM is used.
3. **Routes.** Preview and apply, Zod-typed, in the generated OpenAPI. `sizeMachine` and the tier rows are kept as a
   fallback for machines with no per-device reading, then removed once the solver covers every machine in the tests.
4. **Hot-plug watcher** and the drain, move and report path.
5. **Kit page.** Extend `StackRecommended` with the allocation bars (section above). No new `screens.json` entry is
   needed, since it lives on the Models page.
6. **Real-hardware check** on the MSI laptop, unplugged and plugged, with the plan compared against measured peaks.

## Open questions

- The OS and display reserve for a laptop card that also drives the screen. Measure it on the MSI, do not guess.
- Whether upgrades should favour a higher context or a larger model when both fit. Start with the model, then context.
- Where the quality score per candidate lives. The catalog is the natural place, one number per candidate.

## Not in this plan

AMD, Intel and Vulkan builds. Splitting one model over an external link. Anything that needs to know who is asking.
