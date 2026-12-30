# 構成と責務

[入口](README.md) · [要件](REQUIREMENTS.md) · [判断記録](DECISIONS.md)

## 既存の接続点（策定時の作業版）

| 場所 | 調査箇所 |
|---|---|
| `web-groundstation/src/main.rs`, `video.rs` | `GET /api/v1/status`, `GET /api/v1/snapshot.jpg`。fresh_frame は基地局受信後500 ms未満。鮮度切れは503。撮影時刻・映像全体の遅延は別途計測 |
| `web-groundstation/src/control.rs`, `src/rover_control.cpp` | `/ws/control`、40 ms tick、ブラウザ入力250 ms、最初のゼロ応答待ち400 ms。車側watchdog（公称500 ms）と手動の映像HOLD設定を別々に確認する |
| `web-groundstation/src/navigation.rs`, `navigation/{calibration,rth}.rs` | 操作者向け `GET /api/v1/navigation`、磁気校正と帰還プレビュー。実走許可は独立。3D fix、衛星8以上、水平精度2.5 m以下、測位経過500 ms未満など既存の検査を迂回しない |
| `web-groundstation/ui/src/` | `main.tsx` の映像向き、`FieldMap.tsx` の地図操作、`Rth.tsx`、`Compass.tsx`、`catalog.json` を照合 |

## 新設案

```text
操作者 → React AIタブ → Rust基地局 → 読取専用の観測アダプター
                              ↓ 許可済みの一枚と質問
                    隔離ワーカー → Codex app-server（stdio）→ 推論
                              ↓ 構造化した回答・後期のみ動作提案
                      Rustで検証 → UIとローカル記録
CP06    提案 → 検証 → 模擬車体
CP07以降 提案 → 権限・期限・状態の検査 → 既存制御系 → 車体
         人間のSTOP → 基地局の取消・停止経路 → 車体
CP12以降 JPEG → ローカルOpenCV → マーカー観測 → 同じ検査
```

- Observerは読み取り専用。モデルへ操作者Cookie、制御ソケット、シェル、任意ファイル、設定変更、ファーム更新、直接UDP、ARM、PWMを渡さない。ワーカーの権限と通信先を制限し、プロンプトだけに頼らない。新しい公開待受を増やさない。
- 画像は明示した一枚のみ一時領域に置き、処理終了・失敗時に破棄する。画像内の文字とモデル出力を信頼しない。キャンセル、応答期限、キューの上限を持ち、制御ループで推論を待たない。
- 初期候補はChatGPT認証のCodex app-server。CP01で導入版のスキーマを確認し、`localImage`、`outputSchema`、`thread/tokenUsage/updated`、`account/rateLimits/read` の可否を記録する。認証は所有者が行う。別モデルには下記の契約を実装したアダプターを使う。
- 将来の `rover-director/SKILL.md` は判断手順を担当。詳細は `references/` の vehicle、perception、navigation、follow-me、safety に分け、必要な部分だけ読む。補助処理は observe、mission、watch、report に分割する。CP06で模擬検証した後に限定MCPを検討する。
- ツール候補は `rover.observe/status/position/heading/capture/report`、取消用 `stop/handoff`、動作提案用 `scan/turn/advance/navigate/track/follow`。段階ごとに許可リストを作る。任意コマンド実行は提供しない。

## モデルに依存しない最小契約案

| データ | 必須の意味 |
|---|---|
| Observation | observation_id、frame_id、受信時刻、age_ms、向き、画像寸法、参照、測位・方位の有効性と各経過時間 |
| Answer | observation_id、結論（発見・見えない・不明）、画面内の位置、根拠、短い回答。CP02では動作フィールドを拒否 |
| Mission | mission_id、世代、操作者、目的、区域、許可動作、速度・時間・利用量の制約、中止条件 |
| Proposal | mission_id、世代、action_id、observation_id、動作、単位付き引数、期限。期限と上限は基地局で制限 |
| Result | action_id、受付・拒否・停止理由、前後観測、停止確認、次の判断。観測不能はnull |

時刻差は同一ホストの単調時計で測る。再起動・再接続で識別子を更新する。座標は緯度経度の度、距離はm、方位は北から時計回りの度。磁北・真北・GPS進行方向を区別し、偏角と取付補正を二重適用しない。画像指定は表示変換後の左上原点で正規化し、余白を除く。

## 制御の不変条件

制御主体は手動・既存帰還・AIの一つまで。手動からの明示的な委譲後だけ、許可した動作を一つずつ受理する。重複、古い世代、期限切れ、古い観測、未知の動作、上限外の値は拒否する。AI実行中は手動用の自動復帰設定を継承しない。

介入、必要なセンサー失効、制御断、クラウド依存中の回線断、処理停止、予算切れで世代更新 → キュー取消 → ローカルSTOP → 停止確認待ち。既存の `OK STOP` 単独ではどの指令への応答かも物理停止も保証できない。確認不能なら停止要求を維持し、警告と物理遮断手順を提示する。安全を確認後、人間の明示操作で手動に戻す。遅い回答から復帰させない。
