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
- The Web station requests STOP on input expiry. During a video gap
  it can keep an existing session alive with zero PWM commands only. HOLD
  begins on an input reporting a missing or at least 350 ms old frame.
  Without HOLD, the 500 ms stale-frame cutoff requests STOP. Age starts
  at station receipt of the last chunk and excludes delays before receipt.
  HOLD has no fixed duration. It requires continued operator input and
  acknowledgments of zero commands. The first acknowledgment must arrive
  within 400 ms. Subsequent gaps of 3 s trigger STOP. Resuming requires
  100 ms of centered input with video and zero acknowledgments under
  200 ms old, followed by a new stick movement.
  STOP requires a new manual ARM. Supervise CLI and API operation directly.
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

Web 基地局は操作入力が途絶えると STOP を要求します。ARM 中に描画済み映像が不明または
350 ms 以上古い入力を受けると HOLD に入り、左右ゼロの走行指令だけを送ります。
操作入力とゼロ指令への応答が続く限り HOLD の時間制限はありません。
映像とゼロ指令への応答がともに200 ms未満の状態で中立を100 ms確認した後、新たにスティックを倒すと走行できます。
HOLD へ移れず映像が500 ms経過した場合、HOLD開始から400 ms以内に最初のゼロ指令応答がない場合、
または受理確認後の応答途絶が3秒に達した場合は STOP を要求します。
映像の鮮度は、描画済みフレームの最後のチャンクを基地局が受信した時刻で判定します。
受信前の滞留はこの判定に現れません。STOP 後の復旧にはスティックを中立にして再度 ARM を押す必要があります。
CLI/APIの使用時は直接状況を監視し、AI経由で操作する場合も人間が操縦許可を管理してください。
車輪を浮かせた試験から開始し、独立した物理電源遮断手段を確保してください。

国内の無線運用では、ローバーと地上局の各機器について、技適表示・番号、アンテナと
設定が認証条件に合うことを送信前に確認します。今回の実機型式、アンテナ、認証条件は未確認です。
過去にGitへ記録された実運用の認証情報は変更してください。

## Reporting / 報告

Report concerns directly to the maintainer or through private vulnerability
reporting when enabled. Keep live secrets and details that could put an
operating rover at risk out of public reports.
