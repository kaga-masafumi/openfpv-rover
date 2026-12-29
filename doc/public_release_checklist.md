# 公開前チェック / Public release checks

v0.1.0 source candidate based on `5edac56`. This is a review record, not release approval.
Recheck the exact release commit and all visible branches, tags, pull requests, CI logs and assets before changing visibility.

## Checked / 確認済み

- [x] Clean clone with candidate license metadata and headers, dummy network settings, PlatformIO 6.1.18. Built `seeed_xiao_esp32s3`, `seeed_xiao_esp32s3_prod` and `imu_test` (historical build, since removed). C++ protocol executable and 16 Python tests passed.
- [x] Locked Rust release build and 7 unit tests. Clean npm install and production build. Two Chromium console tests and the separate recording/playback/download test passed with emulated hardware.
- [x] Checked staging layout and installer shell syntax without changing a live AP. Verified local Markdown links, SVG parsing and motor pin labels.
- [x] Gitleaks scanned origin history and candidate files. Checked reachable source blobs for known private identifiers. No matches requiring redaction were found. Automated checks cannot establish that all secrets have been removed.
- [x] Reviewed screenshots using a synthetic feed. No field footage is included. Range, delivered FPS and absolute display latency remain unmeasured.
- [x] Updated project license, NOTICE, SPDX, package metadata and third-party notices. No firmware binaries or dependency bundles are distributed.

## Before making public / 公開前に残る確認

- [ ] Verify ownership and permission to relicense all original contributions, including early commits under the project identity. Check any additional third-party assets or binaries separately.
- [ ] Check credential rotation status, all GitHub-visible content and the final candidate diff. Keep personal data and site-specific files out of release artifacts.
- [ ] Verify L298N board revision, motor ratings, tested LiPo cell count, 5 V DC-DC converter ratings and antenna details against the reference BOM. Check local radio and antenna conditions before transmission.
- [ ] Reproduce setup on a fresh station and rover. Complete [wheels-up tests](../HARDWARE_TEST_PLAN.md) including the independent motor cutoff and recovery behavior. Record measured results separately.
- [ ] Have the owner approve the reviewed commit, GitHub visibility change and v0.1.0 tag.

実機の走行成功と、第三者による再現試験・停止時間の実測は別に扱います。
公開前に初期コミットを含む権利、認証情報の更新状況、GitHub上の履歴・ログ、実機部品・無線条件、
新規導入、物理遮断・復帰のベンチ試験を確認し、公開対象とタグについてオーナーの承認を得ます。
