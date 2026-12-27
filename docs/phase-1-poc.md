# Phase 1 基盤 PoC

対象は `refactor/siso-den`。設計と個別合格条件は [統合PoC](https://outline-wiki.pitamai.com/doc/aipoc-CSy2rqxD9d)、[INT](https://outline-wiki.pitamai.com/doc/int-tong-he-ji-shu-yan-jiu-int-af-cU7Drj9G8j)、[FW](https://outline-wiki.pitamai.com/doc/fw-afw-f-kOkfVqNfvS)、[DB](https://outline-wiki.pitamai.com/doc/db-du-li-ji-shu-yan-jiu-db-adb-n-Kh7tT3RQFB)、[AUTH](https://outline-wiki.pitamai.com/doc/ren-zheng-ren-ke-du-li-ji-shu-yan-jiu-auth-aauth-h-P7AyV4sZD5) を参照する。以下は実測した範囲を記録する。個別原典の条件が残るグループは判定保留とする。

## 最新判定

| ID | 確認済み | 部分確認・未実施 |
| --- | --- | --- |
| INT-T01 | FW-01・02・04・10。固定 lockfile、同一オリジン、Docker の非 root 実行、ヘルス、DB 疏通、既存 Nuxt の比較基準。ファイルベースの深い URL と未定義 API・欠落バンドルの HTTP 応答。ブラウザ履歴（戻る・進む）と遅延通信のボタン取消を実ビルドと実ブラウザ（Playwright・Edge）で確認 | **部分確認** 05 のサーバー側処理の取消、07 の契約検査、08 の成果物検査、09 の認証とログアウト時キャッシュ、12 の永続運用、13 のタイマー・子プロセス解放。**未実施** 03 の再読み込み・ポート競合一式、06 の旧 daily 互換、11 の OCR 子プロセス失敗・取消。14・15 は移行完了時のゲート。 |
| INT-T02 | PostgreSQL 17.12・Drizzle 0.45.4 で migration、複合FK、版保護、OCC、ロール分離、JSONB、再帰CTE、PGroongaとpgvector共存。Kysely 0.29.10 でも複合FK・rollback・競合、Better Auth 移行・username 認証・反復移行の冪等を確認し、ORM 比較は Drizzle 優先で完結 | **部分確認** 拡張込みの復元は T05 の `extension-restore.test.ts` で一部確認。**未実施** 設定変更時の移行、Web/Worker 同時接続数、RLS 採用時の条件。検索品質は T11。正式採用は保留。 |
| INT-T03 | 同じトランザクションで版更新と `add_job`。別接続からの不可視性、実 Worker、commit/rollback、両側の失敗、競合、低権限アプリの直接登録拒否 | QUEUE-01・ORM-TEST-06 の今回の対象は合格。 |
| INT-T04 | 再試行・上限、`completeJobBatchDelay: 0` による通常停止、強制終了後の明示復旧、古い実行権の拒否、二重確定防止。強制終了後は元 Worker の終了確認後に同一DBで `forceUnlockWorkers` による明示解錠と再開を確認。ロック中 Job を含むバックアップ復元は T05 の Storage 試験（`SISO_POC_RESTORE_SEPARATE=1`）で実施。Linux コンテナでの実 SIGTERM を再現し、実行中 Task の完了待ちと Job 残存なし（`_private_jobs` 0件）を確認 | **部分確認** Worker の実行時認可は T06 と共通。**履歴記録のみ** 未着手 Run・待機 Job のバックアップ復元は履歴に実施記録があるが、再現手順と結果の保存がないため確認済みに数えない。**未実施** 実行取消、子プロセス停止と出力制限、本番 Worker ビルド、ロック自動期限切れ、運用時の死活判定。正式採用は保留。 |
| INT-T05 | 中断・孤立・欠損・破損検出、上書き拒否。別インスタンスで事前構築したロールにDB・原典を復元し、版・ハッシュ・権限を照合。検証用ロール定義（パスワード除く）と PGroonga・pgvector の拡張・インデックス・ACL を `pg_dumpall`/`pg_dump`/`pg_restore` で別インスタンスへ復元し、検索と距離計算の動作まで照合 | **部分確認** 別インスタンス復元と認可付き配信。**未実施** 暗号化・世代管理、オンライン時の整合、復旧目標（RPO/RTO は原典で未確定）。 |
| INT-T06 | owner 初期化、招待、停止・失効、合成原典の認可付き配信、永続 Run を基準とする実行開始と成果確定時の再認可 | **部分確認** AUTH の個別判定は下記。内部 UUID＋`.invalid` は実メール不要を維持する条件付き候補。**未実施** 実史料の公開範囲、匿名・復旧の残条件。 |
| INT-T07 | 許可を得た『神理教々祖御日誌』PDFの16ページ目で、NDLOCR-Lite 2.0.0のCUDA実行、座標復元、本文7列のCERを確認。ALTO 4.4の候補検証では15行の本文・矩形・行種別・エンジン順を往復照合し、lxmlと.NETのXSD検証を通過 | **部分確認** 実史料1ページ。本文領域の全検出行でCERは原典画像35.11%、縮小・切抜き4.78%。**未実施** 採字の独立校合、ページ全体のCER、段組み・ルビの個別精度と親文字への対応、閲覧ツールでの再現、停止・取消、性能と同時実行の評価。エンジンとALTOの正式採用は保留。 |
| INT-T08 | モック Provider で一時障害時の承認済み代替への切替、未承認候補の不使用、送信直前の送信条件再評価、予算の原子予約と再判定（並行 Run で一件のみ予約、予約不能時は外部送信なしの保留）、試行別の来歴保存（Provider・結果・使用量・費用）を確認。実API不使用 | **部分確認** 対応は AI-D-P16〜20、AI-H 送信直前再評価、AI-I-P05・I-16〜18 の一部。**未実施** 実API・Batch・状態不明の照合、品質検証による再判定、料金版管理、実Provider接続（AI-D-P01・02）。正式採用は保留。 |
| INT-T09 | モックで入力版の固定（Run 開始時に確定）、成果の入力版別通番追記と再生成時の旧成果非上書き、外部結果不明時の照合優先（代替候補へも再送しない・予約は費用不明として保持、照合成功で再送なしの確定・lost は失敗扱いで代替へ）、DB確定失敗後の再開時の再送信・再精算なしを確認。実API不使用 | **部分確認** 対応は AI-G の具体版・Run/Artifact 分離・元成果物非上書き、AI-I の状態不明照合・再投入抑制、INT-C の二重投入抑制の一部。**未実施** 実APIでの結果不明、人間編集・確認・採用の版別事象（AI-G7）、PROV 等の外部形式。正式採用は保留。 |

### QUEUE-09 OCR子プロセスの停止・出力制限

- Linuxコンテナ内でNode.js 24.24.0とPython 3.11.2を使用。シェルを介さず、OCRの親子を模したPythonプロセスを独立したプロセスグループで実行した。試験値は標準出力と標準エラーの合計上限3072バイト、実行期限2500ms、SIGTERM後の猶予150ms。
- UTF-8の正常出力、出力上限超過での終了、起動前の取消、実行中の取消、タイムアウトの5件が通過。後者2件ではSIGTERMを無視する子孫にSIGKILLを送り、親と子孫のPIDが消滅するまで照合した。起動から消滅確認までは取消ケース243ms、タイムアウトケース2658ms。出力上限超過時の部分出力は結果として返さなかった。
- 検証範囲は合成Pythonプロセスの同一グループ内。製品Workerからの接続、実NDLOCR-Lite・MeCabでの停止、Windowsの停止実装、成果確定・復旧との統合は未検証。

  ```powershell
  $mount = "type=bind,source=$((Get-Location).Path)/apps/server/poc/jobs,target=/poc,readonly"
  docker run --rm --init --mount $mount --workdir /poc node:24-bookworm-slim sh -ceu 'apt-get update -qq; apt-get install -y -qq --no-install-recommends python3 >/dev/null; node --test ocr-subprocess.test.ts'
  ```

### QUEUE-09 実NDLOCR-LiteとGraphile Workerの結合検証

- `apps/server/poc/jobs/ocr-worker.test.ts` は、Linuxで検証専用DB `siso_queue09_poc` とNDLOCR-Lite 2.0.0のCPU環境を使用する。Graphile WorkerにはRun IDを渡し、合成画像だけを入力にした。通常系で生成したOCR JSONはRun成功と同一SQL文で成果に登録する。停止系ではPythonが最初のONNX推論を終えた時点で検証用の待機を入れ、Graphile Workerの `stop()` が発火するTaskの `abortSignal` を子プロセスへ伝える。ONNX推論呼び出しの途中を中断する試験は別途必要。
- 実行には `SISO_POC_QUEUE09_DB_URL` と、必要に応じて `SISO_POC_QUEUE09_PYTHON` を指定する。NDLOCR-Liteのv2モデルを準備し、Linux側の `XDG_CACHE_HOME` から参照できるようにする。検証ではモデルを読み取り専用でマウントし、PostgreSQLとテスト用コンテナはDocker内部ネットワークのみで接続した。DBは空の状態から用意し、テスト後に破棄する。
- Node.js 24.24.0、Graphile Worker 0.18.1、PostgreSQL 17.12の隔離環境で結合テスト1件が通過した。通常系は約32.4秒で成果1件を確定。停止系は `stop()` 要求から259msで、PythonのPIDと作業ディレクトリの消滅、Runの `cancelled`、成果未登録、2件のJobがキューに残らないことを照合した。PoCの状態と成果は検証用テーブルに保存しており、製品Worker・Windows・強制終了後の再開は対象外。

  ```sh
  cd apps/server
  node --test poc/jobs/ocr-worker.test.ts
  ```

### INT-T07 実史料の予備検証

- 利用許可を得た `sources/佐野 - 1930 - 神理教々祖御日誌 2.pdf` のPDF上の16ページ目を使用した。入力のSHA-256は `0e9da5249a60fe5cbd47f3685e3b4b41c207b4306daeda602c500c642836da06`。
- Windows上で、既存取り込みと同じくpypdfium2で長辺を4000pxに制限して4000×2962pxに描画し、`lib/ocr_worker.py --device cuda --sourcedir <描画画像のディレクトリ> --output <一時ディレクトリ>` をOCR用Pythonで実行した。プロセス起動込みの1回の実測は16.266秒、CUDA初期化ログは4件。TXT・JSON・XMLが出力され、XMLの `LINE` にはピクセル矩形と `ORDER` があった。XMLの根要素は `OCRDATASET` で、ALTO変換とXSD検証はこの試験に含まれない。
- 見出しと本文冒頭の日付の18文字は目視と一致した。ページ全体の正解データを作っていないため、この値はページ全体のCERに換算しない。座標はラスタ画像内への収まりを確認した。
- 同じページを `lib/ocr.py --from 16 --to 16` と一時 `DATA_DIR` で取り込めることも確認した。既存の保存結果でページごとに残るのは `page` と `text` の2項目で、座標と読み順を保持する製品OCRには生出力を扱う経路が必要。
- 座標の追試では、4000×2962pxの原典画像を2600×1925pxに縮小し、縮小画像の `(240, 340)–(1170, 1680)` を切り抜いた。PDFiumが2つの解像度で独立に計算した9点を照合すると、座標復元の差は原典画像上で中央値0.20px、最大0.40pxだった。PDFiumの整数丸めを含む。
- 原典画像と加工後の画像を別々にOCRすると、検出行数は15対23だった。本文が完全一致し両画像で一意だった4行に限ると、復元後の行中心の距離は中央値1.30px・最大9.80px、矩形の左上・右下の距離は中央値2.60px・最大18.84pxだった。検出結果の差を含む値で、許容誤差による合否判定と、一致しなかった行の対応分析は行っていない。

  ```powershell
  .data/ocr-env/Scripts/python.exe lib/test_ocr_coordinates.py 'sources\佐野 - 1930 - 神理教々祖御日誌 2.pdf' --page 16 --crop 240 340 1170 1680
  ```

- 回転の追試には上記コマンドに `--rotate` を付ける。切り抜き画像を時計回りに90度回転し、PDFiumが独立に変換した基準点9点と照合した。原典画像上の差は中央値0.20px、最大0.40px。行の比較では、小さい方の矩形面積の50%以上が重なる行を結び、その連結グループを原典と加工後の行数で分類する。この基準は分割・結合の候補を集計するための暫定値で、正解の読み順や行分類の判定基準ではない。
- 縮小・切抜きの15行対23行を位置で対応させると、一対一は4グループ（本文一致3、不一致1）、原典側だけは2、加工後だけは1。複数行が重なるグループは1対2が1、2対3が1、2対4が2、2対5が1だった。一対一かつ本文一致の3行では、行中心の距離は中央値1.11px・最大1.49px、矩形の角の距離は中央値1.98px・最大4.41pxだった。
- 時計回り90度回転した入力でOCRすると、原典15行に対して加工後は27行だった。一対一に対応した5行の本文はすべて不一致。原典側だけ、加工後だけの検出が各1グループあり、複数行が重なるグループは1対2が3、2対4が2、2対7が1だった。座標の復元誤差とOCRの認識結果は個別に扱う。
- 文字誤り率（CER）の追試では、16ページ目の主本文7列を目視で一巡採字し、括弧内の割注を読順に含めた。ルビ、見出し、柱、ノンブルは正解から除外した。正解の草稿はGit管理外の `.data/ai-context/INT-T07-page16-body.txt` に保存。NFC、空白除去、全角括弧と半角括弧の統一だけを行い、旧字体や異体字は変換しない。OCRの `ORDER` 順に、原典画像上の評価領域 `(605, 580)–(1220, 2495)` に中心が入る行を連結し、Unicodeコードポイント単位で置換・削除・挿入を数える。比較用に原典画像換算で幅45px以上の行だけを残した値も測る。幅の条件はルビ等の影響を見るための試行値であり、製品の行分類規則ではない。

  ```powershell
  .data/ocr-env/Scripts/python.exe lib/test_ocr_coordinates.py 'sources\佐野 - 1930 - 神理教々祖御日誌 2.pdf' --page 16 --crop 240 340 1170 1680 --reference .data/ai-context/INT-T07-page16-body.txt --body-box 605 580 1220 2495
  ```

  | OCR入力 | 評価に使用した行 | 置換 / 削除 / 挿入 | CER（正解356文字） | 行中心が右から左の順序に反する組 |
  | --- | --- | --- | --- | --- |
  | 原典画像 | 領域内の全12行 | 18 / 11 / 96 | 35.11%（125/356） | 0/66 |
  | 原典画像 | 幅45px以上の8行 | 12 / 19 / 9 | 11.24%（40/356） | 0/28 |
  | 縮小・切抜き | 領域内の全21行 | 6 / 8 / 3 | 4.78%（17/356） | 15/210 |
  | 縮小・切抜き | 幅45px以上の12行 | 6 / 50 / 0 | 15.73%（56/356） | 6/66 |

- 縮小と切抜きを組み合わせた入力では、原典画像より挿入が少なかった一方、行中心の右から左への並びには逆転があった。同じ幅フィルターを適用すると加工後画像の削除が増えた。この集計は矩形中心の並びを測るため、割注内などの論理的な読み順を個別に採点していない。手入力の採字は独立校合前であり、複数ページへの一般化や前処理・行分類の採用判定には使わない。なお2026-12-27にAIが列ごとの拡大画像で再読照合し、脱字・読み順の指摘はなかった（稲/稻・穂/穗の字形のみ人間確認に残る。人間による校合の代替ではなく、CERの値は変更していない）。

### INT-T07 ALTO 4.4の候補検証

- PDF16ページ目の未加工画像から出力したNDLOCR-LiteのXMLを使用。ALTOの `TextLine` に原点が左上のピクセル矩形、縦書きと確認したページの `BASEDIRECTION="ttb"`、エンジンの行種別を格納した。文字や語の座標を生成せず、認識文字列の全体を行ごとに1つの `String` に保持。エンジンの `ORDER` 順を `ReadingOrder` の行ID参照にした。人が校訂した論理順ではなく、エンジン出力の保存。
- UTF-8で書き出して読み戻し、本文・行の矩形・行種別・順序参照を15行すべて照合。合成データで異体字セレクタ・くの字点、ルビと割注の行ラベルを保持できることも確認した。参照先の欠落、無効な方向属性、入力の `ORDER` 重複を拒否。ルビの親文字との対応や割注内の段組みは未表現。エンジン固有の `CONF` はALTOの単語信頼度に転用していない。
- 公式ALTO XSDとLibrary of CongressのMETS用XLink XSDをハッシュで固定し、ネットワーク参照を無効にしてlxml 6.1.3で検証した。ALTO XSD内のXLink参照URLは取得時に404だったため、公開されているMETS側のXLink XSDをローカルで解決した。別実装の.NET `XmlReader` でも出力の15行をXSD検証した。 [ALTO 4.4 XSD](https://www.loc.gov/standards/alto/v4/alto-4-4.xsd) · [XLink XSD](https://www.loc.gov/standards/mets/xlink.xsd)

  ```powershell
  .data/ocr-env/Scripts/python.exe lib/test_ocr_alto.py <NDLOCRのXML> --page 16 --vertical --alto-xsd <alto-4-4.xsd> --xlink-xsd <xlink.xsd> --output <新規ALTO.xml>
  ```

### 製品APIへの昇格と追試

- T05の原典保存を `apps/server/src/storage/originals.ts` に昇格。隔離PostgreSQLとVite/Nitroを使い、原典保存の成功、通常・並行送信時の重複拒否（`409 duplicate`）、DB挿入拒否時の孤立ファイルなし、ステージング破損時の `422 hash_mismatch` とDBロールバックを確認した。各ケースの終了後に一時ファイルの残存はなかった。
- T06の認証と初期オーナー作成を `apps/server/src/auth/` に昇格。前回の製品API HTTP試験では、オーナーログイン、未認証の拒否（401）、memberによる登録・アップロードの拒否（403）を確認した。
- 機能3の製品APIでは、合成史料でロール別の一覧・版本文・原典配信、停止済み利用者の拒否、別史料のファイルIDの拒否、原典破損時の非配信を確認した。Edgeで幅390pxのメニューと横スクロールなし、ログイン・ログアウト、版固定URLの再読み込みと戻る操作、デスクトップでの縦横切替とサイドバー折りたたみを確認した。[UI/UX方針](https://outline-wiki.pitamai.com/doc/uiux-7RPgm5pcfc) の最小画面での確認範囲。原典画像の展開、現代語訳の並列表示、実機・支援技術・拡大時の評価は未実施。
- 機能4のOCR製品APIとWorker接続を実装し、2026-12-27にローカル環境（Windows 11、PostgreSQL 17.12 `siso`、NDLOCR-Lite 2.0.0 CUDA）で検証した。`POST /api/sources/:id/runs` と同一トランザクションで `siso.register_ocr_job`（SECURITY DEFINER）からJobを登録し、Workerの業務SQLは `siso_app` ロールで実行した。`siso_app` に `graphile_worker.jobs` への直接INSERT権限がなく `register_ocr_job` のEXECUTEのみ持つこともDB権限で照合した。許可済みPDFの16ページ目のRunは `succeeded`（1回目の再試験で42.8秒）、`ocr_raw`（生出力XML）と `ocr_alto`（ALTO 4.4 XML・SHA-256照合一致・15行）の2件を `adopted=false` で確定した。未認証401・PDF範囲外400・片方のみの範囲指定400・版に属さない原典400・`succeeded` Runの取消409を確認した。実行中（20〜23ページ）のRunを `POST /api/runs/:id/cancel` で取消すると即座に `cancelled` となり、15秒後も `cancelled` のまま・取消Runの成果0件・attemptsに `outcome=unknown, result=cancelled`・ジョブキュー残存0・一時ディレクトリ残存0を確認した。子プロセス制御の自動テスト（`apps/server/src/ocr/subprocess.test.ts`、正常出力・出力上限・取消/タイムアウトでの親子ツリー消滅3件）はWindowsで連続2回通過した。外部AI送信・課金は使用していない。
  - 追試（2026-12-27）で以下も確認した: キュー待機中に作成者を member へ降格した Run は開始時の再評価で `failed`（`permission_denied`）、実行中に降格した Run は成果確定前の再評価で `failed`（`permission_revoked`）となり、いずれも成果未登録・オーナーロール復旧済み。画像単体の入力 Run は `succeeded` で成果2件を確定。Task の `abortSignal` 中断（Worker停止相当）を実行中に発火させると Task はエラーを返して Run を `running` のまま維持し（成果0件、attempts に `unknown/worker_shutdown`）、再試行で `succeeded` かつ成果は1組のみ（重複なし）に確定した。
  - この製品検証で未実施のもの: OSのシグナル（Linuxの実SIGTERM）を製品Workerプロセスへ直接送る中断検証（上記はTaskの`abortSignal`を直接発火させる検証）、Graphileのジョブ再試行回数上限を跨ぐ再試行、人間による採字最終校合・ページ全体のCER・ルビ親文字対応・ALTO外部閲覧ツールでの再現。採用API（機能5）とUIからのOCR実行・成果確認画面は未実装。
- 機能5（OCR成果物の確認・校訂・正式採用）を詳細設計 §3.7 の承認内容どおり実装し、2026-12-27にローカル環境（Windows 11、PostgreSQL 17.12、Edge実ブラウザ）で検証した。API検証（`test/editorial-e2e.mjs`）で、校訂の保存（CRLF・末尾空白・互換漢字 U+FA19 が無変換で保持され `utf8-text` のSHA-256と一致・`run_id=NULL`）、`siso_app` による `artifacts.body`・`source_revisions.body` のUPDATEが権限エラーで拒否されること、同時編集の4並行で1件のみ201・3件409（`REVISION_CONFLICT`、直線系列の維持）、未認証401・memberの編集/採用403・閲覧不可史料の404、正式採用で新版作成・旧版保持・元ALTO不変、二重採用の拒否（逐次409 `ALREADY_ADOPTED`・並行2件で1件のみ200かつ `current_version` が2回進まないこと）、採用失敗時のロールバック整合性（版・履歴・フラグの残留なし）、原典PNGプレビュー（PDF画像・範囲外400・未認証401・一時ディレクトリ残存なし）を確認した。UI検証（`test/editorial-ui-e2e.mjs`、Playwright・Edge）では `/sources` からの入口導線、原典画像の表示、2件比較、編集→「保存済み」表示、確認パネル経由の採用→「採用済み」表示、原文閲覧画面での新版本文の表示、スマートフォン幅390pxでのURL直アクセスと横スクロールなし、未認証リダイレクトを8項目確認した。機能4のOCR Workerの回帰（`siso_app` の権限制限後も成果INSERTと中断再試行が成功）も確認した。**未検証**: OSプロセスの強制終了（kill -9 等）と再起動を伴う異常終了復旧、スクリーンリーダー実機・200%拡大・WCAG 2.2 AAの正式検査、Edge以外のブラウザ、文字単位の差分ハイライト表示、高負荷下のデッドロック試験。
- Vue/Viteに UnoCSS 66.15.0（`preset-mini`）、Reka UI 2.13.0（スマートフォンのメニュードロワー）、Material Symbols Outlined（`@material-symbols/svg-400` 0.51.0、ナビゲーションの2点を個別import）を導入した。Edgeの本番ビルドでユーティリティCSSの適用、ドロワー内のTab循環、Escapeで閉じた後のフォーカス復帰、遷移と画面幅変更での閉じる動作を確認した。

## AUTH の個別判定

| AUTH | 状態 | 根拠・次の確認 |
| --- | --- | --- |
| 01 | 確認 | Nitro＋PostgreSQL＋Drizzle＋Better Auth の本番 Docker 起動とログイン。 |
| 02 | 条件付き | 利用者はユーザー名とパスワードのみ。Better Auth の `email` 必須に対して UUID と予約ドメイン `.invalid` を内部で使った検証。標準のパスワード保存・照合を使用。内部識別子方式の正式採用は未決定。 |
| 03・04 | 確認 | 個別一回招待と未招待拒否。HTTP の公開経路を列挙し、標準 signup は公開しない。 |
| 05 | 確認 | DBセッション、ログアウト時の個別失効、利用停止に伴う全削除。独立した二つの Cookie が次の認可要求で拒否された。 |
| 06・07 | 一部 | 暫定三ロールの付与、Access Control、合成史料の直接取得・招待発行の許可/拒否。ロール変更は既存セッションの次の要求に反映。実史料の所有権・公開範囲全種は未確認。 |
| 08 | 確認 | 利用停止後の次の認可要求と新規ログイン拒否。 |
| 09 | 一部 | ログイン応答に内部識別子を返さず、保護応答は識別子なし・`no-store`。投稿の匿名DTOと実配信キャッシュは未確認。 |
| 10〜12 | 未実施 | 投稿者特定拒否、本人・他人操作の区別、専用権限と監査。 |
| 13〜15 | 14のみ一部 | サービス資格情報の DB ロール版を1件確認（最小権限付与・旧パスワード拒否・`ALTER ROLE` での更新）。Worker 非公開と担当外 Job 拒否は未実施で、Worker の物理配置・通信経路は原典で未決定。 |
| 16 | 一部 | PostgreSQL の実行・移行用ロール分離、アプリからの Graphile 直接実行拒否。Worker 専用ロール・実行経路は未確認。 |
| 17 | 一部 | 変更系の異なる Origin 拒否、HTTPS Cookie 属性。認可・独自APIの全経路への適用は未確認。 |
| 18〜19 | 未完 | CSP・原典ビューア回帰、ログイン・招待・投稿・重処理の制限と信頼できるIP設定。 |
| 20 | 確認 | 招待の並行消費一件のみ、作成失敗で未消費に戻る。 |
| 21 | 未実施 | メールを使わない本人確認・復旧方式の候補。 |
| 22 | 一部 | 環境変数で初期化、並行起動時の重複防止、再起動での上書き防止。途中障害・既存環境から owner が消えた場合の一式が残る。 |
| 23〜24 | 未完 | ログ・クライアント・イメージの秘密検査一式と、バックアップから復元した場合の資格情報失効。 |

## 横断条件と設計判断

- T12 は AUTH-G と Worker 実行時の認可で検証を残す。登録時権限の取消、主体偽装、派生物の漏洩に合格判定を付けていない。
- T13 は共有 Zod スキーマとサーバー限定処理の分離を確認。旧 Job の移行/停止、不正入力、依存境界、バンドル検査のすべてが揃うまで保留。
- T15 は Docker のヘルス、接続プール異常・復旧、ログの限定エラーを部分確認。監視停止と業務継続、予算・外部送信の制御障害は未実施。
- PoC は合成史料、ローカルDB、明示した機能フラグを使用する。Nuxt の廃止は FW-F の移行完了ゲートで扱う。Graphile Worker に実行・再試行を委譲する。成果の確定は PostgreSQL の条件付き更新で検証した。
- **条件付き採用技術の成立性**。内部 UUID と `.invalid` は Better Auth 1.7.30 の必須項目を満たす検証候補。招待経由でも入力されたメールを拒否し、内部IDがDBに保存され、ユーザー名でログインできることを確認した。実メール不要の方針を維持し、正式採用は保留する。[Better Auth Username](https://better-auth.com/docs/plugins/username)
- **実装上の選択**。検証済みのローカル環境と Docker がともに Node.js 24 系だったため、README とルートの `engines.node` を 24 系に揃えた。

Phase 1 の完了ゲートは保留。残条件は原典のIDと照合して判定する。

## 履歴 — 永続 Run とロック付きバックアップの追試

- T06 の8件が成功。開始時に永続 Run から主体を読み、開始後に権限を剥奪した場合は確定を拒否した。確定トランザクションで Run と主体行をロックし、認可判定から確定までの権限書き換えを直列化した。これは合成史料と暫定ロールでの検証。
- 別 PostgreSQL インスタンスへの Storage 5件が成功。稼働中に試験用 Job のロックを含むダンプを取得し、元 Worker 停止後に復元先だけで解錠した。復元先の初回 Task 実行が成果を確定した（Run の attempt は 1）。この検証は一般のオンラインバックアップの整合性を保証しない。
- 上記8件と5件は今回の個別実行。過去の22件と28件はその時点のテスト一覧による集計として保存する。
- Linux コンテナ（node:24-bookworm-slim・Graphile Worker 0.18.1・PostgreSQL 17.12）で `sigterm-worker.ts` を再現した（2026-12-27、進捗は `INT-T04.progress.json`）。実 SIGTERM の受信と graceful shutdown、実行中 Task の完了待ち、Job 残存なし（`_private_jobs` 0件をDB照合）を確認。終了コードは143で、Graphile が停止完了後に自己へ SIGTERM を再送する既定動作。スクリプト後段の assert はこの自己終了前に到達できず、参照する `jobs` 表も 0.18.1 では `_private_jobs` が正しいため、検証は外部ログとDB照合で行った。

T01 の画面ルートは Vue Router 5 内蔵の Vite プラグインで `apps/web/src/pages` から生成する。`/` と `/poc/health` を維持し、認証・ヘルスなどの API は Nitro が処理する。既存の AbortController による取消を維持。ブラウザ履歴と遅延時の操作確認は未実施。

## 履歴 — 原典配信と実行時認可の前回追試

以下は当時の観測と残作業メモ。現在の判定は上表に集約する。

- `SISO_POC_STORAGE_ROOT` を設定した場合に、認可済み利用者だけが合成原典の確定ファイルを取得できる。照合に失敗した原典は配信せず、応答にはキャッシュ禁止を指定する。今回確認したのは Request/Response と実DBを使った PoC の権限モデル。実史料の公開範囲全種は引き続き未検証。
- 実 Graphile Worker で、登録時に許可された Job が実行前の利用停止後に拒否されることを確認した。主体と Run の対応はテスト内の信頼済みデータを使用。永続 Run、サービス資格情報、担当外操作、確定直前の再認可は残る。
- Node.js 24 は README、Docker のビルド・実行イメージ、ルート `engines.node`、実機 24.19.0 で整合。追跡ファイルに CI ワークフローや別の Node バージョン指定は存在しないため、CI の実行検証は対象なし。
- 28件は T02の5件＋T03の6件＋T04の5件＋T05の5件＋T06の7件。22件は、そのうち T03 の6件を再実行対象から外した集計。今回の認可追試は T06 の既存テストを拡張した7件で、両集計に加算しない。
- T04 の Linux 実 SIGTERM を確認した。Graphile Worker 0.18.1 は `completeJobBatchDelay: 0` で実行中の Task の完了を待ち、対象 Job が残らなかった。未着手の Run と待機 Job をバックアップから復元し、復元先 Worker で確定できた。ロック中の Run の復元、自動ロック期限切れ、実行中の業務取消は残る。
- T05 は PostgreSQL 17.12 の別コンテナ・別ボリュームに復元し、ファイルと版・SHA-256・読み取り権限も照合した（Storage 5件成功）。ロールは復元先で事前構築し、ロール定義の復元や検索拡張込みの復元、オンライン整合は未検証。
- T01 は Vue Router で検証画面を追加。画面離脱・ボタンで AbortController を使う。本番ビルドと curl で深い URL の200、未定義API・欠落バンドルの404を確認した。ブラウザ履歴、遅延通信でのボタン取消、サーバー側処理の取消は未検証。
- T01 の追試（2026-12-27）。`browser.test.mjs` を本番ビルド（`.output`）と実ブラウザ（Playwright の `chromium`・Edge チャンネル）で実行し、戻る・進むのブラウザ履歴と、遅延する `/api/health` 通信の「取り消す」ボタンによる中断（`requestfailed` の abort）を1件確認した。サーバー側処理の取消は残る。
- T02・T05・T06 の追試（2026-12-27）。`kysely.test.ts` 2件（Better Auth の移行と username 認証、反復移行の冪等、複合FK・rollback・OCC）に合格し、ORM 比較は Drizzle 優先で完結した。`extension-restore.test.ts` 1件で、検証用ロール定義（パスワード除く）と PGroonga・pgvector の拡張・インデックス・ACL を別インスタンスへ復元し、PGroonga 検索と pgvector 距離の動作を復元先で照合した。`service-credential.test.ts` 1件で、DB ロール資格情報の最小権限付与・旧パスワード拒否・`ALTER ROLE` での更新を確認した（AUTH-14 の DB ロール版）。いずれもローカルDB・合成データでの検証。
- T08 をAI Contextに登録し、AI-D・AI-G・AI-H・AI-I の原典を同期した後、モック Provider のパイプラインを `pipeline.test.ts` 4件で検証した（2026-12-27）。障害時の承認済み代替への切替、未承認候補の不呼び出し、送信直前の送信条件再評価（拒否時は予約返却・保留）、予算の原子予約（並行 Run で一件のみ、予約不能時は外部送信なし）、試行別来歴（`ai_poc_attempt`）を確認。実API不使用。既存の `kysely.test.ts` にあった型検査エラー1件も修正した。
- T09 を `versioned.test.ts` 4件で検証した（2026-12-27）。`0008_t09_artifact` で Run の入力版固定と `ai_poc_artifact` の版別通番を追加し、再生成でも旧成果を上書きしないこと、外部結果不明時に照合を優先して代替候補にも再送しないこと（照合成功で再送なしの確定、lost は失敗扱いで代替へ）、DB確定失敗後の再開時に再送信も再精算もしないことを確認した。実API不使用。
- T02 は Kysely 0.29.10 を比較用開発依存として明示し、Drizzle と同じ実DB・ロールで複合FK、ロールバック、競合時の一件確定を確認した（比較1件成功）。移行生成・認証連携・運用負担と全条件の比較は残る。正式採用は保留。

## 履歴 — 過去の再現結果

- Context の対象5件を同期した。Node.js 24.19.0 で T02・T04・T05・T06 の22件、既存ユニット13件、Web・Server の型検査と本番ビルドが成功。T03 の既存判定は維持した。
- 次は T01 のルート履歴・取消確認、T04 の実 SIGTERM と未完了 Run の復元、T05 の別インスタンス復元、T06 の原典配信・Worker 認可を個別条件に照合して進める。

- 空の PostgreSQL 17.12 で migration を適用し、INT-T02〜T06 の統合テスト28件が成功した。内訳は T02 が5件、T03 が6件、T04 が5件、T05 が5件、T06 が7件。
- Linux コンテナの固定 lockfile インストールから Docker イメージを構築。空DBへ接続して環境変数から初期 owner を作り、`curl.exe` で HTML とDBヘルスの200、未認証の401、ログイン後の200、未定義 API と欠落アセットの404を確認した。SIGTERM の終了コードは0、実行 UID は1000。
- 公開成果物から認証秘密・初期 owner パスワードの環境変数名、検証用DBの接続情報、Auth / Graphile のサーバー用識別子を検索し、検査した文字列の混入がなかった。これは T13 の成果物検査の一部。
- Web・Server の型チェックと既存ユニットテスト13件が成功した。
