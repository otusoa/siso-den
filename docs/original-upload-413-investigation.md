# 原典PDFアップロードの413/500問題 原因調査記録（2026-12-29）

対象: `feat/ocr-ui`（調査時点のHEAD `68c2d66`）の `POST /api/sources/:id/originals`。調査のみを行った段階の記録であり、サーバーのサイズ制限ロジックは変更していない。設計正本はOutline Wikiの[垂直スライス詳細設計](https://outline-wiki.pitamai.com/doc/1-4ru8R4e221) §3.2・§3.6、ロードマップは[第1期実装ロードマップ](https://outline-wiki.pitamai.com/doc/1ai20261227-yS95lsx0ft)。

## 結論の要約

`Content-Length` を持たない上限超過multipartストリームで断続的に返る500は、**アプリのサイズ判定の誤りではなく、Vite/Nitro開発環境にだけ存在するHTTPプロキシ中継（Vite → Nitro開発ワーカー）における、未読ボディを残した早期413応答とボディ送信の競合**が原因である。

本番の `node-server` プリセットと同じ1段構成では再現せず、Linuxコンテナ内の本番 `node-server` では40/40回すべて正しいJSONの413（`size_limit`）を返した。サイズ上限の迂回や、超過ファイルの保存・DB登録は確認できなかった。

## 再現条件と実測

`apps/server/src/storage/source-registration.test.mjs` の既存テストは、Vite開発サーバー（`SISO_ORIGINAL_MAX_BYTES=1048576`）に対して、チャンク送りのmultipartストリームを送り、応答受信時に `body.destroy()` と `req.end()` を呼んで413を期待していた。再実行では約5〜8割の確率で500となり、既存テストの1回の再実行でも `500 !== 413` で失敗した（この回のViteログは `read ECONNRESET`）。

独立に起動した検証用サーバーで行った切り分け（それぞれ専用の空DBと合成ストリームを使用。ユーザーの開発サーバーとは別プロセス）:

| 環境 | 送信方法 | 結果 |
| --- | --- | --- |
| 素の `node:http` ＋製品と同じストリーム制限処理（1段） | テスト同型 | 応答を受け取ったものは全て413 |
| `srvx/node` の `serve`（本番と同じスタック）＋同処理（1段） | テスト同型 | 全て413 |
| 切り分け用の2段構成（フロントの `proxyFetch` → バックエンド `srvx`） | テスト同型／最後まで送信 | フロントの `proxyFetch` が `read ECONNRESET` でrejectし500 |
| Linux Dockerコンテナ内の本番 `node-server`（現行ソースをビルドして配置） | テスト同型（`body.destroy`＋`req.end`）20回 | **20/20回 413**（JSON `size_limit`） |
| 同上 | ボディを破棄せず最後まで送信20回 | **20/20回 413**（JSON `size_limit`） |
| Vite開発サーバー（Windows・ポート別途） | テスト同型20回 | **6回413・14回500** |
| 同上 | ボディを破棄せず最後まで送信20回 | **4回413・16回500** |
| Linuxコンテナ内の素のHTTP中継2段（比較用） | 直接5回／中継10回 | 直接 **5/5回413**、2段中継 **10/10回500**（中継側は `EPIPE write EPIPE`） |

500応答の本文はNitroのAPIエラーJSONではなく、Viteの `errorMiddleware` が生成するHTMLであった。クライアント側の `req` には `error` が発生せず、クライアントソケットは正常に応答を受け取っている。ボディを破棄せず最後まで送る場合にも500が出るため、テストクライアントの `body.destroy()` 単独が原因ではない。

## 原因と発生箇所

1. サイズ超過の検知箇所は `apps/server/src/api/sources/[id]/originals.post.ts`（`maxBodyBytes` を超えたら `controller.close()` で解析用ストリームを閉じ、`reader.releaseLock()` して413を返す箇所）。このとき下位のHTTPリクエストボディは読み切られておらず、サーバー側 `nodeReq.complete` は `false` である。
2. サーバーのHTTP層は413のヘッダと本文を書き終えるが、リクエストボディ未完了のまま接続を閉じる。実測では応答 `finish` 時点で `status=413`、`req.complete=false`、`res.writableFinished=true`、`headersSent=true`、`req.socket=null` だった。
3. 開発環境では、`nitro/dist/_build/vite.dev.mjs` の `nitroDevMiddleware` から `ctx.devApp.fetch` → `DevServer` の catchAll → `RunnerManager.fetch` → `env-runner` の `BaseEnvRunner.fetch` と進み、`httpxy` の `proxyFetch` が内部のNitro開発ワーカー用HTTPサーバーへ別の `http.ClientRequest` でボディを中継する。この中継 `ClientRequest` がまだボディを書き込んでいる最中に、上記2の接続クローズと競合する。
4. preloadトレースで、`write ECANCELED` はViteプロセス内の外部向き `ClientRequest`（`POST /api/sources/1/originals` の中継先）の書き込み未完了ソケット（`wfin=false`）で発生していることを確認した。ソケットハンドルが閉じられてlibuvの未完了書き込み（`WriteWrap`）が `ECANCELED` で完了するもので、他方でRSTを先に読めば `read ECONNRESET`（`TCP.onStreamRead`）になる。同じ切断の別表現であり、元リクエストの `AbortSignal` による中断でも、テストクライアント側のソケットエラーでもない。Linuxでは同型の競合が `EPIPE write EPIPE` として現れた。
5. `proxyFetch` 内部の `http.request` は `'error'` が `'response'` 受け取り確定より先に発火するとrejectする。`BaseEnvRunner.fetch` は元リクエストの `req.signal.aborted`（クライアント切断）の場合だけこのエラーを処理するため、元クライアントが生きている今回は再throwされる。
6. そのrejectが `nitroDevMiddleware` の `catch`（`vite.dev.mjs` の `next(error)`）へ伝わり、Viteの `errorMiddleware` が500 HTMLを返す。

Wikiで報告のあった「413レスポンスに `Connection: close` を付ける対策」が効かない理由は、この失敗がそのレスポンスヘッダをVite中間層へ届ける手前の、中継用 `ClientRequest` のボディ送信途中で発生するためである。

## 開発環境と本番環境の差

本番の `node-server`（`nitro/dist/presets/node/runtime/node-server.mjs`）は `srvx/node` の `serve({ fetch: nitroApp.fetch })` で直接待ち受けるため、`BaseEnvRunner → proxyFetch` の中継段が存在しない。差はOSの違いではなくHTTP中継段の有無であり、同じLinuxコンテナ内でも2段中継にすれば500が発生した。逆に言えば、本番であっても前段にリバースプロキシ等のボディ中継層を置いて早期打ち切りを行う構成では同種の競合が起こり得る（本番リバースプロキシ経由は未検証）。

## セキュリティ・データ保全への影響

- **サイズ上限の迂回は不可。** `Content-Length` 事前判定（`originals.post.ts` の41-42行）を超えたものやヘッダがないものも、ストリーム受信累計 `received`（53行）と解析後の `file.size`（72行）で二重に判定される。`ReadableStream` の `pull` は直列のためカウント漏れはない。
- 上限超過時は `stageOriginal`（93行）とDB挿入より前にreturnするため、超過ファイルがストレージの公開領域・DBに残ることはない。版の非上書き・SHA-256一意制約への影響もない。
- P0（データ消失・破損、重大な権限問題）ではなく、実害は主にVite開発環境のテスト不安定（開発効率・検証信頼性）に集中する。優先度の最終区分は人間判断とする。
- エンドポイントはボディ処理前にセッション・`owner` ロール・Origin検証を行うため、未認証の外部からこの打ち切り経路を直接叩けない。
- 別の既存リスクとして、multipartを `formData()` でメモリ解析するため、既定値では1リクエスト当たり最大約512 MiB＋64 KiBのメモリ負荷になり得る。これは今回の500問題とは独立の課題である。

## 対応方針（案A）とテスト仕様の妥当性

- 修正の選択肢は次の3系統に整理した。案A（サイズ制限の413契約テストをVite開発プロキシ経由から分離し、本番と同じ直接起動経路で検証する）、案B（`env-runner` / `httpxy` の `proxyFetch` 側で上流レスポンス優先や中継中のソケットエラー処理を直す）、案C（ハンドラ側で一定時間・バイト数に制限して残りボディを読み捨ててから413を返す。無制限drainは不可）。依存パッケージ変更を伴う案B、仕様・DoS影響の検証を要する案Cは今回の最小修正対象外とし、利用者の判断で案Aを採用した。
- テストの期待値 `413` と `Content-Length` なしの送信ケースは維持する。`[413, 500]` を許容したり `Content-Length` 付き送信だけに置き換えたりすると、`size_limit` 契約とヘッダ事前判定を迂回する経路の回帰検出能力が失われるため、それらの変更は行わない。
- 既存のUI〜登録〜保存〜プレビューの通しテストはVite開発サーバー上のまま維持し、chunkedの上限超過テストだけを直接起動する本番ビルドのサーバーに対するテストへ分離する。

## 案Aの実施結果（2026-12-29）

変更範囲は以下の3点に限定し、開発環境のプロキシ内部や `originals.post.ts` のサーバー処理は変更していない。

- `apps/server/src/storage/source-registration.test.mjs`: 移動対象だったchunkedの上限超過送信ブロックのみ削除し、残りの検証（`Content-Length` 付きの413含む、権限・MIME/PDF検証・途中切断・ストレージ/DB失敗時の補償・並行重複・ブラウザ操作）は維持。
- `apps/server/src/storage/source-size-limit.test.mjs`（新規）: ビルド済みの本番 `node-server`（`apps/web/.output/server/index.mjs`）を子プロセスとして直接起動し、Vite開発プロキシを経由せずにサイズ上限を検証する。`Content-Length` 付き超過の413と `size_limit` コード、および `Content-Length` なしのchunked超過10回連続（`agent: false`）で全て413かつ `error.code === 'size_limit'` であることを確認する。実行前に `pnpm --filter @siso-den/web build` が必要で、`SISO_SIZE_LIMIT_TEST_DB_URL` に `siso_size_limit_test` で始まる空の専用DBを指定する。手順は `docs/operations.md` に記載済み。

実行結果（すべて隔離DB・合成データ・ローカル環境）:

- `pnpm --filter @siso-den/web build` : Passed（終了コード0）。
- 新規テストを専用の空DB3つで3回連続実行: **3/3回 Passed（終了コード0）**（計30回のchunked超過がすべて413 `size_limit`、Content-Length付き超過も各回413）。各回ともテスト本体は約5.3〜6.0秒。
- 変更後の既存テスト `source-registration.test.mjs` を隔離DBで実行: **Passed（終了コード0、約37秒）**。Vite開発サーバー上でUI・保存・プレビュー・手動OCRのpending登録まで完走し、以前不安定だった箇所による中断はなくなった。
- `pnpm --filter @siso-den/server typecheck`: **Passed（終了コード0）**。
## Caddy経由の413検証結果（2026-12-29）

構成: Linux Dockerコンテナ内の本番 `node-server`（上記と同じ現行ビルド、`SISO_ORIGINAL_MAX_BYTES=1048576`）と、同じ隔離Dockerネットワーク上の Caddy **v2.11.9**（`caddy:2-alpine`）。Caddyfileは標準の `reverse_proxy` のみ（**Caddy側の `max_size` 等のボディ上限は未設定**）とし、ホストのWindows上のクライアントからCaddyの公開ポートへ送信した。リクエストにはownerのセッションCookieと正しいOriginを付けた。

| 送信条件 | 回数 | 結果 | 所要時間・ログ |
| --- | --- | --- | --- |
| `Content-Length` なしchunked超過（`agent:false`、テスト同型の `body.destroy()`＋`req.end()`） | 20回 | **413 `size_limit`: 10回、502: 10回** | 502は約6秒後に返却 |
| `Content-Length` なしchunked超過（`agent:false`、ボディを最後まで送信） | 20回 | **413 `size_limit`: 12回、502: 8回** | 同上 |
| `Content-Length` なしchunked超過（`Connection: keep-alive` を明示し、応答受信時に打ち切り） | 10回 | **413 `size_limit`: 5回、502: 5回** | 413は約20〜44ms、502は約6120msで交互に発生 |
| `Content-Length` 付き超過（`fetch` のFormData） | 5回 | **5/5回とも 413 `size_limit`** | 迅速に返却 |

- Caddyのエラーログには各502につき `read tcp <caddy>-><backend>:3000: read: connection reset by peer` と `reverse proxy.statusError (reverseproxy.go:1776)` が記録された。バックエンドの `node-server` のログにはエラー出力はなかった。
- 全40＋10回を通じてDBの `siso.original_files` 行数は **0件のまま**であり、サイズ上限の迂回・超過ファイルの登録は起きなかった。ただし各502についてクライアントは約6秒待たされた。
- **解釈と影響**: 本番と同じ直接起動の `node-server` では問題が出なくても、**Caddyの標準 `reverse_proxy` をそのまま前置した環境では、`Content-Length` なしの上限超過ストリームのうち約半数が413ではなく502になり得る**ことが確認できた。本番直結の再現性だけでなく、前段のボディ中継層が未読ボディを伴う早期応答をどう扱うかが問題となる範囲である。通常のフォーム送信やContent-Length付き送信は影響を受けない。P0（データ消失・上限突破）ではないが、Caddyを使う運用構成では413応答の信頼性という残課題として人間の判断対象に残る。
- **未検証の運用緩和候補（今回の実装範囲外・未実施）**: Caddy側の `request_body { max_size ... }` やnginx等での前段制限を設定し、超過ボディをバックエンドへ中継する前にプロキシ自身が413を返す構成。`Content-Length` を偽る/欠く場合のCaddy側の拒否応答とソケット挙動は別途検証が必要である。開発プロキシ内部の独自修正は行わない方針のため、今回は検証のみにとどめた。
