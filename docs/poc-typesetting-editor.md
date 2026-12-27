# 独立PoC「組版・校訂エディタ比較」記録（Tiptap / DOM・CSS / stone-engine / Typst）

対象日: 2026-12-27。検証ページ: **`/poc/typesetting-editor`**（`apps/web/src/pages/poc/typesetting-editor.vue`）。

> **【現行方針 2026-12-27 追記】ブラウザ標準 DOM/CSS 主軸への転換**
> 自作の SVG ルビ層・割注重ね層・列切り出しページ分割は品質が低いため廃止し、**組版・禁則・約物詰め・ルビ・縦中横はブラウザ標準に任せ、ブラウザにない「器」だけを最小限補う方式**に切り替えた（Wiki VIEW-E の F案＝Web標準ベースと整合）。
> - 依存除去: `@non-standardworld/stone-engine.js`・`@myriaddreamin/typst.ts` 等 Typst WASM 3パッケージを `pnpm remove` で除去。関連コード（`stone-ruby.ts`・`stone-pages.ts`・`typst-adapter.ts`）も削除済み（Typst は WASM コア内で `not implemented: vertical text layout` であり現行では日本語縦組み不可）。
> - 現在の構成: Tiptap（編集・マーク保持、PoC依存は `devDependencies`）→ `renderers.ts` の `buildNativeLineElements` で標準 `<p>`・`<ruby><rt>`・縦中横 `<span>`・割注の2カラム小字の器を生成。
>   - 縦中横: マーク付き `<span>` のみに `text-combine-upright: all` を適用（**`<textarea>` 等に全体へ掛けると Chromium/Edge で文字が描画されなくなるため避ける**）。`CSS.supports` 実測で `text-combine-upright: all`＝true、`digits 2`＝false、`text-spacing-trim: trim-start`＝true。
>   - 割注: 外側を横書き flex（`row-reverse`）の器にして前半・後半の縦組み小字（0.5em）を右列・左列に横並びさせ、組内の両端括弧 `（）` はレイアウト時のみ外す（データは保持）。位置計算はしない。※縦書きの `inline-grid` に `grid-auto-flow: column` を使うと列送りが縦方向になり1列に潰れるため使わない。
>   - ページ分割: ブラウザのページ自動分割は使わず、実ページと同じ CSS 条件の非表示計測コンテナで各 `<p class="poc-n-line">` の列方向の寸法を DOM 計測し、`<p>` を割らずにページ枠へ振り分ける（CSS多段組 `column-width` の流れ組表示も切替可能）。振り分け前後で HTML が完全一致するかを毎回検証。
> - 現行の検証（`node test/poc-native-typesetting.mjs`、Edge headless）: **全アサーション通過**（`ALL_NATIVE_POC_ASSERTIONS_PASSED`）。ルビ2件・2カラム割注・縦中横 computed `text-combine-upright: all`・長文9ページへの分割と次ページ送り・全ページ並べ表示・振り分け前後 HTML 完全一致・非GETリクエスト 0件・JSエラー 0件を実測。初期サンプル作成側の不具合（出現位置順でなく前方カーソル以降で `14` を探し `tcy` マークが付いていなかった）を修正済み。単体テスト `test/poc-typesetting-model.test.mjs` 4件も全通過。IME のみ従来どおり未検証（手動確認待ち）。
> - 製品 `/ocr-review`・`sources.vue` は無変更、製品DB・Artifact・SourceRevision への書き込みなし、製品への正式採用・統合は行わない。
>
> 以下の §1 以降は、切り替え前の複数エンジン比較・stone 独自拡張段階の記録（歴史記録）である。


## 1. 範囲と条件の確認

