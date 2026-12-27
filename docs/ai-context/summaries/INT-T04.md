# INT-T04 要約

- 対象は Graphile Worker の再試行、通常停止、強制終了後の明示的復旧、古い実行権の拒否、同一Runの二重確定防止。
- 既存PoC記録では `completeJobBatchDelay: 0` による通常停止など一部を確認済み。T04全体の正式採用は保留。
- 実行取消、実行時認可、子プロセス停止と出力制限、本番Workerビルド、実SIGTERM、未完了Run復元、自動ロック期限切れ、運用時の死活判定は未確認。
- 根拠: [INT-T04 PoC記録](../phase-1-poc.md)、[PoC総合](https://outline-wiki.pitamai.com/doc/aipoc-CSy2rqxD9d)、[INT統合](https://outline-wiki.pitamai.com/doc/int-tong-he-ji-shu-yan-jiu-int-af-cU7Drj9G8j)、[DB-H](https://outline-wiki.pitamai.com/doc/db-h-nL4xrD7az5)。
- この要約は作業開始時に取得した記録の索引であり、Wiki本文や最新状態の代替ではない。
