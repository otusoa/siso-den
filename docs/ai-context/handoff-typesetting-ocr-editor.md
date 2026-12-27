# Codex向け引き継ぎ: 組版・Tiptap校訂エディタの `/ocr-review` 統合と差分表示

作成日: 2026-12-27。ブランチ: **`feat/ocr-ui`**（HEAD は利用者がコミットした `19e8632 feat(ocr): ocr機能モック`。その後の今回の作業分は**未コミットの作業ツリー変更**で、一部がIDEや過去操作でインデックスへステージ済みの状態が混在している）。

> **絶対に守ること（Git・依存・データ契約）**
> - 利用者の明示指示がないまで `git add`・`git reset`・`git checkout --`・コミット・push・マージを行わないこと（利用者が自分でコミットを作る運用）。
> - **Tiptap は残して使うこと**（途中「textareaに戻してTiptap依存を消す」方向に進めかけて、利用者から「まって？tiptapは使ってるんじゃないの？」と止められた。依存を消さないこと）。
> - **`diff` パッケージを削除しないこと**（「diffで差分をわかるようにしたいって前話していなかった？」と指摘があり復元済み。差分表示は実装済みで `diff` を使用している）。
> - **AGPL は NG**（Vivliostyle は絶対に入れない）。Paged.js（`core-js@2` 等の古い依存で見送り）・stone-engine.js・Typst WASM も入れ直さない。
> - `approve-builds` 等でビルドスクリプト制限を緩めない。`.env`・資格情報・`.data` のDBやキャッシュをGitに追加しない。
> - 繰り返しのUI E2Eループはしないこと（利用者がトークン消費を嫌う）。確認は絞る。
> - グローバルCLAUDE.md: Python/Nodeでファイル読み書きしない（Read/Write/Edit）、PSでファイル追加やdiffしない、`package.json` は手編集せず `pnpm` を使う、コメント・回答は日本語。

## 1. 今回やったこと（作業の流れと利用者の方針転換）

1. 独立PoC `/poc/typesetting-editor` で試した自作SVGルビ層・stone列切り出しなどは「自分たちでやったらクオリティが低すぎる、ブラウザ標準機能を補いましょう」という方針になり、**ブラウザ標準 DOM/CSS の組版を主軸に「器」だけ最小限補う方式**に切り替えた（Wiki正本 VIEW-E の F案と整合）。割注の見た目が1列に潰れる不具合は `inline-grid` ではなく **外側 `inline-flex; flex-direction: row-reverse`（横書き）＋各列のみ `vertical-rl` 小字** の器に直して解決済み（組内の両端 `（）` は表示時のみ外し、データは保持）。
2. 「いらないファイルをクリーンアップし、これを実際の校正画面に組み込んで」に従い、PoCページと `src/poc/` を削除し、実際の校訂画面 **`/ocr-review`（`apps/web/src/pages/ocr-review.vue`）** へ統合した。
3. 途中の利用者フィードバック2件を反映済み:
   - **「エディターはコンポーネントにして」** → Tiptap編集・マークツールバー・IME観測・組版プレビューは **`apps/web/src/components/reader/OcrTypesetEditor.vue`** に分離した。`ocr-review.vue` にはエディタ内部ロジックを残していない。
   - **差分の指摘** → `diff`（jsdiff）を `dependencies` に残し、**表示時に計算する書記素単位の差分表示**を `/ocr-review` に組み込んだ。

## 2. データ契約（AI-G8 / DB-I / REV-08 を維持。勝手に変えないこと）

- `ocr_revised.body.text` は従来どおり **正確な UTF-8 テキスト**（NFC/NFKC正規化・trim・改行変換なし。`神` U+FA19・IVS・CRLF/LFを保持）。`textSha256` も `text` から計算するまま。
- 正式採用 `POST /api/artifacts/:id/adopt` が作る `source_revisions.body` も従来どおり **`body.text` のプレーンテキストのみ**（ルビ構造を混ぜていない。閲覧画面でルビ表示するかは未決定・利用者との確認事項）。
- ルビ・割注・縦中横は **`body.marks`**（JSONB内の新しい任意キー、`EditorialMark[]`）にのみ保存する。位置は **`text` 内の UTF-16 コードユニット範囲 `[start, end)`**（JSの `slice` と一致）と `rt`。`marks` が空・未指定なら `body` に `marks` キーを書かないため、**従来のクライアント・既存テストの `body` 構成と後方互換**（DBマイグレーション不要）。`text` のハッシュやDB権限制限には触れていない。
- 差分は **保存せず表示時にのみ計算**（DB-I REV-08）。`Intl.Segmenter('ja', { granularity: 'grapheme' })` の書記素配列どうしを `diff` の `diffArrays` に渡すことで、サロゲートペアや IVS（異体字セレクタ）を途中で切らないようにしている。

## 3. 変更・新規・削除ファイルの正確な一覧

