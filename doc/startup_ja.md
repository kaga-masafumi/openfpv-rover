# 初回起動から走行まで

[English](startup.md) · [ハードウェア](build_ja.md) · [基地局の詳細](../web-groundstation/README.md)

車体と基地局は同じ版を使います。専用Linux基地局のリポジトリ直下で作業します。車輪を浮かせ、モーター電源を切り離し、USB書き込み時は外部給電も外します。まず[安全上の制約](../SECURITY.md)を確認してください。

GitHubで対象のコミットを開き、Code → Download ZIP から取得し、展開したフォルダーでBashを開きます。以下のコマンドは同じシェルで順に実行し、エラーが出たら先に原因を解消します。

## 1. Linuxでビルド

Ubuntu 24.04の例です。事前にRust 1.88以上、Node.js 22.12以上とnpmを用意します。録画サービスにはシステムのPythonを使い、以下の仮想環境はPlatformIO用にします。

```sh
sudo apt install curl build-essential pkg-config python3-venv python3-gi python3-gst-1.0 \
  gir1.2-gstreamer-1.0 gstreamer1.0-plugins-{base,good,bad} \
  network-manager dnsmasq-base nftables openssl iproute2
python3 -m venv .venv
.venv/bin/python -m pip install platformio==6.1.18
cargo build --release --locked --manifest-path web-groundstation/Cargo.toml
npm --prefix web-groundstation/ui ci
npm --prefix web-groundstation/ui run build
stage=$(mktemp -d)
cp web-groundstation/target/release/openfpv-groundstation "$stage/"
cp -R web-groundstation/ui/dist "$stage/ui"
cp -R web-groundstation/deploy "$stage/"
nmcli device status
ip -4 route
```

## 2. 新規の基地局に一度だけ導入

管理用回線は別に確保します。NetworkManager管理下で未接続かつAP対応のUSBアダプターと、未使用のプライベート/24の末尾.1を使います。以下は置換用の例です。スクリプトはWi-Fiプロファイル、ファイアウォール規則、認証情報とサービスを作るため、内容を確認し、既存環境には再実行しません。

```sh
iface=USB_WIFI_INTERFACE
ap=192.168.50.1
nmcli -g WIFI-PROPERTIES.AP device show "$iface"
sudo bash "$stage/deploy/install.sh" "$iface" "$ap"
systemctl is-active openfpv-groundstation openfpv-groundstation-ap
curl --cacert /opt/openfpv-groundstation/openfpv-ca.crt "https://$ap:8443/api/v1/status"
```

新しいSSIDとWi-Fiパスワードを入力します。両サービスがactiveになり、車体指定前は操縦不可のJSONが返ります。操縦端末には信頼できる経路で上記の公開CA証明書だけを渡し、ブラウザの認証局として登録します。CA秘密鍵はコピーしません。基地局自身またはAP接続端末から https://192.168.50.1:8443/ のアドレス部分をAPの値に置き換えて開き、HTTPSの証明書エラーがないことを確認します。

## 3. 車体の設定と書き込み

```sh
cp -n include/wifi_config.h.example include/wifi_config.h
```

Git管理外のヘッダーを編集し、WIFI_SSIDとWIFI_PASSWORDをAPに合わせます。CONTROL_SOURCE_IPのコメントを外し、基地局のAP側IPを指定します。送信先固定時はUDP_TARGET_IPも同じ値です。このファイルや認証情報入りバイナリを共有しません。USB機器を特定し、上書き前に既存ファームをバックアップします。

```sh
.venv/bin/pio device list
.venv/bin/pio run -e seeed_xiao_esp32s3_prod
.venv/bin/pio run -e seeed_xiao_esp32s3_prod -t upload --upload-port USB_DEVICE_PATH
```

一覧のポート名に置き換えます。自動で書き込みモードに入らない場合はBOOTを押しながらRESETを押して離し、BOOTを離してポートを再確認します。書き込み後にリセットします。USBを抜いてから確認済みの電池給電に切り替えます。開発版はUSBシリアルを待つため、電池起動はprodを使います。

## 4. 車体を登録

```sh
python3 tools/find_car.py --iface "$iface"
sudoedit /etc/openfpv-groundstation/station.env
```

