# 実機検証計画 / Hardware test plan

ベース版の走行成功はオーナーから報告済みです。以下の公開候補の全項目は未検証です。ファームウェアと地上局を同じ候補コミットから用意します。
試験者、日付、基板・カメラの型式、給電方法、配線、ドライバー、ファームウェア環境、
地上局OS・コントローラー・無線機器、アンテナ、チャンネル、距離を記録してください。
シリアル番号、無線パスワード、個人環境のログは公開用記録から除外します。

## 事前確認

- 無線送信前に、ローバー、地上局、該当する場合はAPの技適表示・番号と、使用するアンテナ、
  設定を認証条件と照合する。未確認なら送信を伴う試験を保留する。
- 物理遮断でモーター電源を切れることを確認し、目視で配線・定格・共通GND・ENA/ENBを検査する。
- 車輪を固定台で浮かせ、低PWMから開始する。PWM測定点を確保し、停止判定に使う時刻基準を記録する。
  500 msはコード上の設定値。測定するのは最終受理時刻からPWMゼロまでと、PWMゼロから車輪停止までの2区間。
  STOP受理からPWMゼロまでの時間は別に測る。

## 静止ベンチでの合格条件

| 試験 | 期待結果 |
| --- | --- |
| 電源投入、USBなし起動、リセット、電圧低下、カメラ未接続 | 指令なしでPWMが上がらない。独立した遮断が有効。 |
| 左右、正逆、ゼロ、低PWM | 指令どおりに独立して動作。速度プリセットのみでは動かない。 |
| ARM前の走行要求、未設定の操縦元、指定外ホスト | モーターが動かない。地上局の正規ARM後にだけ走行可能。 |
| 操縦指令を止め、PING・不正形式・指定外ホストの通信を継続 | PWMがゼロになり、現在のPWM指令をそのまま再送しても再始動しない。監視満了時間を反復測定。 |
| STOP、物理遮断 | PWMと車輪の停止を観測。物理遮断はソフトウェア状態に関わらず機能する。 |
| ARM待ちのキャンセルと応答遅延 | STOPで保留中のチャレンジが無効になる。古い応答で地上局が許可済みにならない。 |
| セッション切替、重複・逆順の指令 | 旧セッションの走行指令を受理せず、現セッションの重複・逆順でPWMと監視時刻が変化しない。 |
| 設定の変更 | 未ARM時に基地局へ保存し、再起動後に復元。映像停止0.5秒・応答待ち0.4秒・復帰量50%・自動再ARM無効を検証し、初期値に戻して保存。 |
| 映像だけ遮断（初期値） | 500 msで警告。4秒台では操作継続、5秒でゼロ指令。目視・固定台で指令時刻、PWMゼロ、車輪停止を個別に測定。 |
| HOLD・READY（初期値） | 最初のゼロ指令応答なしで400 ms、以降の応答途絶で3秒後に再接続待ち。映像・ゼロ応答が200 ms未満でREADY。倒したまま、微小変動、中立への戻しでは動かず、新たに15%以上倒すと走行。 |
| 復帰待ち中の解除 | START再押下、STOP、Esc、画面離脱、パッド切断で再接続後も走行不可。再度手動ARMするまで待つ。 |
| GUI終了、SIGTERM、強制終了、ゲームパッド抜線 | STOPまたは監視タイマーで停止。再起動時に操縦許可が必要。 |
| AP切断・再接続、DHCP更新、ローバー再起動 | 停止し、旧指令だけで再始動しない。自動再ARM有効時は同じ操縦接続内でのみ新規ARM交換とゼロ確認後にREADY。操縦接続を失ったら手動ARM。 |
| GPS・コンパスあり／なし、受信途絶 | [センサー試験](doc/navigation_ja.md)に従い、無効な現在位置の消去、操縦・停止への影響を確認。 |
| 録画、ディスクエラー、GUI画面とログ | 録画ファイルの再生を確認。ディスク障害や終了時にも操縦停止できる。 |
| 長時間静止稼働 | フレーム欠損、再接続、スタック・ヒープ、温度、映像と制御の継続を記録する。 |

安全上の期待を満たさない場合は、電源遮断、条件と測定値の記録、原因修正後の再試験を行います。
静止台の合格後、立入管理できる場所で、物理遮断を担当する人と低速で試験します。

## 性能測定

解像度、画質、照明、障害物、距離、走行の有無、試行数と時間を記録します。
完了フレーム数と送出数を集計し、番号循環や意図的な取得間隔を考慮して欠損率を算出します。
RSSI、受信FPS、制御到達性、相対遅延のp50/p95/p99を併記します。
絶対表示遅延は、点滅する被写体と表示画面を高速度カメラで同時撮影し、時間分解能と
サンプル数を添えて報告します。受信CSVの初回オフセット補正値には表示処理時間が含まれません。
未測定項目は空欄または未測定として記録します。

鮮度判定には最終チャンクの地上局受信時刻を使う。遅延を伴う映像を別ケースで測り、
受信時刻基準の途絶検出と実測の表示遅延を分けて記録する。表示負荷をかけた条件では、
FPVとHUDで表示待ちフレームの滞留を確認する。

## English bench gates

The owner reported a successful drive on the base version. The full release matrix still needs instrumented testing. Record the candidate revision, board and sensor revisions, driver, power path, operating system, radio and controller privately. Check local antenna and radio conditions before transmission.

1. Support the wheels clear of the floor. Isolate motor power. Check common ground, input voltages, enable jumpers, inactive enables through reset and the independent cutoff.
2. At low PWM on the stand, verify each wheel direction and neutral. Check STOP, Escape, controller removal, tab focus loss and loss of the operator link. Confirm no motion before explicit ARM. Measure electrical zero and mechanical stop separately.
3. With a cutoff operator present, test stale video, missing drive acknowledgments and a rover reconnect. Compare HOLD, READY and the new stick movement requirement to the [configured limits](web-groundstation/README.md#console). Confirm STOP prevents automatic recovery. Repeat with automatic re-ARM disabled. The firmware's 500 ms watchdog is a configured threshold, not measured stopping time.
4. Check recording, download, microphone opt-in, reboot and battery-only startup. Stop on any unexpected movement, overheating or brownout. Begin ground tests only after bench acceptance, in a clear area within direct sight.
5. Use a shared timebase for absolute camera-to-display latency. Log relative delay, delivered frame rate and frame ID gaps separately. Keep raw captures and location or device identifiers private.

### Compass calibration and RTH preflight

With motor power disconnected, follow the [level rotation procedure](doc/navigation_ja.md#3-校正と評価).
Record maximum wrapped error against four independent cardinal references (target ≤10°)
and error returning to the initial direction after a full turn (target ≤5°).
Repeat after restarting the station. With the rover restrained and all wheels clear,
compare stopped, constant PWM and stopped readings at a fixed heading.
Keep autonomous output disabled until heading, magnetic interference, STOP and
actual speed have been checked. Simulated results do not qualify hardware.
