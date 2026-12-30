# 判断記録

[入口](README.md) · [試験規約](TEST_MATRIX.md)

| ID | 採用した方針と理由 | 変更を検討する条件 |
|---|---|---|
| D01 | 実カメラの一問一答を先に試す。画像経路、認証、判断を駆動から切り離せる | CP02で左右不一致なら表示変換、誤認なら照明・解像度を単独で調べる |
| D02 | 基地局のRustが権限と停止を担当。推論は交換可能な別プロセス | 基地局負荷が高ければ推論アダプターを別PCで比較。停止責務は基地局に残す |
| D03 | 会話履歴は目的、現在地、直近の観測差分、次の問いに要約。必要時のみ画像を送る | CP03・04で見逃しが増えれば解像度や再確認周期を調整 |
| D04 | 探索の終点は停止報告。単眼カメラの任意物体には確実な距離がない | CP11で接近条件を限定。測れない距離は不明のまま |
| D05 | 追従は既知寸法のマーカーとローカル処理。認識対象の同一性と待ち時間を測りやすい | CP14で検出範囲が狭ければ寸法、印刷、カメラを一つずつ変更 |
| D06 | 車輪エンコーダー・独立距離センサーの存在を前提にしない。対人試験前に独立停止を要求 | CP20の実測で停止距離と死角を評価できなければ対人段階を保留 |
| D07 | 固定の判断回数制限を置かず、進捗、予算、期限で管理 | 反復や課金の実測から上限を見直す。停止条件の緩和は再試験 |

## 参考にする設計

- RimWorldの `rimagent` フォークの `feat/director-autonomy` で `skills/rimworld-director/SKILL.md`、`bridge_watch.py`、`bridge_control.py` を参照候補とする。差分監視、必要時の詳細取得、人間への引継ぎを参考にする。物理停止は別に設計する。
- [physical-ai-picar](https://github.com/giannisp09/physical-ai-picar)、[embodied-codex](https://github.com/lifemate-ai/embodied-codex)、[corebrum-synapse](https://github.com/Corebrum/corebrum-synapse) は比較対象。今回外部コードは取り込まない。再利用前に対象リビジョン、各ファイルのライセンス、著作権表示、NOTICE、依存物の条件を確認する。
- 導入時に [Codex app-server](https://developers.openai.com/codex/app-server/)、[認証](https://developers.openai.com/codex/auth/)、[OpenCV ArUco](https://docs.opencv.org/4.x/d5/dae/tutorial_aruco_detection.html) と手元の版を照合する。

変更時はIDを追加し、日付、契機となったCP・証拠、採否、残るリスク、再試験するCPを残す。過去の判断を上書きしない。