### 新規
- `apps/web/src/components/reader/OcrTypesetEditor.vue`
  - Tiptap（`StarterKit.configure` で見出し・箇条書き・blockquote・codeBlock・horizontalRule を無効化し段落とテキスト中心に限定）＋ `RubyMark`・`WarichuMark`・`TcyMark`（書記素2文字まで拒否する `applyTcyMark`）。
  - インターフェース: props `text`・`marks`・`canEdit`・`saving`、emit `update:text`・`update:marks`、公開メソッド `loadContent(text, marks)`（`defineExpose`）。編集時は `extractPlainText` で親へ本文を渡し、`extractEditorialMarks` でマーク範囲を親へ渡す。
  - ブラウザ標準プレビュー: 縦/横・ページ組/多段組・文字サイズ14/16/18px・列数目安4/6/8・DOM計測による `<p>` 単位のページ分割・振り分け前後HTML一致表示。`v-html` は `native-render.ts` が全文字をエスケープしたHTMLのみを流している。`.ts-*` の器のCSSは `.ocr-typeset` 配下に限定してグローバル汚染を防いでいる。
  - IME: `compositionstart`/`compositionend` の回数を表示するだけ（**IME合格判定に使わないこと**）。
- `apps/web/src/typesetting/model.ts`
  - `extractPlainText` / `textToProseMirror(text, marks)`（1 paragraph 内の text ノードに生の `\r\n`/`\n` を保持して作るため完全往復）/ `extractEditorialMarks`（マーク種別ごとに隣接区間をマージしてから start 順に返す）/ `extractRuns` / `runsToLines` / `countGraphemes`。
- `apps/web/src/typesetting/tiptap-extensions.ts`（ルビ・割注・縦中横の Mark 定義と `apply*`・`clearTypesetMarks`）
- `apps/web/src/typesetting/native-render.ts`（`buildNativeLineElements`・`buildNativeHtml`・`paginateNativeLines`）
  - **注意**: `model.ts` のimportを `'./model.ts'` と **`.ts` 拡張子付き** にしてある。Node 24 のネイティブ型除去実行（`node --test`）が拡張子なし相対importを解決できないため。それに合わせて `apps/web/tsconfig.json` に `"allowImportingTsExtensions": true`（`noEmit: true` なので安全）を追加済み。`model.ts` 側も Vite とは別に Node で直接テストから読む場合は拡張子を意識すること。
- `apps/web/src/utils/grapheme-diff.ts`（`computeGraphemeDiff(before, after)` → `{ type: 'same'|'add'|'remove', text }[]`）
- `test/typesetting-model.test.mjs`（Node 組み込みテスト、6件）
- 本書 `docs/ai-context/handoff-typesetting-ocr-editor.md`

### 変更
- `packages/shared/src/index.ts`: `editorialMarkSchema`・`EditorialMark` を追加し、`createEditorialRevisionRequestSchema`（`strictObject` のまま）に `marks`（任意配列・max 200,000）を追加。
- `apps/server/src/editorial/service.ts`: `SaveRevisionInput` に `marks?: EditorialMark[]`、`createEditorialRevision` の `body` に `...(input.marks && input.marks.length ? { marks: input.marks } : {})` を追加しただけ（OCC・ロック・シーケンス・採用ロジックは無変更）。
- `apps/server/src/api/artifacts/[id]/revisions.post.ts`: `parsed.data.marks` を service へ渡す1行を追加。
- `apps/web/src/pages/ocr-review.vue`:
  - 右ペインの `<textarea id="editorial-text">` を廃止し `<OcrTypesetEditor ref="typesetEditor" v-model:text="draftText" v-model:marks="draftMarks" :can-edit="canEditOnSource" :saving="saving" />` を配置。
  - **マウント順序の注意**: `resetEditorForSeries()` は `typesetEditor.value.loadContent` を呼ぶため、コンポーネント描画後でないと初期内容が入らない。`loadInitial()` と `applyRouteSelection()` では **`state.value = 'ready'; await nextTick()` の後に `resetEditorForSeries()`** を呼ぶ順序にしてある（崩さないこと）。
  - `dirty` は `draftText !== lastSavedText` に加え `draftMarks` のJSON差も見る。切替確認で dirty をクリアする `confirmDiscardSwitch`・`confirmPendingSwitch` にも `lastSavedMarksKey` の更新を入れてある。
  - 左ペイン「OCRの基礎結果」に「縦書き組版で見る」切替（CSSのみ）。比較エリアに「差分を強調して見る」（`data-testid="compare-diff-toggle"`）・「差分を縦書きにする」、右ペイン下部に「本文の差分を見る（基礎OCR・保存前との違い）」（`data-testid="draft-diff-open"`、縦書き切替あり）を追加。差分色は生成り・茶色系のみ（青系は使っていない）。保存・409競合・採用APIのコードは変更していない。
- `apps/web/package.json`・`pnpm-lock.yaml`: すべて `pnpm add` / `pnpm remove` で操作。
  - `@tiptap/core`・`@tiptap/starter-kit`・`@tiptap/vue-3`（`^3.35.3`）は `dependencies` へ移動（製品エディタで使用するため）。
  - `diff`（`^10.0.1`）は残っている。`openseadragon` はコードのどこからも import されていなかったため `pnpm remove` で削除した。`@fontsource/noto-serif-jp`・`@fontsource/noto-sans-jp` は残っている。
