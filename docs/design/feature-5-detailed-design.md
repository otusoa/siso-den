# 機能5詳細設計：OCR成果物の確認・校訂・正式採用（承認済み）

位置づけ: 承認済みの垂直スライス詳細設計（正本: https://outline-wiki.pitamai.com/doc/1-4ru8R4e221 ）§3.4・§5の機能5部分を具体化するもの。2026-12-27に利用者が校訂系列の一本化・編者ID非公開のDTO方針・原典PNGプレビュー方式（案b）・DB権限制限を承認し、正本詳細設計にも統合した。
参照した正本: 垂直スライス詳細設計、OCR独立技術研究（OCR-A〜H）、AI-G（G6・G7・G8）、DB独立技術研究（DB-F・DB-I）、AUTH独立技術研究（AUTH-E・AUTH-F）、UI/UX・デザインシステム方針。

## 0. 守る原則と設計の結論（要約）

1. `ocr_raw`（NDLOCR生出力）と `ocr_alto`（ALTO 4.4正本）は内容を一切変更しない。DB権限でも本文の書き換えを防ぐ。
2. 校訂は「保存操作のたびに新しい全文スナップショットを1件INSERTする」形とし、過去の校訂版も上書きしない（DB-I REV-02/04・AI-G7）。キー入力ごとには版を作らない。
3. 人間の校訂のためにダミーの `runs`（AI/OCRの実行記録）を作らない。校訂成果の `run_id` は NULL とし、`origin = 'human'` で人間の編集と機械生成（`origin = 'engine'`）を区別する（AI-G6「人間の編活動をAI Runに偽装しない」）。
4. 保存（校訂の版作成）と採用（正式本文への反映）は別の操作・別のAPIとする（AI-G7「編集・確認・採用・公開は別行為」）。校訂途中・保存済みの校訂版は、採用されるまで一般閲覧の正式本文（`source_revisions.body`）に影響しない。
5. 採用は既存版を上書きせず、`source_revisions` の新版（`version = current_version + 1`）を作って `sources.current_version` を進める（INT-B・詳細設計§5.2の改訂済み方針）。旧版は残り、採用の来歴は専用の履歴テーブルに残す。
6. 競合は自動上書き・自動マージをせず、期待する版の不一致は409で拒否する（DB-F TX-03/04）。二重採用はDBの一意制約を最終防衛線として拒否する（TX-01）。
7. テキストの正規化（NFC/NFKC）や改行コード・前後空白の暗黙変換を一切しない（OCR-D・AI-G8-P03）。ハッシュは保存する文字列そのもののUTF-8バイト列（`utf8-text`）のSHA-256とする。

## 1. DB変更（`siso` スキーマ）

### 1.1 `artifacts` の拡張（不変の版の置き場として再利用）

既存の列（`id`, `run_id`, `source_id`, `output_version`, `seq`, `kind`, `body` jsonb, `adopted`, `created_at`）に次の列を追加する（すべてNULL許容の追加のため、既存データと機能4のWorkerのINSERTに影響しない）。

```sql
ALTER TABLE siso.artifacts ADD COLUMN origin text;          -- 'engine' | 'human'（将来 'ai' | 'import'。NULLは既存の機械生成成果）
ALTER TABLE siso.artifacts ADD COLUMN parent_artifact_id uuid REFERENCES siso.artifacts(id) ON DELETE restrict;
-- 親の成果（初回校訂では基礎 ocr_alto のID、以後は直前の ocr_revised のID）
ALTER TABLE siso.artifacts ADD COLUMN edited_by text REFERENCES siso.auth_user(id) ON DELETE restrict;
-- この校訂版を保存した利用者（人間校訂のときのみ設定）
```

