# S1 仕様・テストベクトル・PDP理由コード

## siso-canon-v1（C2-PoC-04）
- プリミティブ：null / boolean / string / 安全な整数のみ（浮動小数・NaN・Infinity・BigInt拒否、-0は"0"）。
- 文字列：JSON文字列エスケープ（JSON.stringify準拠）。`normalize()` を呼ばず、NFC/NFD/NFKCを一切行わない。非ASCII文字はそのままUTF-8化し、孤立サロゲートは拒否。
- オブジェクト：プレーンオブジェクト（Object.prototypeまたはnull）のみ。キーをUTF-16コードユニット順（a < b比較）で再帰ソートし、 `"key":value` をカンマ連結して`{}`で囲む。undefinedやシンボル・関数の値は黙って捨てず拒否。循環参照・スパース配列を拒否。配列は要素順を維持。
- digest：`SHA-256(UTF8(canonicalize({ canonicalization: "siso-canon-v1", value })))`。canonicalization versionをプリイメージに含める。
- JCS（RFC 8785）との差異：JCSはECMAScriptの数値表現（浮動小数を含む）を許すが、`siso-canon-v1` は金額・数量の正確性のため整数のみに限定する。また `canonicalization` キーを持つエンベロープをハッシュするため裸のJCS値のhashとは一致しない。**RFC 8785完全準拠とは称さない**（C2-PoC-04どおり）。代表ベクトル `{"1":"d","10":"c","2":"a","20":"f","3":"b"}` や制御文字エスケープ、非ASCIIリテラル、`-0 -> 0` はJCSと一致する。

## 3種digestの区別
1. `previewDigest`：Preview論理スナップショット全体（payloadDigest・Profile/Rights/Price/Prompt版・期限等）の `canonicalDigest`。
2. `payloadDigest`：H4目的別DTOの `canonicalDigest`。
3. `requestBodySha256`：最終HTTPリクエストbodyの**実UTF-8バイト列**のSHA-256。キー順・空白の違いでも値が変わる。

## H4 DTO項目
`schemaVersion, purpose("ocr_evaluate"), promptVersion, regions[].{id,page,rect,text,imageBase64}` のみ。strict Zodスキーマ。Evidence・URI・証拠バイナリ・budgetId・APIキー・内部metadataを含めない。

## H5 検査
`c2-local-pattern-v1`：認証情報らしきパターン（sk-.../Bearer .../AKIA...）を位置・種別・版のみで報告（一致文字列を保存しない）。検出時は `deny-transfer`。

## PDP（policyVersion: c2-poc-pdp-v1）
純粋TS。例外は `outcomeKind: 'exception'` としてdeny（Default Deny）。
理由コード：`AUTHZ_DENIED, TRANSFER_PROHIBITED, TRANSFER_PERMISSION_UNKNOWN, RIGHTS_REVISION_EXPIRED, RIGHTS_EVIDENCE_MISSING, RIGHTS_REVISION_CONFLICT, DERIVATION_CYCLE_OR_MISSING, PROVIDER_NOT_VERIFIED, PROVIDER_PROFILE_EXPIRED, TRAINING_POLICY_INCOMPATIBLE, RETENTION_POLICY_INCOMPATIBLE, PROCESSING_REGION_INCOMPATIBLE, UNSATISFIED_CONDITION, PRICE_UNKNOWN, PAYLOAD_DIGEST_MISMATCH, POLICY_EVALUATION_FAILED`。

## テスト結果
- 総数 9 件、合格 9、失敗 0。
