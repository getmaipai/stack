# Image admission investigation (2026-12-05)

## Finding

`memory.dev-load` is not an admission gate. The only emitter is the watchdog's `devProtection()` in `backend/src/lib/memoryWatchdog.ts:690-703`; it sums and reports RSS for processes outside the live Stack tree and does not defer work. The governor's caller distinction in `backend/src/lib/governor.ts:985-989` only excludes Reduced-tier reclaimed bytes for `dev` and `test` requests. Live HTTP image requests are tagged by `admissionCaller(c)` at `backend/src/routes/imageGenerations.ts:284` and passed to `submitJob`; `backend/src/lib/jobs.ts:358` forwards the caller into `admit()`. A non-dev/live request therefore cannot be deferred by the dev-load reporter.

The image path is: the per-role job queue calls `admitJob()` in `backend/src/lib/jobs.ts:412`; a fitting request receives a handle, while a memory-constrained request waits on `answer.admitted`. Only after admission does `images/jobs.ts` invoke `imageGen.run()`, whose `ensureWorker()` in `backend/src/images/imageEngine.ts:252-271` ensures the environment and spawns mflux. The `Waking the picture engine` phase is emitted at `backend/src/images/imageEngine.ts:341`, immediately before `worker.send()`. Its worker protocol deadline is calculated in `backend/src/images/imageEngine.ts:38` and can expire while mflux is initializing. Chat isolation is attached after spawn at `backend/src/images/imageEngine.ts:320`; it cannot explain a missing process before the spawn.

The generator admission wait previously had no deadline (`backend/src/lib/jobs.ts:412-464`); unlike spawned-engine startup (`START_WAIT_MS = 15_000` in `backend/src/lib/supervisor.ts:374`, applied at `1901-1907`), a picture job could wait indefinitely before runner entry. This is now bounded for picture requests at 15 seconds, with named `image.admission` events for waiting, admitted and refused decisions, and the refusal includes free and required GB. The wait withdraws the governor request when it expires.

## Live evidence and limits

The live Stack was inspected read-only through `/usr/local/maipai-home/stack/data/logs/stack.log`. At `2026-12-05T22:32:41Z`, `memory.dev-load` reported a non-Stack `splash` process at 49,151,638,280 bytes (about 45.8 GiB); the same record reported 77,318,126,144 bytes across outside processes. The governor logged a lowered Metal cap of 122,683,392,000 bytes shortly afterward. The log includes repeated image `timeout` failures, including `2026-12-05T22:58:10Z`, but does not record a contemporaneous free-memory reading or image admission decision. The Stack itself restarted at 22:30:48Z before the 22:58 timeout. This does not establish a plain shortage that only a restart fixes, nor establish the precise mflux startup failure. No live action was taken.

## Verification

- Failing-first: `bun test tests/jobs.test.ts -t 'live image admission fails'` failed before the implementation because the request remained running in the governor queue.
- After change: the same test passes using a queued fake-governor admission and checks the exact user-facing memory line.
- `bun run lint` passed (`tsc --noEmit`).
- `bash scripts/wt.sh check` completed its T1 gate: 873 pass, 29 skip, 0 fail across 902 tests; admin UI 53 pass; generated docs and standards checks passed.
- Full T2 suite was not run (the gate reports its 60-file T1 cap). This gate passed its prechecks and T1; the later coverage cap is a scope limitation, not an error.

## Commit

Code commit: `46009cb9e60cb6405b1a333dd7dcaa57977ee92c` (`Bound image admission wait`). The result document is committed separately; landing status: pending.
