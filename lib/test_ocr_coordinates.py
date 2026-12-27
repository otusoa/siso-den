"""実史料の原典画像とOCR前処理画像の座標を照合する。"""
import argparse
from collections import Counter
from ctypes import byref, c_int
from math import hypot
from pathlib import Path
from statistics import median
import subprocess
import sys
import tempfile
import xml.etree.ElementTree as ET

from PIL import Image
import pypdfium2
from pypdfium2 import raw


def pdf_pixel(page, size, point):
    x, y = c_int(), c_int()
    if not raw.FPDF_PageToDevice(page.raw, 0, 0, *size, 0, *point, byref(x), byref(y)):
        raise RuntimeError("PDF座標を変換できませんでした")
    return x.value, y.value


def unique_lines(image, directory, name):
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
    lines = ET.parse(output / "page.xml").findall(".//LINE")
    labels = Counter(line.get("STRING") for line in lines)
    boxes = {}
    for line in lines:
        label = line.get("STRING")
        if label and labels[label] == 1:
            x, y, width, height = (int(line.attrib[key]) for key in ("X", "Y", "WIDTH", "HEIGHT"))
            boxes[label] = (x, y, x + width, y + height)
    return len(lines), boxes


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("pdf", type=Path)
    parser.add_argument("--page", type=int, required=True)
    parser.add_argument("--crop", type=int, nargs=4, required=True, metavar=("LEFT", "TOP", "RIGHT", "BOTTOM"))
    args = parser.parse_args()

    document = pypdfium2.PdfDocument(args.pdf)
    if not 1 <= args.page <= len(document):
        parser.error("--page がPDFの範囲外です")
    page = document[args.page - 1]
    bitmap = page.render(scale=min(300 / 72, 4000 / max(page.get_size())))
    try:
        original = bitmap.to_pil().copy()
        width, height = original.size
        reduced = original.resize((round(width * 0.65), round(height * 0.65)), Image.Resampling.LANCZOS)
        if not (0 <= args.crop[0] < args.crop[2] <= reduced.width
                and 0 <= args.crop[1] < args.crop[3] <= reduced.height):
            parser.error("--crop が縮小画像の範囲外です")
        derived = reduced.crop(args.crop)
        sx, sy = reduced.width / width, reduced.height / height
        crop_x, crop_y = args.crop[:2]

        def restore(x, y):
            return (x + crop_x) / sx, (y + crop_y) / sy

        # PDFiumが各画像サイズで独立に求めた位置を基準点にする。
        left, bottom, right, top = page.get_bbox()
        errors = []
        for fx in (0.2, 0.25, 0.35):
            for fy in (0.2, 0.4, 0.6):
                point = left + (right - left) * fx, top - (top - bottom) * fy
                x, y = pdf_pixel(page, reduced.size, point)
                reference = pdf_pixel(page, original.size, point)
                restored = restore(x - crop_x, y - crop_y)
                errors.append(hypot(restored[0] - reference[0], restored[1] - reference[1]))
        print(f"原典画像 {width}×{height}、縮小画像 {reduced.width}×{reduced.height}、切抜き {args.crop}", flush=True)
        print(f"PDF基準点 {len(errors)}点、丸めを含む原典画像上の距離: 中央値 {median(errors):.2f}px / 最大 {max(errors):.2f}px", flush=True)

        with tempfile.TemporaryDirectory(prefix="siso-ocr-coordinates-") as temporary:
            directory = Path(temporary)
            original_count, reference_lines = unique_lines(original, directory, "original")
            derived_count, derived_lines = unique_lines(derived, directory, "derived")

        centers, edges = [], []
        for label in reference_lines.keys() & derived_lines.keys():
            ax, ay, bx, by = reference_lines[label]
            mx, my, nx, ny = derived_lines[label]
            rx, ry = restore(mx, my)
            tx, ty = restore(nx, ny)
            centers.append(hypot((rx + tx - ax - bx) / 2, (ry + ty - ay - by) / 2))
            edges.extend((hypot(rx - ax, ry - ay), hypot(tx - bx, ty - by)))
        print(f"検出行数: 原典 {original_count}、加工後 {derived_count}、本文が完全一致する一意な対応 {len(centers)}")
        if not centers:
            raise SystemExit("比較できる対応行がありません")
        print(f"対応行の中心の差: 中央値 {median(centers):.2f}px / 最大 {max(centers):.2f}px")
        print(f"対応行の矩形の角の差: 中央値 {median(edges):.2f}px / 最大 {max(edges):.2f}px")
    finally:
        bitmap.close()
        page.close()
        document.close()


if __name__ == "__main__":
    main()
