# director の使い方

[English](./director.md) | [日本語](./director.ja.md) | [简体中文](./director.zh-CN.md)

director は依頼を担当の manager に任せ、ゴールの進み具合を確認し、合意の範囲内の質問に答えます。manager は担当するリポジトリの作業を進めます。1つの依頼を任せる manager は1つです。

## 会話を始める

対話端末で次を実行します。

```bash
takt director
```

必要なら daemon が起動します。会話は daemon が保持するため、TUI を閉じて開き直しても続きにつながります。別の担当リポジトリから起動しても同じ会話です。前の画面の発言や返事は再表示されません。

人の発言とイベントによるターンには provider の費用がかかります。

## 画像を貼って相談する

クリップボード画像の `Ctrl+V` 貼り付けは macOS のみ対応しています。画像を直接貼り付けられる端末では、その操作も使えます。送信前の本文には `[Image #1]` のような参照が入り、`Enter` で本文と画像を送信します。画像の準備中に `Enter` を押した場合は準備の完了を待って送信します。人宛ての質問について director と相談する入力欄でも画像を使えます。

画像は既定で `~/.takt/director` 配下に保存されます。画面を閉じると未送信の画像は回収されます。送信済み画像は未処理の発言、中断した発言、継続中のセッションから参照されている間は保持されます。`/clear` などで参照がなくなった画像は daemon の片付けの対象になります。中断した発言を次のターンに引き継ぐ場合も同じ画像を使います。

画像を直接受け取れる Claude 系 provider には画像そのものを渡します。それ以外の provider には画像のパスを本文に追加します。現在の OpenCode の director は専用 MCP の道具だけを使うため、パスを受け取っても画像ファイルの内容を読めません。画像対応による読取・書込・シェル権限の追加はありません。

manager に画像を渡すかどうかは director の AI が判断します。`takt_tell_manager` の省略可能な `imageAttachmentIds` に、会話の画像情報に含まれる ID を指定できます。指定できるのは、その director の会話ですでに受け取った画像だけです。未送信の画像や別の会話の画像は指定できません。不明な ID、片付け済みの画像、利用できない画像が1つでも含まれると伝言全体を拒否します。画像 ID を省略すれば、director に画像があってもテキストだけを送ります。

指定した画像は対象 manager の画像保存先へ複製され、`director_message` のターンで manager の AI に渡ります。manager の既存画像は保持されます。director の元画像を片付けても複製は使え、未処理の伝言から参照されている間は manager 側の片付けでも消えません。参照がなくなった複製は manager の既存の release / cleanup の対象になります。Slack の画像入力は未対応です。

## 担当を選ぶ

「ブログに記事一覧のページを足して」のように作業を頼みます。director は `takt_list_managers` の一覧と依頼内容から担当を選びます。人が最初から manager の ID を指定する必要はありません。候補が複数あるなど担当を決められない場合は、ゴールを作らずに候補と確認したい点を示します。

まだ manager がない場所で作業する場合は「/work/new-app でやって」のように Git リポジトリの絶対パスを伝えます。director が `takt_add_manager` で manager を用意すると、その ID が返り、ゴールがなくても一覧に出ます。相対パス、存在しない場所、Git リポジトリでない場所は拒否されます。director が代わりのリポジトリを探し回ることはありません。

複数のリポジトリを1人に任せる場合は「/work/frontend と /work/backend を1人の manager に任せて」のように、対象の絶対パスをすべて伝えます。director は `takt_add_manager` の `repositoryDirectories: ["/work/frontend", "/work/backend"]` で workspace manager を1人用意します。一覧の `assignment` に全対象が表示されます。単一パスには `repositoryDirectory` を使います。すでに担当 manager がいる場合は、その ID と会話を引き続き利用できます。2つの入力フィールドは同時には指定できません。単独 manager が担当中のリポジトリを含む workspace の追加要求は拒否されます。

相対パス、不存在、非 Git、重複が1つでも含まれると、その要求全体が拒否されて対象のパスと理由が返ります。同じ Git ルートを指す別表記も重複です。正常な分だけ作られることはなく、親ディレクトリ配下の自動探索もしません。同じ組み合わせを逆順で頼んでも保存済みの ID が返ります。既存 workspace と一部だけ重なる組み合わせでは担当を拡張せず、要求を拒否します。

workspace 内のゴール一覧・詳細・質問一覧・質問詳細を確認したいときは、対象のリポジトリも伝えてください。director は `managerId` と対象の絶対パス `cwd` を使って参照します。マージ指示などリポジトリを指定した伝言も `takt_tell_manager` の `cwd` で区別し、別リポジトリの同じ `goalId` や `questionId` と混同しません。担当外の `cwd` は拒否されます。対象を指定しない一般的な伝言では省略できます。

