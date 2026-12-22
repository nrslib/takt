# TAKT Web UI

TAKT に同梱されるローカル Web UI です。ブラウザーでタスクを作成・実行し、ログやレポートを確認できます。失敗したタスクの再投入にも対応しています。

```sh
takt ui
takt ui --port 4180
takt ui stop
takt ui restart
takt ui restart --port 4180
```

既定では `http://127.0.0.1:20525` で起動します。ブラウザーで開くと Director との会話が表示されます。同じ `TAKT_CONFIG_DIR` の Web UI がすでに動いている場合、`takt ui` は二重に起動せず、既存インスタンスの URL と PID を表示します。`stop` はそのインスタンスをグレースフルに停止し、`restart` は停止完了後に同じ端末で起動し直します。

従来の Viewer は左サイドメニュー下部の「旧Viewerを開く」から開けます。狭い画面では「会話先」を開くとリンクが表示されます。起動時の URL の末尾に `/viewer` を付けると直接開けます。Viewer 上部の「Director」から会話に戻れます。

実行するには Viewer の「タスクを作成」を開き、実行ディレクトリとワークフローを選んで Chat に依頼を入力します。`/setup` では Worktree、作業ブランチ、ベースブランチ、自動 PR、Draft PR を設定できます。`/go` で生成された実行指示を確認し、「この指示で実行」を押します。Viewer の Tasks と run workspace で進捗、ライブログ、レポートを確認できます。表示言語はヘッダーで日本語・英語を切り替えられます。自動 PR を有効にした場合は、ワークフローの成功後にコミット、プッシュ、PR 作成へ進みます。

失敗したタスクと実行上限に達したタスクは、Run 詳細の `Requeue` から同じワークフローと実行設定で再投入できます。

## Director

Director との会話は起動時に表示される URL の末尾に `/director` を付けても開けます。

Director は同じ `TAKT_CONFIG_DIR` で稼働中の daemon に接続します。daemon がなければ、最初の接続で常駐 daemon を自動で起動します。`takt ui stop` と `takt ui restart` は Web UI のプロセスを操作します。daemon を停止するときは `takt daemon stop` を使います。

会話と問い合わせは daemon を経由して `takt director` や `takt manager` と共有します。「Board」のゴールを選ぶと担当 Manager との会話が開き、ゴールを参照したまま Director に切り替えられます。「Agents」では Director と Manager の活動履歴に加え、Worker の現在の割り当てと実行ログを確認できます。「Inbox」では問い合わせと操作依頼を開いて回答できます。

「Goals」の「登録案」には Director と Manager の案が分かれて表示されます。Manager の案には担当者名も表示されます。会話先を切り替えずに案の詳細を開き、承認するか見送るかを選べます。「Directorと相談」または「Managerと相談」を押すと、その案を添付した状態で提案者との会話が開きます。

## Workflow と設定

サイドバーの「Workflow」からワークフローを開けます。ステップのつながりを図で確認しながら YAML を編集できます。チャットから編集案を作った場合は、差分を確認してから保存します。

「設定」ではグローバル設定またはプロジェクトを選び、YAML を見ながら項目を編集できます。「AIに相談」を開くと、`config.yaml` や `runtime.yaml` の設定項目について質問したり、変更案を作ったりできます。変更案を確認して「下書きに反映」を押し、内容を確認してから保存します。認証情報はチャットに入力しないでください。起動時に読み込む設定を変えた場合は、この画面から daemon を再起動できます。

## 保存先と実行上の制約

Viewer から開始するタスクの実行記録は `TAKT_CONFIG_DIR/state/projects/<stateId>/` 以下に保存されます。Viewer と CLI のタスクを並行して実行する場合は、別々のプロジェクトを使います。異なる `TAKT_CONFIG_DIR` は別の管理領域です。

Web UI で MCP サーバーの認証情報を指定する場合は、値を `${ENV_VAR}` 形式の環境変数参照にしてください。認証情報を URL に直接書いた設定は使えません。
