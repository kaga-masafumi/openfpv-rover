# OpenFPV Rover | AIエージェント開発引き継ぎ

**実行計画 v1.0 ／ 要件 v3.0 ／ 2026-12-30 策定**
Start with the [handoff](HANDOFF_ja.md) and [checkpoint register](CHECKPOINTS.md). The first demonstration is a single live camera question on a stationary rover. No driving permission is implied.

最初の実演は、停止したローバーの前に物を置き、人間が「青いボールはどっち？」と聞く。Codexがその場で取得した画像を見て答え、操作者が同じ画像と回答を見比べる。ここで一度レビューする。

| 知りたいこと | 読む文書 |
|---|---|
| 基地局変更後の再開手順 | [開発引き継ぎメモ](HANDOFF_ja.md) |
| 今どこまで進んだか、次の試験は何か | [進捗台帳](CHECKPOINTS.md) → 各CPの試験票 |
| どの順に開発し、どこで見直すか | [ロードマップ](ROADMAP.md) |
| 何を実現するか、誰に何を許可するか | [要件](REQUIREMENTS.md) |
| 既存コードと新設部分の境界、データと制御の流れ | [設計](ARCHITECTURE.md) |
| どう測り、どんな場合に中断するか | [試験規約](TEST_MATRIX.md) |
| なぜその方式にしたか、変更できる前提は何か | [判断記録](DECISIONS.md) |

## 次の開発者・AIへの依頼文

> 上記の文書と台帳で最初の未完了CPの試験票を読む。依存CPの合格証拠を確認する。
> 現物と文書の差を報告し、今回の作業範囲を決める。調査、最小変更、模擬試験、許可済みの実機確認の順に進める。
> 実機がなければ模擬試験と手順整備まで進め、未確認項目を明記する。試験票と台帳を同じ変更で更新し、次に一つだけ何を試すかを残す。
> この文書は実機操作、クラウド送信、認証、デプロイ、GitHub公開の許可を与えない。

## 再開時の照合

リポジトリ直下で以下を実行する。差分は手元だけで確認し、資格情報を含む出力を共有しない。

```sh
git status --short --branch
git rev-parse HEAD
git diff --stat
git diff --cached --stat
git ls-files --others --exclude-standard
```

策定時は `feature/gnss-compass` の基点 `acc4316` に未コミットの変更が重なっていた。特に `doc/navigation_ja.md`、`doc/rth_ja.md`、`web-groundstation/src/navigation/`、`web-groundstation/ui/src/FieldMap.tsx` は当時未追跡。基点だけで試験環境を再現できない。欠けていれば対応する作業版・バックアップを確認し、該当機能を保留する。既存差分を破棄・一括ステージしない。

現物確認の起点は [基地局](../../web-groundstation/README.md)、[通信仕様](../udp_stream_spec.md)、[実機試験](../../HARDWARE_TEST_PLAN.md)、[セキュリティ](../../SECURITY.md)。稼働版とソースの一致はCP00で改めて確認する。過去の測位成功から現在の測位精度や帰還走行の安全性は判断できない。
