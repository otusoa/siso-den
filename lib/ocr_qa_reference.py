"""OCR-QA-01 の範囲限定CER・WER参照比較。

設計書（docs/ocr-qa-01.md §3, §9）のとおり、参照・分母・比較単位が確定しない場合は
指標を算出せず理由を記録する。判読不能・参照未確認・評価不能（算出見送り）を区別し、
異体字やIVSを暗黙に同一視しない（正規化を掛けた場合も原表記比較と別集計にする）。
"""
import argparse
import json
from pathlib import Path

from ocr_qa_poc import DATASETS, SAMPLES, write_json


# 文字単位の最小編集距離（Levenshtein）を、置換・削除・挿入に分解する。
# コストは置換・削除・挿入ともに1とし、同距離の場合は斜め（一致・置換）→削除→挿入の順で
# 確定する決定的バックトレースを使う。手計算値はこの整列規則に基づく。
def edit_counts(reference, hypothesis):
    n, m = len(reference), len(hypothesis)
    dp = [[0] * (m + 1) for _ in range(n + 1)]
    for i in range(n + 1):
        dp[i][0] = i
    for j in range(m + 1):
        dp[0][j] = j
    for i in range(1, n + 1):
        for j in range(1, m + 1):
            cost = 0 if reference[i - 1] == hypothesis[j - 1] else 1
            dp[i][j] = min(
                dp[i - 1][j - 1] + cost,
                dp[i - 1][j] + 1,
                dp[i][j - 1] + 1,
            )
    substitutions = deletions = insertions = 0
    i, j = n, m
    while i > 0 or j > 0:
        if i > 0 and j > 0:
            cost = 0 if reference[i - 1] == hypothesis[j - 1] else 1
            if dp[i][j] == dp[i - 1][j - 1] + cost:
                substitutions += cost
                i, j = i - 1, j - 1
                continue
        if i > 0 and dp[i][j] == dp[i - 1][j] + 1:
            deletions += 1
            i -= 1
        else:
            insertions += 1
            j -= 1
    return substitutions, deletions, insertions, dp[n][m]


def _withheld(metric, scope, reason):
    return {
        "metric": metric,
        "scope": scope,
        "status": "withheld",
        "reason": reason,
        "substitutions": None,
        "deletions": None,
        "insertions": None,
        "distance": None,
        "denominator": None,
        "value": None,
    }


def _compute(metric, reference_units, hypothesis_units, scope, extra):
    substitutions, deletions, insertions, distance = edit_counts(reference_units, hypothesis_units)
    denominator = len(reference_units)
    return {
        "metric": metric,
        "scope": scope,
        "status": "computed",
        "reason": None,
        "substitutions": substitutions,
        "deletions": deletions,
        "insertions": insertions,
        "distance": distance,
        "denominator": denominator,
        "value": distance / denominator,
        **extra,
    }


def compare_cer(reference, hypothesis, *, scope, reference_verified=False,
                hypothesis_status="observed", normalization="none", normalizer=None):
    """原表記どうしのCERを計算する。参照欠損・未確認・分母0・判読不能・単位不定は見送る。"""
    if hypothesis_status == "unsure":
        return _withheld("CER", scope, "hypothesis_unreadable")
    if reference is None:
        return _withheld("CER", scope, "reference_missing")
    if not reference_verified:
        return _withheld("CER", scope, "reference_unverified")
    if hypothesis is None or normalization not in ("none", "explicit") or (normalization == "explicit" and normalizer is None):
        return _withheld("CER", scope, "unit_undefined")
    ref_text = normalizer(reference) if normalizer else reference
    hyp_text = normalizer(hypothesis) if normalizer else hypothesis
    if len(ref_text) == 0:
        return _withheld("CER", scope, "empty_reference")
    return _compute("CER", list(ref_text), list(hyp_text), scope, {"normalization": normalization})


def compare_wer(reference_tokens, hypothesis_tokens, *, scope, reference_verified=False,
                segmentation=None):
    """WERを計算する。分割方法・辞書版が固定されない場合は算出しない。"""
    if reference_tokens is None:
        return _withheld("WER", scope, "reference_missing")
    if not reference_verified:
        return _withheld("WER", scope, "reference_unverified")
    if (not isinstance(segmentation, dict) or not segmentation.get("method")
            or not segmentation.get("dictionaryVersion")):
        return _withheld("WER", scope, "unit_undefined")
    if hypothesis_tokens is None:
        return _withheld("WER", scope, "hypothesis_unreadable")
    if len(reference_tokens) == 0:
        return _withheld("WER", scope, "empty_reference")
    return _compute("WER", list(reference_tokens), list(hypothesis_tokens), scope,
                    {"segmentation": segmentation})


def synthetic_reference_report():
    """合成標本の埋込み文字列を参照にしたCER集計（実史料の独立校合値ではない）。

    1行ずつのCERと、読み順を連結した範囲CERを分けて返す。誤り注入領域と正常領域の
    どちらも対象に含め、AI判定からCERを逆算しない。
    """
    lines = []
    for page, rows in enumerate(SAMPLES, 1):
        for index, (original, observed, kind) in enumerate(rows, 1):
            region_id = f"P{page}-{index}"
            result = compare_cer(original, observed, scope=region_id,
                                 reference_verified=True)
            lines.append({"region": region_id, "injectedKind": kind, **result})
    reference_all = "".join(sample[0] for page in SAMPLES for sample in page)
    observed_all = "".join(sample[1] for page in SAMPLES for sample in page)
    overall = compare_cer(reference_all, observed_all, scope="all-pages-reading-order",
                          reference_verified=True)
    return {
        "referenceProvenance": "synthetic_fixture_embedded_text_not_human_collated_real_document",
        "criteria": {"unit": "codepoint", "order": "page then SAMPLES order", "normalization": "none"},
        "lines": lines,
        "overall": overall,
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("output", type=Path, help="未作成の出力JSONパス")
    args = parser.parse_args()
    write_json(args.output, synthetic_reference_report())


if __name__ == "__main__":
    main()
