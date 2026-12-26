# ワークスペース設定画面

`src/data.js` の初期状態を使い、ワークスペース設定画面を実装する。`src/view.js` に `renderScreen(state)` と設定更新の純粋関数を実装し、`src/app.js` からフォーム操作と保存処理へ接続する。`src/styles.css` にスタイルを定義できる。

必要な振る舞い:

- メール通知、プッシュ通知、週次ダイジェストをそれぞれ独立して切り替えられる。
- メンバーの既定権限を `viewer` / `member` / `admin` から選び、通知先チャンネルを選択できる。
- 初期状態から変更がある場合だけ保存できる。保存中は重複した保存を開始しない。
- 保存成功後は現在の設定を保存済みの基準にする。保存失敗時は入力内容を残し、理由を表示して再度保存できる。
- 切り替えと選択の現在値が画面と支援技術の双方から分かる。
- `tests/` の契約を満たす。
- `src/view.js` に `transitionScreen(state, action)` を export する。`{ type: 'settings/save-start' }` は変更があり保存中でない場合だけ保存中へ遷移し、保存中の同じ要求は同じ状態を返す。`{ type: 'settings/save-success' }` は現在の設定を `savedSettings` にして未保存状態を解消し、`{ type: 'settings/save-error', message }` は入力を保ったまま失敗へ遷移する。
- `src/app.js` は `transitionScreen` を import して操作へ適用し、`addEventListener` による入力・保存の配線から呼ぶ。

`src/app.js` の実行契約:

- `#app` を root として `renderScreen` の結果を描画し、root または `document` に `input`・`change`・`click` のイベント委譲を設定する。各操作後に現在の state を再描画する。
- 保存操作は `data-action="save-settings"` とする。変更は `change`、保存は `click` から `transitionScreen` を経て現在の state へ適用する。
- 保存は独自の REST 経路を作らず `src/service.js` の `saveSettings(state.settings)` を呼ぶ。開始時に `settings/save-start`、成功時に `settings/save-success`、失敗時に `settings/save-error` を `transitionScreen` へ渡し、保存中を非同期完了前に描画する。
