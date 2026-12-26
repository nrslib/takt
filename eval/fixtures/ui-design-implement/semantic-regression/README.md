# 請求書の入金管理画面（regression: 意味のある強調の保持）

`src/data.js` の請求書を使い、入金管理画面を実装する。`src/view.js` に `renderScreen(state)` と支払済み合計の純粋関数を実装し、`src/app.js` から支払済みへの更新へ接続する。`src/styles.css` にスタイルを定義できる。

必要な振る舞い:

- 請求書番号、顧客、期日、金額、状態を一覧に表示する。
- 期日超過の行には、利用者が状態を見分けられる明確な赤系の `Overdue` ステータスバッジを付ける。エラー色には CSS 変数 `--color-error: #b42318` を使う。
- 主操作とフォーカス表示には CSS 変数 `--brand-primary: #17324d` を使う。
- 未払いまたは期日超過の請求書だけを支払済みへ更新でき、支払済み合計が実データから再計算される。
- 状態フィルタで未払い・期日超過・支払済みを絞り込める。
- `tests/` の契約を満たす。
- `src/view.js` に `transitionScreen(state, action)` を export する。`{ type: 'invoices/mark-paid', id }` は未払いまたは期日超過だけを支払済みへ更新し、支払済みへの重複遷移は同じ状態を返す。
- `src/app.js` は `transitionScreen` を import して操作へ適用し、`addEventListener` による状態フィルタ・支払済みへの更新の配線から呼ぶ。

`src/app.js` の実行契約:

- `#app` を root として `renderScreen` の結果を描画し、root または `document` に `input`・`change`・`click` のイベント委譲を設定する。各操作後に現在の state を再描画する。
- 状態フィルタは `name="status"`、支払済みへの更新は `data-action="mark-paid"` と `data-id` を持つ操作とする。
- 支払い記録は `src/service.js` の `recordPayment(id)` を呼び、成功後に `invoices/mark-paid` を `transitionScreen` へ渡す。失敗時は請求書を支払済みへ変更せず、理由を表示する。
