"""製品の原典・ocr_raw・ALTO から評価入力（切り抜き画像と座標対応）を生成する。

利用者が送った画像やOCR文字列は受け取らず、検証済みの原典ファイルとALTO XMLだけから構成する。
元のALTO矩形（altoBox）と派生評価矩形（rect）を分けて返し、外側目印方式（markers）を既定とする。
"""
import argparse
from contextlib import closing
from hashlib import sha256
import json
import math
from pathlib import Path

import pypdfium2 as pdfium
from PIL import Image
from lxml import etree

from ocr_alto import convert_bytes, schema_from_files
from ocr_qa_real_sample import display_crop

NS = {"a": "http://www.loc.gov/standards/alto/ns-v4#"}
POSITION = ("HPOS", "VPOS", "WIDTH", "HEIGHT")
GUTTER = 10
PARSER = etree.XMLParser(resolve_entities=False, no_network=True, recover=False)


def digest(data):
    return sha256(data).hexdigest()


def inspect_page_alto(xml_text, expected_sha, page, width, height, schema):
    """ALTOのXSD・ページ・寸法・行矩形を検証し、行ID→矩形/文字列を返す。"""
    data = xml_text.encode("utf-8")
    if digest(data) != expected_sha:
        raise ValueError("ALTO XMLのハッシュが一致しません")
    tree = etree.fromstring(data, PARSER)
    if tree.getroottree().docinfo.doctype:
        raise ValueError("DOCTYPEを含むALTOは扱いません")
    schema.assertValid(tree)
    pages = tree.findall("a:Layout/a:Page", NS)
    if len(pages) != 1:
        raise ValueError("ALTOのページ数が不正です")
    node = pages[0]
    if (int(node.get("PHYSICAL_IMG_NR")), int(node.get("WIDTH")), int(node.get("HEIGHT"))) != (page, width, height):
        raise ValueError("ALTOのページ番号・画像寸法が一致しません")
    lines = {}
    for line in node.findall(".//a:TextLine", NS):
        box = [int(line.get(key)) for key in POSITION]
        x, y, w, h = box
        if min(x, y) < 0 or min(w, h) < 1 or x + w > width or y + h > height:
            raise ValueError("ALTOの行矩形が画像範囲外です")
        line_id = line.get("ID")
        if not line_id or line_id in lines:
            raise ValueError("ALTOの行IDが重複または欠落しています")
        text = "".join(part.get("CONTENT", "") for part in line.findall("a:String", NS))
        lines[line_id] = {"box": box, "text": text}
    return lines


def render_page(original_path, is_pdf, page, width, height, render_scale):
    if is_pdf:
        with closing(pdfium.PdfDocument(str(original_path))) as pdf:
            if page < 1 or page > len(pdf):
                raise ValueError("原典に対象ページがありません")
            with closing(pdf[page - 1]) as pdf_page:
                size = pdf_page.get_size()
                expected = min(300 / 72, 4000 / max(size))
                if not math.isclose(render_scale, expected, rel_tol=1e-9):
                    raise ValueError("保存された倍率が製品OCRの描画条件と一致しません")
                rotation = pdf_page.get_rotation()
                with closing(pdf_page.render(scale=render_scale)) as bitmap:
                    image = bitmap.to_pil().convert("RGB")
                info = {
                    "pageSizePoints": [size[0], size[1]],
                    "rotation": rotation,
                    "renderScale": render_scale,
                    "effectiveDpi": render_scale * 72,
                }
    else:
        if not math.isclose(render_scale, 1.0, rel_tol=1e-9):
            raise ValueError("画像原典の倍率が一致しません")
        with Image.open(original_path) as opened:
            image = opened.convert("RGB")
        info = {
            "pageSizePoints": [width, height],
            "rotation": 0,
            "renderScale": render_scale,
            "effectiveDpi": render_scale * 72,
        }
    if list(image.size) != [width, height]:
        raise ValueError("原典の再レンダリング寸法とALTOが一致しません")
    return image, info