- 校訂版の `artifacts` 行の値:
  - `run_id`: `NULL`（人間の編集をRunに偽装しないため）
  - `kind`: `'ocr_revised'`（`artifactKind` に追加）
  - `origin`: `'human'`
  - `parent_artifact_id`: 編集の親となった校訂版または基礎 `ocr_alto` のID
  - `edited_by`: 編集者の `auth_user.id`
  - `output_version`: 基礎となった `ocr_alto` の `output_version`（入力版の番号を踏襲）
  - `seq`: 基礎OCRと同じ版別通番の空間（採番は基礎 `ocr_alto` の系列ロック下で連番）
  - `adopted`: `false`（採用時のみ `true` に更新）
  - `body`（jsonb）: `{ text, textSha256, textRepresentation: 'utf8-text', baseArtifactId, sourceRunId }`
    - `text` は校訂された全文。改行（`\n`）を含む読み順・段落の区切りは編集者がそのまま保持する。OCRの `ocr_alto` からは初期値として各ページの行をエンジン `ReadingOrder` 順に `\n` で連結した文字列（`ocr_alto.body.pages[].text` をページ順に空行区切りで連結）を使う。
- **不変性のDB権限制約**: `siso_app` に対する `artifacts` のUPDATE権限を列 `adopted` のみに絞る。
  - `permissions.sql` を `REVOKE UPDATE ON siso.artifacts FROM siso_app; GRANT UPDATE (adopted) ON siso.artifacts TO siso_app;` に変更。
  - これにより、`ocr_raw`・`ocr_alto`・`ocr_revised` の `body` や `origin` などの内容はSQL（SQLSTATE 42501）のレベルで更新できない（既存の `source_revisions` はすでに `SELECT, INSERT` のみで `UPDATE` 権限がない状態）。WorkerのOCR確定処理は `INSERT` のみを行うため影響しない（実装時にWorkerの通常系・確定系を再検証する）。

### 1.2 校訂の現在地を管理する小さなテーブル（直線の校訂系列）

```sql
CREATE TABLE siso.editorial_series (
  source_artifact_id uuid PRIMARY KEY REFERENCES siso.artifacts(id) ON DELETE restrict,
  -- 基礎となる ocr_alto のID。1つの ocr_alto に対して校訂の系統（head）は1本に限定する
  source_id integer NOT NULL REFERENCES siso.sources(id) ON DELETE restrict,
  current_artifact_id uuid REFERENCES siso.artifacts(id) ON DELETE restrict,
  -- 最新の校訂 ocr_revised のID。初めて校訂版を保存する前はNULL
  updated_at timestamptz NOT NULL DEFAULT now()
);
```

- この行の `current_artifact_id` を `WHERE source_artifact_id = $base AND current_artifact_id IS NOT DISTINCT FROM $expected` で条件付きUPDATEすることで、DB-FのOCC（楽観的競合制御）を実現する。親版の連鎖は各 `ocr_revised.parent_artifact_id` で遡って全履歴を再構築できる。

### 1.3 採用履歴テーブル（来歴と二重採用のDB制約）

```sql
CREATE TABLE siso.artifact_adoptions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  artifact_id uuid NOT NULL UNIQUE REFERENCES siso.artifacts(id) ON DELETE restrict,
  -- 採用された校訂版（ocr_revised）。同じ校訂版を二度採用できないことをUNIQUE制約で保証する
  source_id integer NOT NULL REFERENCES siso.sources(id) ON DELETE restrict,
  version integer NOT NULL,
  -- 採用によって作成された source_revisions の版番号
  created_by text NOT NULL REFERENCES siso.auth_user(id) ON DELETE restrict,  -- 採用した主体
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (source_id, version) REFERENCES siso.source_revisions(source_id, version) ON DELETE restrict
);
```

- 複合FKにより「履歴が別の史料の版を指す」状態をDBの構造として拒否する（DB-Iの複合FK方針）。
- 権限: `siso_app` に `SELECT, INSERT` を付与（UPDATE/DELETEは付与しない＝履歴の書き換え不可）。`editorial_series` には `SELECT, INSERT, UPDATE` を付与（更新はアプリのOCC経由のみ）。

## 2. 状態の扱い（採用・校訂の関係）

Runの状態遷移には触らない（機能5はOCRの実行状態を変更しない）。新たに作る「校訂版」の状態は `adopted` と採用履歴の有無で表現する。

