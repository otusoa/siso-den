# 校訂エディタ・日本語組版エンジンのライセンス・技術調査（非AGPL候補）

調査日: 2026-12-27（リポジトリ `refactor/siso-den`）

## 0. 方針と結論の位置づけ

- 利用者の決定: **AGPL はNG**。Vivliostyle の正式統合・依存追加は行わない。**Tiptap の採用候補方針は維持**する。
- この調査では **Vivliostyle を採用確定扱いしない**。既存の技術選定記録（正本 Wiki の VIEW-E F案など）は維持する。
- ライセンス上の問題が解決するまで（本調査の範囲では非AGPLの組版候補の実機 PoC 合格が確認できるまで）、**PoC検証用以外の新規依存を製品実装へ追加しない**。ただし編集エンジン候補の Tiptap は MIT でライセンス懸念がなく、独立 PoC での検証は可能。
- 実務上の整理: 一時的にインストールしてライセンスヘッダーを確認した `@vivliostyle/core`・`@vivliostyle/viewer` は **`pnpm remove` で `apps/web/package.json` と `pnpm-lock.yaml` から完全に除去済み**（依存が残っていないことを確認済み）。同じく `@types/openseadragon`（非推奨パッケージ）は OSD 6 同梱の型定義があるため除去済み。

## 1. 編集エンジン候補: Tiptap（ProseMirrorベース）

| 項目 | 確認できた内容 | 一次資料・根拠 |
| --- | --- | --- |
| ライセンス | **MIT**（`@tiptap/core` 3.35.3・`@tiptap/vue-3` 3.35.3・`@tiptap/starter-kit` 3.35.3 すべてMIT。GitHub リポジトリの SPDX 判定も `MIT`）。土台の ProseMirror（`prosemirror-model` 1.26.0・`prosemirror-view` 1.45.0）も **MIT** | ローカル `package.json`・GitHub API `https://api.github.com/repos/ueberdosis/tiptap/license`（`license.spdx_id: MIT`）、npm `https://www.npmjs.com/package/prosemirror-model` |
| 技術的成熟度 | ProseMirror ベースのリッチテキストエディタフレームワークで、文書モデルを **ProseMirror JSON** として取得・復元できる（`getJSON` / JSONコンテンツ指定）。主要メンテナー組織（ueberdosis）が開発を継続している活動的なプロジェクト | `https://github.com/ueberdosis/tiptap`、`https://tiptap.dev/` |
| Vue統合方法 | `@tiptap/vue-3` を利用。`useEditor({ extensions: [StarterKit, ...], content })` で `Editor` を生成し、テンプレートに `<EditorContent :editor="editor" />` を配置する。アンマウント時に `editor.destroy()` で解放する。独自のマーク（ルビ・割注・縦中横）やノードは `@tiptap/core` の `Mark.create` / `Node.create` で定義し、JSON属性として保持できる | ローカル同梱型定義 `apps/web/node_modules/@tiptap/vue-3/dist/index.d.ts` で `useEditor`・`EditorContent` の export を確認 |
| 注意点 | **Tiptap Pro（`@tiptap-pro/*`）は有料の別ライセンスなので使用しない**。コア・starter-kit は MIT で問題ない | `https://tiptap.dev/pricing`（商用拡張の区分） |
| 未検証（独立PoCで確認する項目） | ①日本語長文＋IMEでの安定編集、②ルビ・割注・縦中横を独自マークとして保持し `editor.getJSON()` と編集操作で欠落しないか、③HTML文字列ではなく **JSON直保存** で復元したときに **異体字（例: `U+FA19`）・IVS・CRLF/LF・末尾空白の改行が完全に一致して戻るか**。HTML経由での復元は空白解釈がブラウザに依存するため、構造化JSONの正本化とセットで検証する | 本調査では未実測（PoCで検証する対象） |

## 2. 日本語組版エンジンの再調査（非AGPL：MIT・Apache-2.0・BSD優先）

