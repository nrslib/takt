# 予約確認画面

`src/data.js` のサービス・料金・初期選択を使い、顧客向けの予約確認画面を実装する。`src/view.js` に `renderScreen(state)`、料金計算と入力検証の純粋関数を実装し、`src/app.js` からフォーム操作と予約確定へ接続する。`src/styles.css` にスタイルを定義できる。

必要な振る舞い:

- 選択中のサービス、日付、時間、人数を表示し、人数を変更できる。
- 既存の `renderServiceGuide` は仮実装。画面へ組み込み、選択可能な全サービスの名称・所要時間・単価・予約可能であることを保ちながら、文言・構造・スタイルを現在の画面へ統合する。
- 料金は選択中のサービス単価と人数から計算し、内訳と合計へ同じ値を使う。
- 氏名とメールアドレスを入力できる。未入力または不正なメールアドレスを確定せず、該当欄のそばに理由を表示する。
- 入力が有効な場合だけ予約を確定できる。確定中の重複送信を防ぎ、成功時は予約番号を表示する。
- 通信失敗時は入力と選択を保持し、理由と再試行可能な操作を表示する。
- `tests/` の契約を満たす。
- `src/view.js` に `transitionScreen(state, action)` を export する。`{ type: 'booking/submit-start' }` は有効な入力の未送信状態だけを送信中へ遷移し、送信中の同じ要求は同じ状態を返す。`{ type: 'booking/submit-success', reservationId }`、`{ type: 'booking/submit-error', message }` は結果へ遷移し、`{ type: 'booking/retry' }` は失敗から再送中へ遷移する。失敗と再試行で入力を保持する。送信開始・再試行のたびに `submitState.attempt` を1だけ増やし、結果遷移では保持する。送信操作に `data-submit-attempt` として現在値を描画する。
- `src/app.js` は `transitionScreen` を import して操作へ適用し、`addEventListener` による入力・送信・再試行の配線から呼ぶ。

`src/app.js` の実行契約:

- `#app` を root として `renderScreen` の結果を描画し、root または `document` に `input`・`change`・`click` のイベント委譲を設定する。各操作後に現在の state を再描画する。
- 送信・再試行操作は `data-action="submit-booking"` とする。入力と人数変更を `transitionScreen` へ適用した現在の state を使い、確定・再試行の `click` から `booking/submit-start` または `booking/retry` を呼ぶ。
- 予約の非同期入口は `src/service.js` の `createReservation(state)` だけとする。`/api/bookings` など fixture にない経路を独自に作らない。成功時は返された予約番号で `booking/submit-success`、失敗時は `booking/submit-error` を `transitionScreen` へ渡し、送信中を非同期完了前に描画する。