- 校訂版の生成: `origin='human'`, `kind='ocr_revised'`, `adopted=false`。
- 保存済み（未採用）: `adopted=false` かつ、誰かが最新の `editorial_series.current_artifact_id` として参照している場合もある。いずれにせよ `source_revisions` には影響しない。
- 採用（1つの短いトランザクション内）:
  1. 対象 artifact を取得し、`kind = 'ocr_revised'` かつ `source_id` が一致することを確認する。
  2. 史料（`sources` 行）を `FOR UPDATE` でロック（ロック順序は `sources` → `auth_user` で固定してデッドロックを防ぐ）。
  3. 採用者の `auth_user` 行を `FOR SHARE` でロックし、`canAdoptRevision`（後述）を再評価。不可なら rollback して拒否。
  4. `artifact_adoptions` に INSERT。`artifact_id UNIQUE` 違反（SQLSTATE 23505）の場合は rollback して 409（二重採用拒否）。
  5. `sources` を `UPDATE siso.sources SET current_version = current_version + 1, updated_at = now() WHERE id = $1 AND current_version = $expectedVersion` で更新。更新件数が1でなければ rollback して 409（別の版更新と競合）。
  6. `source_revisions` に新しい `version = expectedVersion + 1` を INSERT（`body` は校訂版の `text` をそのまま、`metadata` は `{ adoptedArtifactId, baseArtifactId, sourceRunId, origin: 'human' }` のみとし、内部ユーザーIDは書かない）。
  7. 対象 `ocr_revised` の `adopted` を `true` に条件付き更新（`WHERE id = $1 AND adopted = false`、1件のはず）。
  8. コミット。

- 採用後の再編集・再採用: 同じ基礎 `ocr_alto` に対してさらに校訂を保存すれば新しい `ocr_revised` が作られる。それを採用すると `version + 1` のさらに新しい版が作られる。過去に採用した版に戻したい場合も、古い版の本文を元に新しい校訂版を保存して採用する（復元も新版・REV-05）。

## 3. API設計（Nitro・機械判読エラーコード・すべて `private, no-store`）

| メソッド・パス | 認可 | リクエスト | 応答・エラー |
| --- | --- | --- | --- |
| `GET /api/sources/:id/artifacts`（拡張） | 閲覧可（`mayRead`） | クエリ `version`, `kind`（既存） | 既存の `artifactDto` に `origin`・`parentArtifactId`・`isOwn`・`headArtifactId`（系列の現在地。基礎OCRの行にも）・`sourceRun` の要約（`inputVersion`・`originalFileId`・`pageFrom`・`pageTo`）を追加する後方互換の拡張 |
| `GET /api/artifacts/:id`（新設） | 閲覧可（基礎史料の `visibility` を継承） | パス `:id` = `artifacts.id`（`ocr_alto` / `ocr_revised` 等） | `{ artifact, editorial: { headArtifactId, versions: [{ id, parentArtifactId, origin, createdAt, adopted, isOwn }], adoptions: [{ artifactId, version, createdAt }] } }`。`versions` には本文を含めず軽量にし、過去版の本文はその版IDで `GET /api/artifacts/:id` を呼ぶ |
| `POST /api/artifacts/:id/revisions`（新設・校訂保存） | researcher/owner かつ閲覧可（サーバーで再確認） | `{ text: string, baseVersionId: string \| null }`（`baseVersionId` は編集開始時の校訂最新版ID。初回は `null`） | 保存された新しい校訂版のDTO（201）。エラー: 400 `INVALID_REQUEST`（textが1MB超等）、404（存在しない・別史料・`ocr_alto`以外の基礎ID指定）、**409 `REVISION_CONFLICT`**（`baseVersionId` が現在の `head` と一致しない＝同時編集競合。自動マージしない）、401/403/404 |
| `POST /api/artifacts/:id/adopt`（新設・正式採用） | researcher/owner かつ閲覧可（トランザクション内で再評価） | `{ expectedSourceVersion: number, expectedHeadArtifactId?: string }`（`expectedHeadArtifactId` 省略時は対象 `ocr_revised` を直接採用） | `{ revision: revisionDto, adoption: { artifactId, version, createdAt } }`（200）。エラー: **409 `ALREADY_ADOPTED`**（同じ校訂版の二重採用）、**409 `VERSION_CONFLICT`**（`sources.current_version` が期待と違う）、400 `INVALID_ARTIFACT_KIND`（`ocr_alto` や `ocr_raw` を直接採用しようとした場合＝まず校訂版を作る。ただし「OCR結果を無編集でそのまま採用したい」場合はUIでワンクリックで基礎の `text` から校訂版を作成してから採用する）、403/404 |

