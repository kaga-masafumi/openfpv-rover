# OpenFPV Rover

[English](README.md) · [安全とセキュリティ](SECURITY.md) · [UDP制御・映像仕様](doc/udp_stream_spec.md)

[![Apache License 2.0](https://img.shields.io/badge/license-Apache--2.0-blue)](LICENSE)

**OpenFPV Rover** は、XIAO ESP32S3 Sense と Linux PC で作る実験用の小型FPVローバーです。専用の2.4 GHz Wi-Fiを使い、ブラウザで映像を見ながら左スティック1本で走行します。走行中にインターネット接続は不要です。

[![6輪のOpenFPV Roverの屋外走行をYouTubeで見る（日本語・40秒）](doc/images/field-test-ja.jpg)](https://youtu.be/6pDxbv_slT0)

[▶ 日本語版を見る（YouTube・40秒）](https://youtu.be/6pDxbv_slT0) · [Watch in English](https://youtu.be/zEXLGNXn83Q)

動画の屋外試験では、Wi-Fiの電波が届いた距離は概算で**約80〜100 m**でした。操縦と映像伝送が安定する距離を示す値ではありません。実効FPSとカメラから画面表示までの遅延は未測定です。

*走行中の車体、手元、PC画面、車載映像は別撮りで、車体を囲む枠とスティック図は編集時に加えています。*

[部品表・配線図](doc/build_ja.md) · [導入から初走行まで](doc/startup_ja.md) · [設定画面](doc/images/settings.png) · [変更履歴](CHANGELOG.md)

- **操縦** — 前後進・カーブ・その場旋回、STARTでARM、選択式のOSD
- **録画** — 基地局へのWebM保存、車体マイク、再生・ダウンロード
- **設定** — 8言語、スロットルカーブ、映像反転、フェイルセーフ
- **連携** — [読み取り専用API](web-groundstation/README.md#read-only-api)で状態と最新画像を取得。外部ツールやエージェントの観察用途に使えます。

> 初期設定では映像だけが途絶えても最大5秒間は走行が続く場合があります。目視できる範囲で、物理的にモーター電源を切れる状態で試験してください。

## Web 基地局

![操縦画面と合成テスト映像](doc/images/drive.png)

*Web操縦画面の表示例。映像と通信値は模擬データです。*

ローバーの通常操縦には [Rust + React の Web 基地局](web-groundstation/README.md)を使います。
Linux 基地局に専用 Wi-Fi AP を用意し、ローバーと操作端末を同じ AP に接続して、
ブラウザから HTTPS で開きます。映像とテレメトリを表示し、操作端末につないだゲームパッドを読み取ります。

操縦権を取得したら、左スティックを中立にして **ARM** を押します。左スティックの上下で前後進、
斜めでカーブ、真横でその場旋回します。始動 PWM とスロットルカーブは未 ARM のときに設定できます。
停止は **STOP** または Esc です。車輪を浮かせ、[実機検証計画](HARDWARE_TEST_PLAN.md)に沿って始めます。

## ハードウェア

動画の6輪試作機は XIAO ESP32S3 Sense と L298N を使い、黄色いTTギヤードモーターを左右3個ずつ搭載しています。
実機では5V降圧型DC-DCコンバーターでXIAOに給電しています。シャーシとモーター数は自由で、例えば2個・4個・6個を左右に分けて制御できます。互換ドライバーへの変更や2S・3S LiPoの選定は[部品表と電源条件](doc/build_ja.md)を確認してください。
独立したモーター電源遮断手段、AP対応Wi-Fiアダプター付きLinux基地局、ゲームパッドを用意します。
カメラの型式は [Seeedの製品資料](https://wiki.seeedstudio.com/ja/xiao_esp32s3_getting_started/) と照合します。
センサーの各リビジョンでの実機動作は未確認です。

| 用途 | XIAOのGPIO |
| --- | --- |
| 左側 ENA / IN1 / IN2 | 5 / 1 / 2 |
| 右側 ENB / IN3 / IN4 | 6 / 3 / 4 |
| オプションのMPU6500 I²C SDA / SCL | 8 / 9 |

基板間で信号GNDを共有します。モータードライバーの定格を確認し、ENA/ENBにPWMを入力する
場合はイネーブル用ジャンパーを外します。起動・リセット中もドライバーが無効になることを
確認してください。試験はモーター電源を切り、車輪を浮かせた状態から開始します。
送信前にローバー側と地上局側の無線設備・アンテナの条件を確認します。

## ファームウェアのビルド

ファームウェアは Linux と Python 3.12 でビルドを検証しました。仮想環境には `python3-venv` が必要です。

```sh
python3 -m venv .venv
. .venv/bin/activate
python -m pip install --no-cache-dir platformio==6.1.18
cp -n include/wifi_config.h.example include/wifi_config.h
pio run -e seeed_xiao_esp32s3_prod
```

書き込む前に `include/wifi_config.h` の接続情報を設定します。
`CONTROL_SOURCE_IP` に**基地局のAP側**のIPv4アドレスを設定します。
未設定または無効な場合はモーター操作が無効です。
`UDP_TARGET_IP` に**地上局PC**のアドレスを指定すると映像とテレメトリの送信先を固定できます。
未設定の場合は `PING` で登録します。操縦元IP設定済みなら、登録もそのIPからの `PING` に限ります。
各ツールの `--car-host` には**ローバー自身**のアドレスを指定します。

`pio run -e seeed_xiao_esp32s3_prod -t upload` で書き込みます。この設定ではUSBを待たずに電池で起動できます。
開発用の `seeed_xiao_esp32s3` はUSB CDCの接続を待ち、115200 bpsで起動ログを出力します。
`imu_test` はGPIO 8/9で行う独立したIMU診断です。

## ネットワークと操縦プロトコル

信頼できる専用Wi-Fiを使います。ローバーはUDP 8888でコマンドを受け、UDP 5000で映像、
8890でテレメトリを送ります。送信元IPで操縦コマンドを制限します。
物理安全と認証の制約は [SECURITY.md](SECURITY.md) を確認してください。
Web 基地局は `OPENFPV_ROVER_IP` で接続するローバーを指定します。状態・最新画像の HTTPS API は
[Web 基地局の手順書](web-groundstation/README.md)を参照してください。

## Python 診断・計測ツール

デスクトップクライアント、HUD、録画、計測には、Pythonの仮想環境に `tools/requirements.txt` を
インストールします。GUIランチャーには `python3-tk` とOpenCVのウィンドウ表示用ライブラリも必要です。
同じUDPポートを使う受信ツールを起動する前に、Webサービスを停止します。

```sh
python tools/find_car.py --iface wlan0
python tools/fpv_gamepad_client.py --car-host ROVER_IP
# GUIランチャーを使う場合
python tools/ground_station_launcher.py
```

ライブ映像を待ち、スティックを中立にして映像ウィンドウを選び、**Aキー**で操縦を許可します。
Esc/Qで終了し、STOPを送信します。正常に復号した映像が途絶えると、地上局は停止を求めて
操縦許可を解除します。鮮度は、最新の復号済みフレームの最後のチャンクを地上局が
受信した時刻で判定します。FPVとHUDは表示待ちの復号済みフレームを1枚だけ保持します。
映像復旧後は、中立位置から再度Aキーで許可してください。
ゲームパッドが外れたことを検出するとクライアントは終了します。
CLIの `--no-video` は直接目視できる場合のみ使い、`--arm-button INDEX` を指定してください。
GUIでは操縦用の映像表示か、単独のHUDビューアを選べます。

車輪を浮かせた状態で動作を確認できます。ファームウェアと地上局ツールは同じ版を使います。

```sh
python test/main.py --host ROVER_IP --wait-reply PING
python test/main.py --host ROVER_IP --arm --drive 35 35
python test/main.py --host ROVER_IP --stop
```

ベンチ試験は符号付きPWMのペアを1回送り、終了時にSTOPを要求します。
Python APIの走行には、`tools.api` の `DriveSession` を設け、明示的にARMします。
STOP、Wi-Fi切断、監視満了の後は新しいARM手続きが必要です。
旧形式のARM、DRIVE、方向指令、速度設定では走行できません。操縦の許可と停止は人間が管理してください。
IP制限とセッションIDに暗号学的な認証はありません。

### 映像、録画、計測

表示のみは `tools/udp_viewer.py`、テレメトリ付きは `tools/fpv_hud_viewer.py --car-host
ROVER_IP` を使います。ゲームパッドクライアントの `--record` で録画できます。
同じUDPポートを使うクライアントは同一PCで同時に起動せず、計測時はロガーを単独で使います。

```sh
python tools/fpv_log_capture.py --out capture.csv
python tools/fpv_metrics.py --csv capture.csv --label bench
```

計測前に `PING` か固定送信先の設定で、受信PCを登録します。VIDタイムスタンプから相対遅延と
ジッターを比較できます。絶対表示遅延は被写体と表示画面を共通の時刻基準で測ります。
手順は [実機検証計画](HARDWARE_TEST_PLAN.md) を参照してください。

## ホストテストとライセンス

```sh
g++ -std=c++11 -Wall -Wextra -Werror -Iinclude tests/protocol_test.cpp -o /tmp/rover-protocol-test
/tmp/rover-protocol-test
ROVER_PROTOCOL_TEST=/tmp/rover-protocol-test python -m unittest discover -s tests -v
```

自作コードと資料は [Apache License 2.0](LICENSE) で提供します。再配布時はライセンスを同梱し、変更したファイルには変更を明記し、適用される帰属表示と [NOTICE](NOTICE) の内容を保持してください。MIT等で提供した過去の版には当時の許諾が引き続き適用されます。[第三者ライセンス一覧](THIRD_PARTY_NOTICES.md)も参照してください。
