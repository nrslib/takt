```markdown
# コーディングレビュー

{{include:output-contracts/base-review-result}}

## サマリー
{1-2文でレビュー結果を要約}

## 契約入口チェック
ID、名前、メタデータ、設定、環境変数、外部出力形式の追加・変更がある場合は記載する。次の変更についても該当する比較を一つずつ記録する。

- 既存操作と同じ条件を保つ要件では、同じ事前状態で「既存は拒否・変更後は許可」と「既存は許可・変更後は拒否」をそれぞれ調べる。片方だけが許可する実例は同等性への反例である。要件が明示的にその差を許していない限り、それぞれの原因を今回の指摘に記載する。
  - 対象の特定に引数が追加された場合は、元の検索で候補が0件・1件・複数件の各状態について、既存と変更後の可否を判定箇所とともに示す。元の検索が複数候補を理由に拒否するなら、追加情報で1件に絞って処理できても拒否条件を維持したことにはならない。
  - 別の操作の処理を流用した場合は、その呼び出し元固有の拒否条件が加わっていないか調べる。所有・担当関係を保ったまま、その操作の利用資格や有効状態だけが変わった場合も比較する。
- 同じ管理範囲で複数の対象を個別に操作できる場合は、Aの外部処理が結果未確定のまま復旧待ちになる経路を調べる。その状態でBを確定・取り消す各入口から、対象別の処理に入る前の共通の早期終了までたどる。保留中の先頭の1件を選ぶ条件や拒否判定がBの識別子に限定されているかを示す。
- 文書更新が要件なら、メタデータの欠損や破損で対象を特定できない場合の制限を実装から逆引きする。通常の対象にも制限が及ぶ範囲と例外を、各言語の文書が記す保証と対にする。実装の制限が妥当でも、利用者に通常どおり使えると誤認させる説明は文書の修正事項とする。

実在する状態で要件と結果が食い違う場合は、その差を認める明示的な例外がない限り今回の指摘に含める。別の要件を満たすこと、テストの期待値、実装上の都合は例外の根拠にならない。

| 入口・経路 | 元要件 | 実装根拠 | テスト根拠 | 判定 | 例外・未確認の根拠 |
|-----------|--------|----------|------------|------|-------------------|
| {通常入口 / 派生条件 / 検証 / 評価 / 出力 / 再注入など} | {要件} | `src/file.ts:42` | `src/file.test.ts:10` | ✅/❌/⚠️ | {なし / 根拠} |

{{include:output-contracts/base-review-non-finding-concerns}}

## 今回の指摘（new）
| # | finding_id | 重大度 | 場所 | 問題 | 影響 | 根拠 | 修正案 |
|---|------------|--------|------|------|------|------|--------|
| 1 | CODE-NEW-src-file-L42 | High / Medium / Low | `src/file.ts:42` | {問題} | {影響} | {file:line または再現可能な証拠} | {修正案} |

{{include:output-contracts/base-review-persists}}
{{include:output-contracts/base-review-carry-over-findings}}
| 1 | CODE-PERSIST-src-file-L77 | `src/file.ts:77` | `src/file.ts:77` | {未解消の問題} | {修正案} |

## 解消済み（resolved）
| finding_id | 元の期待結果 | 解消根拠 |
|------------|--------------|----------|
| CODE-RESOLVED-src-file-L10 | {元 finding の受入条件} | `src/file.ts:10` で解消 |

{{include:output-contracts/base-review-adjudicated-out-of-scope}}
{{include:output-contracts/base-review-reopened-findings}}
| 1 | CODE-REOPENED-src-file-L55 | 直前の裁定: 解消済み | 修正で再発 | `src/file.ts:55` | {再発した問題} | {修正案} |

{{include:output-contracts/base-review-reopened}}
## 検証証跡
- 差分確認: {確認内容}
- ビルド: {結果。未確認ならその旨}
- テスト: {結果。未確認ならその旨}

{{include:output-contracts/base-review-rescan-evidence}}

## REJECT判定条件
{{include:output-contracts/base-review-rejection-gate-only-when}}
- `finding_id` なしの指摘は無効
```

**認知負荷軽減ルール:**
- APPROVE → サマリー + 検証証跡 + 影響経路の確認証跡と、必要な場合のみ契約入口チェック・指摘にしなかった懸念
- REJECT → 確認済みの指摘をすべて表で記載し、同じ原因の場所は集約
{{include:output-contracts/base-review-adjudicated-out-of-scope-reporting}}
