"""Convert one PDF to a local OCR cache, without publishing."""
import argparse
from contextlib import closing
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile

import pypdfium2 as pdfium


def recognize(doc, first, begin, end):
    cli = Path(sys.executable).with_name("ndlocr-lite.exe" if os.name == "nt" else "ndlocr-lite")
    for start in range(begin - first, end - first + 1, 12):
        with tempfile.TemporaryDirectory() as tmp:
            images = Path(tmp) / "input"
            output = Path(tmp) / "out"
            images.mkdir()
            output.mkdir()
            batch = range(start, min(start + 12, end - first + 1))
            for i in batch:
                page = doc[i]
                scale = min(300 / 72, 4000 / max(page.get_size()))
                bitmap = page.render(scale=scale)
                bitmap.to_pil().save(images / f"{i:06}.png")
                bitmap.close()
                page.close()
            print(f"OCR コマ {first+start}–{first+batch.stop-1} / {end}", flush=True)
            subprocess.run([str(cli), "--sourcedir", str(images), "--output", str(output)], check=True)
            for i in batch:
                text = (output / f"{i:06}.txt").read_text(encoding="utf-8-sig")
                yield {"page": first+i, "text": "".join(text.splitlines()).strip()}


def main():
    parser = argparse.ArgumentParser(description="PDFをNDLOCR-Liteで読み取る")
    parser.add_argument("pdf", type=Path)
    parser.add_argument("--first", default=1, type=int, help="PDF先頭のNDLコマ番号")
    parser.add_argument("--from", dest="begin", type=int, help="OCR開始コマ（含む）")
    parser.add_argument("--to", dest="end", type=int, help="OCR終了コマ（含む）")
    parser.add_argument("--pid")
    parser.add_argument("--title")
    parser.add_argument("--author")
    parser.add_argument("--dry-run", action="store_true", help="処理対象の範囲だけを確認する")
    parser.add_argument("--replace", action="store_true", help="既存のOCR結果を置換する")
    args = parser.parse_args()
    if (args.pid and not re.fullmatch("[1-9][0-9]*", args.pid)) or args.first < 1:
        parser.error("PIDと開始コマは正の整数で指定してください")
    if args.pid == "1025380":
        args.title = args.title or "神理教々祖御日誌"
        args.author = args.author or "佐野経彦 著"
    args.title = args.title or args.pdf.stem
    args.author = args.author or "著者不詳"
    if args.pdf.suffix.lower() != ".pdf" or not args.pdf.is_file():
        parser.error("PDFが見つかりません")
    dest = Path(os.getenv("DATA_DIR") or ".data") / "ocr" / (args.pdf.name + ".json")
    if dest.exists() and not args.replace and not args.dry_run:
        parser.error("登録済みです。置換する場合は --replace を付けてください")
    with closing(pdfium.PdfDocument(args.pdf)) as doc:
        last = args.first + len(doc) - 1
        begin = args.first if args.begin is None else args.begin
        end = last if args.end is None else args.end
        if not args.first <= begin <= end <= last:
            parser.error(f"コマ範囲は {args.first}〜{last} の中で開始≦終了にしてください")
        if args.dry_run:
            print(f"{args.pdf.name}: OCR {begin}〜{end}（対象 {end - begin + 1}ページ）")
            return
        pages = list(recognize(doc, args.first, begin, end))
    if not any(len(p["text"]) >= 30 for p in pages):
        parser.error("30文字以上の本文を取得できませんでした")
    data = dict(file=args.pdf.name, pid=args.pid, book_title=args.title, author=args.author, pages=pages)
    dest.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile("w", encoding="utf-8", dir=dest.parent, delete=False) as f:
        json.dump(data, f, ensure_ascii=False)
    os.replace(f.name, dest)
    print(f"{len(pages)}ページを保存しました: {dest}")


if __name__ == "__main__":
    main()