- 既存 `/ocr-review`・`sources.vue` は **`HEAD`（19e8632）との差分 0行**（一切変更していない）。
- 製品DB・Artifact・SourceRevisionへの書き込みなし。ブラウザ実測で外部への非GETリクエスト **0件**、JSページエラー **0件** を確認（原典プレビューがある場合も GET のみ参照）。JSONはブラウザ内メモリでのみ扱う。
- 既存の校訂データ形式（`ocr_revised` の `body` 形式等）は変更していない。PoC内の ProseMirror JSON は独立のモデルとして扱う。
- PoC依存は **`devDependencies` に追加** し、PoCページの遅延読み込み（動的import / WASM `?url`）でのみ使用する。本番 `vite build` 成功。Vivliostyle（AGPL）・Paged.js（古い間接依存）は依存に入れていない（入れたPagen.jsは `pnpm remove` で除去済み）。

## 2. 検証結果（実測）

| 検証項目 | 結果 | 実測内容 |
| --- | --- | --- |
| JSONの完全な往復保持（Tiptap） | **通過（自動）** | 異体字 `U+FA19`・`社`・IVS（`葛`＋`U+E0101`）・CRLF `\r\n`・LF・末尾空白・各マーク（rt/source等の属性）を含むJSONを `setContent` → `getJSON()` で往復し、スキーマ既定値（例: 割注の `kind`）を揃えた正規形どうしで文書構造の完全一致 `true`、抽出文字列の1コードユニット単位の一致 `true`（初期注: ProseMirrorスキーマは欠落した既定属性を自動付与するため、生の入力JSONとの単純なキー比較では既定属性分だけ差が出る点も実測で確認）。単体テスト `test/poc-typesetting-model.test.mjs`（4件）でも一致を確認 |
| Undo / Redo | **通過（自動）** | 文字挿入→`undo()` で元の文字列に復帰→`redo()` で挿入が再現し、もう一度 Undo で元の状態に戻ることを実測 |
| 縦中横の2文字まで制約 | **通過（自動・手動ボタン）** | `applyTcyMark` で選択文字数を書記素単位（`Intl.Segmenter`）で数え、2文字なら適用（`true`）、3文字なら適用拒否（`false`）を確認 |
| ブラウザ標準CSSの実機対応 | **実測値取得** | `text-combine-upright: all` = `true`、`digits 2` = `false`（未対応）、`text-spacing-trim: trim-start`（約物詰め）= **`true`**（対応） |
| IME（日本語変換・確定） | **未検証（要人間の手動確認）** | 自動テストでは合格にしない設計とし、画面に `compositionstart` 回数と確定文字の観測欄を用意した。編集領域で人が日本語を打鍵して変換・確定・Undoを確認する運用 |
| ページ分割 | **候補で差異** | ブラウザ標準CSS: ページ枠の自動分割は自前実装が必要で、CSS多段組（columns）による流れの分割は切替で表示（紙ページの厳密な改ページとは別）。**Typst: `@page(width, height)` による自動改ページが成立し、長文サンプルで `3ページ`（再コンパイル約35ms）を実測**。stone-engine.js: ページ分割機能は持たず、領域外は省略される仕様（文字組版のみ評価の対象外） |

## 3. 各候補の「対応済み・未対応・独自実装が必要」まとめ（画面のマトリクスと一致）

