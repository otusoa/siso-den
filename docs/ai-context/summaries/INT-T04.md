# INT-T04 要約

- 対象は Graphile Worker の再試行、通常停止、強制終了後の明示的復旧、古い実行権の拒否、同一Runの二重確定防止。
- `recovery.test.ts` で再試行・試行上限、`completeJobBatchDelay: 0` による通常停止、強制終了（SIGKILL）後の明示復旧（`forceUnlockWorkers` による明示解錠）、古い実行権の拒否、二重確定防止を確認済み。
- ロック中 Job を含むバックアップ復元と復元先での解錠・再開は T05 の Storage 試験（`SISO_POC_RESTORE_SEPARATE=1`）で実施。復元先の初回 Task 実行での成果確定までを確認。
- Worker の実行時認可は T06 と共通の条件で一部確認。
- Linux 実 SIGTERM（`sigterm-worker.ts`）を Linux コンテナで再現し、実行中 Task の完了待ちと Job 残存なしを確認済み（2026-12-27、外部ログとDB照合による。スクリプト内の後段 assert は自己SIGTERM終了前に到達不能で、`jobs` 表名は 0.18.1 では `_private_jobs` が正しい）。
- 未着手 Run・待機 Job のバックアップ復元は Phase 1 の履歴に実施記録があるが、再現手順と結果の保存がないため確認済みに数えない。
- 実行取消、子プロセス停止と出力制限、本番 Worker ビルド、ロック自動期限切れ、運用時の死活判定は未確認。T04全体の正式採用は保留。
- 根拠: [INT-T04 PoC記録](../phase-1-poc.md)、[PoC総合](https://outline-wiki.pitamai.com/doc/aipoc-CSy2rqxD9d)、[INT統合](https://outline-wiki.pitamai.com/doc/int-tong-he-ji-shu-yan-jiu-int-af-cU7Drj9G8j)、[DB-H](https://outline-wiki.pitamai.com/doc/db-h-nL4xrD7az5)。
- この要約は作業開始時に取得した記録の索引であり、Wiki本文や最新状態の代替ではない。