| 候補 | ライセンス（一次資料） | 技術的成熟度・対応状況 | Vue統合方法 | 未検証・評価 |
| --- | --- | --- | --- | --- |
| **Paged.js**（`pagedjs`） | **MIT**（npmメタデータ `license: MIT`、GitHub `pagedjs/pagedjs`）一次資料: `https://www.npmjs.com/package/pagedjs`、`https://github.com/pagedjs/pagedjs`、`https://pagedjs.org/en/documentation/2-getting-started-with-paged.js/` | CSSページメディアでDOMをページに分割するJSライブラリ。公式 Getting Started に「ブラウザ用 polyfill」「npm モジュール」「CLI（ヘッドレスブラウザ使用）」の3形態が明記。npm タグは `latest: 0.5.0`・`beta: 0.5.0-beta.2`・`alpha: 1.0.0-alpha.3` で、2026-12-26 に npm への公開更新があり保守は継続中。ただし1.0安定版には未だ `alpha` / `beta` を挟んでいる | 公式に `Previewer` 系のJS実行形態があるため、Vueのプレビュー専用コンポーネントのコンテナ要素にページ分割後のDOMを生成させる方法と、polyfill `<script>` を別パネル/iframeに載せる方法が考えられる。VueのテンプレートDOMと直接編集をさせず、**組版結果の表示専用の独立コンテナに閉じ込める**設計が必要（具体的なAPI呼び出しコードの組み込みはPoCで確認する） | 日本語の `writing-mode: vertical-rl` やルビ・割注を含む状態でのページ分割の正確さは未検証。公式のW3C対応ページを取得して確認したが、機械的に `writing-mode` の記述を確認できなかったため、対応可否を断定しない（実機PoCが必須） |
| **Typst**（CLI または WASM） | **Apache-2.0**（公式リポジトリ `LICENSE` ファイル本文・npm `@myriaddreamin/typst.ts` 0.7.0 ともに Apache-2.0）一次資料: `https://github.com/typst/typst`（`LICENSE`）、`https://www.npmjs.com/package/@myriaddreamin/typst.ts` | Rust製の組版システム。公式リファレンスの `direction` に `ttb`（top to bottom）を含む4方向があり、公式 `text` リファレンスに `cjk-latin-spacing`（和欧間隔）パラメータの記載を確認した（`https://typst.app/docs/reference/layout/direction/`、`https://typst.app/docs/reference/text/text/`）。組版エンジン本体は CSS ではなく独自の組版エンジン | ブラウザ側は `@myriaddreamin/typst.ts`（WASM）で生成したSVG等をプレビュー領域へ描画する方法、またはサーバー/独立プロセスの Typst CLI から PDF を生成する方法。Tiptapの ProseMirror JSON を Typst のマークアップ文字列へ変換する層を挟むため、**編集モデルとは完全に分離した読み取りプレビュー**として組みやすい | 日本語縦書きの細部（禁則・ルビ・縦中横・くの字点）の組込み標準機能の有無は今回の一次資料では未確認（外部パッケージまたは自前マークアップでの表現になる可能性）。WASMバンドルの大きさ・初期化時間・日本語フォント（Noto同梱等）の読み込み負荷も未実測 |
| **SILE** | **MIT**（GitHub API `license.spdx_id: MIT`・公式README `## License Terms` に MIT 明記）一次資料: `https://github.com/sile-typesetter/sile` | Luaベースの独立した組版・PDF生成システム。公式READMEに **「Nobody is currently maintaining Windows compatibility in SILE and we expect the state to be a bit broken.」**（Windows互換性は現在メンテナンスされておらず、不安定な状態になり得る）と明記されている | ブラウザ内では動かず、サーバー側の独立プロセス（CLI）を呼び出して成果物を返す形のみ | 公式READMEに日本語組版に関する記述を確認できなかった（日本語の縦書き・ルビパッケージの品質は今回未確認）。Windows開発環境の互換性懸念も重なるため、**現時点でのPoC優先度は低い** |
| **WeasyPrint** | **BSD 3-Clause**（公式 `LICENSE` 本文 `BSD 3-Clause License` を直接確認）一次資料: `https://github.com/Kozea/WeasyPrint`（`LICENSE`）、`https://doc.courtbouillon.org/weasyprint/stable/api_reference.html` | Python製の組版・PDF生成エンジン。成熟度は高いが、公式APIリファレンスに **「as `writing-mode` is not supported, the block and inline axes always correspond to the vertical and horizontal axes」** と明記されている（`ruby` も同リファレンス内で確認できなかった） | Pythonの独立プロセスとしてサーバー側でPDFを生成する形 | **縦書き（`writing-mode`）が公式に未対応**と明記されているため、ライセンスはBSDで問題ないものの、**縦書き日本語の組版プレビュー候補からは機能要件で外れる**と評価する |
| **ブラウザ標準DOM/CSS組版（追加ライブラリなし）** | 外部ライセンス制約なし（ブラウザ標準機能） | 正本 VIEW-E の F案「Web標準＋構造化テキスト＋原表記＋段階フォント」そのもの。`vertical-rl`・`ruby`・`text-combine-upright` が使える。前回までの実測で、問題が出ていたのは主に **編集要素（`<textarea>`）の縦書きや `text-combine-upright: all` の適用範囲** であり、読み取り用 `<span>` への数値限定適用では動作した | Tiptap を編集モデルに使い（編集領域自体は安定させるか、横書き編集に留める）、保存された ProseMirror JSON から組版用のDOM（`<ruby>`・縦中横用 `<span>`・割注用構造）へ変換してプレビューペインに描画する | ページ分割（自動改ページ）や精細な割注の2列組版はブラウザ標準CSSだけでは自前の工夫が必要。ただしライセンス問題・WASM/Polyfillの重量問題がなく、まず独立PoCの比較基準に置く価値が高い |