| 機能 | ブラウザ標準 DOM/CSS（基準） | stone-engine.js（0.3.1） | Typst（WASM 0.7.0） |
| --- | --- | --- | --- |
| 旧字体・異体字・IVS | **対応済み**（文字列をそのまま表示。IVS対応グリフの出方はフォント依存） | **対応済み**（書記素クラスタ単位で配置） | **対応済み**（文字列はOTFフォントへ無変換で渡り組まれる。画面のSVGで確認） |
| ルビ | **対応済み**（標準 `<ruby>`／`<rt>` で読みが出る。実測で読み文字の存在を確認） | **標準は未対応→自前の重ね層で実装可能**（stone標準は `<rt>` を組まず従来は読みが欠落。本PoCでstoneの `onLayout` 座標にSVGの `<text>` ルビを重ねる独自層 `stone-ruby.ts` を追加し、チェックボックスで切替可能。ON時に `きょうかい`・`かみ` の2要素が座標欠損なくSVG内へ表示され、OFFで0件へ戻ることを実ブラウザで検証。配置は `viewBox` の右端にかかる場合にviewBoxを広げてクリップを回避している） | **独自実装が必要**（組込みruby関数なし。PoCでは `親〔読み〕` の括弧併記近似で出力） |
| 割注 | **独自実装が必要**（PoCは小字インラインCSSの試行） | **未対応**（専用機能なし） | **独自実装が必要**（PoCは小字 box の近似） |
| 縦中横（2文字まで） | **独自実装が必要**（CSS `digits 2` は未対応実測。ただし構造化マークの `<span>` に `text-combine-upright: all` を掛けると対象だけ正確に縦中横になる） | **対応済み**（数字は2桁以下をエンジン標準で正体表示。数字以外の任意文字の2文字縦中横は別実装が必要） | **独自実装が必要**（PoCは 1.15em の固定幅 box 近似） |
| 禁則処理 | **対応済み**（`line-break: strict`） | **対応済み**（`kinsoku: true` で行頭・行末禁則と分離禁止） | **対応済み**（エンジンの組版処理・SVGで確認） |
| 約物（半角詰め等） | **対応可**（`text-spacing-trim: trim-start` が Edge 実測 `true` で有効。個別の細かい制御は限定的） | **対応済み**（`punctuationMode: 'stone'` の約物半角詰めが特徴） | **対応済み**（フォントの縦組みグリフとエンジンの字幅処理。個別オプションは未検証） |
| 縦書き・横書き切り替え | **対応済み**（`vertical-rl` との切替） | **対応済み**（`direction: 'tbRl' \| 'lrTb'`） | **未対応**（縦組み非対応のためページ分割は横書きでのみ実行） |
| ページ分割 | **独自実装が必要**（CSS多段組は流れの分割で、紙ページの改ページ規則ではない） | **未対応（対象外）** | **対応済み**（横書き `@page` で複数ページ生成を実測） |

### Typst の縦書きについての決定的な一次事実（重要）

検証中のWASMバイナリ（`@myriaddreamin/typst-ts-web-compiler` 0.7.0）内に **`not implemented: vertical text layout`** の文字列が含まれていることを確認した。実際にコンパイルすると、1) `#set text(dir: ttb)` は `error: text direction must be horizontal`、2) `#block(dir: ttb)` は `error: unexpected argument: dir` で失敗した（`text.dir` の公式定義値も `auto`・`ltr`・`rtl` のみ）。`stack(dir: ttb)` は項目を縦に積むだけのレイアウト方向であり、日本語の縦組み（`vertical-rl` 的な文字の正立・列折り返し・禁則付き縦組み）ではない。**したがって現状のTypstは「日本語の縦書き組版プレビュー」用途では未採用の方向と判断できる**（Apache-2.0でライセンスは許容でも、組版機能が要件を満たさない）。

### stone-engine の独自ルビ層の残る注意点

今回追加したルビ重ね層はPoC試作であり、親文字より読みが長い場合の字間調整や、親文字が列をまたぐときの読み分割は按分の近似にとどまる（正式な組版ルールの決定は別途必要）。また stone 自身のページ分割は依然として非対象（自前のページ分割が必要）である。

### 追記（2026-12-27）: 割注の2列小字表示と列の切り出しページ分割

`stone-pages.ts` を追加し、次を実装・実測した（PoCパネル②でルビ・割注・ページ数・欠落チェックを画面上に表示し、トグルで切り替えられる）。