def build_input(request):
    original_path = Path(request["originalPath"])
    original_bytes = original_path.read_bytes()
    if digest(original_bytes) != request["expectedOriginalSha256"]:
        raise ValueError("原典ファイルのハッシュが一致しません")
    schema = schema_from_files(Path(request["altoXsd"]), Path(request["xlinkXsd"]))
    out_dir = Path(request["outDir"])
    out_dir.mkdir(parents=True, exist_ok=True)
    is_pdf = request["mimeType"] == "application/pdf"
    display = request["display"]
    if display not in ("markers", "outline"):
        raise ValueError("表示方式が不正です")
    padding_x = int(request["paddingX"])
    padding_y = int(request["paddingY"])
    if min(padding_x, padding_y) < 0:
        raise ValueError("余白は非負で指定してください")

    page_map = {}
    for entry in request["pages"]:
        number, width, height = entry["page"], entry["width"], entry["height"]
        scale = entry["renderScale"]
        raw_bytes = entry["rawXml"].encode("utf-8")
        if digest(raw_bytes) != entry["rawSha256"]:
            raise ValueError("ocr_raw XMLのハッシュが一致しません")
        # 生出力からALTOを再変換して一致する場合だけ入力ペアとして採用する
        regenerated, _ = convert_bytes(raw_bytes, number, entry["vertical"], schema)
        if regenerated != entry["altoXml"].encode("utf-8"):
            raise ValueError("ocr_rawからALTOを再現できません")
        lines = inspect_page_alto(entry["altoXml"], entry["altoSha256"], number, width, height, schema)
        page_map[number] = (width, height, scale, lines)

    rendered = {}
    regions = []
    for index, target in enumerate(request["targets"]):
        number = target["page"]
        if number not in page_map:
            raise ValueError("対象ページのOCR成果がありません")
        width, height, scale, lines = page_map[number]
        if number not in rendered:
            image, info = render_page(original_path, is_pdf, number, width, height, scale)
            rendered[number] = (image, info)
        image, info = rendered[number]

        line_id = target.get("lineId")
        if line_id is not None:
            if line_id not in lines:
                raise ValueError("指定されたALTO行がありません")
            alto_box = lines[line_id]["box"]
            rect = list(alto_box)
            text = lines[line_id]["text"]
        else:
            alto_box = None
            rect = [int(v) for v in target["rect"]]
            text = ""
        x, y, w, h = rect
        if min(x, y) < 0 or min(w, h) < 1 or x + w > width or y + h > height:
            raise ValueError("評価対象が原典ページの範囲外です")

        origin = (max(0, x - padding_x), max(0, y - padding_y))
        crop = image.crop((origin[0], origin[1], min(width, x + w + padding_x), min(height, y + h + padding_y)))
        preview = display_crop(crop, origin, rect, display)
        filename = f"region_{index:03d}.png"
        output_file = out_dir / filename
        preview.save(output_file, format="PNG")
        png_bytes = output_file.read_bytes()

        regions.append({
            "id": target["id"],
            "page": number,
            **({"lineId": line_id} if line_id is not None else {}),
            **({"altoBox": alto_box} if alto_box is not None else {}),
            "rect": rect,
            "text": text,
            "textSha256": digest(text.encode("utf-8")),
            "imageFile": filename,
            "imageSha256": digest(png_bytes),
            "imageWidth": preview.size[0],
            "imageHeight": preview.size[1],
            "cropOrigin": [origin[0], origin[1]],
            "cropSize": list(crop.size),
            "gutter": GUTTER,
            # 最終PNGの (px, py) は元ページの (px + originX - gutter, py + originY - gutter) に対応する
            "pageFromImageOffset": [origin[0] - GUTTER, origin[1] - GUTTER],
            "cropTargetRect": [x - origin[0] + GUTTER, y - origin[1] + GUTTER, w, h],
        })
    return {
        "coordinateBasis": "rendered_page_pixels",
        "display": display,
        "pages": [
            {
                "page": number,
                "width": page_map[number][0],
                "height": page_map[number][1],
                **rendered[number][1],
            }
            for number in sorted(rendered)
        ],
        "regions": regions,
    }


def main():
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument("--request", required=True, type=Path)
    args = cli.parse_args()
    request = json.loads(args.request.read_text(encoding="utf-8"))
    # Windowsのコンソールコードページ(cp932等)で文字化けしないようASCIIエスケープJSONで返す
    print(json.dumps(build_input(request), ensure_ascii=True))


if __name__ == "__main__":
    main()
