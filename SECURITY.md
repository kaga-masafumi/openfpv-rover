# Safety and security / 安全・セキュリティ

## Network and operator consent

- Use a dedicated trusted Wi-Fi network with a unique password. Restrict access
  to UDP 5000, 8888 and 8890. Keep the rover off public or shared networks.
- `CONTROL_SOURCE_IP` restricts control to the configured operator IPv4 address.
  IP filtering has no cryptographic authentication or replay protection.
  Processes on the authorized host share the same authority. UDP video and
  telemetry have no application-level encryption or authentication.
- On boot and after STOP, an observed Wi-Fi disconnect, or watchdog expiry,
  the rover requires a fresh explicit ARM. The nominal 500 ms watchdog runs
  from arming or the last accepted motion command. PING, malformed packets,
  speed presets and telemetry queries cannot renew it. A continued stream
  of valid motion commands from the authorized host can renew it.
- The FPV gamepad client requests STOP on stale video and needs an explicit
  neutral-stick arm after recovery. The firmware watchdog covers loss of
  command traffic when the client cannot send STOP. CLI and API software
  operate independently of video and require operator supervision.
- Test with wheels off the ground and an independent motor-power cutoff.
  The actual stop time includes scheduling, network behavior and motor dynamics.
  Keep the physical cutoff accessible during all powered-wheel tests.
- Keep Wi-Fi credentials, recordings and logs containing private data out of Git.
  Change credentials known to have been committed before using them again.

## Radio use

Before transmitting, confirm applicable operating rules for both ends. In
Japan, verify the actual device's technical conformity marking and number,
and the covered antenna, channel, power and configuration. The board name
alone cannot identify the certified combination. This project has yet to verify
the actual radio units and antennas. [MIC equipment search](https://www.tele.soumu.go.jp/giteki/SearchServlet?pageID=js01) · [TELEC FAQ](https://www.telec.or.jp/faq/)

## 日本語

操縦元として設定したIPv4からのコマンドを受け付けます。同じ端末のプロセスは同じ権限を
共有します。UDPの暗号学的な認証・リプレイ防止機構はありません。専用の信頼できるWi-Fiを
使い、ポートを外部公開しないでください。

起動、STOP、検知したWi-Fi切断、監視タイマー満了の後は明示的なARMを要求します。
約500 msの監視はARMまたは最後に受理した走行指令から数えます。PING、不正な入力、
速度プリセット、テレメトリ照会では延長しません。許可IPからの正規の走行指令が続く限り
監視は更新されます。

FPV地上局は映像が古くなるとSTOPを送信し、復旧後は中立からの明示的な操縦許可を求めます。
異常終了時は、新規走行指令の消失をファームウェア側で検知します。
CLI/APIの運用では操作者が映像や周囲の状況を確認してください。AIエージェント経由で
モーターを操作する場合も、操縦の許可と物理遮断は人間が管理してください。
車輪を浮かせた試験から開始し、独立した物理電源遮断手段を確保してください。

国内の無線運用では、ローバーと地上局の各機器について、技適表示・番号、アンテナと
設定が認証条件に合うことを送信前に確認します。今回の実機型式、アンテナ、認証条件は未確認です。
過去にGitへ記録された実運用の認証情報は変更してください。

## Reporting / 報告

Report concerns directly to the maintainer or through private vulnerability
reporting when enabled. Keep live secrets and details that could put an
operating rover at risk out of public reports.