- **2列小字の割注（対応: 独自実装）**: Tiptapの割注マーク区間を `extractMarkedSpans` で抽出し、stone が本文内に組んだ割注文字列の位置を地色の矩形で隠したうえで、その位置に小字2列（右列に前半→左列に後半、フォントサイズは本文の0.5倍）をSVGで描く。実ブラウザで初期サンプルの `（清之助）` が2つの割注テキスト要素（`（清之`／`助）`）として描かれ、トグルOFFで0件・ONで復帰することを確認。制約: 列の折り返しをまたぐ長い割注やページ跨ぎの割注は最初に該当した列の位置へまとめて描く近似であり、本組版としての精密な割注規則は別途必要。
- **列の続きをページごとに取り出すページ分割（対応: 独自実装）**: stone に `width` を十分大きく・`height` を1列の高さ（`lineLengthPx`）として渡して全列を欠落なくレイアウトさせ、各文字の `line`（列番号）で `columnsPerPage`（4/6/8列を選択可）ごとにページへ切り出す。各ページでは最初（最右）の列をページ右端基準に平行移動して別のSVGとして描くため、石版の列幅・文字位置関係を保ったままページ送りができる。
  - 実測結果: 初期サンプルで2ページ、長文サンプル（約2,000字）で **12ページ**。ページ送りボタン（前へ／次へ）で表示内容が切り替わり、`全ページを並べる` で12個のページSVGが出ることを確認。
  - **欠落チェック**: 改行用のRunを除外して全ページの本文を連結した文字列が、元の非空白文字列と **完全一致（欠落なし）** になることを初期・長文・各トグル状態で検証。従来の「枠外を省略する」描画ではなく、切り出しによる欠落がないことを画面上でも常時確認できるようにしている。

## 4. ライセンス（今回の範囲）

- 利用者判断により推移的依存の網羅走査は未実施。直接の依存パッケージで確認した範囲は:
  - Tiptap（`@tiptap/core`・`vue-3`・`starter-kit` 3.35.3）: **MIT**、ProseMirror: **MIT**（Tiptap Proは未使用）
  - `@non-standardworld/stone-engine.js` 0.3.1: **MIT**（`dependencies` なし。`react` は任意peerで未使用）
  - Typst WASM（`typst.ts`・`typst-ts-renderer`・`typst-ts-web-compiler` 0.7.0）: **Apache-2.0**（`typst.ts` の直接依存 `idb` は **ISC**）
  - Notoフォント（Fontsource / NotoSerifJP-Regular.otf）: **SIL OFL 1.1**（PoC画面内にライセンス全文を表示可能）
- フォントの取り込みについて: Typst用の `NotoSerifJP-Regular.otf` は `.data/typst-fonts/` に公式GitHub（notofonts/noto-cjk）から取得して置いている（`.data` はGit管理外）。別環境で再現する場合は `https://raw.githubusercontent.com/notofonts/noto-cjk/main/Serif/SubsetOTF/JP/NotoSerifJP-Regular.otf` を同パスにダウンロードする。

## 5. 結論と次の候補

- 文字組版の品質では **stone-engine.js が約物半角詰め・禁則・2桁縦中横を標準で備え強い** が、**ルビを組まずページ分割も持たない**ため、校訂ルビ付き本文には「組版を補助する部分エンジン」以上の位置づけにはならない（ルビを併用するには独自の描画層が必要）。
- **ブラウザ標準 DOM/CSS はルビ・縦横切替・禁則（`line-break`）・約物詰め（`text-spacing-trim`）を外部ライブラリなしで組め、構造化マークを独自に割り当てられる**ため、基準実装として堅実である。ページ分割だけは別途設計が必要。
- Tiptap（MIT）は編集・Undo/Redo・マーク構造化・JSON往復保持を満たす。次に検討するなら「TiptapのJSONを正本にし、プレビューだけブラウザ標準CSS組版（ルビ・約物対応）にして、ページ分割をどう扱うか（画面内スクロール／簡易ページ枠／別の非AGPLエンジン調査）」を決める段階。今回はPoCまでとし、製品統合・コミット・pushは行わない。