- `apps/web/tsconfig.json`: `allowImportingTsExtensions: true` を追加。
- `test/editorial-ui-e2e.mjs`: 既存の `.fill(editMark)` 対象を `await page.locator('.ocr-editor-content .ProseMirror').fill(editMark)` に更新（**未実行**）。
- `docs/poc-typesetting-editor.md`: 冒頭にブラウザ標準主軸への転換と割注flex修正の追記あり（後半に古いstone/Typst比較の記録が残っている）。

### 削除
- `apps/web/src/pages/poc/typesetting-editor.vue`（ルーティングは `vue-router/auto-routes` のファイルベースなので自動で消える）
- `apps/web/src/poc/`（配下の `typesetting-editor` モデル・レンダラ・拡張を含む）
- `test/poc-native-typesetting.mjs`・`test/poc-typesetting-model.test.mjs`、PoC検証用の一部スクリーンショット（`.data/` 内・Git管理外）
- `apps/web/src/pages/poc/health.vue` は **既存ファイルなので削除せず残している**（作業中に誤って巻き込んで削除しかけたがインデックスから復元済み、`git diff` 差分なし）。`typst-adapter.ts` などは先の段階で削除済み（git status に `AD` として残ることがあるが、製品コードは `src/typesetting/` に移した）。

## 4. 検証ステータス（通過・未実行を厳密に区別する）

### 通過（実際に実行して確認済み）
- `node --test test/typesetting-model.test.mjs` → **6件 pass / fail 0**（CRLF・LF・`神`・IVS・末尾空白の完全往復、マーク範囲往復、複数段落を跨ぐマーク座標、書記素カウント、HTMLエスケープ・割注2列・縦中横の器、差分再構成）。
- `pnpm --filter @siso-den/web typecheck`（`vue-tsc`）→ **通過**（`allowImportingTsExtensions` 追加後に確認）。
- `pnpm --filter @siso-den/server typecheck`（`tsc`）→ **通過**（この後の server コード変更なし）。
- `pnpm --filter @siso-den/web build`（`vite build`）→ **通過**（Nitro 生成まで完了、`✓ built`）。※その直後に `native-render.ts` の相対importを `./model.ts` に変更して型エラーを直し、`web typecheck` で再確認済み（`build` 自体は型チェックを含まないため再実行推奨だが構成上の差異は小さい）。

### 未実行・未検証（Codexが必要に応じて確認すること）
1. **実ブラウザでの `/ocr-review` E2E は一度も実行していない**。特に以下がリスク:
   - `test/editorial-ui-e2e.mjs` の新しい `.ProseMirror` への `.fill(editMark)`（改行を含む文字列の挿入・保存・`.status-text` の「保存済みの状態です」表示・採用フロー）が通るか。
   - 保存して再読み込みしたとき、`body.marks` から `textToProseMirror(text, marks)` で **ルビ・割注・縦中横が復元されるか**（「編集欄に写す」・「最新の校訂版を読み込む」・系列切替を含む）。
   - 生の `\r\n` を1つの text ノードに入れた際の ProseMirror DOM 上の改行表示（`.ocr-prosemirror` に `white-space: pre-wrap` を指定済み）と、Enterキーで段落分割した後の `extractPlainText` の改行整合。
   - ページ分割の計測タイミング: Noto Serif JP の Web フォント読み込み完了前に計測すると文字幅が変わってページ数がズレる可能性がある（改善するなら `document.fonts.ready.then(...)` 後に `recomputePages` を呼ぶ）。
2. **サーバAPIの E2E（`test/editorial-e2e.mjs`）は未実行**（PostgreSQL・サーバ起動が必要）。`marks` 付き保存後も `body.text` と `textSha256` が完全に保たれ、正式採用された `source_revisions.body` がプレーンテキストのままかを確認するとよい（利用者のDB・データを勝手に壊さない検証データで行うこと）。
3. **IME（日本語変換・確定・変換中の文字選択・Undo）の動作確認は未実施**（手動確認が必要。未検証を合格と報告しないこと）。
4. **製品方針の未決定事項**: ルビ等は `body.marks` までで `source_revisions.body` には載っていないため、公開側の原文閲覧画面にルビ付き組版を出すかどうかは別途設計・利用者承認が必要。

## 5. Codexでの再開手順（最小）

```sh
git status --short --branch   # feat/ocr-ui・未コミット変更の上に作業すること（勝手にstash/resetしない）
node --test test/typesetting-model.test.mjs
pnpm --filter @siso-den/web typecheck
pnpm --filter @siso-den/server typecheck
pnpm --filter @siso-den/web build
```

開発サーバー（`127.0.0.1:5173`）が既に動いているか確認してから `pnpm dev` を検討すること（二重起動でViteロックやポート衝突が起きた過去がある）。設計の正本はOutline Wiki（VIEW-E F案・AI-G8・DB-I REV-08・UI/UX方針の「青系・トースト禁止」）で、今回の `marks` 追加などを正式な Wiki 決定に無断で書き換えないこと。レポートは「通過／未実行／未検証」を分けて簡潔に行う。