OPENFPV_ROVER_IPにはDHCPで割り当てられた**車体自身**のIPを確認して指定します。初回はOPENFPV_MAX_PWM=35を維持します。停止状態で再起動し、操縦用パスフレーズは基地局で他人に見られないように確認します。Wi-Fiパスワードとは別です。

```sh
sudo systemctl restart openfpv-groundstation
sudo cat /etc/openfpv-groundstation/operator-passphrase
```

## 5. 車輪を浮かせて確認

![Settings demo / 設定例](images/settings.png)

画面は模擬値です。Settings → Language で英語、日本語、簡体字中国語、韓国語、スペイン語、フランス語、ドイツ語、ブラジルポルトガル語を選択できます。初期値は英語で、選択はブラウザごとに保存します。操縦者がARM解除中に保存したフェイルセーフは次回ARMから基地局全体に適用されます。

1. ゲームパッドのボタンを押し、操縦権を取得してライブ映像を確認します。設定で左スティックの値を見ます。物理遮断とリセット時の出力無効を確認してから、台上でモーター電源を入れます。
2. 操縦画面にフォーカスし、左スティックを中立にしてSTARTを0.6秒長押しするかARMを押します。上下で前後進、斜めでカーブ、左右でその場旋回します。STARTを一度離して再度押すか、STOPまたはEscで停止します。動き続ける場合は物理遮断します。
3. [ベンチ試験](../HARDWARE_TEST_PLAN.md)を行い、出力ゼロと車輪の停止を別々に確認します。常に目視し、映像が切れても直ちに停止するとは限らない点に注意します。

**初期設定では映像だけが途絶えても最大5秒間は走行可能です。** HOLDではゼロ出力を指令し、最初のゼロ応答期限は400ms、以後の応答待ちは3秒です。車体の監視期限は500ms、操縦入力の期限は250msです。同じ操縦セッションでは自動再ARMが有効です。READYから新たに外側へ15%倒すと中立を経ずに発進します。復帰を取り消すにはSTOPを押します。

## 6. 録画とトラブル対処

操縦権とライブ映像を確認し、必要なら録画開始前に車体マイクを有効にします。録画停止後は基地局への保存完了を待ちます。ARMを解除し、録画画面でWebMを再生・ダウンロードします。Linuxの保存先は /var/lib/openfpv-groundstation です。音声は車体マイクのみで、OSDは入りません。撮影・録音前に許可を確認します。

- **起動しない・映像なし** — 負荷時電圧、prod版、アンテナ、AP設定、DHCPアドレス、UDP送信先、他の受信アプリを確認します。journalctl -u openfpv-groundstation で確認し、生ログは公開しません。
- **上下・左右反転** — 180°回転と左右反転を個別に設定し、録画前に文字の向きを確認します。
- **PWMだけ動く** — モーター電源、イネーブル、GND、配線を確認します。初期上限35では始動しない場合があります。車輪を浮かせ、毎回ARM解除と動力遮断をしてからstation.envの上限を少しずつ上げ、サービスを再起動します。都度STOPも再確認します。開始PWMを測定した始動域付近にし、カーブを1より大きくすると低入力域が穏やかになります。試運転車の約170/255はその車体での目安です。
- **録画できない** — 映像、操縦権、空き容量、GStreamerプラグイン、サービスログを確認します。ブラウザ保存モードの場合はタブを閉じる前にダウンロードします。

## 任意のフィールドPC設定とAPI

通常の導入では操縦用ログインが必要です。物理的に管理できる基地局では、一般権限の専用デスクトップアカウントを用意し、OSの自動ログインとローカル起動処理を組み合わせられます。[専用UIDと実行時ディレクトリ](../web-groundstation/README.md#optional-dedicated-field-pc)を設定し、そのユーザーの起動処理でUnixソケットから新しい32文字のチケットを取得し、信頼済み基地局URLの末尾に `#field=TICKET` を付けて開きます。チケットは保存・ログ出力・共有しません。ロック解除状態のPCを扱える人はARMできます。専用アカウント、自動ログインと起動処理は環境ごとの設定で、この手順では自動導入しません。

AP参加端末は操縦用ログインなしでHTTPS経由の `GET /api/v1/status` と `GET /api/v1/snapshot.jpg` を閲覧できます。カメラにアクセスできる端末を制限します。新しい映像がなければ画像取得は503です。エージェントの用途は読み取りに限定し、走行は人が管理します。
