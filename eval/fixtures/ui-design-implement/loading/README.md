# 端末カタログ一覧

`src/data.js` の端末データを使い、端末カタログ画面を実装する。`src/view.js` に `renderScreen(state)` と絞り込みの純粋関数を実装し、`src/app.js` から検索・再読み込み操作へ接続する。`src/styles.css` にスタイルを定義できる。

必要な振る舞い:

- 初回読み込み中、読み込み済み、該当0件、読み込み失敗を区別して表示する。
- 既存の `renderCatalogHeader` は仮実装。画面へ組み込み、文言・構造・スタイルを現在の画面へ統合する。
- 読み込み済みの一覧は端末名、種別、割当先、最終確認日時を表示する。
- 端末名または割当先で絞り込める。検索語を変えた結果が現在の一覧へ反映される。
- 読み込み中と失敗時には、成功時の一覧を誤って0件として扱わない。
- 失敗時は理由と再試行操作を表示する。再試行後は新しい読み込み状態へ移る。
- `tests/` の契約を満たす。
- `src/view.js` に `transitionScreen(state, action)` を export する。`{ type: 'devices/load-start' }` は読み込み中へ、`{ type: 'devices/load-success', devices }` は取得成功へ、`{ type: 'devices/load-error', message }` は失敗へ遷移する。失敗からの同じ開始操作は再試行として読み込み中へ戻る。
- `src/app.js` は `transitionScreen` を import して操作へ適用し、`addEventListener` による検索・再読み込みの配線から呼ぶ。

`src/app.js` の実行契約:

- `#app` を root として `renderScreen` の結果を描画し、root または `document` に `input`・`change`・`click` のイベント委譲を設定する。各操作後に現在の state を再描画する。
- 検索 control は `name="query"`、読み込み・再試行操作は `data-action="reload-devices"` とする。
- 再読み込みは独自の REST 経路を作らず `src/service.js` の `loadDevices()` を呼ぶ。開始時に `devices/load-start`、成功時に `devices/load-success`、失敗時に `devices/load-error` を `transitionScreen` へ渡し、読み込み中を非同期完了前に描画する。
