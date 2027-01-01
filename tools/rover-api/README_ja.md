# ブラウザから独立したローバー操縦 PoC

手動操縦とGNSSを備えたOpenFPV Rover基地局に、ブラウザを介さない操縦APIを追加するPoC。基地局プロセスだけが車体UDPを扱う。手動ブラウザとUnixソケットAPIは一つの操縦権を共有する。同梱のsystemd構成ではブラウザ向けHTTPSを別のsystemdソケットで公開し、ソケットとプロキシを止めても操縦APIは残る。車体の電源や接続がない間は、最終画像・GPSの鮮度・操作記録を分析できる。

## 端末から使う

`STATION_SSH` に基地局のSSH接続先を設定し、開発機で現在のローバー状態を読む。

```bash
printf '{"method":"status"}\n{"method":"gps"}\n' |
  python3 tools/rover-api/roverctl.py --host "$STATION_SSH" bridge
```

手動画面が操縦権を持っている場合は、設定の「操縦権を手放す」を押す。監視下の試行でLuna lowに目的を伝える。上下逆に取り付けたカメラには `--camera-rotation 180` を指定する。

```bash
printf '%s\n' '周囲をカメラで確認し、空いている方向へ短く一手動いて停止して。' |
  python3 tools/rover-api/roverctl.py --host "$STATION_SSH" --camera-rotation 180 --allow-motion run
```

最初の静止画はプロンプトに添付する。映像補正は開発機のCLIで行い、フレームIDはそのまま保持する。回転や反転を指定した場合はPython Pillowが必要。 `--camera-mirror` は左右反転用。

`run --prompt-file task.txt` でも指定できる。1コマンドが1 Codexセッション。SSH接続とUnixソケット接続をそのセッション内で共有する。MCPから使う場合は同じCLIの `mcp` をstdioサーバーとして登録し、必要な試行だけ `--allow-motion` を指定する。手動画面の「操縦権を取得」を明示的に押すとエージェントの試行を中断する。画面の自動再接続は操縦権を奪わない。プログラムを中断するとソケットが閉じ、進行中の一手はSTOPで打ち切る。試行の画像と操作ログは開発機のプライベートな状態ディレクトリへ保存する。Lunaに画像を見せる試行では画像がモデルに渡る。

## Linux基地局への配備

[Web基地局](../../web-groundstation/README.md)が既定の専用AP（`10.42.0.1:8443`）で稼働している場合は、`deploy/install-station.sh` を使える。リリース用にビルドした基地局実行ファイル、`ui/dist` の内容を入れた `ui/`、`roverctl.py`、`skills/`、`deploy/` のインストーラーとsystemdユニットを同じ配備ディレクトリに用意し、配備対象のファイルの `SHA256SUMS` を作る。

操縦と録画を終えてから基地局で `sudo bash install-station.sh` を実行する。既定ではsudoを呼び出したユーザーのグループに操縦APIを許可する。別の非rootユーザーを指定する場合は `OPENFPV_OPERATOR_USER` を使う。更新後はHTTPSとUnix APIの両方を確認し、復元用スクリプトのパスを表示する。

## API

Unixソケットは基地局の `/run/openfpv-rover/control.sock`。JSONオブジェクト1行を送り、応答1行を受け取る。複数リクエストを重ねず、前の応答を待つ。LANに操縦APIを公開しない。ソケットは基地局ユーザーとインストール時に指定した操作者グループからアクセスできる。

| メソッド | 引数と結果 |
|---|---|
| `status` | 接続、車体制御状態、所有者、この接続の試行許可、前回停止 |
| `camera_snapshot` | JPEGのBase64、フレームID、鮮度、ライブかどうか |
| `gps` | 現在の測位と鮮度。測位なしはnullまたは無効フラグ |
| `arm` | この接続に90秒の試行許可を与える。推論中は車体をディスアームしたままにする |
| `move` | `direction` は `forward`、`backward`、`left`、`right`。 `duration_ms` は60・80・120。 `frame_id` はこの接続で直近に取得したライブ画像。1回の制御指令後にSTOPし、車体の応答を返す |
| `stop` | 進行中の操作を止め、試行の許可を解除。STOP応答が無い場合はその旨を返す |

移動直前にARMを照合し、現在の接続とライブ映像を確認する。モデルの応答を待てるように、操縦の根拠にしたライブ画像は最大15秒以内とし、後続の移動には前回のSTOP後の新しい画像を求める。電波断後の再開には新しい試行許可が必要。STOP応答の取得と物理停止の測定は別に記録する。

## 開発確認

```bash
cd web-groundstation
cargo test --locked
cargo build --locked
cd ..
python3 tools/rover-api/test_headless.py
```

`OPENFPV_HEADLESS=1` と `OPENFPV_CONTROL_SOCKET` を設定すると、証明書やWebアセットを使わずに起動できる。 `OPENFPV_LISTEN` と `OPENFPV_ROVER_IP` は既存の基地局・車体のアドレスを使う。

## 最初の実機試行

実機試験では、基地局に接続した車体を、開発機のCLIから `gpt-6-luna` の `low` で操作した。カメラは180°補正。開始時に手動操縦権が空いていることを確認した。

- ライブ画像390を根拠に操縦を許可し、左旋回60 msを1回送信した。移動APIはSTOP応答あり、車体ARM解除を返した。
- 停止後のライブ画像603を取得した。操作者の試行を終了するSTOPにも車体が応答し、操縦許可が解除された。
- 前後の画像では視点が変化した。画面内の固定物は左へ移ったため、車体の実旋回方向とAPIの左右が一致するかは次回に目視で確認する。旋回角度と停止距離は未測定。
- 生の画像と操作ログは開発機に保存し、リポジトリには結果の要約だけを記載した。

## GPS座標1点へ移動するPoC

空が開けた試験区画で、目標の緯度・経度を十進度で指定する。既定では距離、真北基準の方位差、次の一手を表示するだけ。

```bash
python3 tools/rover-api/roverctl.py --host "$STATION_SSH" \
  gps-run --lat "$GOAL_LAT" --lon "$GOAL_LON"
```

GPS駆動を有効にする前に、既存の短い操縦APIで前進と左右を目視する。基地局サービスの設定に、左右が通常どおりなら `OPENFPV_GPS_TURN_SIGN=normal`、逆なら `reversed` を指定する。直進の移動量と停止位置を測った区間だけを `OPENFPV_GPS_FORWARD_MS`（120・250・500のいずれか）で指定する。2つの設定を入れるまで、GPS実行は無効。方位は基地局の校正と磁気偏角の設定を使う。

```bash
python3 tools/rover-api/roverctl.py --host "$STATION_SSH" --camera-rotation 180 \
  gps-run --lat "$GOAL_LAT" --lon "$GOAL_LON" --execute
```

開始地点から15 m以内の1点が対象。90秒・20手まで。基地局が距離と方位差を計算し、Luna lowが毎手のカメラ画像を確認して許可した場合に限り動く。次の一手には新しい映像が必要。実行中は映像だけが途切れても指定時間まで進んでSTOPし、次の操作に移る前に映像の復帰を待つ。操作指令への車体応答や測位が途絶える、または手動介入された場合は途中でも停止する。3 m以内の異なる測位3回を到着とする。フェンス内の障害物を回避する経路は扱わない。

UnixソケットAPIには `gps_plan(lat, lon)`、`gps_arm(lat, lon)`、`gps_move(direction, duration_ms, frame_id)` を追加。プレビューは `gps_plan` だけを呼ぶ。通常の `move` は元の短い動作を使う。