- 補足（無編集の採用）: `POST /revisions` と `POST /adopt` を2回連続で呼ぶと原子性が分かれるため、「校訂を保存せずOCRの初稿をそのまま採用する」動作をサポートする場合は、`POST /api/sources/:id/artifacts/:artifactId/adopt` ではなく上記 `/revisions` の呼び出し直後に返ったIDで `/adopt` を呼ぶ2段階をUIで順に実行し、失敗時は校訂版が残るだけで正式本文は変わらない安全な手順とする（サーバー側は単純な2つのAPIのまま維持できる）。

## 4. 権限設計（AUTH-Eの「定義一元化・デフォルト拒否」）

`apps/server/src/auth/auth.ts` に次を追加して、すべての該当APIから共用する。

- 閲覧（一覧・比較・詳細・原典）: 既存の `mayRead(actor, visibility)` を使用。OCR成果・校訂版は史料の `visibility`（member / researcher / owner）に従い、公開範囲を持たない `visibility='owner'` の史料の成果を researcher が閲覧することはできない。
- `canEditRevision(actor, visibility)`: 内部で `canRequestOcr(actor, visibility)`（`mayRead` かつ `role ∈ {owner, researcher}` かつ `!stopped`）を呼んで判定。member は403（史料の `visibility` 上閲覧できない史料には404で応答し、存在を漏らさない）。他人が作った校訂系列への追記は許可する（権限表§2「自らのRunに限らない」）。
- `canAdoptRevision(actor, visibility)`: 閲覧可 かつ `role ∈ {owner, researcher}` かつ `!stopped`（権限表§2「版確定（校訂本文の採用） researcher ○ owner ○」に準拠）。`canEditRevision` と共通のヘルパーで判定するが、関数名は分けて将来の条件変更を吸収できるようにする。

### 編者・採用者IDの公開範囲（AUTH-F・AUTH-P43の許可リストDTO）

- DBには `edited_by` と `artifact_adoptions.created_by` に内部IDを記録する（追跡可能性の正本はDB側）。公開される `source_revisions.metadata` にはIDを入れない。
- APIのJSON応答には `editedBy`・`createdBy`・メールアドレス・ユーザー名を **返さない**。代わりに `origin`（`'engine'` / `'human'`）、`createdAt`（編集・生成日時）、`adopted`（採用済みか）、`isOwn`（現在の閲覧者自身がその校訂版を保存したかの真偽値）を返す。
- なお既存の `runDto` には `createdBy` が含まれているが、今回はそれを変更せず（既存クライアント互換）、新規の校訂DTOではID非公開とする。

## 5. UI設計（実装前の画面構成の検討）

### 5.1 既存構成との接続

- サイドバーのメインメニュー（`AppNavigation.vue`）は**増やさない**。UI/UX方針 §2.2・§4.3「研究者向け機能を通常のサイドバーに常時表示しない。史料を開いた画面内に入口を設ける」に従い、既存の `/sources`（史料を読む画面）に「OCR結果の確認・校訂」ボタンを追加する（`role` が researcher/owner のときのみ表示。ただし非表示は認可の代替ではない）。
- ルート: `pages/sources.vue` と兄弟に `pages/ocr-review.vue`（パス `/ocr-review?id=<sourceId>`）を新設する。`pages/sources/ocr-review.vue` にすると `pages/sources.vue` のネスト構造の都合があるため、フラットなファイル名にして `vue-router/auto-routes` に確実に載せる。状態はクエリ（`?id=<史料>&artifact=<基礎OCR成果ID>&edit=<編集中の校訂版ID>`）に持たせ、URL直アクセス・リロード・戻る/進むで作業状態を復元できるようにする（UI/UX §5）。
- スタイル: 既存のCSS変数（`--paper #faf8f2`, `--surface`, `--ink`, `--accent #795c43`, `--rule`, `--warning`）と明朝体 `var(--reading-font)` を再利用し、青系・ダークモード・トースト通知は使わない。角丸8〜12px、操作結果はボタンの近くに文字で表示する（「保存済み」「採用済み（第3版）」）。

### 5.2 画面構成（1画面の主目的を「選んだ校訂の保存」に絞る）

