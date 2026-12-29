# Safety and security / 安全・セキュリティ

## Network and operator consent

- Use a dedicated trusted Wi-Fi network with a unique password. Restrict access
  to UDP 5000, 8888 and 8890. Keep the rover off public or shared networks.
- The Web ground station serves HTTPS on the AP address. Trust its local CA
  on the operator device. One passphrase-authenticated browser can control
  the rover at a time. Participants on the AP can view video and telemetry.
- `CONTROL_SOURCE_IP` restricts control to the configured operator IPv4 address.
  IP filtering, challenge exchange, and sequence checks provide no cryptographic
  authentication or confidentiality. A peer that can observe control traffic
  can learn the session ID. Use a single operator on an isolated network.
- An explicit ARM exchange requires a matching request ID and a short-lived
  rover challenge. STOP, a detected Wi-Fi disconnect and watchdog expiry
  invalidate the session. STOP also cancels pending ARM and bypasses session
  and sequence checks for the configured operator IP. A reboot clears all
  state and uses fresh random challenges.
- The nominal 500 ms watchdog runs from arming or the last accepted motion
  command. Rejected, duplicate and out-of-order commands do not renew it.
  Valid commands that arrive in increasing order while the session is still
  active can be delayed in the network. UDP control also permits packet loss,
  including loss of a STOP datagram.
- The Web station accepts live inputs during video loss for up to **5 seconds**
  from receipt of the last displayed frame. Delays before station receipt are
  excluded. Keep the rover in sight. VIDEO LOST warns at 500 ms. HOLD sends
  zero at the configured cutoff (0.5–5 s, default 5 s) or after 400 ms without fresh drive confirmations.
- By default, an operator who stays connected can automatically regain a rover ARM session
  after radio loss or even a rover restart. The station requires fresh video,
  a zero acknowledgment and a new outward stick movement before driving.
  Press STOP before approaching the rover and isolate motor power for servicing.
  Operator input expiry (250 ms), explicit STOP, focus or controller loss and
  operator disconnect cancel recovery. Supervise CLI and API operation directly.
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

Web 基地局は AP 側のアドレスで HTTPS を提供します。操作端末には基地局のローカル CA を登録します。
パスフレーズで認証したブラウザ１つが操縦でき、AP に参加した端末は映像や状態を閲覧できます。

操縦元として設定したIPv4からのコマンドを受け付けます。IP制限、チャレンジ交換、
セッションIDと連番の照合に暗号学的な認証や暗号化はありません。通信を観察できる相手には
セッションIDが見えます。操縦は隔離した信頼できるWi-Fiで一人が担当してください。

要求IDとローバー発行の短寿命チャレンジの両方が一致した場合にARMが成立します。
STOP、検知したWi-Fi切断、監視タイマー満了でセッションは失効します。STOPでARM待ちも
取り消します。再起動時に状態は消去され、ローバーは新しい乱数でチャレンジを発行します。
約500 msの監視はARMまたは最後に受理した走行指令から数えます。拒否、重複、逆順の走行指令
では延長しません。有効なセッション内で連番順に到着した走行指令は遅延していても受理され得ます。
UDPではSTOPも欠損し得るため、異常終了や途絶時の停止はウォッチドッグにも依存します。

Web 基地局では、最後に描画したフレームの基地局受信から500 msで警告し、映像だけの途絶時は
最大5秒間、新しい操作入力に従って走行できます。受信前の遅れは含みません。必ず車体を目視してください。
映像途絶の設定時間（0.5〜5秒、初期値5秒）に達するか走行応答が400 ms途絶えるとゼロ出力を指令します。
自動再ARMが有効で同じ操縦接続が続いていれば、無線切断や車体再起動後も基地局が自動で再ARMする場合があります。
映像とゼロ指令への応答がともに200 ms未満になってから、新たにスティックを倒すと走行を再開します。
手動STOP、操作入力の250 ms途絶、画面離脱、パッド切断、操縦接続終了で復帰を取り消します。
車体に近づく前にSTOPし、整備前にモーター電源を遮断してください。
CLI/APIの使用時は直接状況を監視し、AI経由で操作する場合も人間が操縦許可を管理してください。
車輪を浮かせた試験から開始し、独立した物理電源遮断手段を確保してください。

国内の無線運用では、ローバーと地上局の各機器について、技適表示・番号、アンテナと
設定が認証条件に合うことを送信前に確認します。今回の実機型式、アンテナ、認証条件は未確認です。
過去にGitへ記録された実運用の認証情報は変更してください。

## Reporting / 報告

Report concerns directly to the maintainer or through private vulnerability
reporting when enabled. Keep live secrets and details that could put an
operating rover at risk out of public reports.

The optional `m100` build transmits precise coordinates over unencrypted UDP.
Use an isolated, trusted link and set the operator IP explicitly. Anyone with
operator access, including a field kiosk user, can download existing navigation
logs. Keep logs, USB captures, track exports and georeferenced maps private.
Exclude location data from issue reports and screenshots.
