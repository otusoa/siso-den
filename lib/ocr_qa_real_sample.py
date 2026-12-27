"""許可済みPDFと既存ALTOから、限定評価用の切り抜きをローカルで作る。"""
import argparse
from contextlib import closing
from datetime import datetime, timezone
import json
import math
from pathlib import Path
import subprocess
from uuid import UUID

import pypdfium2 as pdfium
from PIL import Image, ImageChops, ImageDraw

from ocr_pipeline import sha256_hex
from ocr_qa_poc import PROMPT, PROMPT_VERSION, digest, inspect_alto, validate_decision, write_json
from ocr_alto import convert_bytes, schema_from_files


def load_artifacts(container, run_id, source_hash, page):
    # UUIDは型検査済み、原典ハッシュはローカルファイルから計算した値だけを照合する。
    query = f"""
    select json_build_object('kind', a.kind, 'artifact', a.id, 'version', a.output_version,
                             'page', page.value)
    from siso.artifacts a join siso.runs r on r.id=a.run_id
    join siso.original_files o on o.id=r.original_file_id
    cross join lateral jsonb_array_elements(a.body->'pages') as page(value)
    where r.id='{run_id}' and r.status='succeeded' and o.sha256='{source_hash}'
      and a.kind in ('ocr_raw', 'ocr_alto') and page.value->>'page'='{page}'
    """
    result = subprocess.run(
        ["docker", "exec", "-e", "PGCLIENTENCODING=UTF8", "-e", "PGOPTIONS=-c default_transaction_read_only=on",
         container, "psql", "-X", "-U", "siso_admin", "-d", "siso", "-At", "-v", "ON_ERROR_STOP=1", "-c", query],
        check=True, capture_output=True, timeout=30,
    )
    artifacts = {}
    for row in result.stdout.splitlines():
        artifact = json.loads(row)
        kind = artifact["kind"]
        if kind in artifacts or digest(artifact["page"]["xml"].encode()) != artifact["page"]["sha256"]:
            raise ValueError("成果の重複またはXMLハッシュの不一致です")
        artifacts[kind] = artifact
    if set(artifacts) != {"ocr_raw", "ocr_alto"}:
        raise ValueError("原典と既存のOCR生出力・ALTOの組を確認できません")
    return artifacts


def overlap_area(first, second):
    x, y, w, h = first
    px, py, pw, ph = second
    return max(0, min(x + w, px + pw) - max(x, px)) * max(0, min(y + h, py + ph) - max(y, py))


def prepare_page(pdf_source, raw, alto, schema):
    number = alto["page"]
    if raw["page"] != number or number < 1:
        raise ValueError("OCR成果のページが一致しません")
    for item in (raw, alto):
        if digest(item["xml"].encode()) != item["sha256"]:
            raise ValueError("OCR成果のXMLハッシュが一致しません")
    regenerated, _ = convert_bytes(raw["xml"].encode(), number, alto["vertical"], schema)
    if regenerated != alto["xml"].encode():
        raise ValueError("OCR生出力から既存ALTOを再現できません")
    dimensions = (alto["width"], alto["height"])
    lines = dict(inspect_alto(regenerated, number, dimensions, schema))
    scale = alto["renderScale"]
    with closing(pdfium.PdfDocument(pdf_source)) as pdf:
        if number > len(pdf):
            raise ValueError("原典に対象ページがありません")
        with closing(pdf[number - 1]) as page:
            size = page.get_size()
            if not math.isclose(scale, min(300 / 72, 4000 / max(size)), rel_tol=1e-9):
                raise ValueError("保存された倍率が製品OCRの描画条件と一致しません")
            with closing(page.render(scale=scale)) as bitmap:
                image = bitmap.to_pil().convert("RGB")
            render = {"rotation": page.get_rotation(), "pageSizePoints": size, "effectiveDpi": scale * 72}
    if image.size != dimensions:
        raise ValueError("原典の再レンダリング寸法とALTOが一致しません")
    return image, lines, render


