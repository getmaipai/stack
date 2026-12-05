# FLUX 3 deadline result

Implementation commit: `da21455d` (`imageEngine.ts: allow FLUX 3 cold start time`).

The image family now gives `flux3-image-klein` an 8-minute request deadline and a 6-minute first-request cold-start allowance. The image job reports “Waking the picture engine” until its first worker phase event. The fake-worker regression covers a cold response after the plain deadline, a warm timeout at the plain deadline, and a fresh cold allowance after timeout.

Verification: `bash scripts/wt.sh check` passed, including typecheck, generated-document checks, standards, and 147 selected tests. The focused regression test also passed.

Not verified: the real FLUX 3 cold-start duration has not been measured. The live Stack needs a ship to take this change.
