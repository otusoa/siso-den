import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
from PIL import Image, ImageDraw, ImageFont

with tempfile.TemporaryDirectory() as tmp:
    pdf = Path(tmp) / "検証 資料.pdf"
    font = ImageFont.truetype(os.getenv("OCR_TEST_FONT", "C:/Windows/Fonts/msmincho.ttc"), 50)
    image = Image.new("RGB", (1480, 900), "white")
    draw = ImageDraw.Draw(image)
    draw.text((90, 120), "今日は日本語の文章を読み取る試験です。", fill="black", font=font)
    draw.text((90, 220), "春の朝に山の向こうから太陽が昇りました。", fill="black", font=font)
    image.save(pdf, resolution=180, save_all=True, append_images=[image, image, image])
    cmd = [sys.executable, "lib/ocr.py", str(pdf), "--first", "9"]
    subprocess.run(cmd + ["--from", "10", "--to", "11"],
                   env={**os.environ, "DATA_DIR": tmp, "PYTHONUTF8": "1"}, check=True)
    pages = json.loads((Path(tmp)/"ocr/検証 資料.pdf.json").read_text(encoding="utf8"))["pages"]
    assert [p["page"] for p in pages] == [10, 11]
    assert all("日本語" in p["text"] for p in pages)
    cached = subprocess.run(cmd + ["--replace", "--from", "10", "--to", "11", "--device", "cpu"],
                            env={**os.environ, "DATA_DIR": tmp, "PYTHONUTF8": "1"},
                            check=True, stdout=subprocess.PIPE, encoding="utf8")
    assert "キャッシュ 2ページ、未処理 0ページ" in cached.stdout
    for bounds in [("8", "11"), ("11", "10"), ("10", "13")]:
        result = subprocess.run(cmd + ["--replace", "--from", bounds[0], "--to", bounds[1]],
                                env={**os.environ, "DATA_DIR": tmp}, capture_output=True)
        assert result.returncode == 2
    assert json.loads((Path(tmp)/"ocr/検証 資料.pdf.json").read_text(encoding="utf8"))["pages"] == pages
    print("PDF OCR OK")
