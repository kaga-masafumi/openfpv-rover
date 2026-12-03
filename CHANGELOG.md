# Changelog

## v0.1.0 (release candidate)

- Source-only MIT candidate for OpenFPV Rover.
- Restricted UDP motion control to a configured operator IP and explicit ARM.
- Renewed the firmware watchdog only for valid motion commands.
- Stopped FPV gamepad control on stale video and required explicit rearming.
- Shared bounded MJPEG reassembly across the Linux ground-station tools.
- Pinned firmware and ground-station dependencies, and added host protocol tests.
