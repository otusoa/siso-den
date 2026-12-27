# 設計ドキュメント

## Codexの作業引き継ぎ

登録済みPoCの開始時は `pnpm context:prepare <PoC ID>` を実行し、Manifestの優先順でWikiを確認する。再開時は `pnpm context:status` で進捗とキャッシュの確認日時を読む。終了時は実際の参照と検証結果を `pnpm context:save <進捗JSON>` で保存する。形式と同期方法は [AI Contextの使い方](docs/ai-context/README.md) を参照する。

本プロジェクトの設計の正本はOutline Wikiで管理する。

作業開始前に、以下のドキュメントを取得し、
担当領域に関連する設計文書を確認すること。

- AI向け状況把握マニュアル
  https://outline-wiki.pitamai.com/doc/ai1-PNe7gShRWP

- Abstract
  https://outline-wiki.pitamai.com/doc/abstract1-mqF8e79HWP

- INT統合技術研究
  https://outline-wiki.pitamai.com/doc/int-tong-he-ji-shu-yan-jiu-int-af-cU7Drj9G8j

- AI向けPoC総合
  https://outline-wiki.pitamai.com/doc/aipoc-CSy2rqxD9d

## 作業規則

- 第1期技術研究は原則凍結されている。
- 既存127件の方針決定を尊重すること。
- 条件付き採用と正式採用を区別すること。
- 未検証事項を検証済みとして扱わないこと。
- INT-Cは追加研究A案を最終決定とする。
- 承認なく設計を変更しないこと。
- 必要な文書を取得できない場合は、
  推測で実装せず、その旨を報告すること。
