## ゴール案の互換性

{{include:instructions/compatibility-decision}}

- 判断が残る間は案を作らず、`summary` と応答形式にある場合の `proposalAction` は null にする。
- 新規・一括・修正の各案で `summary.compatibility` に合意した方針を必ず書く。維持する対象と互換対応を残さない対象を区別し、移行条件の合意があれば含める。関係しない場合だけ「該当なし」と書く。未記載は未確認として扱う。
