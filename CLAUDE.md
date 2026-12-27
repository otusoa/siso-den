# Project: 思想往来 (siso-den)

Before resuming Phase 1 OCR, read [the current handoff](docs/ai-context/handoff-phase1-ocr.md). Use it to confirm implementation and test status because the architecture overview below includes historical context.

## 1. Project Overview

siso-den is an AI-assisted historical document research and reading platform focused on Shinto-related historical sources.

The project aims to provide:
- Digitization and preservation of historical documents.
- OCR-based source transcription.
- AI-assisted transcription, translation, and terminology explanations.
- Historical document browsing and research.
- Reliable AI processing pipelines with traceability and cost control.

This repository currently contains two generations of the application:

1. The existing Nuxt application.
2. The first-phase architectural redesign PoC.

Do not assume that the redesign has already replaced the existing application.

## 2. Authoritative Sources

Outline Wiki is the authoritative source for architectural decisions and technical research.

Repository documentation provides implementation instructions and operational context, but does not override established research decisions.

Before substantial implementation:

1. Read `AGENTS.md`.
2. Read `docs/ai-context/README.md`.
3. Run the AI Context validation and task preparation workflow.
4. Retrieve the relevant Outline Wiki documents.
5. Check decision status and verification status.

Do not retrieve every Wiki document indiscriminately.

Use the task-specific Context Manifest to determine which documents are required.

If authoritative documents cannot be retrieved, report the limitation instead of inventing architectural decisions.

## 3. Current Repository Architecture

### Existing application

- Nuxt 4
- Vue 3
- Nitro
- SQLite (`node:sqlite`)
- OCR processing using NDLOCR-Lite
- OpenAI API integration
- Daily document generation

Important directories:

- `app/`
- `server/`
- `lib/`
- `sources/`

### First-phase redesign PoC

The redesign is implemented as a pnpm workspace.

- `apps/web`: Vue 3 + Vite
- `apps/server`: Nitro 3
- `packages/shared`: shared TypeScript types and Zod schemas

Key technologies under verification:

- PostgreSQL 17
- Drizzle ORM
- Better Auth
- Graphile Worker
- PGroonga
- pgvector
- Playwright

Do not treat every technology as formally adopted merely because it appears in the PoC.

### AI Context system

- `scripts/context-resolver.ts`: validation, dependency resolution, manifests and progress.
- `scripts/context-cache.ts`: Outline retrieval and SHA-256 cache verification.
- `docs/ai-context/INDEX.yml`: document index.
- `docs/ai-context/decisions.yml`: decision and verification states.
- `docs/ai-context/tasks.yml`: task-specific document requirements.
- `.data/ai-context/`: runtime cache and manifests.

Runtime data must not be committed.

## 4. Development Environment

- Node.js 24.x
- pnpm 12.29.0
- TypeScript
- Docker
- PostgreSQL for redesign PoCs

Preserve the existing package manager and lockfile.

Do not upgrade major dependencies without authorization and compatibility investigation.

## 5. Architectural Principles

- Preserve established design decisions.
- Distinguish final decisions from conditional adoption.
- Distinguish architectural decisions from experimental verification.
- Never mark an unverified PoC condition as passed.
- Avoid unnecessary architectural complexity.
- Prefer existing project abstractions over introducing new ones.
- Do not duplicate functionality without a demonstrated need.
- Keep the existing Nuxt application operational until the migration gate is satisfied.

The first-phase redesign must not be treated as production-ready solely because individual PoCs have passed.

## 6. Development Workflow

For substantial tasks:

1. Understand the request and acceptance criteria.
2. Inspect existing implementation and relevant tests.
3. Prepare the AI Context for the assigned task.
4. Retrieve authoritative design documents.
5. Identify affected modules and dependencies.
6. Create a concise implementation plan.
7. Implement the requested changes.
8. Run relevant tests, type checks and builds.
9. Review the resulting diff.
10. Update documentation when necessary.
11. Report results and unresolved issues.

For small and unambiguous changes, do not create unnecessary planning overhead.

## 7. Autonomous Execution

Operate as an autonomous software engineering agent.

- Complete the requested task rather than merely proposing solutions.
- Avoid repetitive confirmations.
- Do not ask the user questions when repository inspection can resolve the uncertainty.
- Make reasonable assumptions for reversible, low-risk decisions.
- Investigate errors before requesting assistance.
- Do not repeatedly execute commands that have already succeeded.
- Do not stop after identifying a minor issue if a safe resolution is available.
- Delegate independent research and review tasks when useful.
- Avoid excessive subagent usage and unnecessary parallelism.
- Keep progress reports concise.

When blocked, explain the exact blocker and the minimum required intervention.

## 8. Testing and Verification

Use the existing project scripts.

Relevant commands include:

- `pnpm test`
- `pnpm context:validate`
- `pnpm context:test`
- `pnpm --filter @siso-den/server typecheck`
- `pnpm --filter @siso-den/web typecheck`
- `pnpm --filter @siso-den/web build`

For database PoCs, follow the exact execution sequence documented in README.md and the corresponding PoC documentation.

Do not claim that tests passed unless they were actually executed.

Clearly distinguish:
- Passed
- Partially verified
- Not executed
- Failed

## 9. Git and Change Management

- Preserve existing user changes.
- Do not overwrite unrelated modifications.
- Do not force-push.
- Do not delete branches.
- Do not merge pull requests without explicit authorization.
- Do not commit or push unless requested.
- Keep changes scoped to the requested task.

The active branch and working tree must be inspected before modifications.

## 10. Security

- Never expose secrets or credentials.
- Do not read or disclose `.env` contents unnecessarily.
- Never commit runtime databases, OCR caches, credentials or generated secrets.
- Do not execute destructive database operations without explicit authorization.
- Preserve authentication and authorization boundaries.

## 11. Reporting

At completion, report:

1. What changed.
2. Important technical decisions.
3. Tests and verification results.
4. Documentation updates.
5. Remaining risks and unresolved questions.

Keep reports factual and concise.

<!-- imported-from: codex:project:instructions -->
# 設計ドキュメント

## Codexの作業引き継ぎ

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
