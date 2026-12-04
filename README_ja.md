# OpenFPV Rover

[English](README.md) · [安全とセキュリティ](SECURITY.md) · [UDP制御・映像仕様](doc/udp_stream_spec.md)

![License MIT](https://img.shields.io/badge/license-MIT-blue)

OpenFPV Rover は Seeed Studio XIAO ESP32S3 Sense を使う実験用の
2.4 GHz Wi-Fi 地上ローバーです。v0.1.0 公開候補には、UDP MJPEG、ゲームパッドによる
左右モーターのPWM制御、IMU・通信状態のテレメトリ、録画、相対遅延計測が含まれます。
この候補での通信距離、受信FPS、絶対表示遅延は未測定です。

## ハードウェア

XIAO ESP32S3 Senseとカメラ拡張基板、L298N等のデュアルHブリッジ、DCモーター2個、
各機器の定格に合った電源、独立したモーター電源遮断手段、ゲームパッド付きLinux PCを用意します。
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

検証した環境はLinuxとPython 3.12です。仮想環境には `python3-venv`、GUIには
`python3-tk` とOpenCVのウィンドウを開くためのOS側ライブラリが必要です。

```sh
python3 -m venv .venv
. .venv/bin/activate
python -m pip install --no-cache-dir platformio==6.1.18 -r tools/requirements.txt
cp include/wifi_config.h.example include/wifi_config.h
pio run -e seeed_xiao_esp32s3
```

書き込む前に `include/wifi_config.h` の接続情報を設定します。
`CONTROL_SOURCE_IP` に**地上局PC**のIPv4アドレスを設定します。DHCP予約を推奨します。
未設定または無効な場合はモーター操作が無効です。
`UDP_TARGET_IP` に**地上局PC**のアドレスを指定すると映像とテレメトリの送信先を固定できます。
未設定の場合は `PING` で登録します。操縦元IP設定済みなら、登録もそのIPからの `PING` に限ります。
各ツールの `--car-host` には**ローバー自身**のアドレスを指定します。

`pio run -e seeed_xiao_esp32s3 -t upload` で書き込みます。
開発用は115200 bpsのUSB CDCで起動ログを確認できます。
`seeed_xiao_esp32s3_prod` はUSBシリアル出力を無効にします。
`imu_test` はGPIO 8/9で行う独立したIMU診断です。

## 隔離ネットワークでの操作

信頼できる専用Wi-Fiを使います。ローバーはUDP 8888でコマンドを受け、UDP 5000で映像、
8890でテレメトリを送ります。送信元IPで操縦コマンドを制限します。
物理安全と認証の制約は [SECURITY.md](SECURITY.md) を確認してください。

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

## 映像、録画、計測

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

自作コードには [MIT License](LICENSE) が適用されます。
Apache-2.0で許諾された旧版には、従来の許諾が引き続き適用されます。
依存関係のライセンスと帰属表示は [第三者ライセンス一覧](THIRD_PARTY_NOTICES.md) を参照してください。
