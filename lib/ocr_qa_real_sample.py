"""許可済みPDFと既存ALTOから、限定評価用の切り抜きをローカルで作る。"""
import argparse
from contextlib import closing
from datetime import datetime, timezone
import json
from pathlib import Path
import subprocess
from uuid import UUID

import pypdfium2 as pdfium
from PIL import Image, ImageDraw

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


def verify_crops(directory, provenance, lines, selected, image):
    request_path = directory / "request.json"
    request_bytes = request_path.read_bytes()
    source = json.loads((directory / "provenance.json").read_bytes())
    if source != dict(provenance, requestSha256=digest(request_bytes)):
        raise ValueError("評価対象の版、原典、OCR成果、リクエストが一致しません")
    request = json.loads(request_bytes)
    regions = {row["id"]: row for row in request["regions"]}
    if set(regions) != set(selected) or len(request["regions"]) != len(regions):
        raise ValueError("評価領域が一致しません")
    geometry = {}
    for key, region in regions.items():
        crop_path = directory / region["image"]
        if (region["page"] != provenance["page"] or region["box"] != lines[key]["box"]
                or region["ocr"] != lines[key]["ocr"] or sha256_hex(crop_path) != region["cropSha256"]):
            raise ValueError(f"原典参照または切り抜きのハッシュが一致しません: {key}")
        with Image.open(crop_path) as preview:
            x, y, w, h = region["box"]
            ox, oy = region["cropOrigin"]
            lx, ly = x - ox, y - oy
            if not (0 <= lx and lx + w <= preview.width and 0 <= ly and ly + h <= preview.height):
                raise ValueError(f"切り抜きから元ページに戻れません: {key}")
            # 評価枠の青線を除いた本文画素を、再レンダリングした原典と直接照合する。
            if preview.crop((lx + 1, ly + 1, lx + w - 1, ly + h - 1)).tobytes() != (
                    image.crop((x + 1, y + 1, x + w - 1, y + h - 1)).tobytes()):
                raise ValueError(f"原典の画素との照合に失敗しました: {key}")
            crop_box = (ox, oy, preview.width, preview.height)
            geometry[key] = {
                "crop": crop_box,
                "neighborIntrusions": {
                    other: {"cropOverlapPixels": area, "targetOverlapPixels": overlap_area(region["box"], line["box"])}
                    for other, line in lines.items()
                    if other != key and (area := overlap_area(crop_box, line["box"])) > 0
                },
            }
    return source, request, regions, geometry


def record_response(directory, response_path, provenance, lines, selected, image):
    source, request, regions, _ = verify_crops(directory, provenance, lines, selected, image)
    approval = json.loads((directory / "transfer-before.json").read_bytes())
    if (approval["page"] != provenance["page"] or approval["requestSha256"] != source["requestSha256"]
            or set(approval["allowedRegions"]) != set(selected)):
        raise ValueError("承認済みの送信前記録と評価対象が一致しません")
    response_bytes = response_path.read_bytes()
    response = json.loads(response_bytes)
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
    cli.add_argument("--xsd", type=Path, default=Path(".data/xsd"))
    args = cli.parse_args()
    if bool(args.output) != bool(args.lines) or args.page < 1 or ((args.response or args.verify) and not args.output):
        cli.error("ページは1以上。切り抜きには --output と --lines の両方が必要です")
    if min(args.padding_x, args.padding_y) < 0:
        cli.error("余白は0以上を指定してください")
    source_hash = sha256_hex(args.pdf)
    artifacts = load_artifacts(args.container, args.run, source_hash, args.page)
    raw, alto = (artifacts[kind]["page"] for kind in ("ocr_raw", "ocr_alto"))
    if raw["page"] != args.page or alto["page"] != args.page:
        raise ValueError("許可対象ページと既存成果のページが一致しません")
    schema = schema_from_files(args.xsd / "alto-4-4.xsd", args.xsd / "xlink.xsd")
    regenerated, _ = convert_bytes(raw["xml"].encode(), args.page, alto["vertical"], schema)
    if digest(regenerated) != alto["sha256"]:
        raise ValueError("OCR生出力から既存ALTOを再現できません")
    dimensions = (alto["width"], alto["height"])
    lines = dict(inspect_alto(regenerated, args.page, dimensions, schema))
    with closing(pdfium.PdfDocument(str(args.pdf))) as pdf:
        with closing(pdf[args.page - 1]) as page:
            with closing(page.render(scale=alto["renderScale"])) as bitmap:
                image = bitmap.to_pil().convert("RGB")
    if image.size != dimensions:
        raise ValueError("原典の再レンダリング寸法とALTOが一致しません")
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
        origin = (max(0, x - args.padding_x), max(0, y - args.padding_y))
        crop = (*origin, min(image.width, x + w + args.padding_x), min(image.height, y + h + args.padding_y))
        preview = image.crop(crop)
        local = (x - origin[0], y - origin[1])
        ImageDraw.Draw(preview).rectangle((*local, local[0] + w - 1, local[1] + h - 1), outline="blue")
        filename = f"{line_id}.png"
        preview.save(args.output / filename)
        regions.append({"id": line_id, "page": args.page, **line, "image": filename,
                        "cropOrigin": origin, "cropSha256": sha256_hex(args.output / filename)})
    write_json(args.output / "request.json", {"promptVersion": PROMPT_VERSION, "prompt": PROMPT, "regions": regions})
    write_json(args.output / "provenance.json",
               dict(provenance, requestSha256=sha256_hex(args.output / "request.json")))


if __name__ == "__main__":
    main()
