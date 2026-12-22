# 思想往来

Node.js 26 と pnpm 12.29.0 を使用。pnpm install 後に pnpm dev で起動。
開発時に OPENAI_API_KEY がなければ、神理の手引 10コマ目の固定サンプル2件を .data/demo.sqlite に保存する。
本番データとは独立。デモを初期化する場合は停止してデモ用DBのみを退避する。

## 自動掲載

.env に OPENAI_API_KEY を設定して再起動する。OPENAI_MODEL で gpt-4.1-mini を変更可能。
pnpm daily で実データを手動生成できる。通常は同じJST日付の公開済み記事を維持する。
pnpm daily --force で当日分を再生成し、成功時に原文・訳・用語解説・出典を上書きする。既存コメントは新しい文章の下に残る。DEMO=1 でも手動生成は通常用DBを使用する。
対象PDFは lib/books.config.ts で管理する。pnpm test 後に開発サーバーを再起動。本番では再ビルドして反映する。PDFから作成したローカルJSONだけを読み込み、候補本文をOpenAIに送信する。
起動時と毎日0時（日本時間）に最大3回試行し、失敗時は前回分を維持する。
未取り込み・破損した史料は抽選から除外する。全件利用できない場合は外部通信せず終了する。初回失敗時は準備中表示。OCRの誤り、試訳、各史料の利用条件を公開前に確認する。

## 運用

pnpm build 後に pnpm start。本番環境変数はホスト側で設定する。
Railwayでは単一常駐プロセスでスリープを無効にし、永続ボリュームを /data にマウントして DATA_DIR=/data を設定。
DEMO=1 はデモ専用。実運用では解除し、OPENAI_API_KEY を指定する。
コメント投稿は500文字まで。接続元IPごとに10秒間隔。リバースプロキシ配下では同じIP扱いになる場合がある。

## テスト

pnpm test でSQLiteと生成処理を検証。pnpm test:dev で開発サーバーを起動してモジュールの読み込みと画面・APIを検証。pnpm build 後に pnpm test:prod で一時DBを使い画面と投稿APIを検証。

[デモ原典](https://dl.ndl.go.jp/pid/1092365/10)




## PDF取り込み

Windowsで初回セットアップする場合（導入済みなら不要）

```powershell
py -m pip install --target .data/uv uv
.data/uv/bin/uv.exe venv .data/ocr-env --python 3.12
.data/uv/bin/uv.exe pip install --python .data/ocr-env/Scripts/python.exe ndlocr-lite==2.0.0 pypdfium2==4.30.0
```

### NVIDIA GPUでOCRする（Windows・任意）

上のセットアップ後、プロジェクト直下のPowerShellで `nvidia-smi` を実行し、GPU名が表示されることを確認する。GPUを使う場合だけ、次のコマンドでCUDA用ライブラリを `.data/ocr-gpu` に追加する。CPU用の環境はそのまま残す。ダウンロードは約1.7GBで、展開用に数GBの空き容量が必要。

```powershell
.data/uv/bin/uv.exe pip install --python .data/ocr-env/Scripts/python.exe --target .data/ocr-gpu --no-deps onnxruntime-gpu==1.22.0 nvidia-cuda-runtime-cu12 nvidia-cuda-nvrtc-cu12 nvidia-cublas-cu12 nvidia-cufft-cu12 nvidia-cudnn-cu12==9.29.0.40
```

実際の史料を取り込む前に、一時PDFで動作確認できる。

```powershell
.data/ocr-env/Scripts/python.exe lib/test_ocr.py
```

`OCR cuda` はGPUでの処理開始、`CUDA 初期化成功` は各モデルの初期化を示す。途中で `GPU処理失敗` が出ずに `PDF OCR OK` まで進めばGPUでの検証は完了。GPUの初期化や推論に失敗すると、そのバッチから同じPDFの最後までCPUで処理する。CPUでも失敗した場合は処理を中止し、既存のJSONを維持する。

### PDFをファイル名で登録する

1. プロジェクトの `sources/` にPDFを置く。日本語、全角括弧、空白を含む名前も使用可能。
2. `lib/books.config.ts` にファイル名を拡張子まで正確に書く。下の例は2冊を登録した場合。手元にあるものだけを記載する。

```ts
export default [
  { file: '御日誌.pdf', title: '神理教々祖御日誌', author: '佐野経彦 著' },
  { file: '古文書 （上）.pdf', range: [15, 50] },
] as const
```

必須項目は `file` のみ。書名と著者を省略すると、初回取り込み時に拡張子を除くファイル名と「著者不詳」が入る。日次生成では設定した書名・著者が優先される。`range` はOCRと日次生成に使う開始・終了ページ（両端を含む）。省略すると取り込み済みの全ページが対象。設定変更後は開発サーバーを再起動し、本番では再ビルドする。

### ローカルOCR

```powershell
pnpm ocr --dry-run
pnpm ocr
```

登録した未取り込みのPDFをまとめて処理する。pnpm ocr --dry-run で各PDFの処理範囲だけを確認できる。--from と --to は指定した側だけ設定の range より優先する。特定の1冊だけを処理する場合は次のように指定する。

```powershell
pnpm ocr "古文書 （上）.pdf" --from 15 --to 50
```

通常はPDFの1ページ目を1と数える。原典の途中から始まるPDFでは `--first 9` のように先頭のコマ番号を指定できる。この場合は第9コマがPDFの1ページ目で、範囲も原典のコマ番号で指定する。

### 中断からの再開と再認識

既定の `--device auto` はGPU環境があればCUDAを試し、なければCPUを使う。CPUだけで処理するには `--device cpu` を付ける。

最大12ページずつ、完了した分を `.data/ocr/pages.sqlite` に保存する。中断時は同じコマンドを再実行する。PDFの内容とNDLOCR-Liteのバージョンが同じなら、範囲を変えても処理済みページを再利用する。CPUとGPUでキャッシュは共通。`DATA_DIR` を設定した場合は、SQLiteとJSONの両方をその配下の `ocr/` に保存する。

```powershell
# キャッシュを使ってJSONを作り直す
pnpm ocr "御日誌.pdf" --replace

# キャッシュを使わず、GPU優先で再認識する
pnpm ocr "御日誌.pdf" --replace --refresh

# CPUで再認識する
pnpm ocr "御日誌.pdf" --replace --refresh --device cpu
```

保存先は既定で `.data/ocr/御日誌.pdf.json`。同名ファイルの再取り込みには `pnpm ocr "御日誌.pdf" --replace` を使う。指定した範囲だけで既存のJSON全体を置き換えるので注意。日次生成の範囲だけを変える場合は設定の `range` を変更すればよい。

NDLの原典リンクを付ける場合に限り、設定の該当行に `pid: '1025380'` などを追加する。ファイル名のJSONがない場合は同じPIDの旧JSONを読み込める。PIDなしの場合は書名・著者・ページ番号を表示する。

OCRのみならOpenAIへの送信はない。通常モードの起動時、毎日0時、手動生成時には本文がOpenAIへ送信されるため、利用条件を事前に確認する。

検証用PDFのテストは .data/ocr-env/Scripts/python.exe lib/test_ocr.py を実行。
