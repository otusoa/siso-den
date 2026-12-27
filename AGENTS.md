# 設計ドキュメント

## 第1期再設計の実装ロードマップ

現在の開発順序と優先順位は [2トラック制の開発ロードマップ](docs/roadmap-development.md) を参照する。初期の垂直スライス計画は [第1期再設計 実装ロードマップ](docs/roadmap-phase1-redesign.md)、実測記録の正本は [Phase 1 基盤 PoC](docs/phase-1-poc.md)。

## Codexの作業引き継ぎ

現在の引き継ぎ先は [第1期再設計・OCRの引き継ぎ](docs/ai-context/handoff-phase1-ocr.md)。

登録済みPoCの開始時は `pnpm context:prepare <PoC ID>` を実行し、Manifestの優先順でWikiを確認する。再開時は `pnpm context:status` で進捗とキャッシュの確認日時を読む。終了時は実際の参照と検証結果を `pnpm context:save <進捗JSON>` で保存する。形式と同期方法は [AI Contextの使い方](docs/ai-context/README.md) を参照する。

本プロジェクトの設計の正本はOutline Wikiで管理する。

作業開始時はAI向け状況把握マニュアルを入口として取得し、担当PoCのContext Manifestを生成する。Manifestに記載された文書を優先順に確認し、必要な場合だけ条件付き文書を取得する。固定URL一覧を毎回一律取得しない。

- AI向け状況把握マニュアル
  https://outline-wiki.pitamai.com/doc/ai1-PNe7gShRWP

担当タスクの文書一覧と条件付き参照は `pnpm context:prepare <PoC ID>` で生成する。

## 作業規則

- 第1期技術研究は原則凍結されている。
- 既存127件の方針決定を尊重すること。
- 条件付き採用と正式採用を区別すること。
- 未検証事項を検証済みとして扱わないこと。
- INT-Cは追加研究A案を最終決定とする。
- 承認なく設計を変更しないこと。
- 必要な文書を取得できない場合は、
  推測で実装せず、その旨を報告すること。