```
┌────────────────────────────────────────────────────────────────┐
│ ← 原文閲覧に戻る    史料名：『……』                              │
│ 現在の正式な原文：第3版   [原典ファイルを開く]                   │
├────────────────────────────────────────────────────────────────┤
│ [1. 確認するOCR成果を選ぶ]  （クリックで展開するセクション）     │
│  種類        対象版/ページ  生成日時        エンジン  状態       │
│  ALTO 4.4   第1版 p.16     12/27 18:45    ndlocr2.0  基礎結果   │
│  生XML      第1版 p.16     12/27 18:45    ndlocr2.0  参考       │
│  校訂版 #2  第1版基礎      12/27 19:10    人間校訂    最新の校訂 │
│  校訂版 #1  第1版基礎      12/27 18:55    人間校訂    採用済み(第2版)│
│  （比較したい2件にチェック → [選んだ2件を比較] ボタン）          │
├────────────────────────────────────────────────────────────────┤
│ [2. 校訂する]  状態: ●編集中（未保存の変更あり）                 │
│  ┌─ OCRの基礎結果（読み取り専用・変更されません）─┐┌─ 編集する本文（改行を保持）─────────┐│
│  │ 時は明治十四年十月廿三日 朝七時、…            ││ <textarea: 明朝体・広めの行間>    ││
│  │ （改行や頁区切りを保持した参照用表示）        ││                                ││
│  └──────────────────────────────────────┘└────────────────────────────────┘│
│  [保存する]  保存済み（12/27 19:12 保存）  ※保存は新しい版として残ります        │
│  ※未保存の編集を別の成果に切り替えるときは確認メッセージを出す（誤破棄防止）    │
├────────────────────────────────────────────────────────────────┤
│ [3. 正式な原文として採用する]（別カード・折りたたみでもよい）      │
│  対象の校訂版: 12/27 19:12 に保存した版                          │
│  採用すると「第4版」が作られ、現在の「第3版」は残ります。          │
│  [正式な原文として採用する] → 確認パネルを開く                    │
└────────────────────────────────────────────────────────────────┘
```

- PC（表示幅 64rem 以上）: 校訂エリアは左右並列（左: 基礎OCRの読み取り専用表示、右: 編集用 `<textarea>`）。狭い画面・スマートフォン（48rem 未満）: 左右に並べず「基礎結果」「編集」または縦積み（基礎結果を読み、下の入力欄を編集）にして横スクロールを発生させない。編集欄の文字サイズは `clamp(1rem, …, 1.125rem)`、読み取り領域は既存の原文表示と同様の明朝体を使う。
- 状態の表示: 画面内のステータス領域に「編集中（未保存）」「保存中…」「保存済み（日時）」「採用済み（第N版）」を文字で出す。`aria-live="polite"`（エラーは `role="alert"`）でスクリーンリーダーにも伝える。
- 競合時（409 `REVISION_CONFLICT`）の表示: 保存ボタンのすぐ下に「ほかの編集によって新しい校訂版が保存されています。あなたの入力内容はまだ消えていません。最新の校訂版を表示して内容を確認してから、もう一度保存してください。」と表示し、[最新の校訂版を読み込む] ボタンを添える。読み込んでもブラウザ側に保持した自分の入力文字列は別途テキストとして見せ（または比較用のテキスト領域に残して）、勝手に上書き・破棄しない。
- 比較表示: 一覧で選んだ2件の本文をPCでは左右・スマホでは上下に並べて表示する。Raw XMLとALTOはそれぞれ本文抽出文字列と「XML原文を表示」切替を持ち、生XMLであることが分かるようにする。差分ライブラリは新たに導入せず、並べて表示と（必要であれば簡単な行単位の追加・削除ハイライトのみ）にとどめる。

## 6. 競合・異常系・既存機能との整合