def crop_line(image, box, padding_x, padding_y):
    x, y, w, h = box
    if not (0 <= x < x + w <= image.width and 0 <= y < y + h <= image.height):
        raise ValueError("評価対象が原典ページの範囲外です")
    if min(padding_x, padding_y) < 0:
        raise ValueError("余白は非負で指定してください")
    origin = (max(0, x - padding_x), max(0, y - padding_y))
    crop = (*origin, min(image.width, x + w + padding_x), min(image.height, y + h + padding_y))
    return image.crop(crop), origin


def display_crop(source, origin, target, display):
    x, y, w, h = target
    lx, ly = x - origin[0], y - origin[1]
    if w < 1 or h < 1 or not (0 <= lx < lx + w <= source.width and 0 <= ly < ly + h <= source.height):
        raise ValueError("評価枠が許可された切り抜き範囲を超えています")
    if display not in {"outline", "markers"}:
        raise ValueError("表示方式が不明です")
    gutter = 10
    result = Image.new("RGB", (source.width + 2 * gutter, source.height + 2 * gutter), "white")
    result.paste(source, (gutter, gutter))
    left, top = lx + gutter, ly + gutter
    right, bottom = left + w - 1, top + h - 1
    draw = ImageDraw.Draw(result)
    if display == "outline":
        draw.rectangle((left, top, right, bottom), outline="blue")
    else:
        for xx in (left, right):
            draw.line((xx, 2, xx, gutter - 2), fill="blue")
            draw.line((xx, result.height - gutter + 1, xx, result.height - 3), fill="blue")
        for yy in (top, bottom):
            draw.line((2, yy, gutter - 2, yy), fill="blue")
            draw.line((result.width - gutter + 1, yy, result.width - 3, yy), fill="blue")
    return result


def verify_crops(directory, provenance, lines, selected, image):
    request_path = directory / "request.json"
    request_bytes = request_path.read_bytes()
    source = json.loads((directory / "provenance.json").read_bytes())
    if source != dict(provenance, requestSha256=digest(request_bytes)):
        raise ValueError("評価対象の版、原典、OCR成果、リクエストが一致しません")
    manifest_path = directory / "manifest.json"
    if manifest_path.exists():
        for name, checksum in json.loads(manifest_path.read_bytes()).items():
            if sha256_hex(directory / name) != checksum:
                raise ValueError(f"評価入力のハッシュが一致しません: {name}")
    request = json.loads(request_bytes)
    regions = {row["id"]: row for row in request["regions"]}
    if set(regions) != set(selected) or len(request["regions"]) != len(regions):
        raise ValueError("評価領域が一致しません")
    geometry = {}
    for key, region in regions.items():
        crop_path = directory / region["image"]
        if (region["page"] != provenance["page"] or region.get("altoBox", region["box"]) != lines[key]["box"]
                or region["ocr"] != lines[key]["ocr"] or sha256_hex(crop_path) != region["cropSha256"]):
            raise ValueError(f"原典参照または切り抜きのハッシュが一致しません: {key}")
        with Image.open(crop_path) as preview:
            x, y, w, h = region["box"]
            ox, oy = region["cropOrigin"]
            lx, ly = x - ox, y - oy
            cw, ch = region.get("cropSize", preview.size)
            if not (0 <= lx and lx + w <= cw and 0 <= ly and ly + h <= ch
                    and 0 <= ox < ox + cw <= image.width and 0 <= oy < oy + ch <= image.height):
                raise ValueError(f"切り抜きから元ページに戻れません: {key}")
            if "display" in region:
                source_crop = image.crop((ox, oy, ox + cw, oy + ch))
                expected = display_crop(source_crop, (ox, oy), region["box"], region["display"])
                if preview.size != expected.size or preview.tobytes() != expected.tobytes():
                    raise ValueError(f"原典画素と表示の照合に失敗しました: {key}")
                margin = (preview.width - cw) // 2
                displayed = preview.crop((margin, margin, margin + cw, margin + ch))
                changed = ImageChops.difference(source_crop, displayed).convert("L")
                dark = source_crop.convert("L").point(lambda value: 255 if value < 128 else 0)
                overwritten_dark = sum(ImageChops.multiply(changed, dark).histogram()[1:])
            elif preview.crop((lx + 1, ly + 1, lx + w - 1, ly + h - 1)).tobytes() != (
                    image.crop((x + 1, y + 1, x + w - 1, y + h - 1)).tobytes()):
                raise ValueError(f"原典の画素との照合に失敗しました: {key}")
            crop_box = (ox, oy, cw, ch)
            geometry[key] = {
                "crop": crop_box,
                "neighborIntrusions": {
                    other: {"cropOverlapPixels": area, "targetOverlapPixels": overlap_area(region["box"], line["box"])}
                    for other, line in lines.items()
                    if other != key and (area := overlap_area(crop_box, line["box"])) > 0
                },
            }
            if "display" in region:
                geometry[key]["changedSourcePixels"] = sum(changed.histogram()[1:])
                geometry[key]["overwrittenDarkSourcePixels"] = overwritten_dark
    return source, request, regions, geometry


