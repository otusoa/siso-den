"""合成PoCの座標・読み順検査を、破損したALTOで確認する。"""
from pathlib import Path
from contextlib import closing
from io import BytesIO
import unittest

from lxml import etree
import pypdfium2 as pdfium

from ocr_alto import convert_bytes, schema_from_files
from ocr_qa_poc import QA04_SAMPLES, digest, inspect_alto, validate_decision
from PIL import Image
from ocr_qa_real_sample import crop_line, display_crop, overlap_area, prepare_page


class CropGeometryTest(unittest.TestCase):
    def test_outer_markers_preserve_every_source_pixel(self):
        source = Image.new("RGB", (30, 40), "black")
        markers = display_crop(source, (100, 200), (105, 205, 10, 20), "markers")
        outline = display_crop(source, (100, 200), (105, 205, 10, 20), "outline")
        self.assertEqual(markers.size, outline.size)
        self.assertEqual(markers.crop((10, 10, 40, 50)).tobytes(), source.tobytes())
        self.assertNotEqual(outline.crop((10, 10, 40, 50)).tobytes(), source.tobytes())
        with self.assertRaises(ValueError):
            display_crop(source, (100, 200), (99, 205, 10, 20), "markers")

    def test_neighbor_overlap_changes_with_margin_but_target_stays_fixed(self):
        target = (20, 20, 12, 60)
        aligned_neighbor = (32, 20, 14, 60)
        crossing_neighbor = (30, 20, 14, 60)
        padded = (16, 10, 24, 80)
        self.assertEqual(overlap_area(target, aligned_neighbor), 0)
        self.assertEqual(overlap_area(padded, aligned_neighbor), 480)
        self.assertEqual(overlap_area(target, crossing_neighbor), 120)


class ExpandedFixtureTest(unittest.TestCase):
    def test_note_contamination_and_normal_controls(self):
        samples = [sample for page in QA04_SAMPLES for sample in page]
        injected = [(original, observed, notes) for original, observed, status, _, notes in samples
                    if status == "annotation"]
        controls = [(original, observed) for original, observed, status, _, notes in samples
                    if status == "clear" and notes]
        self.assertEqual(len(injected), 4)
        self.assertEqual(len(controls), 4)
        for original, observed, notes in injected:
            suffix = "".join(notes)
            self.assertIn(suffix, observed)
            self.assertEqual(observed.replace(suffix, "", 1), original)
        for original, observed in controls:
            self.assertEqual(observed, original)


class ResponseTest(unittest.TestCase):
    def test_only_doubts_can_have_a_nonempty_reading(self):
        regions = {"P1-1": {}}
        base = {"id": "P1-1", "evidence": "画像の比較結果"}
        for status in ("clear", "unsure", "annotation"):
            with self.subTest(status=status):
                self.assertEqual(validate_decision(dict(base, status=status), regions, {}), "P1-1")
                if status in ("clear", "unsure"):
                    with self.assertRaises(ValueError):
                        validate_decision(dict(base, status=status, reading="本文"), regions, {})
        self.assertEqual(validate_decision(dict(base, status="annotation", reading="本文"), regions, {}), "P1-1")
        with self.assertRaises(ValueError):
            validate_decision(dict(base, status="annotation", reading=" "), regions, {})


class StructureTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        schema_dir = Path(__file__).resolve().parents[1] / ".data" / "xsd"
        cls.schema = schema_from_files(schema_dir / "alto-4-4.xsd", schema_dir / "xlink.xsd")
        raw = b'<OCRDATASET><PAGE WIDTH="100" HEIGHT="120"><LINE X="20" Y="10" WIDTH="30" HEIGHT="90" ORDER="1" STRING="ocr"/></PAGE></OCRDATASET>'
        cls.alto, _ = convert_bytes(raw, 1, True, cls.schema)

    def test_coordinates(self):
        rows = inspect_alto(self.alto, 1, (100, 120), self.schema)
        self.assertEqual(rows[0][1]["box"], [20, 10, 30, 90])
        with self.assertRaisesRegex(ValueError, "画像範囲外"):
            inspect_alto(self.alto.replace(b'VPOS="10"', b'VPOS="50"'), 1, (100, 120), self.schema)
        with self.assertRaisesRegex(ValueError, "ページ番号"):
            inspect_alto(self.alto, 2, (100, 120), self.schema)

    def test_pdf_alto_crop_roundtrip(self):
        png = Image.new("RGB", (72, 144), "white")
        png.paste("black", (0, 0, 24, 48))
        source = BytesIO()
        png.save(source, format="PDF", resolution=72)
        for rotation, width, height in ((0, 300, 600), (90, 600, 300)):
            with self.subTest(rotation=rotation):
                rotated = BytesIO()
                with closing(pdfium.PdfDocument(source.getvalue())) as pdf:
                    with closing(pdf[0]) as page:
                        page.set_rotation(rotation)
                    pdf.save(rotated)
                raw_xml = (f'<OCRDATASET><PAGE WIDTH="{width}" HEIGHT="{height}">'
                           '<LINE X="5" Y="7" WIDTH="25" HEIGHT="40" ORDER="1" STRING="舊葛\U000e0100字"/>'
                           '</PAGE></OCRDATASET>').encode()
                alto_xml, _ = convert_bytes(raw_xml, 1, rotation == 0, self.schema)
                raw = {"page": 1, "xml": raw_xml.decode(), "sha256": digest(raw_xml)}
                alto = {"page": 1, "xml": alto_xml.decode(), "sha256": digest(alto_xml), "width": width,
                        "height": height, "vertical": rotation == 0, "renderScale": 300 / 72}
                image, lines, render = prepare_page(rotated.getvalue(), raw, alto, self.schema)
                self.assertEqual((render["rotation"], render["effectiveDpi"]), (rotation, 300))
                self.assertEqual(image.size, (width, height))
                box = lines["line_1"]["box"]
                self.assertEqual(lines["line_1"]["ocr"], "舊葛\U000e0100字")
                crop, (ox, oy) = crop_line(image, box, 3, 4)
                x, y, w, h = box
                local = (x - ox, y - oy, x - ox + w, y - oy + h)
                self.assertEqual((local[0] + ox, local[1] + oy), (x, y))
                self.assertEqual(crop.crop(local).tobytes(), image.crop((x, y, x + w, y + h)).tobytes())
                with self.assertRaisesRegex(ValueError, "範囲外"):
                    crop_line(image, (width - 1, 0, 2, 1), 0, 0)
                with self.assertRaisesRegex(ValueError, "倍率"):
                    prepare_page(rotated.getvalue(), raw, dict(alto, renderScale=1), self.schema)
                with self.assertRaisesRegex(ValueError, "ハッシュ"):
                    prepare_page(rotated.getvalue(), dict(raw, xml=raw["xml"] + " "), alto, self.schema)

    def test_reading_order(self):
        broken = self.alto.replace(b'REF="line_1"', b'REF="line_missing"')
        with self.assertRaises((etree.DocumentInvalid, ValueError)):
            inspect_alto(broken, 1, (100, 120), self.schema)

    def test_invalid_xml(self):
        with self.assertRaises(etree.XMLSyntaxError):
            inspect_alto(self.alto[:-20], 1, (100, 120), self.schema)


if __name__ == "__main__":
    unittest.main()
