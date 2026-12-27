"""NDLOCR-Liteの出力行をALTO 4.4へ変換し、固定XSDと往復比較で検証する。"""
import argparse
import io
from collections import defaultdict
from hashlib import sha256
from pathlib import Path
from statistics import median

from lxml import etree

ALTO = "http://www.loc.gov/standards/alto/ns-v4#"
XLINK = "http://www.w3.org/1999/xlink"
XLINK_LOCATION = "http://www.loc.gov/standards/xlink/xlink.xsd"
ALTO_HASH = "5564fd29d2dd090d8102b8a0aa081906afd677cd5ecc632312e56f21ea14702b"
XLINK_HASH = "f1f5bb6003165cdd8f6c1fcc32f8fd1f965e1681010f3b9806d9460bcffa8a3c"
POSITION = ("HPOS", "VPOS", "WIDTH", "HEIGHT")


def parser():
    return etree.XMLParser(resolve_entities=False, load_dtd=False, no_network=True)


class XLinkResolver(etree.Resolver):
    def __init__(self, content):
        self.content = content

    def resolve(self, url, _public_id, context):
        if url != XLINK_LOCATION:
            raise OSError(f"未登録のスキーマ参照: {url}")
        return self.resolve_string(self.content, context)


def schema_from_files(alto_xsd, xlink_xsd):
    files = [(alto_xsd, ALTO_HASH), (xlink_xsd, XLINK_HASH)]
    contents = []
    for path, expected in files:
        content = path.read_bytes()
        if sha256(content).hexdigest() != expected:
            raise ValueError(f"固定XSDと異なるファイルです: {path.name}")
        contents.append(content)
    alto, xlink = contents
    xml_parser = parser()
    xml_parser.resolvers.add(XLinkResolver(xlink))
    return etree.XMLSchema(etree.fromstring(alto, xml_parser))


def element(parent, name, **attributes):
    return etree.SubElement(parent, f"{{{ALTO}}}{name}", {key: str(value) for key, value in attributes.items()})


def rectangle(values):
    return dict(zip(POSITION, values))


def is_vertical(source):
    # 行矩形の高さ/幅比の中央値から縦書きかを判定する暫定規則（目視確認の代替ではない）
    ratios = [int(line.attrib["HEIGHT"]) / max(int(line.attrib["WIDTH"]), 1)
              for line in source.findall(".//LINE")]
    return bool(ratios) and median(ratios) > 1.0


def make_alto(source, page_number, vertical):
    pages = source.findall("./PAGE")
    if source.tag != "OCRDATASET" or len(pages) != 1 or page_number < 1:
        raise ValueError("1ページ分のNDLOCR-Lite出力と正のページ番号が必要です")
    page = pages[0]
    width, height = (int(page.attrib[key]) for key in ("WIDTH", "HEIGHT"))
    lines = sorted(page.findall(".//LINE"), key=lambda line: int(line.attrib["ORDER"]))
    if not lines or len({int(line.attrib["ORDER"]) for line in lines}) != len(lines):
        raise ValueError("読み順を一意に割り当てられる行が必要です")

    root = etree.Element(f"{{{ALTO}}}alto", nsmap={None: ALTO, "xlink": XLINK}, SCHEMAVERSION="4.4")
    element(element(root, "Description"), "MeasurementUnit").text = "pixel"
    tags = element(root, "Tags")
    types = dict.fromkeys(line.get("TYPE") for line in lines if line.get("TYPE"))
    for index, source_type in enumerate(types, 1):
        types[source_type] = f"type_{index}"
        element(tags, "OtherTag", ID=types[source_type], TYPE="ndlocr-lite-line-type", LABEL=source_type)
    if not types:
        root.remove(tags)

    order = element(element(root, "ReadingOrder"), "OrderedGroup", ID="engine_order")
    output_page = element(element(root, "Layout"), "Page", ID=f"page_{page_number}",
                          PHYSICAL_IMG_NR=page_number, WIDTH=width, HEIGHT=height, LANG="ja")
    space = element(output_page, "PrintSpace", **rectangle((0, 0, width, height)))
    groups = defaultdict(list)
    expected = []
    for index, line in enumerate(lines, 1):
        x, y, w, h = box = tuple(int(line.attrib[key]) for key in ("X", "Y", "WIDTH", "HEIGHT"))
        if min(x, y) < 0 or min(w, h) < 1 or x + w > width or y + h > height:
            raise ValueError(f"画像外または空の行矩形があります: ORDER={line.get('ORDER')}")
        line_id = f"line_{index}"
        element(order, "ElementRef", ID=f"ref_{index}", REF=line_id)
        expected.append((line_id, box, line.attrib["STRING"], line.get("TYPE")))
        groups[line.getparent()].append(expected[-1])

    for index, group in enumerate(groups.values(), 1):
        left = min(box[0] for _, box, _, _ in group)
        top = min(box[1] for _, box, _, _ in group)
        right = max(box[0] + box[2] for _, box, _, _ in group)
        bottom = max(box[1] + box[3] for _, box, _, _ in group)
        block = element(space, "TextBlock", ID=f"block_{index}",
                        **rectangle((left, top, right - left, bottom - top)))
        for line_id, box, text, source_type in group:
            attributes = rectangle(box)
            if vertical:
                attributes["BASEDIRECTION"] = "ttb"
            if source_type:
                attributes["TAGREFS"] = types[source_type]
            line = element(block, "TextLine", ID=line_id, **attributes)
            # 語や字の境界がないため、行の認識結果をそのまま1つのStringで保持する。
            element(line, "String", CONTENT=text)
    return root, expected