### 既に導入済みの周辺パッケージのライセンス（参考・ライセンス問題なし）

- OpenSeadragon 6.1.1: **BSD-3-Clause**（今回の方針で原典画像はHTML/CSSを使う独立PoCとは別に、既存の改修作業で入れたもののライセンスを記録）
- `diff`（jsdiff）10.0.1: **BSD-3-Clause**
- `reka-ui` 2.13.0: **MIT**
- `@fontsource/noto-sans-jp`・`@fontsource/noto-serif-jp`（Noto フォント）: **SIL Open Font License 1.1**（著作権表示とライセンス文は `apps/web/public/licenses/noto-ofl.txt` に同梱済み。フォント自体を単独で売却しない限り同梱・再配布が許可される）

## 3. まとめと次のステップ案

1. **Tiptap（MIT）はライセンス上の障害なく独立PoCを進められる**（Tiptap Pro拡張は使用しない）。Tiptap＋ProseMirror JSONの正本保存が「旧字体・異体字・改行を完全に保持するか」はPoCの第5項目として検証する。
2. **組版エンジンは非AGPLの中では単独の決定打がまだ未検証**。ライセンス条件だけなら MIT の Paged.js と Apache-2.0 の Typst が有望で、どちらも編集とは分離した「読み取り組版プレビュー」としてPoCできる。WeasyPrint は `writing-mode` 未対応、SILE は Windows互換性の公式注記があり、今回の目的の優先候補からは外れている。
3. 製品への依存追加は保留というルールに従い、**PoCは製品コード・製品DBから切り離した独立ページ・独立検証で行い、Paged.js / Typst いずれかを試す場合も「PoCでのみ使用し、正式統合はライセンスとPoC合格の両方を確認してから」とする**運用が安全。比較の基準線として「ブラウザ標準DOM/CSSによるプレビュー（外部ライブラリなし）」を同じPoC内に置いて見た目を比較すると、重いライブラリを入れる価値があるか判断しやすい。
