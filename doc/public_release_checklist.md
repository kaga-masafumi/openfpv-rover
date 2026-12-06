# 公開前チェック / Public release checks

- [ ] Check that the candidate is a reviewed source snapshot with fresh history.
- [ ] Review credential rotation status and check all public files and Git objects.
- [ ] Confirm copyright owner, license scope, and third-party obligations.
- [ ] Build all firmware configurations and run the host tests from a clean checkout.
- [ ] Build the Web ground station and run its Rust and browser tests.
- [ ] Complete the wheels-off-ground tests and confirm the external motor-power cutoff.
- [ ] Confirm actual radios, antennas and operating conditions before transmission.
- [ ] Review demo assets for privacy and permission. Label unmeasured performance explicitly.
- [ ] Have the owner approve the reviewed commit, GitHub visibility, and the v0.1.0 tag.

Bench steps and acceptance criteria are in [HARDWARE_TEST_PLAN.md](../HARDWARE_TEST_PLAN.md).
Report relative delay measurements and absolute display latency separately.
