# Row F45 media workers

Added `media.check` with `command: "beats"`; it decodes mono 16 kHz audio through the existing ffmpeg runner and reports onset times from a documented 10 ms RMS energy envelope. Added the `region_edit` media edit op with fractional rectangle and time validation for blur, brighten, and mute-colour effects.

Verification:

- Focused tests: 40 passed across `mediaBeatsRegionEdit.test.ts`, `mediaCheck.test.ts`, and `mediaEdit.test.ts`.
- `bun run lint`: passed.
- `bash scripts/wt.sh check`: not clean. The second run had 365 passing, 33 skipped, and an existing real-ffmpeg `audio_overlay` test timed out after 20 seconds (`tests/mediaEdit.test.ts:405`), followed by an unhandled null result. The earlier run caught and led to fixing the stale `EDIT_OPS` ordering assertion; its remaining suite finished with 365 passing and 33 skipped.
- The full gate has not passed, so this change is not landed.
