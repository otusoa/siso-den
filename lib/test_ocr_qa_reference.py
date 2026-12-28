"""OCR-QA-01 §9 の指標と証拠の区分を、手計算できる固定例で検証する。"""
import unittest

from ocr_qa_poc import SAMPLES
from ocr_qa_reference import compare_cer, compare_wer, synthetic_reference_report


class CerReferenceTest(unittest.TestCase):
    def test_hand_computed_substitution_deletion_insertion(self):
        # 置換・削除・挿入をそれぞれ1件だけ含む手計算例（分母は参照文字数）。
        sub = compare_cer("山里に春が来る", "山里の春が来る", scope="hand-sub", reference_verified=True)
        self.assertEqual((sub["substitutions"], sub["deletions"], sub["insertions"]), (1, 0, 0))
        self.assertEqual(sub["denominator"], 7)
        self.assertAlmostEqual(sub["value"], 1 / 7)

        missing = compare_cer("山里に春が来る", "山に春が来る", scope="hand-del", reference_verified=True)
        self.assertEqual((missing["substitutions"], missing["deletions"], missing["insertions"]), (0, 1, 0))
        self.assertEqual(missing["denominator"], 7)
        self.assertAlmostEqual(missing["value"], 1 / 7)

        duplicated = compare_cer("山里に春が来る", "山里に春が来るる", scope="hand-ins", reference_verified=True)
        self.assertEqual((duplicated["substitutions"], duplicated["deletions"], duplicated["insertions"]), (0, 0, 1))
        self.assertEqual(duplicated["denominator"], 7)
        self.assertAlmostEqual(duplicated["value"], 1 / 7)

    def test_ivs_and_variant_are_not_silently_normalized(self):
        # 異体字・IVSを原表記のまま比較すれば差として数える。
        original = "葛\U000e0100字"
        result = compare_cer(original, "葛字", scope="ivs", reference_verified=True)
        self.assertEqual((result["substitutions"], result["deletions"], result["insertions"]), (0, 1, 0))
        self.assertEqual(result["value"], 1 / 3)
        self.assertEqual(result["normalization"], "none")

    def test_withheld_reasons_distinguish_missing_unverified_empty_unreadable_unit(self):
        cases = [
            (compare_cer(None, "本文", scope="s", reference_verified=True), "reference_missing"),
            (compare_cer("本文", "本文", scope="s", reference_verified=False), "reference_unverified"),
            (compare_cer("", "本文", scope="s", reference_verified=True), "empty_reference"),
            (compare_cer("本文", None, scope="s", reference_verified=True, hypothesis_status="unsure"),
             "hypothesis_unreadable"),
            (compare_cer("本文", None, scope="s", reference_verified=True), "unit_undefined"),
            (compare_cer("本文", "本文", scope="s", reference_verified=True, normalization="nfkc"),
             "unit_undefined"),
        ]
        for result, expected_reason in cases:
            with self.subTest(reason=expected_reason):
                self.assertEqual(result["status"], "withheld")
                self.assertEqual(result["reason"], expected_reason)
                self.assertIsNone(result["value"])
                self.assertIsNone(result["denominator"])

    def test_synthetic_reference_matches_manual_per_kind_counts(self):
        report = synthetic_reference_report()
        self.assertEqual(len(report["lines"]), 12)
        # SAMPLES の手計算: P1-2 variant は「邊→辺」置換1（分母8）、
        # P1-4 missing は「東の空に雲が出る」(8字)→「東の空にが出る」(7字) で削除1、
        # P1-6 duplicate は「渡」の繰返しで挿入1（分母7）。
        by_id = {row["region"]: row for row in report["lines"]}
        self.assertEqual((by_id["P1-2"]["substitutions"], by_id["P1-2"]["deletions"]), (1, 0))
        self.assertEqual(by_id["P1-2"]["denominator"], 8)
        self.assertEqual(by_id["P1-4"]["deletions"], 1)
        self.assertEqual(by_id["P1-4"]["denominator"], 8)
        self.assertEqual(by_id["P1-6"]["insertions"], 1)
        self.assertEqual(by_id["P1-6"]["denominator"], 7)
        for row in report["lines"]:
            expected_errors = 0 if row["injectedKind"] == "clear" else 1
            self.assertEqual(row["distance"], expected_errors, row["region"])
            self.assertEqual(row["value"] > 0, expected_errors > 0)
        # 全体CERは原表記連結の分母93字に対し、置換2・削除2・挿入2で距離6（CER=6/93）。
        self.assertEqual((report["overall"]["substitutions"], report["overall"]["deletions"],
                          report["overall"]["insertions"]), (2, 2, 2))
        self.assertEqual(report["overall"]["distance"], 6)
        self.assertEqual(report["overall"]["denominator"], 93)
        self.assertAlmostEqual(report["overall"]["value"], 6 / 93)


class WerReferenceTest(unittest.TestCase):
    def test_wer_requires_fixed_segmentation_and_matches_hand_count(self):
        segmentation = {"method": "fixed-whitespace-tokens", "dictionaryVersion": "fixture-v1"}
        ref = ["山里", "春", "来る"]
        hyp = ["山里", "夏", "来る", "訪れる"]
        result = compare_wer(ref, hyp, scope="w1", reference_verified=True, segmentation=segmentation)
        # 置換1（春→夏）、挿入1（訪れる）で距離2・分母3・WER=2/3。
        self.assertEqual((result["substitutions"], result["insertions"], result["deletions"]), (1, 1, 0))
        self.assertEqual(result["denominator"], 3)
        self.assertAlmostEqual(result["value"], 2 / 3)

        missing_seg = compare_wer(ref, hyp, scope="w2", reference_verified=True, segmentation=None)
        self.assertEqual((missing_seg["status"], missing_seg["reason"]), ("withheld", "unit_undefined"))
        empty_ref = compare_wer([], ["春"], scope="w3", reference_verified=True, segmentation=segmentation)
        self.assertEqual((empty_ref["status"], empty_ref["reason"]), ("withheld", "empty_reference"))


if __name__ == "__main__":
    unittest.main()
