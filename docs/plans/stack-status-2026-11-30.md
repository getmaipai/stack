# Stack status, 2026-11-30 (v0.2.0 to v0.3.2)

The Stack runs on its own on the MSI laptop (Linux, systemd user unit `maipai-stack`) and is reachable on the owner's tailnet. v0.3.2 is installed there, `/healthz` answers 0.3.2 and the tailnet admin page answers 200.

## What shipped

- **v0.2.0 to v0.2.7:** standalone installer and self-updater (update from the admin page, go back), change password, server name, Hugging Face key prompt for gated downloads, update check on by default (Owner-approved 2026-11-29), hardware care (sensors, fans, eGPU) and computer OS updates, user docs and screenshots.
- **v0.3.0:** the needs-attention registry (disk, OS updates, newer Stack, engines, downloads, settings, Tailscale, routes, hardware) with levels and snooze; Overview "This computer" as separate cards.
- **v0.3.1:** card refinements, hosted browser jitter buffer.
- **v0.3.2:** the Health screen is the shared kit page, so Home shows the same list in Settings under Stack; hosted browser address suggestions; watches retry a ready episode whose audio was removed and add one episode the feed no longer lists.

## Still open

- **eGPU smart plug:** needs the plug's network address and login from Jesse.
- **Laptop's own page:** Hardware, Overview and Computer updates have not been looked at by a person, because that needs Jesse's sign-in.
- **macOS hardware readings:** tested with fake inputs only. A real read on a Mac is not done.
- **Home live hub:** its own Stack version is a separate install and was not touched. Home's inline needs-attention list is shipped there (sha-47867d4); the hub's Stack predates it.
