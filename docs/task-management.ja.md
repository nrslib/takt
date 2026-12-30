# タスク管理

[English](./task-management.md) | [日本語](./task-management.ja.md) | [简体中文](./task-management.zh-CN.md)

## 概要

TAKT では複数のタスクを保存し、まとめて実行できます。基本的な流れは次の通りです。

1. `takt add` で AI と会話してタスクの要件を詰め、`.takt/tasks.yaml` に保存
2. `order.md` ファイルを編集し、参考資料を添付してタスクを準備
3. `takt run` ですべての pending タスクを一括実行（逐次または並列）
4. `takt list` で結果を確認し、ブランチのマージ、失敗のリトライ、指示の追加

各タスクの実行でレポートとブランチを作成します。必要に応じて隔離クローンで実行でき、作成したブランチは `takt list` でマージまたは破棄できます。

## タスクの追加（`takt add`）

`takt add` を使用して `.takt/tasks.yaml` に新しいタスクを登録します。

```bash
# インラインテキストでタスクを追加
takt add "Implement user authentication"

# GitHub Issue からタスクを追加
takt add '#28'
takt add --issue 28
```

タスクを追加するときは、次の項目を指定します。

- **Workflow** -- 実行に使用する workflow
- **Base branch** -- 現在のブランチが `main`/`master` 以外の場合、それを base branch として使うかどうか
- **Worktree パス** -- 隔離クローンの作成場所（Enter で自動、またはパスを指定）
- **ブランチ名** -- カスタムブランチ名（Enter で `takt/{timestamp}-{slug}` が自動生成）
- **Auto-PR** -- 実行成功後に PR を自動作成するかどうか（デフォルト: Yes）
- **Draft PR** -- Auto-PR 有効時、PR を draft として作成するかどうか（`Create as draft?`）

### GitHub Issue 連携

Issue 参照（例: `#28`）を渡すと、TAKT は GitHub CLI（`gh`）を介して Issue のタイトル、本文、ラベル、コメントを取得し、タスク内容として使用します。Issue 番号は `tasks.yaml` に記録され、ブランチ名にも反映されます。

