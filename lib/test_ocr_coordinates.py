"""実史料の原典画像とOCR前処理画像の座標を照合する。"""
import argparse
from collections import Counter, defaultdict
from ctypes import byref, c_int
from math import hypot
from pathlib import Path
from statistics import median
import subprocess
import sys
import tempfile
import unicodedata
import xml.etree.ElementTree as ET

from PIL import Image
import pypdfium2
from pypdfium2 import raw


def pdf_pixel(page, size, point, rotation=0):
    x, y = c_int(), c_int()
    if not raw.FPDF_PageToDevice(page.raw, 0, 0, *size, rotation, *point, byref(x), byref(y)):
        raise RuntimeError("PDF座標を変換できませんでした")
    return x.value, y.value


def read_lines(image, directory, name):
    inputs = directory / name
    inputs.mkdir()
    image.save(inputs / "page.png")
    output = directory / f"{name}-output"
    output.mkdir()
    subprocess.run(
        [sys.executable, "-P", str(Path(__file__).with_name("ocr_worker.py")),
         "--device", "cuda", "--sourcedir", str(inputs), "--output", str(output)],
        check=True, stdout=subprocess.DEVNULL, timeout=180,
    )
    lines = []
    xml_lines = ET.parse(output / "page.xml").findall(".//LINE")
    for line in sorted(xml_lines, key=lambda item: int(item.attrib["ORDER"])):
        x, y, width, height = (int(line.attrib[key]) for key in ("X", "Y", "WIDTH", "HEIGHT"))
        lines.append((line.get("STRING", ""), (x, y, x + width, y + height)))
    return lines


def overlap(first, second):
    x1, y1, x2, y2 = first
    u1, v1, u2, v2 = second
    area = min((x2 - x1) * (y2 - y1), (u2 - u1) * (v2 - v1))
    intersection = max(0, min(x2, u2) - max(x1, u1)) * max(0, min(y2, v2) - max(y1, v1))
    return intersection / area if area > 0 else 0


def line_groups(reference, derived):
    # 矩形の小さい方の半分以上が重なる行を、分割・結合の候補としてつなぐ。
    neighbors = defaultdict(set)
    for i, (_, first) in enumerate(reference):
        for j, (_, second) in enumerate(derived):
            if overlap(first, second) >= 0.5:
                neighbors[(0, i)].add((1, j))
                neighbors[(1, j)].add((0, i))

    seen = set()
    for side, lines in enumerate((reference, derived)):
        for index in range(len(lines)):
            root = side, index
            if root in seen:
                continue
            group = [[], []]
            pending = [root]
            seen.add(root)
            while pending:
                member = pending.pop()
                group[member[0]].append(member[1])
                for neighbor in neighbors[member] - seen:
                    seen.add(neighbor)
                    pending.append(neighbor)
            yield group


def restore_lines(derived, restore):
    restored = []
    for label, (x1, y1, x2, y2) in derived:
        ax, ay = restore(x1, y1)
        bx, by = restore(x2, y2)
        restored.append((label, (min(ax, bx), min(ay, by), max(ax, bx), max(ay, by))))
    return restored


def compare_lines(name, reference, restored):

    counts = Counter()
    centers, edges = [], []
    for before, after in line_groups(reference, restored):
        if len(before) != 1 or len(after) != 1:
            counts[f"{len(before)}:{len(after)}"] += 1
            continue
        first_text, (ax, ay, bx, by) = reference[before[0]]
        second_text, (rx, ry, tx, ty) = restored[after[0]]
        exact = bool(first_text) and first_text == second_text
        counts["1:1 一致" if exact else "1:1 不一致"] += 1
        if exact:
            centers.append(hypot((rx + tx - ax - bx) / 2, (ry + ty - ay - by) / 2))
            edges.extend((hypot(rx - ax, ry - ay), hypot(tx - bx, ty - by)))

    print(f"{name}: 原典 {len(reference)}行、加工後 {len(restored)}行")
    print("位置による対応（原典行数:加工後行数）:", ", ".join(f"{key}={counts[key]}" for key in sorted(counts)))
    if centers:
        print(f"本文一致行の中心の差: 中央値 {median(centers):.2f}px / 最大 {max(centers):.2f}px")
        print(f"本文一致行の矩形の角の差: 中央値 {median(edges):.2f}px / 最大 {max(edges):.2f}px")


def normalize_for_cer(text):
    text = unicodedata.normalize("NFC", text).translate(str.maketrans("（）", "()"))
    return "".join(character for character in text if not character.isspace())


def edit_counts(expected, actual):
    # 同じ編集距離なら置換、削除、挿入の順で採用する。
    row = [(0, 0, column) for column in range(len(actual) + 1)]
    for index, character in enumerate(expected, 1):
        next_row = [(0, index, 0)]
        for column, observed in enumerate(actual, 1):
            substitutions, deletions, insertions = row[column - 1]
            replace = substitutions + (character != observed), deletions, insertions
            substitutions, deletions, insertions = row[column]
            delete = substitutions, deletions + 1, insertions
            substitutions, deletions, insertions = next_row[-1]
            insert = substitutions, deletions, insertions + 1
            next_row.append(min((replace, delete, insert), key=sum))
        row = next_row
    return row[-1]


