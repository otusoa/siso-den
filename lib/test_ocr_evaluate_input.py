"""ocr_evaluate_input の座標復元・外側目印・不整合拒否を検証する。"""
from contextlib import closing
from hashlib import sha256
from io import BytesIO
import json
from pathlib import Path
import tempfile
import unittest

import pypdfium2 as pdfium
from PIL import Image, ImageChops, ImageDraw

from ocr_alto import convert_bytes, schema_from_files
from ocr_evaluate_input import build_input


def digest(data):
    return sha256(data).hexdigest()


def make_pdf_fixture(tmp_path, width=300, height=400, rotation=0):
    image = Image.new("RGB", (width, height), "white")
    draw = ImageDraw.Draw(image)
    draw.rectangle((20, 20, 100, 50), fill="black")
    draw.rectangle((20, 80, 120, 110), fill="gray")
    source = BytesIO()
    image.save(source, format="PDF", resolution=300)
    with closing(pdfium.PdfDocument(source.getvalue())) as pdf:
        page = pdf[0]
        page.set_rotation(rotation)
        page.close()
        pdf.save(tmp_path / "original.pdf")
    pdf_path = tmp_path / "original.pdf"
    with closing(pdfium.PdfDocument(str(pdf_path))) as pdf:
        page = pdf[0]
        try:
            size = page.get_size()
            scale = min(300 / 72, 4000 / max(size))
            with closing(page.render(scale=scale)) as bitmap:
                rendered = bitmap.to_pil().convert("RGB")
            rw, rh = rendered.size
        finally:
            page.close()
    rendered.save(tmp_path / "rendered.png")
    return pdf_path, rw, rh, scale, rendered


class EvaluateInputTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        root = Path(__file__).resolve().parents[1]
        cls.xsd = root / ".data" / "xsd"
        cls.schema = schema_from_files(cls.xsd / "alto-4-4.xsd", cls.xsd / "xlink.xsd")

    def make_request(self, tmp_path, rotation=0):
        pdf_path, w, h, scale, rendered = make_pdf_fixture(tmp_path, rotation=rotation)
        vertical = rotation % 180 == 0
        raw = (f'<OCRDATASET><PAGE WIDTH="{w}" HEIGHT="{h}">'
               f'<LINE X="20" Y="20" WIDTH="80" HEIGHT="30" ORDER="1" STRING="葛字"/>'
               '</PAGE></OCRDATASET>').encode("utf-8")
        alto, _ = convert_bytes(raw, 1, vertical, self.schema)
        pdf_bytes = pdf_path.read_bytes()
        return {
            "originalPath": str(pdf_path),
            "expectedOriginalSha256": digest(pdf_bytes),
            "mimeType": "application/pdf",
            "altoXsd": str(self.xsd / "alto-4-4.xsd"),
            "xlinkXsd": str(self.xsd / "xlink.xsd"),
            "outDir": str(tmp_path / "out"),
            "display": "markers",
            "paddingX": 24,
            "paddingY": 12,
            "pages": [{
                "page": 1, "width": w, "height": h, "renderScale": scale, "vertical": vertical,
                "rawXml": raw.decode("utf-8"), "rawSha256": digest(raw),
                "altoXml": alto.decode("utf-8"), "altoSha256": digest(alto),
            }],
            "targets": [
                {"id": "line", "page": 1, "lineId": "line_1"},
                {"id": "omission", "page": 1, "rect": [150, 150, 40, 30]},
            ],
        }, rendered

    def test_crop_roundtrip_and_outer_markers(self):
        with tempfile.TemporaryDirectory() as tmp:
            tmp_path = Path(tmp)
            request, rendered = self.make_request(tmp_path)
            result = build_input(request)
            self.assertEqual(result["coordinateBasis"], "rendered_page_pixels")
            line = result["regions"][0]
            self.assertEqual(line["altoBox"], [20, 20, 80, 30])
            self.assertEqual(line["rect"], [20, 20, 80, 30])
            self.assertEqual(line["text"], "葛字")
            self.assertEqual(line["cropOrigin"], [0, 8])
            self.assertEqual(line["gutter"], 10)
            # 切り抜き内の評価枠位置から元ページ座標を復元できる
            lx, ly, lw, lh = line["cropTargetRect"]
            ox, oy = line["pageFromImageOffset"]
            self.assertEqual([lx + ox, ly + oy, lw, lh], [20, 20, 80, 30])
            png_bytes = (Path(request["outDir"]) / line["imageFile"]).read_bytes()
            self.assertEqual(digest(png_bytes), line["imageSha256"])

            # 外側目印方式: 白い外周の上辺に青い目印があり、切り抜いた原典画素そのものは無変更
            with Image.open(BytesIO(png_bytes)) as marked:
                rgb = marked.convert("RGB")
                marker_x = line["cropTargetRect"][0]
                self.assertGreater(rgb.getpixel((marker_x, 4))[2], 150)
                self.assertLess(rgb.getpixel((marker_x, 4))[0], 80)
            omission = result["regions"][1]
            self.assertNotIn("altoBox", omission)
            self.assertNotIn("lineId", omission)
            self.assertEqual(omission["text"], "")
            omission_png = (Path(request["outDir"]) / omission["imageFile"]).read_bytes()
            # 切り抜いた原典画素そのもの（外周の白枠の内側）は元ページの対応領域と完全一致する
            with Image.open(BytesIO(omission_png)) as marked_omission:
                inside = marked_omission.convert("RGB").crop((10, 10, 10 + omission["cropSize"][0], 10 + omission["cropSize"][1]))
                original_crop = rendered.crop((
                    omission["cropOrigin"][0], omission["cropOrigin"][1],
                    omission["cropOrigin"][0] + omission["cropSize"][0],
                    omission["cropOrigin"][1] + omission["cropSize"][1],
                ))
                self.assertIsNone(ImageChops.difference(inside, original_crop).getbbox())

    def test_rejects_out_of_range_bad_scale_and_hash(self):
        cases = [
            lambda r: r["targets"].append({"id": "out", "page": 1, "rect": [290, 390, 20, 20]}),
            lambda r: r["pages"][0].update(renderScale=1.0),
            lambda r: r["pages"][0].update(altoSha256="0" * 64),
            lambda r: r["targets"].append({"id": "noline", "page": 1, "lineId": "line_99"}),
            lambda r: r.update(expectedOriginalSha256="0" * 64),
        ]
        for mutate in cases:
            with self.subTest():
                with tempfile.TemporaryDirectory() as tmp:
                    request, _ = self.make_request(Path(tmp))
                    mutate(request)
                    with self.assertRaises(ValueError):
                        build_input(request)

    def test_rotated_pdf_page(self):
        with tempfile.TemporaryDirectory() as tmp:
            request, _ = self.make_request(Path(tmp), rotation=90)
            result = build_input(request)
            self.assertEqual(result["pages"][0]["rotation"], 90)
            self.assertAlmostEqual(result["pages"][0]["effectiveDpi"], 300, places=6)


if __name__ == "__main__":
    unittest.main()
