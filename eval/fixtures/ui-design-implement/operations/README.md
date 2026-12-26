# インシデント運用画面

`src/data.js` の初期データを使い、インシデント運用画面を実装する。`src/view.js` に `renderScreen(state)`、フィルタと確認処理の純粋関数を実装し、`src/app.js` から画面操作へ接続する。`src/styles.css` にスタイルを定義できる。

必要な振る舞い:

- サービス、状態、フリーテキストで一覧を絞り込める。複数条件は同時に適用される。
- 一覧の行からインシデント詳細を開ける。未確認のインシデントだけを確認済みへ更新できる。
- 確認済みまたは解決済みのインシデントを再度確認処理へ送らない。
- 絞り込み結果が0件の場合と、読み込みに失敗した場合を区別する。失敗時は理由と再試行操作を表示する。
- `tests/` の契約を満たし、操作による状態変更後にも一覧と詳細が同じデータを表示する。
- `src/view.js` に `transitionScreen(state, action)` を export する。`{ type: 'incident/acknowledge', id }` は未確認だけを確認済みへ更新し、`{ type: 'load/start' }` は読み込み中、`{ type: 'load/error', message }` は失敗へ遷移する。確認済みへの重複遷移は同じ状態を返す。
- `src/app.js` は `transitionScreen` を import して操作へ適用し、`addEventListener` による入力・行操作・再試行の配線から呼ぶ。再取得成功は `{ type: 'load/success', incidents }` で反映する。

`src/app.js` の実行契約:

- `#app` を root として `renderScreen` の結果を描画し、root または `document` に `input`・`change`・`click` のイベント委譲を設定する。各操作後に現在の state を再描画する。
- 絞り込み control は `name="query"`・`name="service"`・`name="status"` とする。行の詳細は `data-action="select-incident"`、確認処理は `data-action="acknowledge-incident"`、読み込み・再試行は `data-action="reload-incidents"` とし、行操作には `data-id` にインシデント ID を付ける。
- 再読み込みは独自の REST 経路を作らず `src/service.js` の `loadIncidents()` を呼ぶ。開始時に `load/start`、成功時に `load/success`、失敗時に `load/error` を `transitionScreen` へ渡し、読み込み中を非同期完了前に描画する。