def score_body(name, lines, reference, box):
    left, top, right, bottom = box
    body = []
    for text, (x1, y1, x2, y2) in lines:
        center_x, center_y = (x1 + x2) / 2, (y1 + y2) / 2
        if left <= center_x < right and top <= center_y < bottom:
            body.append((text, x2 - x1, center_x))
    # 幅フィルターはルビ混入を比較するための試行で、製品の認識規則ではない。
    main = [(text, center) for text, width, center in body if width >= 45]
    for method, entries in (
        ("領域内の全行", [(text, center) for text, _, center in body]),
        ("幅45px以上", main),
    ):
        detected = normalize_for_cer("".join(text for text, _ in entries))
        substitutions, deletions, insertions = edit_counts(reference, detected)
        total = substitutions + deletions + insertions
        reversed_pairs = sum(
            earlier < later
            for index, (_, earlier) in enumerate(entries)
            for _, later in entries[index + 1:]
        )
        pairs = len(entries) * (len(entries) - 1) // 2
        print(f"{name} {method}: {len(entries)}行、S/D/I={substitutions}/{deletions}/{insertions}、"
              f"CER {100 * total / len(reference):.2f}% ({total}/{len(reference)})、右から左の順序逆転 {reversed_pairs}/{pairs}")


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("pdf", type=Path)
    parser.add_argument("--page", type=int, required=True)
    parser.add_argument("--crop", type=int, nargs=4, required=True, metavar=("LEFT", "TOP", "RIGHT", "BOTTOM"))
    parser.add_argument("--rotate", action="store_true", help="時計回り90度回転も比較する")
    parser.add_argument("--reference", type=Path, help="目視で採字した評価範囲の本文（UTF-8）")
    parser.add_argument("--body-box", type=int, nargs=4, metavar=("LEFT", "TOP", "RIGHT", "BOTTOM"),
                        help="原典画像での本文評価範囲")
    args = parser.parse_args()
    if bool(args.reference) != bool(args.body_box):
        parser.error("--reference と --body-box は一緒に指定します")
    expected_text = normalize_for_cer(args.reference.read_text(encoding="utf-8")) if args.reference else None
    if args.reference and not expected_text:
        parser.error("本文の正解データが空です")

    document = pypdfium2.PdfDocument(args.pdf)
    if not 1 <= args.page <= len(document):
        parser.error("--page がPDFの範囲外です")
    page = document[args.page - 1]
    bitmap = page.render(scale=min(300 / 72, 4000 / max(page.get_size())))
    try:
        original = bitmap.to_pil().copy()
        width, height = original.size
        if args.body_box and not (0 <= args.body_box[0] < args.body_box[2] <= width
                                 and 0 <= args.body_box[1] < args.body_box[3] <= height):
            parser.error("--body-box が原典画像の範囲外です")
        reduced = original.resize((round(width * 0.65), round(height * 0.65)), Image.Resampling.LANCZOS)
        if not (0 <= args.crop[0] < args.crop[2] <= reduced.width
                and 0 <= args.crop[1] < args.crop[3] <= reduced.height):
            parser.error("--crop が縮小画像の範囲外です")
        derived = reduced.crop(args.crop)
        sx, sy = reduced.width / width, reduced.height / height
        crop_x, crop_y = args.crop[:2]

        def restore(x, y):
            return (x + crop_x) / sx, (y + crop_y) / sy

        def restore_rotated(x, y):
            return restore(y, derived.height - x)

        # PDFiumが各画像サイズで独立に求めた位置を基準点にする。
        left, bottom, right, top = page.get_bbox()
        errors, rotation_errors = [], []
        for fx in (0.2, 0.25, 0.35):
            for fy in (0.2, 0.4, 0.6):
                point = left + (right - left) * fx, top - (top - bottom) * fy
                x, y = pdf_pixel(page, reduced.size, point)
                reference_x, reference_y = pdf_pixel(page, original.size, point)
                restored = restore(x - crop_x, y - crop_y)
                errors.append(hypot(restored[0] - reference_x, restored[1] - reference_y))
                if args.rotate:
                    rx, ry = pdf_pixel(page, (reduced.height, reduced.width), point, rotation=1)
                    restored = restore_rotated(rx - (reduced.height - args.crop[3]), ry - crop_x)
                    rotation_errors.append(hypot(restored[0] - reference_x, restored[1] - reference_y))
        print(f"原典画像 {width}×{height}、縮小画像 {reduced.width}×{reduced.height}、切抜き {args.crop}", flush=True)
        print(f"PDF基準点 {len(errors)}点、丸めを含む原典画像上の距離: 中央値 {median(errors):.2f}px / 最大 {max(errors):.2f}px", flush=True)
        if rotation_errors:
            print(f"時計回り90度のPDF基準点 {len(rotation_errors)}点: 中央値 {median(rotation_errors):.2f}px / 最大 {max(rotation_errors):.2f}px", flush=True)

        with tempfile.TemporaryDirectory(prefix="siso-ocr-coordinates-") as temporary:
            directory = Path(temporary)
            reference_lines = read_lines(original, directory, "original")
            derived_lines = restore_lines(read_lines(derived, directory, "derived"), restore)
            compare_lines("縮小・切抜き", reference_lines, derived_lines)
            if expected_text:
                score_body("原典画像", reference_lines, expected_text, args.body_box)
                score_body("縮小・切抜き", derived_lines, expected_text, args.body_box)
            if args.rotate:
                rotated = derived.transpose(Image.Transpose.ROTATE_270)
                rotated_lines = restore_lines(read_lines(rotated, directory, "rotated"), restore_rotated)
                compare_lines("時計回り90度", reference_lines, rotated_lines)
                if expected_text:
                    score_body("時計回り90度", rotated_lines, expected_text, args.body_box)
    finally:
        bitmap.close()
        page.close()
        document.close()


if __name__ == "__main__":
    main()