def record_response(directory, response_path, provenance, lines, selected, image):
    source, request, regions, _ = verify_crops(directory, provenance, lines, selected, image)
    approval = json.loads((directory / "transfer-before.json").read_bytes())
    if (approval["page"] != provenance["page"] or approval["requestSha256"] != source["requestSha256"]
            or set(approval["allowedRegions"]) != set(selected)):
        raise ValueError("承認済みの送信前記録と評価対象が一致しません")
    response_bytes = response_path.read_bytes()
    response = json.loads(response_bytes)
    if isinstance(response, dict):
        response = response.get(str(provenance["page"]))
    if not isinstance(response, list):
        raise ValueError("評価応答は領域の配列が必要です")
    decisions = {}
    for row in response:
        decisions[validate_decision(row, regions, decisions)] = row
    if decisions.keys() != regions.keys():
        raise ValueError("判定がない評価対象があります")
    write_json(directory / "evaluation.artifact.json", {
        "kind": "ocr_quality_evaluation", "recordedAt": datetime.now(timezone.utc).isoformat(),
        "evaluator": "Codex image input; exact model version unavailable",
        "promptVersion": request["promptVersion"], "source": source,
        "responseSha256": digest(response_bytes), "transferRecord": "transfer-before.json",
        "regions": [dict(regions[key], **row) for key, row in decisions.items()],
        "referenceMetrics": {"status": "not_computed", "reason": "independently_verified_reference_unavailable"},
    })
    print(json.dumps({"regions": len(regions), "coordinateRoundTrips": len(regions),
                      "statuses": {key: row["status"] for key, row in decisions.items()}}))


