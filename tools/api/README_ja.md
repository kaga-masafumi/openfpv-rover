# Python 操縦・状態確認API

リポジトリのルートでPythonを実行し、`ROVER_HOST` または各関数の `host=` でローバーの
IPアドレスを指定します。`tools.api.ping` は制御ポートの疎通確認です。
`camera_status` は同じローバーのUDP映像データグラムの形式を検査します。
映像ポートを単独で使い、映像表示はビューアで確認してください。

```python
from tools.api import ping, stop

rover = "192.0.2.10"  # 実際のローバーのアドレスに置き換える
print(ping(host=rover))
print(stop(host=rover))
```

走行系のAPIは、登録した地上局PCから、人が明示的にARMした後で使えます。APIは自動で
ARMしません。ファームウェアの `ERR` は `ok=False`、通信失敗は `RoverControlError` です。
1回のAPI呼び出しで走行指令を1回送信します。走行を継続するには約500 msの監視時間内に
正規指令を更新する必要があります。車輪を浮かせ、人が操作を監督し、物理電源遮断手段を
確保します。詳しくは [SECURITY.md](../../SECURITY.md) を参照してください。