def verify_round_trip(root, expected, vertical):
    tags = {item.get("ID"): item.get("LABEL") for item in root.findall(f".//{{{ALTO}}}OtherTag")}
    lines = {line.get("ID"): line for line in root.findall(f".//{{{ALTO}}}TextLine")}
    refs = [ref.get("REF") for ref in root.findall(f".//{{{ALTO}}}ElementRef")]
    if refs != [line_id for line_id, _, _, _ in expected] or set(refs) != set(lines):
        raise ValueError("読み順の参照先が欠落または重複しています")
    for line_id, box, text, source_type in expected:
        line = lines[line_id]
        expected_direction = "ttb" if vertical else None
        actual_box = tuple(int(line.attrib[key]) for key in POSITION)
        content = line.find(f"{{{ALTO}}}String").get("CONTENT")
        if (actual_box, content, tags.get(line.get("TAGREFS")), line.get("BASEDIRECTION")) != (
            box, text, source_type, expected_direction
        ):
            raise ValueError(f"ALTO変換が行を保持していません: {line_id}")


def convert_bytes(data, page_number, vertical, schema):
    # 外部実体・DTD・ネットワークを無効化したパーサーで解析する（XXE対策）
    source = etree.parse(io.BytesIO(data), parser())
    if source.docinfo.doctype:
        raise ValueError("DOCTYPEを含むOCR出力は処理しません")
    root_source = source.getroot()
    page_elem = root_source.find("./PAGE")
    width = int(page_elem.attrib["WIDTH"]) if page_elem is not None else 0
    height = int(page_elem.attrib["HEIGHT"]) if page_elem is not None else 0
    output, expected = make_alto(root_source, page_number, vertical)
    encoded = etree.tostring(output, xml_declaration=True, encoding="UTF-8", pretty_print=True)
    reparsed = etree.fromstring(encoded, parser())
    schema.assertValid(reparsed)
    verify_round_trip(reparsed, expected, vertical)
    text = "\n".join(item[2] for item in expected)
    summary = {
        "page": page_number,
        "vertical": vertical,
        "width": width,
        "height": height,
        "lineCount": len(expected),
        "text": text,
    }
    return encoded, summary


def main():
    cli = argparse.ArgumentParser()
    cli.add_argument("ocr_xml", type=Path)
    cli.add_argument("--page", required=True, type=int)
    cli.add_argument("--alto-xsd", required=True, type=Path)
    cli.add_argument("--xlink-xsd", required=True, type=Path)
    cli.add_argument("--vertical", action="store_true", help="目視で縦書きと確認済みのページ")
    cli.add_argument("--output", type=Path, help="検証後に保存するファイル（省略時は保存しない）")
    args = cli.parse_args()
    schema = schema_from_files(args.alto_xsd, args.xlink_xsd)
    encoded, summary = convert_bytes(args.ocr_xml.read_bytes(), args.page, args.vertical, schema)
    if args.output:
        with args.output.open("xb") as destination:
            destination.write(encoded)
    print(f"ALTO 4.4 XSD適合。UTF-8の本文・矩形・行種別・読み順を {summary['lineCount']} 行で照合しました。")


if __name__ == "__main__":
    main()