def main():
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument("pdf", type=Path)
    cli.add_argument("--container", required=True)
    cli.add_argument("--run", type=UUID, required=True)
    cli.add_argument("--page", type=int, required=True)
    cli.add_argument("--output", type=Path)
    cli.add_argument("--lines", nargs="+")
    cli.add_argument("--response", type=Path)
    cli.add_argument("--verify", action="store_true")
    cli.add_argument("--padding-x", type=int, default=8)
    cli.add_argument("--padding-y", type=int, default=8)
    cli.add_argument("--display", choices=("outline", "markers"))
    cli.add_argument("--target", action="append", default=[], metavar="LINE=X,Y,W,H")
    cli.add_argument("--xsd", type=Path, default=Path(".data/xsd"))
    args = cli.parse_args()
    if bool(args.output) != bool(args.lines) or args.page < 1 or ((args.response or args.verify) and not args.output):
        cli.error("ページは1以上。切り抜きには --output と --lines の両方が必要です")
    if min(args.padding_x, args.padding_y) < 0:
        cli.error("余白は0以上を指定してください")
    targets = {}
    for arg in args.target:
        key, separator, coordinates = arg.partition("=")
        try:
            target = tuple(map(int, coordinates.split(",")))
        except ValueError:
            cli.error("派生矩形は LINE=X,Y,W,H で指定してください")
        if not separator or not args.display or key not in (args.lines or []) or len(target) != 4 or key in targets:
            cli.error("派生矩形は指定行ごとに --display とともに一度だけ指定してください")
        targets[key] = target
    source_hash = sha256_hex(args.pdf)
    artifacts = load_artifacts(args.container, args.run, source_hash, args.page)
    raw, alto = (artifacts[kind]["page"] for kind in ("ocr_raw", "ocr_alto"))
    if raw["page"] != args.page or alto["page"] != args.page:
        raise ValueError("許可対象ページと既存成果のページが一致しません")
    schema = schema_from_files(args.xsd / "alto-4-4.xsd", args.xsd / "xlink.xsd")
    dimensions = (alto["width"], alto["height"])
    image, lines, _ = prepare_page(str(args.pdf), raw, alto, schema)
    if not args.lines:
        print(json.dumps({key: value["box"] for key, value in lines.items()}))
        return
    if len(args.lines) != len(set(args.lines)) or set(args.lines) - lines.keys():
        cli.error("存在する行IDを重複なしで指定してください")
    provenance = {
        "run": str(args.run), "sourceSha256": source_hash, "page": args.page, "dimensions": list(dimensions),
        "renderScale": alto["renderScale"], "coordinateBasis": "original_rendered_page_pixels",
        "artifacts": {kind: {"id": info["artifact"], "version": info["version"], "sha256": info["page"]["sha256"]}
                      for kind, info in artifacts.items()},
    }
    if args.display:
        provenance["renderedPageRgbSha256"] = digest(image.tobytes())
    if args.response:
        record_response(args.output, args.response, provenance, lines, args.lines, image)
        return
    if args.verify:
        _, _, _, geometry = verify_crops(args.output, provenance, lines, args.lines, image)
        print(json.dumps(geometry))
        return
    args.output.mkdir(parents=True, exist_ok=False)
    regions = []
    for line_id in args.lines:
        line = lines[line_id]
        x, y, w, h = line["box"]
        preview, origin = crop_line(image, line["box"], args.padding_x, args.padding_y)
        target = targets.get(line_id, line["box"])
        region = {"id": line_id, "page": args.page, **line}
        if args.display:
            region.update(altoBox=line["box"], box=target, cropSize=preview.size, display=args.display)
            preview = display_crop(preview, origin, target, args.display)
        else:
            local = (x - origin[0], y - origin[1])
            ImageDraw.Draw(preview).rectangle((*local, local[0] + w - 1, local[1] + h - 1), outline="blue")
        filename = f"{line_id}.png"
        preview.save(args.output / filename)
        regions.append(dict(region, image=filename, cropOrigin=origin, cropSha256=sha256_hex(args.output / filename)))
    prompt = PROMPT
    prompt_version = PROMPT_VERSION
    if args.display:
        prompt = PROMPT.replace("青枠", "評価枠") + (
            "\n評価枠は、画像内の青い四角または白い外周にある青い目印の投影で示します。"
            "box は評価対象の元ページ矩形、cropOrigin と cropSize は写真部分（白い外周を除く）の位置と寸法です。"
        )
        prompt_version += "-frame-v1"
    write_json(args.output / "request.json", {"promptVersion": prompt_version, "prompt": prompt, "regions": regions})
    write_json(args.output / "provenance.json",
               dict(provenance, requestSha256=sha256_hex(args.output / "request.json")))
    if args.display:
        write_json(args.output / "manifest.json",
                   {path.name: sha256_hex(path) for path in sorted(args.output.iterdir())})


if __name__ == "__main__":
    main()
