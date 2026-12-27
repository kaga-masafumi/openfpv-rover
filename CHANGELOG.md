# Changelog

## v0.1.0 (release candidate)

- Source-only candidate under Apache-2.0 for original code and documentation. Earlier MIT grants remain in effect for those versions.
- Added English and Japanese build guides, wiring diagrams, setup and troubleshooting.
- Made the Rust/React station the primary console with eight languages, gamepad control, adjustable OSD, server WebM recording and optional rover microphone audio.
- Added configurable video HOLD, session recovery and a new stick movement requirement before resuming drive.
- Restricted UDP motion control to a configured operator IP and explicit ARM.
- Renewed the firmware watchdog only for valid motion commands.
- Stopped Python FPV gamepad control on stale video and required explicit rearming.
- Shared bounded MJPEG reassembly across the Linux ground-station tools.
- Pinned firmware and ground-station dependencies, and added host protocol tests.