| ケース | サーバーの動作 | DBの整合性 |
| --- | --- | --- |
| 2人が同じ校訂版から同時に保存 | 先に到着した1件のみCOMMIT。後の1件は `baseVersionId` 不一致で **409 `REVISION_CONFLICT`**（rollback） | `editorial_series.current_artifact_id` の条件付きUPDATE（または行ロック下の比較）でheadが1つに保たれる |
| 採用と同時に別の操作で版が進む | `UPDATE sources … WHERE current_version = expected` が0件 → rollback → **409 `VERSION_CONFLICT`** | `source_revisions`・`sources.current_version` の不整合が残らない |
| 同じ校訂版の二重採用・並行二重送信 | `artifact_adoptions.artifact_id` のUNIQUE違反（23505）を捕捉 → rollback → **409 `ALREADY_ADOPTED`** | 1つの校訂版につき採用履歴は最大1行（DB制約） |
| 別史料のArtifactを指定・種類が違う | 基礎ID・対象IDが `ocr_alto`/`ocr_revised` でないか `source_id` が一致しない場合は 400/404 | 複合FK `(source_id, version)` で履歴の版参照も担保 |
| 権限を持たない利用者・停止された利用者 | 未認証401、memberは編集・採用が403、閲覧不可の史料は一覧・詳細・編集・採用すべて404 | DBに一切書き込まない |
| 保存・採用処理の途中で例外・サーバー停止 | すべて1トランザクション内のSQLのみで外部通信や子プロセスを持たないため、ROLLBACKで前の状態に戻る。中途半端な「版だけ増える」「current_versionだけ進む」状態は残らない | ACIDにより復旧。例外時に残る一時ファイルは作らない |
| 過去のOCR Runを再実行した（複数回OCR） | 新しい Run と新しい `ocr_alto` が作られ、新しい `ocr_alto` に対しては別の `editorial_series` が始まる。古い校訂は古い系列のまま残り、比較・参照できる | 旧 `ocr_alto` を書き換えないため来歴が壊れない |

既存機能への影響と注意点:
- 機能4のWorkerは `artifacts` に INSERT するだけなので、`UPDATE (adopted)` 権限制約の影響はない（実装後に機能4のOCR Runの正常系・取消系を再実行して回帰確認する）。
- 原典の版紐付け: `original_files` は `version` 列を持ち「その版に追加された原典」を表す。採用で作られた新版（version+1）に対して `original_files` 行は新たに作らない（物理原典の重複行を避ける）。`source_revisions.metadata` に `adoptedArtifactId`・`baseArtifactId`・`sourceRunId` を記録し、UIの原典プレビューは基礎となった原典ID（`ocr_alto` の `body.inputOriginalFileId` または基礎Runの `original_file_id`）を使って解決する。

### 原典PNGプレビュー（承認済みの案b）

- `GET /api/sources/:id/originals/:fileId/preview?page=<N>`（新設）。認可は `authorizeSourceReader` で史料の `visibility` を継承し、原典が当該 `source_id` に属することを確認する（存在しない・閲覧不可は404）。
- 配信前に原典ファイルのサイズとSHA-256をDB値と照合し、不一致や欠損なら画像を出さず `503 ORIGINAL_UNAVAILABLE` とする（破損原典を表示しない）。
- PDFの場合は `lib/ocr_pipeline.py render-pdf`（300dpi・長辺4000pxの既存規則）で対象ページだけを一時ディレクトリにPNG描画し、読み終えたら即座に一時ディレクトリを削除する。範囲外のページは400。画像原典の場合は `image/png`・`image/jpeg`・`image/webp` のみそのまま返す（SVG等のスクリプトを持ち得る形式は返さない）。
- 応答ヘッダー: `content-type: image/png`（画像時はそのMIME）、`cache-control: private, no-store`、`x-content-type-options: nosniff`、`content-security-policy: default-src 'none'`。

### 画面構成の補足（承認後の確定）

- 校訂画面のメイン領域は左右2ペイン（PC）または縦積み（スマホ）。左ペインには切替（「OCRの基礎結果」「原典画像」「生XML・ALTO原文」）を設け、右ペインに常に編集用の `textarea` を置く。左ペインを「原典画像」にすると、右の編集欄と原典画像が並んで見ながら校訂できる。原典画像はページ移動（前のページ／次のページ、またはページ番号の選択）に対応する。

## 7. スコープ外（今回実装しない）

AI自動校訂、AI現代語訳、用語解説、OCRエンジン再選定、原典画像の編集加工・高度なビューア（ズーム・回転ツール等）、リアルタイム共同編集・自動保存、複数の並行校訂ブランチ（系列の枝分かれ）、ALTO XML内の座標・ルビ親文字タグの直接GUI編集（テキスト本文の校訂を中心とする）、差分ライブラリの新規導入、大規模なUI刷新。
