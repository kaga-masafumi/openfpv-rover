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

走行系のAPIは、許可した地上局で `DriveSession` を明示的にARMしてから使用します。
一つのスレッドで扱い、`with` ブロックを抜けるとSTOPを要求します。
通信失敗や走行指令の拒否は `RoverControlError` になります。

```python
from tools.api import DriveSession, set_motor

with DriveSession(host=rover) as session:
    session.arm()  # 操作者が許可した場合のみ実行する。
    set_motor(30, 30, session=session)
```

APIは1回の呼び出しにつき1回の走行指令を送ります。走行を継続するには約500 msの監視時間内に
正規指令を更新してください。車輪を浮かせ、独立した物理電源遮断手段を確保します。
[SECURITY.md](../../SECURITY.md) に運用上の制約を記載しています。
