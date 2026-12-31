# チェックポイント台帳

[入口](README.md) · [依存関係の考え方](ROADMAP.md) · [共通試験規約](TEST_MATRIX.md)

状態の正本はこの表。未着手 → 開発中 → 実機待ち → 合格。障害・再評価時は保留とし、解除条件を試験票に残す。実機不要のCPは模擬試験の証拠で判定する。合格時は試験票に実測・判定者・対象版を記入する。

所有者の指示でCP02の観葉植物を使った実験は保留し、CP03〜05の停止中の監視機能を先行実装する。CP02の実画像評価は未完了。CP16の静止測定は先行できる。CP16の駆動を伴う評価にはCP07が必要。

| 試験票 | 前提CP | 状態 | 担当 | 最終確認日 | 対象版・証拠ID |
|---|---|---|---|---|---|
| [CP00 現行環境の基準計測](checkpoints/CP00-baseline.md) | なし | 実機待ち | — | 2026-12-30 | 43360aa / ソース復元・ホスト試験、実映像5分比較・録画再生 |
| [CP01 通信共存とテキスト応答](checkpoints/CP01-codex.md) | 00 | 開発中 | — | — | 基地局での認証済みテキスト応答と既存回線でのFPV共存を確認 |
| [CP02 実カメラで一問一答](checkpoints/CP02-observer.md) | 01 | 開発中 | — | — | CLI実画像とWeb模擬試験を確認。[新基地局での再開手順](HANDOFF_ja.md)を参照 |
| [CP03 画像品質と利用量の比較](checkpoints/CP03-cost.md) | 02 | 開発中 | — | 2026-12-31 | 3段階の縮小、応答時間、成功時のJPEG容量。認識精度とFPV負荷の比較は保留 |
| [CP04 停止中の変化監視](checkpoints/CP04-watch.md) | 03 | 開発中 | — | 2026-12-31 | ローカル差分、照会制限、映像断の一時停止を実装 |
| [CP05 自然言語ミッションの観察試験](checkpoints/CP05-director.md) | 04 | 開発中 | — | 2026-12-31 | 観察条件、照会履歴、撮影時の車体位置を地図に記録。地点・領域指定は未着手 |
| [CP06 模擬車体と故障注入](checkpoints/CP06-mock.md) | 05 | 合格 | — | 2026-12-31 | ローカル仮想車体・9試験、実制御との接続はCP07 |
| [CP07 介入・停止・権限移譲](checkpoints/CP07-handoff.md) | 06 | 開発中 | — | 2026-12-31 | session・世代・期限付きSTOPゲート。STOP待ち中も設定画面へ移動・保存可能、ARMと移動はロック。実機停止は未確認 |
| [CP08 その場旋回](checkpoints/CP08-turn.md) | 07 | 開発中 | — | 2026-12-31 | ハードウェアI/Oなしの方位整列デモ。CP07実機試験と旋回実測は未完了 |
| [CP09 旋回だけで対象探索](checkpoints/CP09-scan.md) | 08 | 未着手 | — | — | — |
| [CP10 短い直進と制動距離](checkpoints/CP10-advance.md) | 09 | 未着手 | — | — | — |
| [CP11 停止対象へ段階的に接近](checkpoints/CP11-approach.md) | 10 | 未着手 | — | — | — |
| [CP12 カメラ光学校正](checkpoints/CP12-optics.md) | 02 | 未着手 | — | — | — |
| [CP13 指定マーカーの識別](checkpoints/CP13-marker.md) | 12 | 未着手 | — | — | — |
| [CP14 相対距離と向きの有効範囲](checkpoints/CP14-pose.md) | 13 | 未着手 | — | — | — |
| [CP15 無人台車への追従](checkpoints/CP15-cart.md) | 10,14 | 未着手 | — | — | — |
| [CP16 測位と方位の評価](checkpoints/CP16-gnss.md) | 00 | 未着手 | — | — | — |
| [CP17 GPS誘導の出力なし検証](checkpoints/CP17-guidance.md) | 16,06 | 未着手 | — | — | — |
| [CP18 GPSの短距離実走](checkpoints/CP18-gps-drive.md) | 10,17 | 未着手 | — | — | — |
| [CP19 地点移動と視覚探索の統合](checkpoints/CP19-mission.md) | 11,18 | 未着手 | — | — | — |
| [CP20 独立停止系と死角の評価](checkpoints/CP20-cutoff.md) | 15 | 未着手 | — | — | — |
| [CP21 対人追従の段階審査](checkpoints/CP21-follow-me.md) | 20 | 未着手 | — | — | — |
