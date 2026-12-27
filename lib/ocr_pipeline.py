"""製品Worker向けのOCR前後処理（PDF描画・モデル来歴・ALTO一括変換）。JSONを標準出力に返す。"""
import argparse
import hashlib
import io
import json
import sys
from contextlib import closing
from importlib.metadata import version
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

import pypdfium2 as pdfium
from ocr_alto import ALTO_HASH, XLINK_HASH, convert_bytes, is_vertical, parser, schema_from_files
from lxml import etree
from PIL import Image


def sha256_hex(path):
    digest = hashlib.sha256()
    with path.open("rb") as source:
        for chunk in iter(lambda: source.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def emit_json(obj):
    # Windowsのcp932標準出力で異体字・特殊文字がUnicodeEncodeErrorになるのを防ぐためUTF-8固定で書く
    sys.stdout.buffer.write((json.dumps(obj, ensure_ascii=False) + "\n").encode("utf-8"))
    sys.stdout.buffer.flush()


def pdf_count(args):
    with closing(pdfium.PdfDocument(str(args.pdf))) as doc:
        emit_json({"pageCount": len(doc)})


def render_pdf(args):
    out_dir = args.out_dir
    out_dir.mkdir(parents=True, exist_ok=True)
    items = []
    with closing(pdfium.PdfDocument(str(args.pdf))) as doc:
        if any(page < 1 or page > len(doc) for page in args.pages):
            raise ValueError("ページ番号がPDFの範囲外です")
        for number in args.pages:
            page = doc[number - 1]
            try:
                scale = min(300 / 72, 4000 / max(page.get_size()))
                pil_image = page.render(scale=scale).to_pil()
                filename = f"page_{number:04d}.png"
                pil_image.save(out_dir / filename)
                items.append({
                    "page": number,
                    "image": filename,
                    "stem": Path(filename).stem,
                    "width": pil_image.size[0],
                    "height": pil_image.size[1],
                    "renderScale": scale,
                    "rotation": page.get_rotation(),
                })
            finally:
                page.close()
    emit_json({"pages": items})


def render_image(args):
    # 評価入力と同じ格納ピクセル順でデコードし、ブラウザによるEXIF向き補正を防ぐ。
    with Image.open(args.image, formats=["PNG", "JPEG", "WEBP"]) as opened:
        image = opened.convert("RGB")
        image.info.clear()
        image.save(args.out, format="PNG")
        emit_json({"pages": [{"page": 1, "width": image.width, "height": image.height,
                             "rotation": 0, "renderScale": 1}]})


def models(args):
    # NDLOCR-Lite同梱の公開モデルSHA-256を優先して記録し、ローカル実ファイルの一致も確認する
    from model_download import MODELS, model_cache_dir
    cache = model_cache_dir()
    model_hashes = {}
    for option, (filename, expected_hash) in MODELS.items():
        path = cache / filename
        actual = sha256_hex(path) if path.is_file() else None
        model_hashes[option] = {
            "filename": filename,
            "sha256": expected_hash if actual is None else actual,
            "localFileVerified": actual == expected_hash,
        }
    emit_json({
        "engineVersion": version("ndlocr-lite"),
        "models": model_hashes,
        "altoXsdSha256": ALTO_HASH,
        "xlinkXsdSha256": XLINK_HASH,
    })


def to_alto(args):
    schema = schema_from_files(args.alto_xsd, args.xlink_xsd)
    args.out_dir.mkdir(parents=True, exist_ok=True)
    mapping = json.loads(args.mapping_file.read_text(encoding="utf-8"))
    results = []
    for entry in mapping:
        stem, page_number = entry["stem"], int(entry["page"])
        data = (args.dir / f"{stem}.xml").read_bytes()
        source = etree.parse(io.BytesIO(data), parser())
        if source.docinfo.doctype:
            raise ValueError("DOCTYPEを含むOCR出力は処理しません")
        vertical = is_vertical(source.getroot())
        encoded, summary = convert_bytes(data, page_number, vertical, schema)
        filename = f"{stem}.alto.xml"
        with (args.out_dir / filename).open("xb") as destination:
            destination.write(encoded)
        results.append({
            **summary,
            "file": filename,
            "sha256": hashlib.sha256(encoded).hexdigest(),
            "renderScale": entry.get("renderScale"),
        })
    emit_json({"pages": results})


def main():
    cli = argparse.ArgumentParser(description=__doc__)
    sub = cli.add_subparsers(dest="command", required=True)

    p_count = sub.add_parser("pdf-count")
    p_count.add_argument("--pdf", required=True, type=Path)
    p_count.set_defaults(handler=pdf_count)

    p_render = sub.add_parser("render-pdf")
    p_render.add_argument("--pdf", required=True, type=Path)
    p_render.add_argument("--pages", required=True, type=int, nargs="+")
    p_render.add_argument("--out-dir", required=True, type=Path)
    p_render.set_defaults(handler=render_pdf)

    p_image = sub.add_parser("render-image")
    p_image.add_argument("--image", required=True, type=Path)
    p_image.add_argument("--out", required=True, type=Path)
    p_image.set_defaults(handler=render_image)

    p_models = sub.add_parser("models")
    p_models.set_defaults(handler=models)

    p_alto = sub.add_parser("to-alto")
    p_alto.add_argument("--dir", required=True, type=Path, help="NDLOCRの出力ディレクトリ")
    p_alto.add_argument("--mapping-file", required=True, type=Path, help='[{"stem":"...","page":16,"renderScale":1.23}] を含むJSONファイル')
    p_alto.add_argument("--alto-xsd", required=True, type=Path)
    p_alto.add_argument("--xlink-xsd", required=True, type=Path)
    p_alto.add_argument("--out-dir", required=True, type=Path)
    p_alto.set_defaults(handler=to_alto)

    args = cli.parse_args()
    args.handler(args)


if __name__ == "__main__":
    main()