**要件:** [GitHub CLI](https://cli.github.com/)（`gh`）がインストールされ、認証済みである必要があります。

### GitHubのPR・Issue画像の自動添付

`takt add --pr N`、`takt add --issue N`（`takt add '#N'`も同じ経路）は、PR本文、conversationコメント、review summary、review threadコメント、Issue本文・コメントにあるMarkdown画像構文とHTMLの`<img src>`からGitHub添付画像を取得します。pipelineでも`--pr N`と`--issue N`に対応します。

成功した画像は`.takt/tasks/<slug>/attachments/image-N.png`などへ保存されます。同じURLは1ファイルにまとめられ、取得・保存に成功した画像の初出順に欠番のない番号が付きます。本文の元構文を残し、その直後に`[Image #N]`を補足します。`order.md`の末尾には既存の`## 添付画像`形式でファイル一覧が追記されます。

実行時は実行先の`.takt/runs/<run-slug>/context/task/attachments/`へコピーされ、同じディレクトリの`order.md`から参照できます。pipelineの一時task specは実行後に削除されますが、run内の画像と指示書は残ります。

対応形式はPNG、JPEG、GIF、WebPで、画像ごとの上限は10 MiBです。Content-Typeとmagic bytesを検証し、GitHub添付以外の外部画像、コード例、HTMLコメント内の画像は取得しません。認証不可、404、通信エラー、サイズ超過、形式不一致などは画像単位で警告してスキップし、タスク登録・pipeline実行を続行します。失敗した参照には補足を付けません。

認証済み`gh`の資格情報を使った取得を優先します。privateリポジトリの添付はトークン認証だけでは取得できない環境があり、成功は保証されません。ブラウザCookieによる取得は行いません。GitLab添付と通常のテキスト入力は自動取得の対象外です。

### インタラクティブモードからのタスク保存

インタラクティブモードからもタスクを保存できます。会話で要件を整理した後に `/go` を使い、指示書プレビューを確認して「タスクにつむ」を選ぶと `tasks.yaml` に保存されます。

Issue #N を読み込むと、その内容を会話の参考情報として使います。`/go` の実行時には、最新のタスクがその Issue の作業かを毎回判断します。関連する指示書には、タスク見出し直後の独立した行に `Issue: #N` を表示し、この紐付けがあるときだけ実行・タスク保存・Issue 作成に N を渡します。保存タスクの `issue`、生成ブランチの `takt/N/{slug}`、PR 本文の `Closes #N` に同じ番号が使われます。無関係な指示書には紐付けを付けません。誤っている場合は「会話を続ける」で修正できます。`/issue` 後は差し替えた内容で判断し直します。「Issueを建てる」で新しい Issue M を作成しても、N への紐付けがあれば保存対象は N のままで、N に M のリンクをコメントします。紐付けがなければ新規作成した M を保存対象にします。

CLI・TUI・MCPから登録する場合は、同じIssue・PR・ブランチのpending・runningタスクがあっても追加の警告や確認なしで登録できます。ワークフロー内の自動投入だけが保存ロック内で同一対象の重複を拒否します。直接の `takt add '#N'` は従来どおりNを保存し、指示書の紐付け行を必要としません。

生成ブランチ名はローカルref、remote-tracking ref、未取得ブランチを含む設定済みの全remoteへ照会し、別タスククローンの所有メタデータも確認します。衝突したら `-2`、`-3` などの候補も確認し、baseから新しいブランチを作成します。所有情報の保存が競合した場合も既存情報を上書きせず、新しいクローンのブランチを別名へ変更して保存します。照会や保存に失敗した場合は作成を中止します。明示指定した名前は従来のfetch・再利用処理で使用します。

通常のインタラクティブモードでは、「タスクにつむ」を選んだ後の worktree 設定質問で Esc を押すと、その保存を中断して行動選択メニューへ戻ります。確定済みの指示書本文と添付は同じ会話に保持されます。再度「タスクにつむ」を選ぶと質問の先頭から始まり、前回の途中回答は使われません。

### MCP Client からのタスク保存

MCP client は `takt-mcp` stdio server を使って、shell command を直接呼ばずに pending タスクを保存し、task/run 状態を確認し、実行中 worktree clone へ追加指示を送れます。`takt_enqueue_task` は `.takt/tasks.yaml` に pending レコードを書き込み、`takt_list_tasks` は要約、`takt_get_run` は1つの run の詳細、`takt_tell_run` は再確認後に実行中 clone への書き込みを行います。Issue 作成後に保存が失敗し、Issue 番号まで解決済みなら、Issue は open のまま残り、MCP error result は再試行用の番号を返します。番号抽出に失敗した場合は代わりに Issue URL を返すことがあります。tool は server が許可した project root 内の絶対パス `cwd` を必須とし、enqueue と tell には空でない本文も必要です。pending タスクの実行には `takt run`、継続監視と実行には `takt watch` を使用してください。設定方法と tool 入力の詳細は [CLI リファレンス](./cli-reference.ja.md#mcp-server) を参照してください。

`takt_cleanup_tasks` は絞り込んだタスクの一覧を確認してから削除するツールです。絶対パスの `cwd` と `reason` が必須です。任意入力は `statuses`（`pending`、`completed`、`failed`、`exceeded`、`pr_failed` を複数指定でき、`running` は指定できません）、`goalId`、`branch`、`confirm`（既定値は `false`）です。`statuses`、`goalId`、`branch` のいずれか1つ以上が必要です。

`confirm` の省略時または `false` の場合は対象一覧だけを返し、何も削除しません。`confirm: true` の場合だけ、`takt list` と同じ範囲を削除します。このツールは `all` のツール一覧だけで利用でき、`read-only` と `manager` には含まれません。`manager` には別のツール `takt_remove_goal_task` があります。

通常の assistant 会話には、MCP 対応 provider の場合だけ読み取り専用の task 状態 tool が渡されます。新しいタスクには `/go`、実行中 worktree clone への追加指示には `/tell` で対象を選び、内容を確認してから送ります。failed タスクの再投入には `/requeue` または `/retry` を使用できます。MCP 非対応 provider でも会話は利用できますが、task 状態の参照はできません。

`takt_tell_run` または CLI の `/tell` で配送が成立した追加指示は、指示 ID・受信時刻とともにタスクの元の指示書 `order.md` に追記され、実行中 run の `context/task/order.md` にも反映されます。保存に成功した場合は、後続の担当エージェントと再開後の run が同じ追加指示を参照できます。保存に失敗した場合は標準エラーへ警告し、配送や tell の成功は妨げません。

## タスクディレクトリ形式

TAKT はタスクのメタデータを `.takt/tasks.yaml` に、各タスクの詳細仕様を `.takt/tasks/{slug}/` に保存します。

### `tasks.yaml` スキーマ

```yaml
tasks:
  - name: add-auth-feature
    status: pending
    task_dir: .takt/tasks/20260201-015714-implement-user-authentication
    workflow: default
    created_at: "2026-02-01T01:57:14.000Z"
    started_at: null
    completed_at: null
```

フィールドの説明は次の通りです。

| フィールド | 説明 |
|-----------|------|
| `name` | AI が生成したタスクスラグ |
| `status` | `pending`、`running`、`completed`、`failed`、`exceeded`、または `pr_failed`（workflow は成功したが PR 作成/push に失敗） |
| `task_dir` | `order.md` を含むタスクディレクトリのパス |
| `workflow` | 実行に使用する workflow 名 |
| `worktree` | `true`（自動）、パス文字列、または省略（カレントディレクトリで実行） |
| `branch` | ブランチ名（省略時は自動生成） |
| `base_branch` | クローンと PR の base branch（`takt add` で選択した場合に設定） |
| `auto_pr` | 実行後に PR を自動作成するかどうか |
| `draft_pr` | 自動作成する PR を draft にするかどうか |
| `issue` | 設定済み issue provider の Issue 番号（該当する場合） |
| `run_slug` | `.takt/runs/` 配下の最新実行ディレクトリのスラグ |
| `failure` | 失敗タスクに記録される失敗詳細（`step`、`error`、`last_message`） |
| `created_at` | ISO 8601 タイムスタンプ |
| `started_at` | ISO 8601 タイムスタンプ（実行開始時に設定） |
| `completed_at` | ISO 8601 タイムスタンプ（実行完了時に設定） |

`tasks.yaml` には上記のほかに、TAKT が内部管理用に使用するフィールド（`slug`、`source_run_slug`、`resume_mode`、`owner_pid`、`auto_requeue_count`、`exceeded_*` など）が記録されることがあります。

### タスクディレクトリのレイアウト

```text
.takt/
  tasks/
    20260201-015714-implement-user-authentication/
      order.md          # タスク仕様（自動生成、編集可能）
      schema.sql        # 添付の参考資料（任意）
      wireframe.png     # 添付の参考資料（任意）
  tasks.yaml            # タスクメタデータレコード
  runs/
    20260201-020152-implement-user-authentication-x7k2pq/
      reports/           # 実行レポート（自動生成）
      logs/              # NDJSON セッションログ
      context/           # スナップショット（previous_responses など）
      operations/        # オペレーションジャーナル（journal.json）
      meta.json          # 実行メタデータ
```

run ディレクトリのスラグは実行ごとに別に生成し、ランダムな6文字のサフィックスを付けるため、タスクディレクトリのスラグとは一致しません。タスクの run ディレクトリを探すには、`tasks.yaml` の `run_slug` フィールドか `.takt/runs/` 配下の最新ディレクトリを確認してください。

`takt add` は `.takt/tasks/{slug}/order.md` を自動作成し、`task_dir` への参照を `tasks.yaml` に保存します。実行前に `order.md` を自由に編集したり、タスクディレクトリに補足ファイル（SQL スキーマ、ワイヤーフレーム、API 仕様など）を追加したりできます。

## タスクの実行（`takt run`）

`.takt/tasks.yaml` のすべての pending タスクを実行します。

```bash
takt run

# workflow の max_steps を無視して別の停止条件まで継続
takt run --ignore-exceed
```

`run` コマンドは pending タスクを取得して、設定された workflow を通じて実行します。各タスクは次の処理を経ます。

1. クローン作成（`worktree` が設定されている場合）
2. クローン/プロジェクトディレクトリでの workflow 実行
3. 自動コミットとプッシュ（worktree 実行の場合）
4. 実行後フロー（`auto_pr` 設定時は PR 作成）
5. `tasks.yaml` のステータス更新（`completed`、`failed`、または `exceeded`）

workflow が `max_steps` に到達した場合、通常の `takt run` はタスクを `exceeded` として停止し、`exceeded_max_steps`、`exceeded_current_iteration`、`resume_point` などの再実行メタデータを保存します。`--ignore-exceed` を付けると、この iteration limit だけを無視して workflow を継続し、exceeded 用の再実行メタデータは保存しません。

MCP client はタスクの enqueue、task/run 状態の確認、実行中 clone への追加指示を行えます。pending タスクの実行には `takt run`、継続監視と実行には `takt watch` を使用してください。

### 並列実行（Concurrency）

ここで扱うのは1台のマシンでの並列実行です。daemon が自動実行する manager のゴールタスクを別マシンへ分ける場合は [worker pool 導入ガイド](./worker-pool.ja.md)を参照してください。`takt run`、`takt watch`、対話モードに worker 登録や常駐 daemon は不要です。

`takt run` と `takt watch` は同じワーカープールを使用し、デフォルトでは逐次実行します（`concurrency: 1`）。`~/.takt/config.yaml` で並列実行を設定できます。

```yaml
concurrency: 3              # takt run / takt watch の同時実行数（1-10）
task_poll_interval_ms: 500   # takt run / takt watch のポーリング間隔（100-5000ms）
```

concurrency が 1 より大きい場合、TAKT はワーカープールを使用して次のように動作します。

- 最大 N タスクを同時実行
- 設定された間隔で新規タスクをポーリング
- ワーカーが空き次第、新しいタスクを取得
- タスクごとにプレフィックスと色を付けて出力
- Ctrl+C で新規タスクの取得を停止。`takt run` は実行中タスクを中断し、処理と後片付けの終了を待機。`takt watch` は実行中タスクの自然終了を待機

### 中断されたタスクのクリーンアップ

`takt run` が中断された場合（プロセスクラッシュ、Ctrl+C など）、`running` ステータスのまま残ったタスクは次回の `takt run` または `takt watch` 起動時に自動的に `failed` にマークされます。再実行する場合は明示的に requeue してください。

### 自動 Requeue

設定で `auto_requeue_max_attempts` を指定すると、`takt run` / `takt watch` は起動時に一度だけ適格な failed タスクを再投入し、実行中の失敗も保存済み回数の上限まで再投入します。watch の常駐中は起動時の一括処理を繰り返さず、SIGINT 後は claim・再投入を行いません。両コマンドとも入力待ち中は claim を抑止します。デフォルトは `0`（手動 requeue のみ）です。詳細は[設定ガイド](./configuration.ja.md)を参照してください。

## タスクの監視（`takt watch`）

`.takt/tasks.yaml` を監視し、タスクが追加されると自動実行する常駐プロセスを起動します。

```bash
takt watch

# workflow の max_steps を無視して別の停止条件まで継続
takt watch --ignore-exceed
```

watch コマンドの動作は次の通りです。

- Ctrl+C（SIGINT）まで実行を継続
- `tasks.yaml` の新しい `pending` タスクを監視
- 到着したタスクを設定の `concurrency` を上限として実行
- キューが空でも `task_poll_interval_ms`（既定500ms）で待機を継続
- 起動時に中断された `running` タスクを `failed` にマーク
- SIGINT 後は新規 claim を止め、実行中の全タスクの終了を待機
- 終了時にタスク集計、run の通知音、Slack run サマリーを出さない

一方のターミナルで `takt add` によりタスクを追加し、もう一方のターミナルで `takt watch` により自動実行する使い方ができます。これは「プロデューサー-コンシューマー」ワークフローに便利です。

## タスクブランチの管理（`takt list`）

タスクブランチの一覧表示とインタラクティブな管理を行います。

```bash
takt list
```

リストビューではすべてのタスクがステータス別（pending、running、completed、failed、exceeded、pr_failed）に作成日とサマリ付きで表示されます。タスクを選択すると、そのステータスに応じた操作が表示されます。一覧の最下部にはすべてのタスクを一括削除する **All Delete** も表示されます。

### 完了タスクの操作

| 操作 | 説明 |
|------|------|
| **View diff** | デフォルトブランチとの差分をページャで表示 |
| **Instruct** | AI との会話で追加指示を作成し、再実行 |
| **Create PR** | コミットして push し、タスクブランチからプルリクエストを作成 |
| **Merge from root** | ルートブランチの HEAD をタスクブランチにマージ。コンフリクトは AI が自動解決 |
| **Pull from remote** | リモート origin から最新の変更を取り込み（fast-forward のみ） |
| **Try merge** | スカッシュマージ（コミットせずにステージング、手動レビュー用） |
| **Merge & cleanup** | スカッシュマージしてブランチを削除 |
| **Delete** | タスクと worktree を削除してブランチを削除。削除される worktree/clone 内の未コミット変更も失われます（`worktree: false` のタスクと、`worktree` が `true` またはパス文字列で `worktree_path` が未記録のタスクはブランチを保持） |

**Merge from root** は既存のタスク用クローンを使います。マージが進行中か状態を確認できない場合は、ルートブランチを取得する前に理由を表示して停止します。競合解消エージェントは同じ作業ツリーでファイルを編集します。競合解消に失敗した場合や別のマージに置き換わったことを検知した場合は、理由を表示して停止し、その時点のマージや途中の編集を残します。再度同期する前に、タスク用クローンでマージの状態を確認してください。

### 失敗タスクの操作

| 操作 | 説明 |
|------|------|
| **Requeue** | Resume または Restart の位置を選択し、会話を開かずタスクを `pending` に戻す |
| **Retry** | 失敗コンテキスト付きのリトライ会話を開き、更新した指示書を確認して `pending` に戻す |
| **Instruct** | run の作業ツリーに対して AI との会話で追加指示を作成し、requeue |
| **Create PR** | 失敗した run の変更をコミットして push し、プルリクエストを作成 |
| **Delete** | 失敗したタスクレコードを削除 |

CLI/TUI の assistant と grill-me 会話では `/requeue [補足]` は failed または exceeded タスクを、`/retry [補足]` は failed タスクを会話から決めます。両コマンドの選択は対話セッションから独立した AI 呼び出しで行い、直近の合意を含む会話の要点、補足指示、候補の完全な経路と見出しの説明を渡します。補足は文脈から解釈します。応答が形式外または候補外なら各選択段階で1回だけ再質問し、それでも無効なら手動メニューへ切り替えます。メニューには形式不一致、候補にないタスク名、候補にない開始位置 ID のいずれかを表示します。判断不能や provider の失敗時は直接手動選択へ進みます。タスク名、要約、workflow、開始位置を表示して Y/n で確認します。`/requeue` は承認後に `order.md` を変えず `pending` へ戻します。選択や確認を取りやめた場合は変更せず、その旨を会話に残します。再投入した結果もタスク名とともに会話へ残ります。`/retry [補足]` は failed タスクを会話から決め、改訂後の order 全文を表示して **タスクにつむ** または **会話を続ける** を選びます。タスクにつむと旧版をアーカイブして `pending` に戻し、会話を続けると変更せず会話へ戻ります。どちらのコマンドでも候補がない場合は通知して終了します。どちらも対話端末が必要で、TTY がなければ選択も変更も行いません。workflow をその場で開始しません。persona 会話と Web UI ではコマンド文字列を通常メッセージとして扱います。`takt resume` の直接 run 向け `/retry` は別経路です。

### Pending タスクの操作

| 操作 | 説明 |
|------|------|
| **Delete** | `tasks.yaml` から pending タスクを削除 |

### Running タスクの操作

| 操作 | 説明 |
|------|------|
| **Stop** | 実行中のタスク1件に停止を依頼。worker が自分で中断し、終端状態を決める |
| **Mark as failed** | `running` のまま残ったタスクを `failed` にマーク。worker は停止しない |

ワークツリークローンを持つ実行中タスクを選ぶと、そのタスクを `/tell` の初期対象にした通常の assistant 会話が開きます。会話中に別のタスクを確認したり、新しいタスクを相談したりできます。`/tell` は確定後に対象を再確認し、選択されたタスクだけへ書き込みます。完了、削除、slug 不一致、clone でない run は候補にも書き込み先にもなりません。

`takt merge` で起動したマージタスクや、requeue・retry 後に `takt run` / `takt watch` が実行するマージタスクも、ワークツリークローンを持つ実行中の run なら `/tell` の対象になります。CLI/TUI の会話、`takt list` から開く会話、MCP の `takt_tell_run` は同じ対象解決を使います。マージ run のメタデータと介入は元プロジェクトの `.takt/runs/<slug>/` に保存されます。指示は子 workflow 内も含めて次の agent step で配達され、system step では消費されません。

### Exceeded タスクの操作

| 操作 | 説明 |
|------|------|
| **Requeue** | 停止した位置から再開する形でタスクを `pending` に戻す |
| **Delete** | タスクを完全に削除 |

会話からの `/requeue` は exceeded タスクも対象にできます。添えた発話から、保存された実行の継続または指定ステップ（子 workflow のステップを含む）からの再実行を判定し、その操作と位置を確認してから `pending` に戻します。継続では保存済みの実行情報を保持し、再実行では旧 checkpoint と iteration limit 情報を除去します。指定位置が不明・利用不能で AI が決められない場合は、利用可能な開始位置を人が選びます。発話がなければ保存された停止位置を保持します。指示書の改訂や worker の開始は行いません。タスク一覧の **Requeue** は引き続き保存された停止位置を使います。

### PR 失敗タスクの操作

`pr_failed` ステータスのタスク（workflow は成功したが PR 作成/push に失敗）は、公開エラーを表示し、**Create PR** を含む完了タスクと同じ操作を提供します。workflow の結果、ローカルブランチ、コミットは保持されます。push に失敗した場合は自動 PR 作成をスキップし、ブランチ、コミット、再試行方法を表示します。

TAKT が管理するリモート push では、Git の HTTPS 認証の端末入力・askpass と Git Credential Manager の対話を無効にします。再試行前に `gh auth login` と `gh auth setup-git`、または credential helper などで認証を設定してください。独自の credential helper や SSH 認証も無人実行できる設定が必要です。

認証または表示された push エラーを解消したら、PR を作成するタスクでは `takt list` で対象タスクの **Create PR** を選択します。残っている変更をコミットして push し、同じブランチの既存 PR があれば再利用し、なければ作成します。workflow は再実行しません。再試行に成功すると `completed` に更新され、PR URL を保存して公開エラーを解除します。キャンセルまたは再試行失敗時は `pr_failed` とローカルの成果を保持します。

PR の公開後にタスク状態の保存が失敗した場合は、公開済みの PR URL と保存エラーを表示します。`takt list` で状態を確認し、`pr_failed` の場合は **Create PR** を再試行してください。既存 PR を再利用して状態の保存をやり直します。

PR を作成せず push だけを行うタスクでは、認証を修正してからプロジェクトのリポジトリで表示されたブランチを `origin` へ手動で push してください。この手動 push はタスク状態を更新しません。

### Instruct モード

完了タスクで **Instruct** を選択すると、AI とのインタラクティブな会話が始まります。会話を始める前に次の情報を読み込みます。

- ブランチコンテキスト（デフォルトブランチとの差分統計、コミット履歴）
- 前回の実行セッションデータ（step ログ、レポート）
- Workflow 構造と step プレビュー
- 前回の order 内容

必要な追加変更を相談しながら、AI と指示を詰めます。準備ができたら `/go` を実行し、指示書が生成された後に次の操作を選択できます。

- **Save as Task**（タスクにつむ）: 新しい指示でタスクを `pending` として再投入し、後で実行
- **Continue editing**（会話を続ける）: 会話を続けて指示をさらに詰める

即座に再実行するには `/accept`（最新のアシスタント応答を使用）または `/replay`（前回の指示書を再投入）を使用します。中断してリストに戻るには `/cancel` を使用します。

失敗タスクの **Instruct** も同じ会話を使いますが、対象はコミット済みブランチではなく run の未コミットの作業ツリーです。会話には最終裁定レポートの要約（満たした要件、未解決の指摘、未検証の確認項目）と作業ツリーの差分の概要を追加で読み込みます。

### Retry モード

失敗タスクで **Retry** を選択すると、TAKT は次の処理を行います。

1. 失敗の詳細を表示（失敗した step、エラーメッセージ、最後のエージェントメッセージ）
2. Workflow の選択を促す
3. 単一のツリーから開始位置の選択を促す
4. 失敗時の情報、実行セッションのデータ、workflow の構造を読み込んでリトライ会話を開く
5. AI の支援で指示を詰める

**Requeue** も同じ workflow と開始位置の選択を使用しますが、会話を開かずタスクを `pending` として保存します。開始位置の選択はワークフローをツリーとして表示します。有効な Resume 位置がある場合は先頭の行が **Resume failed position**（失敗地点から実行状態を引き継いで再開）になり、その下に選択可能な葉として各 step が並びます。`workflow_call` 配下のサブワークフローは選択できない見出しとして子 step をインデント表示し、サブワークフロー自体は選べません。有効な Resume 位置がある場合は Resume 行を初期選択します。保存位置がなく既存の作業クローンがある場合は **Start workflow from the beginning** を初期選択し、同じクローンとブランチで workflow の初期 step から実行します。葉の step を明示的に選ぶと、その step から新しい実行を開始します。保存位置が無効な場合は、引き続き利用可能な再実行位置の選択またはキャンセルが必要です。

端末の Resume 行は `Resume failed position: "review" (default)` のような短いラベルの直下に、経路の説明を薄い色で表示します。経路は root workflow を先頭、失敗 step を末尾とし、各呼び出しを `"呼び出し step" → "呼び出し先 workflow"` の組で表します。たとえば `"takt-default" > "develop" → "development-core" > "review"` となります。幅80列以上では説明を折り返して全経路を表示します。幅60列ではroot側を保持して説明だけを末尾から省略し、ラベルの失敗 step 名と既定印を表示します。Web UI のドロップダウンと `Selected start position: …` の確定ログには、ラベルと全経路の両方を残します。

Retry・Requeue・Instruct で途中の step（`start_step` または保存した再開位置）から実行する場合は、元の run で対象の実行回が始まる直前にあった system context、effects の結果、AI の構造化出力をすべて復元します。保存した再開位置の occurrence で実行回を照合し、`start_step` のように実行回を指定しない場合は、その step の最後の開始直前の状態を使います。対象の実行回がまだ始まっていなければ、最後に保存した状態を使います。ループでも、その時点に存在した前周回の結果を含めて復元し、依存関係を推測して結果を削除しません。

新しい run は今回復元した状態を最初の step の実行前に保存し、以後はその run で開始する実行回の開始直前と実行後の状態だけを run context 内に保存します。元の run の実行回別の保存物はコピーしません。新しい run でまだ開始していない実行回を指す再開位置には、その新しい run の最後の保存状態を使います。最新状態は `workflow-results.json`、各実行回の開始前の状態は `workflow-results/` 配下の個別ファイルに保存し、過去の履歴全体は書き直しません。結果が空でも保存物を作成します。

保存や継承に失敗した場合は警告を出し、実行は継続します。保存に失敗した実行回は後続の保存でも記録し、未開始の実行回と区別します。その実行回からの再開では、別の時点の結果を代用せず、警告して空の結果から始めます。保存に失敗した場合は無効状態の書き込みを試み、それも失敗した場合は古い保存物の削除を試みます。無効化または削除できた状態からの再開では、古い保存値で代用せず、警告して空の結果から始めます。無効化も削除もできない場合は、その失敗も警告しますが、古い保存物が残ることがあります。前段の入力取得や effects、AI step は自動で再実行しません。後続の step による最新状態の取得は通常どおり行います。

同じ名前の親 workflow から同じ call instance を続ける場合は、子についても選択した再開位置から読み戻す状態だけを、その子の最初の保存物として引き継ぎます。子へ入る前に失敗しても、次の再開でその状態を利用できます。子の過去の実行回別の保存物はコピーしません。新しい呼び出しや周回には以前の子の結果を写しません。親 workflow の名前が変わった場合、子の結果も引き継ぎません。この保存形式を持たない過去の run は警告を出して従来どおり空の状態から途中再開します。保存されていない前段の結果を参照する場合は、その step で参照エラーになります。

再開時に引き継ぐレポートの参加記録と呼び出し記録は、workflow 名・step 名・呼び出し位置で照合します。定義の内容ハッシュが変わっても同じ位置の記録を利用できます。一致しない記録や競合する記録、未完了の呼び出しからの入力は警告して除外し、指定された位置から実行を続けます。子 workflow の途中から再開した場合も、実行しなかった前段のレポートを子の完了後に後続 step へ渡せます。対応する本文が見つからなければ警告してその入力を省略し、別の呼び出し位置にある同名レポートでは補いません。今回の run で生成元の step を再実行した後は、その実行の完了と出力を確認する通常の条件を適用します。

保存済みのレポート参照では呼び出し経路上の各 workflow_call の実行回も照合します。同じ呼び出し実行回なら定義の内容ハッシュが変わっても引き継ぎますが、別の実行回の参照は利用しません。呼び出し実行回を特定できない過去の参照は警告して除外し、指定された位置から実行を続けます。

`/go` の後、リトライ会話は更新された指示書を表示し、先頭かつ既定の **タスクにつむ** または **編集を続ける** を選択できます。タスクにつむを選ぶと対象タスクの指示書を更新して `pending` に戻しますが、その場ではワーカーを起動しません。Retry 会話では `/retry`、`/replay`、即時実行の選択肢は利用できません。変更せずに終了する場合は `/cancel` を使用します。

### 非インタラクティブモード（`--non-interactive`）

CI/CD スクリプト向けの非インタラクティブモードを使用できます。

```bash
# すべてのタスクをテキストで一覧表示
takt list --non-interactive

# すべてのタスクを JSON で一覧表示
takt list --non-interactive --format json

# 特定ブランチの差分統計を表示
takt list --non-interactive --action diff --branch takt/my-branch

# 特定ブランチをマージ
takt list --non-interactive --action merge --branch takt/my-branch

# ブランチを削除（--yes が必要）
takt list --non-interactive --action delete --branch takt/my-branch --yes

# Try merge（コミットせずにステージング）
takt list --non-interactive --action try --branch takt/my-branch
```

利用可能なアクションは `diff`、`sync`、`try`、`merge`、`delete` です。

`takt list --non-interactive --action delete` の `--status <status...>` には、`pending`、`completed`、`failed`、`exceeded`、`pr_failed` を複数指定できます。実行中のタスクは削除できないため、`running` は指定できません。`--goal <goalId>` は指定ゴールに属するタスクに絞ります。既存の `--branch <branch>` も使用でき、単独指定では `completed` のタスクだけが対象です。

`--status`、`--goal`、`--branch` のいずれか1つ以上が必須です。無指定では何も削除せず、エラーで終了します。`--yes` を省略すると対象のタスク名・状態・ブランチ・ゴールの一覧を表示し、削除せず正常終了します。削除は `--yes` を指定した場合だけ行います。`--format json` を併せると対象一覧を JSON で取得でき、JSON 出力には `goal_id` が含まれます。

削除する範囲は対話の一覧からの削除と同じで、タスクの作業場所の clone、worktree セッションのファイル、clone のメタ情報、ブランチ、`.takt/tasks.yaml` の記録です。clone のタスクでも、後片付けのあとに元のリポジトリの同名ブランチを `git branch -d` で削除します。`worktree: false` のタスクは記録されたブランチと作業ツリー上の変更を保持します。`worktree` が `true` またはパス文字列で `worktree_path` が未記録のタスクは、状態やブランチのマージ状況にかかわらず記録されたブランチを保持します。そのブランチの clone メタ情報が残っていれば、clone とメタ情報は片付けます。未取り込みなどで Git が削除を拒否した場合は、ブランチを残して警告し、clone とタスクの記録の削除は成功します。

```bash
# 対象一覧を確認してから削除します
takt list --non-interactive --action delete --status failed pr_failed
takt list --non-interactive --action delete --status failed pr_failed --yes

# 対象一覧を JSON で確認します
takt list --non-interactive --action delete --status failed pr_failed --format json
```

## CodeRabbit レビューループ（`caccia`）

マージ用ビルトインは Caccia を明示的に実行します。`merge-review` は `review → caccia → wait_ci → 評価コメント`、`merge-review-fix` と `merge-review-fix-simple` は `sync → commit_and_push → caccia → wait_ci → merge_pr` の順です。AIで競合を解消した場合は、初回・再同期とも `commit_and_push` の前にレビュー・修正を行います。`success` と `skipped` は返された head の CI 待ちへ進みます。`limit` は未解決件数をコメントして ABORT で終了し、マージしません。効果の失敗は `error` をコメントして ABORT で終了します。worktree タスクの `auto_pr` と Pipeline の `--auto-pr` は `caccia.enabled: true` の場合に PR 作成・更新成功後の Caccia を実行します。PR 公開失敗、PR がない場合、goal 管理タスク、GitHub 以外では後処理の Caccia を実行しません。実行した workflow、または `merge.auto_start: true` で選択されたマージ用 workflow に明示の `caccia` system 効果がある場合も後処理を抑止します。呼び出し先の workflow も判定対象です。それ以外は Caccia の完了後にマージ用 workflow を起動します。step 名や指示文の文字列は効果として扱いません。Git の push 自体からは起動せず、`takt merge` は引き続き明示効果で実行します。

`merge-review-fix` と `merge-review-fix-simple` はCI失敗が確定するたびに失敗チェック、run・attempt・jobの参照先、ログ本文、PRの累積差分、関連コードを調査します。フレークやmainでも失敗する欠陥はPRの作業ツリーで根本修正し、読み取り専用レビューを経てpush → Caccia → CI待ちへ戻ります。修正は最大2周です。外部要因を証拠で判断した場合だけ、修正回数とは独立してCIを1回再実行します。修正2周後も未使用なら再実行できます。同じHEADの新しいattemptを待ち、すべてのチェックと既存のマージ条件を再確認します。証拠不足、修正2周後も残る欠陥、修正レビューのREJECT、再実行後の失敗では回数・最後の失敗チェックと参照先・調査要点をPRへコメントしてABORTします。調査・修正レポートはrunに残ります。CIが初回から成功した場合は回復処理を行わず、CI待機のtimeoutは未解決としてABORTし、`merge-review` はコメント専用のままです。GitHub Actionsのログ取得・再実行の権限不足や未対応Providerは明示します。

`caccia` system 効果は設定が無効なら `skipReason: config_disabled` の `skipped` を返します。設定が有効でも GitHub 以外なら `skipReason: github_unavailable` の `skipped` を返します。設定が有効かつ GitHub の場合に `coderabbitai` が開始した未解決スレッドを確認し、対象スレッドがなければ CodeRabbit のレビューを待たずに `skipReason: no_review_threads` の `skipped` を返します。マージ用 workflow は `wait_ci` へ進み、返された head の CI 完了を待ちます。対象スレッドがある場合は既存の指摘対応を実行します。単独の `takt caccia` と PR 公開後の自動 Caccia は初回レビューを待ちます。各反復は一時クローンで指定された workflow を実行し、判断レポートを `.takt/runs/` に残します。修正を Push したら、その反復で判断したスレッドだけを Resolve し、Push したコミットへの CodeRabbit のレビューを待ちます。人が開始したスレッドは未解決のまま残します。レビューへの返信は投稿しません。成功と反復上限到達はログに記録し、設定済み通知経路にも送ります。

`wait_timeout_ms` は初回レビューと Push 後の各レビューの待機期限で、再依頼もこの期限に含みます。レビュー制限通知の再試行時刻が期限より前なら到来時に `@coderabbitai review` コメントで一度だけ依頼し、期限以降なら直ちにスキップします。制限通知を受けた後、レビューが期限までに完了しなければスキップします。制限通知を受けずに期限に達した場合は初回待機をスキップし、Push 後の待機をエラーとして記録します。system 効果は失敗を `success: false` と `error` で返します。単独の `takt caccia` はスキップ・エラー時に非ゼロで終了します。

効果実行の進捗、ワークフロー、終了結果、失敗は親タスクの表示モードに従います。並列実行では同じタスク名プレフィックスと色を使い、silent では画面に出力しません。workflow は効果の結果を待ってから次のステップへ進みます。

同じ機能は `takt caccia <PR番号>` で単独実行できます。結果と設定は [CLI リファレンス](./cli-reference.ja.md#takt-caccia) と[設定リファレンス](./configuration.ja.md)を参照してください。

## タスクディレクトリワークフロー

タスクの作成から結果の確認までは、次の手順を推奨します。

1. **`takt add`** -- タスクを作成。`.takt/tasks.yaml` に pending レコードが追加され、`.takt/tasks/{slug}/` に `order.md` が生成される。
2. **`order.md` を編集** -- 生成されたファイルを開き、必要に応じて詳細な仕様、参考資料、補足ファイルを追加。
3. **`takt run`**（または `takt watch`）-- `tasks.yaml` の pending タスクを実行。各タスクは設定された workflow を通じて実行される。
4. **出力を確認** -- `.takt/runs/{run_slug}/reports/` の実行レポートを確認。run slug は実行ごとに採番されるため、`tasks.yaml` の `run_slug` フィールドか `.takt/runs/` 配下の最新ディレクトリで確認する。
5. **`takt list`** -- 結果を確認し、成功したブランチのマージ、失敗のリトライ、追加指示を行う。

## 隔離実行（隔離クローン）

タスク設定で `worktree` を指定すると、各タスクは `git clone` で作成された隔離クローン内で実行され、メインの作業ディレクトリをクリーンに保ちます。

### 設定オプション

| 設定 | 説明 |
|------|------|
| `worktree: true` | `{project}/../takt-worktrees`（または `worktree_dir` 設定で指定した場所。親ディレクトリに書き込めない場合はプロジェクト内の `.takt/worktrees` にフォールバック）にクローンを自動作成 |
| `worktree: "/path/to/dir"` | 指定パスにクローンを作成 |
| `branch: "feat/xxx"` | 指定ブランチを使用（省略時は `takt/{timestamp}-{slug}` が自動生成） |
| *(worktree を省略)* | カレントディレクトリで実行（デフォルト） |

### 仕組み

TAKT は `git clone --reference <メインリポジトリ> --dissociate` を使用して、独立した `.git` ディレクトリを持つクローンを作成します。reference 元のリポジトリが shallow の場合は通常の `git clone` にフォールバックします。この方式には次の利点があります。

- **独立した `.git`**: クローンは独自の `.git` ディレクトリを持ち、エージェントツールが `gitdir:` 参照をたどってメインリポジトリに戻ることを防ぎます。
- **完全な隔離**: エージェントはクローンディレクトリ内でのみ作業し、メインリポジトリを認識しません。

> **注意**: YAML フィールド名は後方互換性のため `worktree` のままですが、内部では `git worktree` ではなく `git clone` を使用しています。

### クローンの作成と削除

クローンはタスク用の一時的な作業場所として、次のように作成・使用・削除します。

1. **作成** -- タスク実行前にクローンを作成
2. **実行** -- クローンディレクトリ内でタスクを実行
3. **コミット & プッシュ** -- 成功時に変更を自動コミットしてメインリポジトリにプッシュ（`origin` へのプッシュは `auto_pr` などを指定した場合のみ）
4. **保持** -- 実行後もクローンを保持（instruct/retry 操作用）
5. **クリーンアップ** -- ブランチが永続的な成果物。`takt list` でマージまたは削除

### 実行場所と保存場所

worktree 実行中、TAKT は2つのディレクトリ参照を管理します。

| ディレクトリ | 用途 |
|------------|------|
| `cwd`（クローンパス） | エージェントの実行場所、レポートの書き込み先 |
| `projectCwd`（プロジェクトルート） | ログとセッションデータの保存先 |

レポートは `cwd/.takt/runs/{slug}/reports/`（クローン内）に書き込まれ、エージェントがメインリポジトリのパスを発見することを防ぎます。provider fallback を除く `session: continue` の step は同一 run 内で同じクローンに紐づく同一 persona・provider・model の保存済み session を再開します。別のクローンやプロジェクトルートの session は使いません。retry・requeue・instruct で既存クローンの新しい試行を始める場合、各 persona は新規 session で開始し、後続 step でその session を継続します。

## セッションログ

TAKT は NDJSON（改行区切り JSON、`.jsonl`）形式でセッションログを書き込みます。各レコードはアトミックに追加されるため、プロセスがクラッシュしても部分的なログは保存されます。

### ログの場所

```text
.takt/runs/{slug}/
  logs/{sessionId}.jsonl   # workflow 実行ごとの NDJSON セッションログ
  meta.json                # 実行メタデータ（タスク、workflow、開始/終了、ステータスなど）
  operations/
    journal.json           # オペレーションジャーナル（内部実行レコード）
  context/
    previous_responses/
      latest.md            # 最新の previous response（自動継承）
```

observability が有効な場合、`meta.json` には完了時または中断時に TAKT が出力した Tempo TraceQL query を含む `observability.traceDiscovery` も保存されます。

### レコードタイプ

| レコードタイプ | 説明 |
|--------------|------|
| `workflow_start` | タスクと workflow 名による workflow の初期化 |
| `step_start` | Step の実行開始 |
| `step_complete` | ステータス、内容、マッチしたルール情報を含む step 結果 |
| `workflow_complete` | Workflow の正常完了 |
| `workflow_abort` | Workflow の中断（理由付き） |

### リアルタイム監視

実行中にログをリアルタイムで監視できます。

```bash
tail -f .takt/runs/{slug}/logs/{sessionId}.jsonl
```
