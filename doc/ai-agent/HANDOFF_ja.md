# AIエージェント開発の再開メモ

## 現在地

開発は `feature/ai-agent` で継続する。Observerの一問一答と停止中の監視モードCP03〜05を実装した。CP02の実画像評価と基地局Web画面からの実送信は未完了で、CP03〜05も実環境での認識精度・通信負荷は未測定。

CP06の決定的な仮想車体と故障注入を実装し、9件のローカル試験を確認した。CP07では認証済み操縦WebSocketにsession・世代・期限付きSTOPゲートを追加し、画面に委譲・停止待ち状態を表示する。Rust 34試験とClippyが成功。Playwright全14件のうち7件成功、7件skipで、STOP ACK遅延・欠落と操縦WebSocket切断の模擬試験も成功した。RTH競合拒否はRustゲート試験で確認。AIの移動提案は受理しない。画面からの明示委譲と、実機のSTOP応答・物理停止を結ぶ試験は未実施。

## 開発時の確認

- [チェックポイント台帳](CHECKPOINTS.md)を状態の正本として、前提CPと試験票を確認する。
- 実機変更前に対象、復元手段、許可を確認する。ファーム書き込みは別途許可が必要。
- 画像・位置・認証情報・個人の試験生ログはリポジトリに入れない。必要な証拠は非公開の実験記録に保存する。
- 実機の動作試験では、模擬結果を物理停止の証拠として扱わない。

## 再現用コマンド

```sh
python3 -m unittest discover -s tools/ai-agent -p 'test_mock_vehicle.py' -v
python3 tools/ai-agent/mock_vehicle.py
```