1回の追加要求で指定できるリポジトリは最大128件です。既存の担当を含むdaemon全体の配送対象リポジトリも最大128件で、同じリポジトリは重複して数えません。どちらかの上限を超える要求は保存前に理由付きで拒否され、workspace、会話、プロジェクト登録、managerの復帰状態は変わりません。

本文中の `takt_add_manager` などは director が使う道具の名前です。利用者は会話で依頼します。

GitHub アカウントも指定する場合は「この manager は gh の nrslib を使って」と伝えます。Director は `takt_add_manager` の `githubAccount` で指定できます。既存 manager の変更・解除には `takt_set_manager_github_account` の `managerId` と `githubAccount` を使い、解除は `null` で指定します。設定ファイルの編集も同じ保存先へ反映されます。保存先は `TAKT_CONFIG_DIR`（未指定なら `~/.takt`）の `config.yaml` にある `daemon.manager_github_accounts` です。workspace 内は1つのアカウントを共有します。変更後の操作から反映され、未指定時は従来の daemon 認証を使います。トークン取得に失敗した操作は止まり、対象ユーザー名と gh のログイン手順が返ります。詳細は[設定ガイド](./configuration.ja.md#manager-の-github-アカウント)を参照してください。

## 登録案を1回確認する

担当と作業内容が固まると、director が登録案を作る操作を案内します。TUI の会話欄では `/make-goal` を入力してください。Slack の会話スレッドでは `make-goal` だけをメッセージとして送ってください。担当 manager、リポジトリ、目的、範囲外、受け入れ条件、Gherkin、制約を含む登録案が表示されます。変更があれば会話で伝え、内容が固まったら同じ操作でもう一度登録案を作ってください。

TUI では入力欄を空にして `↑↓` で「登録する」を選び、`Enter` で決定します。既定の「登録案を取り下げる」を選ぶか `Esc` を押すと、案を取り下げます。変更を相談している間も現在の案は残ります。`/clear` は会話のセッションを初期化し、登録案は保持します。

人が登録ボタンを押すと、合意した案が永続化されて担当 manager に渡されます。受け渡しの完了はゴールの登録完了とは別です。manager は1つのリポジトリで達成できるなら単独ゴールを、複数リポジトリの変更が必要なら Epic とリポジトリごとの子ゴールを登録します。manager 側で同じ案をもう一度承認する必要はありません。

目的、受け入れ条件、Gherkin、制約、範囲外は合意した内容を保ちます。Epic の作成履歴にも原案が残り、すべての受け入れ条件が子ゴールに割り当てられます。合意内容を変える必要があれば、manager は `takt_register_director_goal` に `decision: { kind: 'return', reason }` を渡し、人宛ての質問、ゴール、Epic を作らず承認済み原案と登録できない理由を Director に返します。Director の AI が保存された原案と理由を読み、人との会話で修正を相談します。返却した受け渡しは終了し、回答後や再起動後も元の案の登録は再開しません。修正案を人が再び「登録する」で承認すると、新しい受け渡しになります。ゴールの `creationOrigin` と初期 `questionRoute` は `director` で、確認した登録案の版も保存されます。AI の発言や通常の伝言だけでは承認になりません。

登録方式と作成したゴール・Epic の ID は記録と通知に残ります。受け渡しや登録に失敗しても原案と途中の作成結果は残り、失敗が人に通知されます。自動では再試行せず、daemon や manager の再起動後も同じ案から二重に作成しません。

## Slack で確認する

director の Slack 接続はグローバルの `~/.takt/config.yaml` に設定します。

```yaml
director:
  slack:
    channel_id: C0DIR
    allowed_user_ids: [U0AAA]
```

manager と同じ Slack App を使い、ボットを director のチャンネルへ招待します。daemon を起動するシェルに `TAKT_SLACK_APP_TOKEN` と `TAKT_SLACK_BOT_TOKEN` を設定してください。トークンは設定ファイルに書きません。Slack 設定を変更したら daemon を起動し直します。詳しい接続手順は[設定ガイド](./configuration.ja.md#slack-で-director-と会話する)を参照してください。

登録案は設定したチャンネルにも表示されます。「登録する」ボタンで担当 manager に案を渡し、「登録案を取り下げる」ボタンで案を取り下げます。英語表示ではそれぞれ「Register goal」「Dismiss proposal」です。変更前の古い案ではなく、現在の登録案を確認してください。

発言と director の登録・問い合わせボタンには `director.slack.allowed_user_ids` が適用されます。リストにない人が登録ボタンを押しても登録されません。このキーは Slack 設定時に必須で、空配列では誰の発言や操作も受け付けません。manager 用の問い合わせ操作には別の `manager.slack.allowed_user_ids` が適用されます。

許可された人への返事は元のスレッドに届き、新しい通知はターンごとにまとめて投稿されます。操作の受付と処理の完了は別です。登録結果を確認してください。`director.slack` を設定しなければ Slack との送受信は行いません。

## 質問に答える人を分ける

director から作ったゴールの通常質問（`routine`）は director に届きます。たとえば合意した範囲内での実装方法の選択です。manager で直接始めたゴールの質問は、初めは人に届きます。

次の種類はゴールの質問先が director でも人に届きます。

| 種類 | 人に回す内容 |
|------|--------------|
| `permission` | 権限の許可 |
| `irreversible` | 取り返しのつかない操作 |
| `agreement` | 合意の変更 |
| `humanTask` | 人にしかできない作業 |
| `humanFact` | 人しか知らない事実 |
| `unsure` | director が判断に迷った質問 |

director が迷ったときは `takt_escalate_goal_question` でその質問を `unsure` として人に引き継ぎます。ゴール全体の質問先は変えません。人宛ての質問は director の TUI と設定済みの Slack に直接届きます。TUI では `Ctrl+R` で質問を選んで回答し、Slack では質問の選択ボタンやスレッドから回答します。director は人宛ての質問に代理回答しません。

回答者は `answeredBy` に `human` または `director` として記録されます。これは回答経路を示す `source`（`tui`、`slack`、`mcp` など）とは別です。「このゴールの質問と回答を見せて」と頼むと、director は `takt_list_goal_questions` と `takt_get_goal_question` で人の回答を含む履歴を読めます。

## director に任せる・人に戻す

manager で始めたゴールも「このゴールは任せる」と director に指示すれば、通常質問を director に任せられます。これが昇格です。「このゴールは自分で見る」と指示すれば質問先を人に戻せます。対象が分かるようにリポジトリやゴールを伝えてください。

director は現在の人の指示を受けたときだけ `takt_set_goal_question_route` で質問先を変更します。自分の判断や監視イベントでは切り替えません。未回答質問も再振り分けされますが、人に回す6種類は昇格後も人宛てのままです。作成元の `creationOrigin` と過去の回答は変わらず、現在の質問先は `questionRoute` に記録されます。

## 終わったゴールを削除する

`Ctrl+G` でゴール一覧を開き、完成または中止済みのゴールを選んで `D` を押します。ゴール ID とリポジトリのパスを確認してから「ゴールを削除する」を選び、`Enter` を押します。初期選択は「キャンセル」です。

削除には Manager のゴールメニューと同じ条件が適用されます。ゴール、関連タスク、保存済みの Manager イベントの記録を削除します。未実行や実行中のタスクがある場合や Epic から参照されている場合は、理由が表示されます。削除が完了すると Director TUI が結果を表示し、一覧を更新します。

## manager を外す（fire）

「ブログの manager を外して」のように明示的に頼むと、director は対象を確かめて `takt_fire_manager` を使います。担当内に完成または中止以外のゴールが1つでもあれば拒否され、理由が返って一覧に残ります。一時停止やマージ待ちも未完了に含まれます。

成功すると manager は director の一覧から外れます。リポジトリ、ゴールの記録、ブランチ、会話は残ります。戻したい場合は同じリポジトリの絶対パスを伝えて作業を頼んでください。`takt_add_manager` で用意し直すと一覧に戻ります。長く使わない manager を自動で隠すことや、復帰専用の操作はありません。

workspace manager の復帰には同じリポジトリの組み合わせを伝えます。順序を変えても同じ保存済み ID で一覧に戻り、担当と会話は維持されます。

## 対応しないこと

daemon の停止中や PC のスリープ中に届かなかった Slack の発言を、チャンネルの履歴から拾い直す機能はありません。Slack の設定を案内するコマンド（`takt director slack init` など）と、director 用 Slack App Manifest の同梱も今回の範囲外です。Slack App は設定ガイドに沿って用意してください。

director はリポジトリの中身や run の内部を調べず、各リポジトリの設定（`main_merge` など）も書き換えません。作業の詳細確認は manager が担います。マージは人が明示的に指示した場合に担当 manager へ伝え、director 自身は実行しません。伝言の受付はマージ成功ではありません。詳しい処理と制限は[ゴール管理ガイド](./goal-management.ja.md#director-の役割)を参照してください。
