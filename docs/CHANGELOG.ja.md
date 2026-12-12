# Changelog

[English](../CHANGELOG.md)

このプロジェクトの注目すべき変更はすべてこのファイルに記録されます。

フォーマットは [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) に基づいています。

## [Unreleased]

### Fixed

- 並列 step のサブステップが利用上限に当たって fallback のプロバイダーでやり直すとき、`done` で終わり品質ゲートにも通ったサブステップは再実行せず、最初の結果を使うようにしました。`auto_routing` の pool で、それらのサブステップのモデルが1段上がることもなくなります。品質ゲートに失敗したサブステップは実行し直します。やり直しに live intervention の指示が届いている場合は、指示を渡すために、すべてのサブステップを実行し直します (#2232)。
- `deepseek-harness` provider を Windows x64 でも導入・実行できるようにしました。Linux と macOS と同じ公式 SDK/runtime を使います。管理インストーラーは POSIX 向けの代わりに Windows の ConPTY addon と Windows のプロセス同一性確認を使い、Windows ではリンクを1回の rename で置き換えられないため current SDK を junction で公開します。runtime supervisor は `node --import` に file URL を渡します（Windows では絶対パスが `c:` スキームとして解釈され拒否されます）。macOS x64 と Windows arm64 は引き続き拒否します。

## [0.80.0] - 2026-12-11

### Added

- 実験的な Web UI に Director ダッシュボードを追加しました。`takt ui` から会話やゴールを開き、問い合わせやエージェントの活動を確認できます。応答の中断や調査報告の確認もできます。従来の Viewer は `/viewer` で開けます (#2210, #2226, #2228, #2229, #2234, #2235)。
- Director で複数のゴール案を承認待ちにできるようになりました。TUI では `Ctrl+P` で一覧を開き、案ごとに内容の確認や登録ができます。Slack でも承認待ちの案を呼び出せます (#2216)。
- Director の `/make-goal` に対象を続けて指定すると、複数のゴール案を一度に作れるようになりました (#2227)。
- Manager と Director でゴールを登録するときに、対象リポジトリに追跡用 Issue を作るか選べるようになりました (#2222)。
- ゴール案を登録する前に Quint で検証できるようになりました。設定したワークフローでは承認済みのトレースを使って実装の動作を確認できます (#2217)。
- 一つの daemon で Manager ごとに GitHub アカウントを選べるようになりました。複数のリポジトリを担当する Manager は、担当先で同じアカウントを使います (#2202)。
- ワークフローのステップに `machine_checks` で検査を指定できるようになりました。同じ検査を複数のステップで使えます。成果物やコマンドの結果が条件を満たさなければ、ステップに差し戻せます (#2129, #2209)。

### Changed

- **BREAKING:** `manager.slack.allowed_user_ids` をリポジトリ設定から `~/.takt/config.yaml` に移してください。同じ daemon の全 Manager に適用されます。Slack のチャンネルは引き続きリポジトリごとに設定します (#2205)。
- Director の Slack で通常の会話への返答はチャンネルに新しく投稿されます。受付通知や問い合わせへの回答は元のスレッドに届きます (#2197)。
- Pi の管理 SDK を 1.8.0 に更新しました。利用中の環境は `takt install pi` で更新できます (#2192)。

### Fixed

- 人に回答してほしい問い合わせを Director の会話に表示し、TUI で回答待ちの件数を確認できるようにしました (#2230, #2235)。
- Director と Manager の返答が二重に表示されることがある問題を修正しました。Director は必要な場面で操作 ID を案内し、受付と待機中の通知を会話から見分けやすくしました。daemon 経由や Manager への転送でゴール案が届くようにしました (#2188, #2190, #2191, #2193)。
- タスクの再開時に前回のレポートの引き継ぎがワーカーの応答を止め、再開がタイムアウトする問題を修正しました (#2198, #2211)。
- レポートの作成時に既存の検証記録を読み取れるようにしました。プロバイダーが失敗した場合は機密値を伏せた診断を記録します (#2196, #2158)。
- Windows で改行を含む指示を Copilot CLI に渡せるようにしました。Claude SDK の起動前チェックの待ち時間も延ばしました (#2207, #2208)。
- エラーメッセージに実行中の TAKT のバージョンを表示するようにしました。OS 通知ではバージョン情報を同じ行に表示します (#2160, #2219)。
- Windows の MCP でパスの大文字と小文字を統一して許可範囲を判定するようにしました。ロックは所有者情報の書き込みが済んでから公開します (#2161, #2165)。
- 実装時に設定値が実際に選ばれることと、変更の対象外となる既存の動作を確認するよう指示を見直しました (#2194)。

### Internal

- Director と Manager の TUI でショートカット欄の実装を共通化しました。Web UI のコンポーネント構成を文書化しました (#2231, #2214)。
- テスト用コンテナを root 以外のユーザーで起動するようにし、古くなった設計文書と評価の成果物を整理しました (#2178, #2195)。

## [0.79.0] - 2026-12-05

### Added

- 通常の対話 TUI、manager、director で `/skill:<ツール>:<スキル名>` を使えるようにしました。Claude、Codex、OpenCode のホームディレクトリにあるスキルを読み込んで会話に渡します。Tab キーでツール名とスキル名を補完できます (#2144, #2170)。
- director から複数のリポジトリを1人の workspace manager に任せられるようにしました。対象のリポジトリを指定してゴールや質問を確認できます (#2133)。
- director の `Ctrl+G` で開くゴール一覧から、完了または中止したゴールを選び、`D` で削除できるようにしました (#2168)。
- director の TUI に画像を貼り付けて、本文と一緒に送れるようにしました。画像入力に対応した Claude 系のプロバイダーには画像を直接渡します (#2186)。詳しくは [画像を貼って相談する](./director.ja.md#画像を貼って相談する)を参照してください。
- director は会話で受け取った画像から必要なものを選び、`takt_tell_manager` で担当 manager に渡せるようになりました (#2186)。

### Changed

- director のゴール登録案は、TUI の `/make-goal` または Slack の会話スレッドに `make-goal` を送ったときに作ります。人が案を承認すると担当 manager に渡し、必要な変更が1つのリポジトリで済む場合はゴールを、複数にまたがる場合は Epic と子ゴールを登録します。合意した内容では登録できない場合は、担当 manager が理由を director に返します (#2172, #2175)。
- **BREAKING:** Kiro プロバイダーは V3 エンジンで動きます。Kiro CLI を 3.5.0 以降に更新してください。V2 で保存した会話を開くと、新しいセッションで始まります。V3 ではツールの呼び出しと更新を構造化されたイベントとして受け取り、実行が返した `sess_` ID で会話を続けます。最初の実行で ID が得られなかった場合は次のターンも新規セッションを使います。再開時に ID が得られなかった場合は呼び出し時の ID を使い続けます。Kiro は起動時に `.kiro` の hook や MCP サーバーのコマンドを実行することがあります (#2143)。TAKT から使う場合は作業ディレクトリの実パスを `TAKT_KIRO_TRUSTED_WORKSPACES` に登録してください。詳しくは [Kiro の設定](./configuration.ja.md#provider-固有のモデルに関する注意)を参照してください。
- Pi の管理 SDK を 1.7.0 に更新しました。既存の環境は `takt install pi` で更新できます (#2151)。
- manager と director のコマンド説明やドキュメントから実験的機能の表記を外しました (#2173)。

### Fixed

- TAKT 本体と対象の管理 SDK の `cross-spawn` を 7.1.2 に更新しました。Quint が使う `tar` は 8.1.2 に更新し、Apalache をダウンロードして展開する処理も対応させました。
- director は担当 manager の結果を保存済みのイベントから受け取ります。登録や作業の結果を画面で確認でき、指示によって解決した質問は取り下げられます。質問やゴールの表示と通知も整理しました (#2134, #2136, #2140, #2141, #2167, #2177)。
- director のゴール削除確認で、対象と警告、選択肢が見分けやすくなりました。端末の表示行数が少ないときは余白を詰め、確認画面を閉じると入力途中の文章が再び表示されます (#2189)。
- director や manager の返答が続くときは、返答どうしの間に区切り線を表示するようにしました (#2189)。
- director が現行仕様の確認を担当 manager に依頼できるようにしました。OpenCode で動く manager は、担当プロジェクトの隔離クローンにある実行ログとレポートを読み取れます (#2149, #2176)。
- worker が終了処理に失敗してもタスク割り当てを続けられるようにしました。組み込み worker はプロジェクトの Git プロバイダー設定を使い、元の実行からの再試行はその実行を参照できる組み込み worker が引き取ります (#2139, #2146, #2147)。
- 組み込みワークフローは進展のない計画のやり直しや往復を検知すると停止します。動的選択が候補外の ID を返した場合や `workflow_call` の解決に失敗した場合は、原因を実行記録で確認できます (#2156, #2157, #2164)。
- PR の仕上げでは CI 待機中に届いたレビューを拾い、最終マージでは準備済みの変更を再利用します。fail-fast で取り消されたジョブの空ログは、必要な証拠の欠落として扱いません (#2135, #2137, #2163)。
- Web UI でタスクを削除したりマージしたりした後も、表示中の実行レポートを確認できます (#2138)。
- 失敗したタスクを再実行するときも、隔離クローン内の `.takt/quality-gates/logs` が残るようにしました (#2162)。
- daemon のターンが停止の猶予時間を過ぎても終わらない場合は、強制終了して子孫プロセスも片付けるようにしました (#2166)。
- 中断済みのリクエストで Claude SDK が CLI を起動する問題を修正しました (#2148)。
- ターミナルでエージェントの本文やツールの出力が正しく表示されるようにしました。Kiro CLI、Git、OpenCode、Devin、worker の子プロセス出力では、複数バイトの文字が分割されても文字化けしません (#2152, #2154, #2171)。

### Internal

- daemon の IPC リクエストの所要時間をデバッグログで確認できるようにしました (#2174)。
- 外部連携の一覧に `takt-dashboard` を追加し、CQRS のイベントストアと射影の責務を文書化しました (#2159, #2179)。

## [0.78.0] - 2026-11-30

### Added

- `takt daemon --resident` で daemon を常駐させ、`takt worker` で別のマシンを接続できるようにしました。接続した worker は対応するゴールのタスクを実行し、結果やログ、レポートを daemon に返します。登録トークンは `TAKT_WORKER_TOKEN` または `--token-file` で渡せます (#2073, #2122)。導入手順は [worker pool ガイド](./worker-pool.ja.md)を参照してください。
- コマンドの品質ゲートに `run_at: before_report` を指定すると、エージェントの作業が終わってからレポートを作るまでの間にコマンドを実行します。失敗したときは診断情報を同じステップに返します。`covers` には品質ゲートが代わりに行う確認を指定できます (#2116)。
- 実験的な director が依頼の担当 manager を選び、必要に応じて用意できるようにしました。利用者が TUI または Slack で登録案を1回確認するとゴールを登録します。委任したゴールの通常の質問には director が答え、人の判断が必要な質問は利用者に届けます (#2099)。
- director が保存済みの manager とのやり取りを参照できるようにしました。TUI には応答の進み具合とツールの動作も表示します (#2117, #2118, #2123)。
- OpenCode で `provider_options.opencode.readonly_directories` に指定した外部ディレクトリを読めるようにしました。manager は対応する OpenCode セッションで、担当 workspace に登録したリポジトリも参照できます (#2110)。

### Changed

- **BREAKING:** OpenCode は v2 CLI が必要になりました。OpenCode の CLI を更新し、新しい TAKT で `takt install opencode` を実行してください。v2 CLI が PATH にない場合は `TAKT_OPENCODE_PATH` で指定できます (#2130)。詳しくは [OpenCode の設定ガイド](./configuration.ja.md#opencode-v2-cli)を参照してください。
- Codex SDK を 0.172.0 に更新しました。Codex の E2E では `gpt-6.2-sol` で動作を確認しました。インストール済みの管理 SDK は `takt install codex` で更新できます。
- AI がマージの競合を解消した後のレビューでは、競合の解消内容に確認範囲を絞ります。CodeRabbit がレビューを投稿せずに処理を終えたことを GitHub で確認できれば、Caccia は待機を終えます (#2108)。
- 組み込みのレビューと裁定で保証を追加するよう求めるときは、現在の要件に根拠があるかを確かめるようにしました (#2106)。
- Codex、Pi、OpenCode でコンテキストを圧縮した後も、完了した作業を保持するようにしました。作業が残っているときは現在の指示と保存できた進捗をもとに、同じセッションで作業を続けます (#2130)。
- manager がワークフローを選ぶときに、変更の影響範囲と必要なテストやレビューを考慮するようにしました (#2131)。

### Fixed

- daemon の CLI やグローバル設定へのパスがシンボリックリンクでも起動できるようにしました。プロジェクト設定では YAML のエイリアスも読めるようにしました (#2100, #2119, #2121)。
- manager と director が `takt install claude-sdk` で入れた Claude SDK を使えるようにしました (#2128)。
- Codex が会話を圧縮した後の完了判定で使用量の上限に達しても、設定済みの切り替え先で処理を続けられるようにしました (#2107)。
- 保存済みセッションを一時的に読み取れない場合も、復旧後に使えるようにデータを残します (#2111)。
- PR の仕上げで GitHub Actions のログがないチェックが失敗していても、対処できる CI の失敗を修正できるようにしました。AI が競合を解消した後にファイルの更新時刻だけが変わった場合も、マージを止めなくなりました (#2101, #2102)。
- MCP のゴール一覧では、応答に載るゴールに限って PR の情報を取得するようにしました (#2126)。

### Internal

- 画像の貼り付けと保存済みゴール仕様の E2E を修正しました。GitHub を使うパイプラインの E2E では、テストごとに専用のブランチを作り、そのテストの PR に確認と後片付けの対象を絞りました。
- テストを開発者の TAKT 設定から分離し、長い出力の機密情報を伏せる処理を高速化しました (#2109, #2112, #2113)。

## [0.77.0] - 2026-11-24

### Added

- Codex と OpenCode の runtime profile で、`context_window: auto`、正の整数による固定値、`{ initial: 500000, auto_expand: true }` を指定できるようにしました (#2091, #2092)。自動選択・拡張は確認済みのモデル上限を使い、上限が不明な場合の `auto` はプロバイダー既定値を維持します。固定値を指定すると自動拡張しません。
- 単体の MCP クライアントから `takt_*_goal_proposal` ツールでゴール登録案を作成・一覧表示・詳細取得・承認・却下できるようにしました (#2060, #2083)。承認時には所有者とリビジョンを確認してからゴールを登録します。`takt_update_goal_branches` でブランチ変更後のゴールの保存済み参照を更新できます。ホスティング側の PR の base 変更は別途必要です (#2065)。
- 実験的な manager の改善: 貼り付け画像を daemon 再起動後も保持し、タスク指示で参照した保存画像のパスを添付ファイルにコピーします (#2082)。`manager.runtime_assignments` の候補からタスクごとの runtime assignment を選択・保持でき (#2084)、`manager.refresh_interval_ms` または `TAKT_MANAGER_REFRESH_INTERVAL_MS` で TUI の更新間隔を設定できます (#2074)。
- `provider_options.codex.readonly_permission_base` で、既存の Codex 権限プロファイルの拒否規則を保持したまま、書き込みとネットワークを無効にしたレポート出力・厳格な読み取り専用フェーズを実行できるようにしました (#2095, #2096)。`permission_control: codex` が必要です。

### Changed

- ゴールのタスク実行時に、保存済みの Gherkin・Quint・Alloy 仕様を実行コンテキスト内のファイルとして渡し、ワークフローのステップから元の仕様を読めるようにしました (#2076)。
- 終了済みゴールを manager の実行中ゴールの文脈から外しました。`Ctrl+G` から検索して削除でき、削除前には Epic からの参照を確認します (#2072)。ゴール取得結果に関連 PR の状態も含めるようにしました (#2066)。
- 組み込みのレビュー裁定を指摘の採否判断に絞り、修正方式の選択と影響調査を修正計画で行うようにしました (#2089)。

### Fixed

- OpenCode のツール入力に、pending 時点の空入力ではなく確定した引数を記録するようにしました。保存済みゴール仕様を含め、ツール結果と実際に要求したファイルやコマンドを対応付けられます。
- Codex のターン中にコンテキスト圧縮が発生しても、完了済みの応答を保持し、不要な復帰ループを避けるようにしました (#2080)。裁定の指示と入力参照も圧縮後に引き継ぎます (#2094)。
- レポート出力中にコンテキスト圧縮が起きた場合、新しいセッションでレポート生成を再試行するようにしました (#2087)。
- ワークフロー再開時に、保存した引継ぎ記録とレポートをワークフロー名と呼び出し位置で照合し、ワークフロー本文の変更後も引き継げるようにしました (#2097)。
- Git の表示言語が英語以外でも、worktree 用 clone の shallow reference エラーを検出できるようにしました (#2086)。同期時の merge に `--ff --no-edit` を明示し、ローカルの `merge.ff=only` 設定があっても分岐したブランチをマージできるようにしました (#2079)。
- 内容が同じ policy と knowledge を、エージェントの指示へ重複して注入しないようにしました (#2077)。

### Internal

- daemon の会話ターンと director 通知に索引を設け、無関係な会話履歴の再読を減らしました (#2067, #2081)。
- ローカルでの全件 Heavy IT 実行に明示的な許可を必要とするガードを追加しました。PR の CI では引き続き全件を実行します (#2075)。
- catch 節のログに捕捉したエラーを含める lint 規則を追加し、daemon 調査用 probe と評価用依存を更新し、不要なテストと設計文書を整理しました (#2078, #2093, #2085, #2088, #2090)。
- 依存 lockfile を更新し、このリリース用の Nix 依存ハッシュを同期しました。

## [0.76.1] - 2026-11-17

### Fixed

- 長いレビューのように、コンテキストの圧縮を何度もはさみながら作業を続ける Codex のステップが、圧縮からの復旧の上限で止まらないようにしました (#2070)。上限は、ツールを一度も呼ばないまま再び圧縮された復旧が続いた回数だけを数えます。ツールを呼んだ復旧があれば、数え直します。

## [0.76.0] - 2026-11-17

### Added

- manager で、同じ workspace の複数リポジトリにある既存のゴールを、全体の目的・受け入れ条件・結合確認の手順を持つ Epic として束ねられるようにしました (#2040)。manager は、完了した各ゴールが統合した固定の SHA に対して確認の証拠を記録し、Epic はすべてのメンバーが完了して現在の証拠が一致したあとに明示的に完了させます。manager の TUI で `Ctrl+T` を押すと Epic の一覧と詳細を見られます。
- `takt manager`、対話 TUI、pipeline／CI の実行で、ツール呼び出しの開始と完了を、成否と所要時間とともに表示するようにしました (#2041, #2048)。会話ログは発生順に並び、Thinking（◇）とツール（◆）を暗い色で返事（●）より前に表示します。処理を待っている発言は、会話ログと入力欄の間に表示します。manager を開き直したときに、以前の発言、完了したツール履歴、返事を再表示するようにしました。
- manager で `/clear` を送ると会話を新しく始められるようにしました (#2064)。manager の AI は新しいセッションで応答し、それより前の発言は表示されなくなります。保存済みの記録、ゴール、登録案はそのまま残ります。
- 単体の `takt-mcp` サーバーに、ゴールを新規登録する `takt_create_goal` (#2055) と、ゴールの質問に回答する `takt_answer_goal_question` (#2057) を追加しました。
- CI が成功済みの PR だけをレビューし、`merge-review` に渡すビルトインワークフロー `merge-review-ci` を追加しました (#2038)。チェックが未完了・失敗・未設定の PR は、レビューもコメントもせずに終了します。
- manager がゴールの PR をマージせずに仕上げるときのワークフローを `merge.prepare_workflow` で選べるようにしました (#2036)。既定は引き続き `merge-prepare` です。
- `manager.preserve_goal_worktree: true` で、manager が結果を統合したあともゴールのタスクの worktree と実行レポートを残せるようにしました (#2039)。
- `provider_options.claude.permissions.deny` で、`Read(./.env)` のような Claude Code の `permissions.deny` ルールを `claude-sdk` と `claude-headless` に渡せるようにしました。`import_user_read_deny: true` にすると、`~/.claude/settings.json` の `Read(` ルールも取り込みます (#1961)。
- エージェントが作業中に短い進捗メモを残し、TAKT がそれを実行ごとに保存するようにしました (#2056)。コンテキストの圧縮、中断した試行、新しいセッションのあとに再開したステップは、最初からやり直さず記録された進捗から続けます。
- workflow に `repository_identity: true` を宣言すると、clone で動くタスク（`worktree: true`）で `gh` と `glab` にプロジェクトのリポジトリを渡せるようにしました (#2029)。clone には `origin` がないため、これらの CLI は git リモートからリポジトリを特定できませんでした。宣言した workflow では、TAKT がプロジェクトルートの `origin` を読み、その workflow のエージェントのステップ、コマンドの品質ゲート、system の `command` 入力に `GH_REPO` または `GITLAB_REPO` を渡します。既定は無効で、判断は workflow ごとです。呼ばれた workflow は、呼び出し側の宣言を受け継がず、自身の宣言も失いません。リモートや認証情報は追加せず、利用者が設定した変数は上書きしません。環境変数に GitLab のトークンがあるときは、`GITLAB_HOST` が同じホストを指す場合に限って `GITLAB_REPO` を渡し、GitHub Enterprise のトークンがあるときは、`GH_HOST` が同じホストを指す場合に限って GitHub Enterprise Server のホストを渡します。詳しくは [`repository_identity`](workflows.ja.md#repository_identity) と [clone でのリポジトリの指定](configuration.ja.md#clone-でのリポジトリの指定) を参照してください。

### Changed

- manager は、TUI と Slack のどちらでも、`/make-goal` を明示的に実行したときだけゴールの登録案を作るようにしました (#2051)。合意ができたら、自分で登録案を作らずに `/make-goal` を勧めます。
- `merge-review-fix`、`merge-review-fix-simple`、`merge-prepare` は、ベースブランチとの同期で競合の解消が要らなかったときは全体のレビューを省き、push、Caccia、CI に進むようにしました (#2050)。AI が競合を解消したときは、これまでどおり push の前にレビューと修正を行います。
- ビルトインの修正計画とレビューの裁定で、どの修正方式を選んだかとその理由を明示するようにしました (#2049)。
- Pi SDK を 1.5.2 に更新しました (#2027)。

### Fixed

- レビューや最終確認のような読み取り専用のステップで、Claude と Pi がシェルコマンドを実行できるようにしました (#2052)。これまで Claude は `edit: false` のステップで `Bash` を外され、Pi は読み取り専用モードでシェルを持たなかったため、`gh` などのコマンドを実行できませんでした。レポート出力（Phase 2）と strict-readonly のステップには、引き続きシェルを渡しません。
- Codex が Phase 1 の途中でコンテキストを圧縮したとき、途中で切れたターンをステップの結果として受け取らず、同じスレッドを再開してステップの指示を送り直すようにしました（最大 3 回）(#2042)。
- ツールの出力、会話ファイル、daemon とのメッセージが容量の上限を超えて、manager のターンが失敗することがなくなりました (#2048)。
- manager の会話のターンが失敗したとき、TUI、Slack、webhook 通知に失敗の理由を表示するようにしました (#2035)。
- ゴールの質問への回答を manager に知らせ損ねたとき、回答が伝わらないままになる問題を修正しました。daemon が知らせ直します (#2062)。
- `origin/main` のようにローカルにない開始ブランチや統合ブランチを指定したゴールの登録案を承認したとき、予約が残ってその後のすべての操作が拒否される問題を修正しました。予約の前に理由付きで拒否します (#2037)。
- `worktree: false` のタスクや、clone を作る前に失敗した worktree タスクを削除したとき、記録されたブランチを強制削除しないようにしました (#1999)。
- `takt merge` のように clone の中で実行する OpenCode のステップが、clone の外に置かれた実行のコンテキストを読めるようにしました。最終確認が BLOCKED で止まらなくなります (#1988)。OpenCode v2 では、そのコンテキストの編集は引き続き拒否します。
- TUI のエディタに複数行のテキストを貼り付けたとき、LF・CRLF・CR のどの改行でも行が分かれたままになるようにしました。WSL2 から貼り付けた CR 改行のテキストも含みます (#2033)。
- `takt_list_tasks` がタスクごとに Git の環境を作り直さないようにしました (#2061)。
- プロジェクトルートが shallow clone のとき、worktree タスクが `Git clone failed` で失敗する問題を修正しました (#2028)。Git はエラーメッセージにリポジトリのパスを引用符付きで含める（"reference repository '<path>' is shallow"）ため、`--reference` なしの通常クローンへのフォールバックが動作していませんでした。引用符付きと引用符なしの両方の表記を判定するようにしました。
- manager が、子ワークフローの中で実行中のステップを把握できるようにしました。`takt_get_run` が、最上位のステップから実行中のステップまでの経路 `currentStepPath` を、そのステップの開始時刻と実行回数とともに返します (#2068)。

### Internal

- リリースのワークフローで、PR のタイトルとリリースタグをスクリプトに展開せず環境変数から読むようにし、シェルインジェクションの経路をなくしました (#2059)。
- lockfile の依存パッケージを更新しました。

## [0.75.0] - 2026-11-08

### Added

- `takt manager` が、本格的な日々の開発に利用できるようになりました。仕様のあるゴールの登録から実装、PR の準備・マージまでを任せられます。中断をまたいだ会話の継続、会話とは独立した CI 待機、権限や利用ワークフローの設定にも対応します。
- manager のゴールの登録案とゴールに仕様を持たせられるようにしました (#1997, #2005)。コードを変えるゴールには Gherkin の仕様を入れ、`assistant.formal_spec` の mode が `true` か `'Y/n'` のときは Quint と Alloy の仕様も入れます。manager の会話（TUI と Slack）で `/verify` と打つと、現在の合意から Quint と Alloy の仕様を新たに生成し、対話モードと同じ検査器で検証して、結果を同じ会話に返して manager に解釈させます。検証は mode が `true` か `'Y/n'` のときだけ利用でき、既定の `y/N` では利用できません。仕様は登録案の表示に出し、PR の最終レビューのタスクには保存した仕様を渡します。
- CI までは `merge-review-fix-simple` と同じ準備を行い、マージせずに終わるビルトインのワークフロー `merge-prepare` を追加しました (#1989)。`takt merge` は、マージした PR と準備だけを終えた PR を分けて報告します。manager の `takt_merge_goal_pr` は、マージ用のタスクをゴールのタスクとして積んですぐに戻るようになり、ゴールの PR の仕上げはこのタスクだけで行います。タスクが PR のブランチに push したら、手元のゴールのブランチを fast-forward で追従させます。分かれているときやチェックアウト中のときは書き換えずに知らせます。
- manager が、ゴールに紐付かない質問を `takt_ask_standalone_question` で人に尋ねられるようにしました (#1987)。たとえばイベントの対象のゴールが特定できないときに使います。質問は Slack に投稿し、ゴールの質問と同じ Webhook 通知でも知らせ、回答が届くと manager のターンを開始します。
- manager が、タスクに任せる前に `takt_get_workflow` でワークフローの段階・遷移・呼び先を読めるようにしました (#1991)。
- manager の TUI で、ターンの処理中にいま何をしているか（考え中、応答中、使っている道具）を出すようにしました (#1990)。
- マージ待ちの PR が衝突したら、衝突ごとに 1 回 manager に知らせるようにしました (#1995)。
- 新しい開発タスクに manager が使えるワークフローを `manager.workflows` で絞り込めるようにしました (#2020)。候補ごとに使い分けの説明を書け、manager がタスクに合うワークフローを候補と説明から選びます (#2032)。既定の候補は `default` と `simple` で、`workflows: all` なら従来どおりすべて使えます。既存タスクの再開、PR の仕上げ、子ワークフローの呼び出し、手動の CLI は制限しません。
- manager が `gh run watch --exit-status` などの待機用の 1 行コマンドを `takt_wait_command` で登録できるようにしました (#2024)。daemon が manager のターンとは独立に実行し、終了状態と出力の末尾 16 KiB を完了イベントで返します。待機時間は既定 1 時間・最大 24 時間で、ゴールの一時停止・中止や daemon の停止時にはコマンドも止まります。

### Changed

- manager は、ターンの処理中に届いた人の発言を断らずに受け付け、今のターンが終わったら受け付けた順に処理するようにしました (#1953)。待機中の発言は会話ごとに 32 件・合計 1 MiB までです。
- manager のターンを中断しても（Esc や `takt daemon stop`）セッションを残し、次の発言で、前の発言が中断されたことを添えて同じ会話を続けるようにしました (#1984)。daemon の停止・再起動で処理の途中だったイベントは、次の起動で届け直します (#2000)。
- manager の権限の判断役を外しました (#1973)。道具の分類、保存した許可・拒否、読み取り範囲の検査、Codex の判断用 hook、TUI と Slack の許可の画面がなくなります。人が manager に直接頼めば、director を通さなくてもゴールの PR をマージできます。取り込み先への反映、force push、リモートのブランチや未保存の成果の削除、ゴールの中止、頼まれた範囲の外への投稿は、引き続き人の明示の指示があるときだけ行います。`manager.main_merge: auto` は人の継続的な指示として扱い、ゴールごとの別の指示がなくてもマージできます。`runtime.yaml` の古い `manager-permission-judge` の設定と `manager.sensitive_paths` は読んで無視します。
- daemon を、イベントを受け取ってターンを配る作りにしました (#1960)。manager の見回りは、リポジトリごとに `manager.patrol_interval`（既定を 1800 秒に変更）ごとに 1 回、動いているゴールがあるときだけ行い、マージ待ちのゴールは対象から外します (#1972, #1995)。見回りは会話とは別の新しいセッションで動かすので、長い会話を見回りのたびに読み直しません (#2001)。見回りは、実行中のタスクの報告・レビューの指摘・修正の方針が指示書と受け入れ条件から外れていないかで判断し、経過時間や繰り返しの回数では判断しません (#1985)。director は見回りをしなくなり、`director.patrol_interval` は無視します (#1963)。
- ゴールを一時停止すると、動いている run も止め、タスクを再試行できる失敗として残すようにしました。ゴールを再開すると、manager は同じタスクを続けます (#1964, #1965)。
- manager の TUI の会話には、manager の返事、知らせ、ゴールの登録だけを出し、ゴールの作業記録は出さないようにしました (#1971)。一時停止・再開・中止などの TAKT の知らせは、返事の印を付けずに薄く表示します (#1981)。ステータス行を 1 行（狭い端末では 2 行）にまとめ、実験的機能の注意書きは起動時に一度だけ出します (#1975, #1978)。
- Slack の通知の見出しをゴール付きの形にそろえ、マージ待ちには PR の番号とリンクを付け、選択肢を 1 行ずつ並べて推奨に印を付けるようにしました。会話の返事は Markdown のブロックで投稿します (#1996)。
- manager のファセットを、開発リーダーとしてゴールの目的に沿って判断する形に書き直しました (#2004)。人に尋ねるときは案ごとに選べる質問にして尋ねる理由を添え、停止の理由が決まるまで作業を再開せず、決まっていない範囲を勝手に決めません (#1979, #1982)。レビューの指摘を外すのは、本当に範囲外のときと、起こりえない前提に備える防御を求めるときだけにします (#1993)。外部の状態の変化をターンの中で待ちません (#1991)。
- caccia が PR の目的を踏まえて指摘を判断し、作業の結論（完了か中止か）と中止の理由が判定と外側の処理に届くようにしました (#1994, #1998)。ゴールの完成を申請し直したときは、既存の PR の説明を更新します。
- Pi SDK を 1.5.0 に更新しました (#1956)。
- manager の権限は、常に全権限を与えるのではなく、既定で `auto` となり、Claude と Codex では provider 側の AI が道具の使用を審査するようにしました (#2017)。制限なく実行する従来の動きにするには `manager.permission: full` を設定します。`manager.provider_permissions` で provider ごとにも上書きできます。それ以外の provider は従来どおり全権限で動きます。
- manager の TUI に、ターンの途中の文、実行中の Bash の説明または道具名、経過時間を表示するようにしました (#2013)。長い活動表示は省略して経過時間を残します。これらの一時的な表示は Slack には投稿しません。
- リポジトリごとに見回り時刻を保存し、期限を過ぎた見回りは daemon の起動直後に積むようにしました。daemon を再起動しても見回りの間隔はリセットされません (#2011)。PR の仕上げタスクが待機中・実行中・失敗のゴールは見回りの対象に残し、実際に人のマージを待っているゴールだけを対象から外してステータス行でも分けて数えます (#2012, #2016)。
- manager のターンの入力が、人・director・保存済みの問い合わせ回答・イベント・見回り・実行環境のどこから来たかを区別するようにしました (#2022)。道具の取消し、環境通知、run の報告、manager 自身の記録を人の指示と取り違えないようにし、daemon の再起動後にも出所を保ちます。
- ビルトインのレビューと修正のワークフローで、範囲内の同じ問題が確認済みの共通の仕組みから再発したときに、以前の修正方式が置いた前提を見直すようにしました (#2021)。修正の履歴、別の方式、検証結果を裁定・計画・修正・最終検証まで引き継ぎます。

### Fixed

- Claude で `full` 権限を要求したとき（`takt manager` を含む）に、黙って default 権限に落ち、MCP の道具やパイプを含む Bash が承認待ちで失敗していた不具合を直しました (#1983)。組織のポリシーで bypass が禁止されている環境では、manager の自前の MCP の道具を事前に許可し、Claude SDK を `auto` モードに切り替えます (#1986)。
- macOS でディレクトリのデバイス番号が変わったときや、同じパスに clone し直したときに、`takt manager`・`takt ui`・daemon が `Registered project fingerprint does not match` で止まったり、プロジェクトを黙って外したりしないようにしました (#1992)。プロジェクトはパスだけで見分けます。
- squash でマージされた PR のゴールを、完成の申請のあとに作業へ戻したゴールも含めて完成にできるようにしました (#1954)。manager が前のターンのバックグラウンド処理を待ち続けて止まることと、最後の確認で使い捨てのマージコミットを作ろうとすることもなくしました。
- タスクの成果をゴールのブランチに取り込んだら、そのタスクの clone を消すようにしました。終わったタスクの clone がディスクを使い切ることがなくなります (#1957)。`/requeue` と `/retry`（と manager の道具）は、最新の run が位置を保存する前に止まっていても失敗せず、位置を保存した最も新しい run から、なければ最初の段階から再開します。
- daemon が clone で動くタスクのログを見つけられるようにし、manager に `watch_failed` の誤報が届かないようにしました (#1964)。
- TUI で React の production ビルドを読み込むようにし、常駐する manager の TUI で計測の記録が溜まり続けて `MaxPerformanceEntryBufferExceededWarning` が出てメモリが増える不具合を直しました (#2003)。
- SDK の更新の確認を TUI の中ではなく外で出すようにし、考え中のまま止まって見える不具合を直しました (#1977)。`/provider` で SDK のインストールを断ったり失敗したりしても、会話が終わらないようにしました。
- manager の TUI で、端末より高いゴールの登録案が描き直しのたびにスクロールの履歴に積み重なる不具合 (#1952) と、「登録する」を選んだあとに確認枠が残る不具合 (#1980) を直しました。
- Git の参照付き clone でタスクの作業場所を作るときは commit-graph を読まないようにし、参照元の commit-graph 再生成後に Git の不具合で checkout が失敗する問題を回避しました (#2010)。
- Codex の読み取り専用の step で、ファイルへの書き込みを禁じたまま `network_access: true` による通信を許可できるようにしました (#2014)。TAKT が権限を管理するときは、制限を迂回できる利用者の許可ルールを無視します。`permission_control: codex` のときは Phase 1 の sandbox と通信の判断を Codex に委ねます。
- Retry・Requeue・Instruct・段階の選択でワークフローを途中から再開するときに、前の段階の system context・effects の結果・構造化出力を読み戻すようにしました (#2015)。コンテキスト不足の失敗を防ぎ、前の段階を再実行せずに済みます。子ワークフローの結果は同じ呼び出しの続きのときだけ引き継ぎます。
- ゴールの PR の仕上げタスクで、レビュー役にゴールの範囲外の指示を渡すようにし、base ブランチから取り込んだ変更をレビュー対象から外しました (#2019)。レビューでは PR の累積差分と、未コミット・未追跡の変更を対象にします。
- manager の起動時に、readiness 確認で認証済みの daemon IPC 接続を最初の会話の open まで保持するようにしました。確認と open の間に daemon が idle 終了し、`Daemon IPC identity mismatch` になる競合を防ぎます (#2030)。
- Slack へ通知したあとイベントの完了を保存する前に daemon が停止し、manager のイベントが再配信されても、同じゴール通知を再送しないようにしました。`takt_notify_goal` の通知にはイベントの操作と通知内容から決めた永続 ID を使い、同じターンの異なる通知までは重複して扱いません。

### Internal

- このリポジトリ専用の、ファセットの改修と変更前後の eval の比較を行うワークフロー `takt-prompt-engineering` を追加し (#1951)、manager の eval のケースを足しました。
- npm audit の脆弱性を解消し (#1959)、CI と macOS で不安定に落ちるテストを直しました (#1958, #1966, #1967, #1976, #2002)。
- Codex は `edit: false` の step を読み取り専用の sandbox で動かすため、`runtime.prepare` の provider E2E のワークフローを `edit: true` にしました。fixture が変更されず、両コマンドがちょうど 1 回の初回実行で必要な環境変数を受け取ったことも検証し、OpenCode の非編集 step も対象に加えました。
- ローカルの heavy IT は、利用可能な CPU の半分（上限 4）の worker で並列に実行するようにしました (#2018)。動作の検証を保ったまま、重複するテストを削減しました (#2025)。

## [0.74.0] - 2026-11-02

### Added

- [Devin CLI](https://devin.ai/) を `devin acp` 経由で動かす `devin` provider を追加しました (#1897)。TAKT の権限モードは Devin のセッションモード（`readonly` → `ask`、`edit` → `accept-edits`、`full` → `bypass`）と、利用者の Devin の `config.json` の写しに追記する allow/deny の規則に対応付けます。ストリーミング、セッションの再開、ターンごとの使用量、`provider_options.devin.guards.call_timeout_ms` に対応します。実行ファイルは `devin_cli_path` または `TAKT_DEVIN_CLI_PATH` で上書きできます。
- system ステップで、ワークフローに固定したコマンドを `system_inputs` の `type: command` で実行できるようにしました (#1905)。終了コード、`timed_out`、`stdout`、`stderr`、指定した場合は解析した `json` を、`when(...)` の遷移と後続ステップの `{context:...}` で使えます。`wait` と組み合わせると、条件を満たすまでコマンドを実行し直せます。`timeout_ms` は必須で、無通信のタイムアウトは掛かりません。agent の出力をコマンドに埋め込むことはせず、直前の応答は `TAKT_PREVIOUS_RESPONSE_FILE`（と `TAKT_PREVIOUS_STRUCTURED_OUTPUT_FILE`）のファイルで渡します。既定では無効で、`workflow_system_commands.custom_scripts: true` か `TAKT_WORKFLOW_SYSTEM_COMMANDS_CUSTOM_SCRIPTS=true` で有効にします。許可のないワークフローは読み込み時に失敗します。
- `input_reports` に生成元の配列を書けるようにしました (#1814)。要素ごとに `from_step`、`reports`、`optional_if_unrun`、`history: {previous: N}` を持ちます。`{report_history:ファイル名}` は、その生成元の完了済みの過去の実行を古い順に、版を固定したレポートのパスとともに一覧にします。過去の本文は展開しません。`{report:ファイル名}` と自動で追記される現在のレポートは最大 8,000 文字までを載せ、超えた場合は省略の表示と続きを読むための正確なパスを付けます。レポート名は宣言したすべての生成元をまたいで一意である必要があり、`takt workflow doctor` と実行時の両方で検査します。`loop_monitors[].judge.input_reports` にも、監視する cycle の中の生成元について同じ形で書けます。
- `runtime.yaml` の `provider.defaults.assignment` で、名前付きの runtime assignment を既定として選べるようにしました。明示した `--runtime-assignment` と一致する `provider.directories` が引き続き優先され、適用される assignment は 1 つだけです。
- runtime MCP の HTTP/SSE ヘッダで、provider が自分の環境変数から読む `${env:NAME}` 参照を書けるようにしました (#1884)。秘密の値を起動引数・一時ファイル・ログに書きません。Codex は Bearer トークンと値全体が参照のヘッダに MCP 専用実行を含めて対応し、参照した変数をツールのシェルから除外します。実測した OpenCode v1/v2 もヘッダ参照に対応します。それ以外の provider と Codex で表現できないヘッダは、警告して対象のサーバだけを外します。未定義の変数は起動前に失敗し、`${NAME}` の従来の展開は変わりません。
- 対話アシスタント（通常モードと grill-me モード）でも、`runtime.yaml` で割り当てた MCP サーバを使えるようにしました (#1930)。たとえば会話中に Backlog MCP から課題を読めます。アシスタントだけに割り当てるには `mcp.targets.personas.assistant` を使います。TAKT 内蔵の読み取り専用の `takt` サーバも引き続き付き、利用者が `takt` という名前で定義したサーバは無視します。
- `provider_options.kiro.effort`（`low`、`medium`、`high`、`xhigh`、`max`）を `kiro-cli chat --effort` に渡すようにしました。優先順位はほかと同じ step > persona > config で、`TAKT_PROVIDER_OPTIONS_KIRO_EFFORT` で上書きできます。
- `takt director` で director との会話を開けるようにしました。director は daemon の中で動き、この PC で動いている manager を見回る担当です。`director.patrol_interval` 秒ごと（既定 900）に見回り、止まったゴール、長く答えのない問い合わせ、進まないゴールを、同じ内容を繰り返さずに知らせます。人の「マージして」を manager に伝え、manager はゴールの PR に対して `takt merge` を実行します。グローバル設定に `director.slack.channel_id` と `director.slack.allowed_user_ids` を書くと、知らせを Slack に投稿し、そのチャンネルからの会話も受け付けます。あわせて manager は、ゴールの完成を申請するときにゴールのブランチを push し、main 向けの PR を 1 つ作るようにしました（既存の PR があれば使い回します）。
- Slack から manager と会話できるようにしました。Socket Mode でつなぐため、公開 URL は要りません。リポジトリの `.takt/config.yaml` に `manager.slack.channel_id` と `manager.slack.allowed_user_ids` を書き、daemon を起動するシェルに `TAKT_SLACK_APP_TOKEN` / `TAKT_SLACK_BOT_TOKEN` を設定します。どのスレッドも TUI と同じ会話につながります。問い合わせは承認と選択肢のボタン付きで投稿され、自由記述はスレッドへの返信で答えます。スレッドに `/make-goal` と書くと、「登録を承認」「会話を続ける」のボタン付きで登録案が投稿されます。Slack App のマニフェストは設定ガイドにあります。

### Changed

- Phase 2（レポート出力）で読むだけの道具を使えるようにし、今回の Phase 1 の実行記録を Phase 2 が自分で読むようにしました。実際の指示、応答、ツール呼び出しと結果を含む記録は、マスクした JSONL として run ディレクトリに保存し、本文を埋め込まずにパスと大きさで渡します。大きなツール出力で入力の上限を超えることはなくなりました。Phase 1 が構造化出力で判定だけを返した場合や、再試行、新しいセッション、別 provider へのフォールバックでも同じように働きます。レポートは Phase 1 で行った確認と Phase 2 で読んだ内容を分けて書き、確かめられなかったことは未確認と書きます。Claude には Read、Glob、Grep、Bash を許し、Codex は Phase 2 を `read-only` の sandbox で動かします。Phase 2 ではファイルの変更、テストやビルドの実行、新しい調査はしません。
- `edit: false` を明示した step の Phase 1 で、Codex を `read-only` の sandbox で動かすようにしました。`permission_control: codex`、team leader のパート、parallel のサブステップ、`workflow_call` の子の step も対象です。これまでは Codex がこうした step でもファイルを編集できました。ほかの provider と、`edit` 未指定・`edit: true` の step は変わりません。ビルトインの裁定の指示は、テストやビルドを実行しようとしないようにしました。
- `/tell` の送り先を `/retry`・`/requeue` と同じ順序で決めるようにしました (#1923)。候補が 1 件なら自動で選び、複数なら AI が会話からタスクを選び、決められないときだけ理由を添えて選択画面を出します。送信前の確認画面は必ず出します。
- `/resume` の一覧を、このプロジェクトで現在の provider を使って TAKT の対話モードが行った会話だけにし、直近に入力した文と最後の応答で見分けられるようにしました。Claude、Codex、OpenCode、Kiro では、もう存在しないセッションを一覧から外します。
- ビルトインの最終判定（final-gate）は、指示書に明記された要件と最終的な実装を文面どおりに照らし合わせ、逸脱があれば `summary.md` に、該当要件の引用、実際の実装、変えた根拠、関連して残る不整合を書くようにしました (#1914)。根拠のある逸脱は引き続き承認し、根拠のない逸脱はこれまでどおり要件の未充足として扱います。
- ビルトインのレビューと修正のワークフローは、過去の修正計画とレポートを `history` で修正計画・裁定・ループ監視の judge に渡すようにしました。agent に過去のレポートを探させることはしません。
- ビルトインの `write_tests` が、先へ進む前に既存のすべての assertion とモックの照合を求めて `plan` との往復が続く問題を直しました (#1922)。テストファーストは維持し、実装後でないと書けないテストは理由を記録して実装後に扱います。
- ビルトインの fix が、製品の修正が終わり、承認者のいないプロジェクト外の後始末だけが残っているときに、ループの上限まで「見直しが必要」を選び続けないようにしました (#1915)。
- manager の巡回の既定間隔を 30 分から 900 秒（15 分）にしました。巡回では、同じ修正対象がレビューと修正を 2 周しても解消しないときに最新の裁定を読み、ゴールが求めていない修正対象を外すよう、また過剰な直し方を単純な作りに替えるよう、実行中のタスクに伝えます。あわせて manager は、ゴールの計画にまだ投入していない作業がないかを確かめ、最後の確認では変更の影響を受ける既存の結合テストも選びます。ゴールのタスクがゴールのブランチに取り込み済みかは、`takt_list_tasks` が返す `goalIntegration`（`integrated`、`not_integrated`、`unknown`）で読みます。
- Pi SDK を 1.4.0 に、DeepSeek Harness SDK を 0.2.1-rc.3 に更新しました。古い managed 環境は更新が必要な状態として表示します。明示した DeepSeek Harness の認証情報は子プロセスの環境だけに渡し、追加のプラグインは引き続きほかの保存済みの認証情報を使えます。

### Fixed

- builtins などのワークフロー定義が更新されたあとも、止まったタスクを `/requeue` や `/retry` で再開できるようにしました (#1925)。保存した再開位置と `workflow_call` の呼び出し記録を、内容のハッシュではなくワークフロー名と step 名で照合し、ハッシュの違いはログに記録するだけにしました。前回の実行のレポートも引き続き使えます。保存した step がなくなった場合や種類が変わった場合は、これまでどおり位置を示して失敗します。
- PR マージタスクを requeue したとき、クローンが PR の head より進んでいる・遅れている・分岐している場合に、ワークフロー開始前に `PR head changed during retry synchronization` で失敗しないようにしました (#1911)。前回の未 push のコミットを保ち、保存した位置から続けます。
- `merge-review-fix` と `merge-review-fix-simple` で、CI の失敗の証拠を本文として展開せず、短い概要と保存したログファイルの索引として調査・修正・レビューの step に渡すようにしました。プロンプトが provider の入力の上限（約 290 万文字）を超えて止まるマージの run がありました。
- `/tell` や `takt_tell_run` で送った指示が、送った時点で動いていたセッションだけでなく、`workflow_call` の子の step を含む run のあとのすべての step に届くようにしました。
- レポートの段階が失敗した step から再開したとき、前の step が作った同じ名前の有効なレポートを欠落として扱わないようにしました。
- 大きなリポジトリや、TUI を 2 つ開いたときに、manager の TUI で `IPC request timed out` と `Daemon disconnected` が繰り返し出る問題を直しました。最初の読み込みで画面に出さない記録を送らず、読み直しでは変わった項目だけを送ります。
- Windows で、タイムアウトや中断で止めたコマンドのプロセスツリーが終了するまで待つようにし、一時ディレクトリの削除で `EPERM` にならないようにしました。
- DeepSeek Harness の runtime が後始末の完了を返したあとに、起動制限の `cleanup-blocked` が残らないようにしました。

### Internal

- GitHub が 2026-11-02 に廃止する macOS 14 の CI ランナーを macOS 15 に替えました。
- manager の eval ケースを追加し、非同期のログ保存と Devin の並列呼び出しの影響を受けたテストを直しました。

## [0.73.0] - 2026-10-27

### Added

- `takt manager` で、バックグラウンドの daemon につながるゴール相談用の TUI を開けるようにしました(#1904)。manager とゴールを相談し、`/make-goal` で会話からゴールの登録案を作り、承認を選ぶと登録します。会話は daemon で動くため、受け付けたターンは TUI を閉じても続き、同じリポジトリまたはワークスペースで manager を開き直すと同じ会話につながります。claude(claude-sdk)と codex では、manager が道具を使う前に AI の判断役が審査し、許可、理由付きの拒否、人への確認のいずれかを決めます。`manager.sensitive_paths` で機密の読み取り対象を追加でき、`runtime.yaml` の `provider.targets.internal_agents.manager-permission-judge` で判断役の provider と model を割り当てられます。daemon は `takt daemon stop` で止めます。
- 対話式の `takt list` で、実行中のタスクに **Stop（停止依頼）** で停止を依頼できるようにしました。ワーカーが自分で中断し、終了時の状態を決めます。**Mark as failed** は従来どおり状態を変えるだけです。
- `takt list --non-interactive --action delete` で `--status`、`--goal`、`--branch` による絞り込みができるようにしました。`--yes` がなければ該当タスクを一覧表示するだけで(`--format json` 対応)、`--yes` を付けると削除します。MCP ツール `takt_cleanup_tasks`(`all` ツールセット)も同じ動きで、`confirm: true` のときだけ削除します。
- `/verify` で、main モジュールにある Quint のシナリオ `run` 宣言を、`quint run` の通過後に `quint test` で実行するようにしました(#1753)。`expect` を満たさなければ検証は失敗し、すべての対象が通過したときだけ `quint verify` に進みます。

### Changed

- TAKT の動作に Git 2.38 以上が必要になりました。ゴールの完了判定で `git merge-tree --write-tree` によるツリー比較を使います。
- `merge-review-fix` と `merge-review-fix-simple` は、CI 後に `CONFLICTING` になった PR を再同期し、push、Caccia、新しい HEAD での CI 待ちを、最初のレビューを繰り返さずに行うようになりました(#1893)。再同期の回数は最初の同期を除いて `max(2, runtime の並列数 - 1)` までで、CLI で指定した並列数は Requeue と Retry でも引き継がれます。上限に達しても衝突が残る場合はコメントを残し、マージせずに COMPLETE で終わります。`BEHIND` なだけの PR は既存のマージ条件に進みます。使用済みの CI 復旧回数は変わりません。
- worktree の `auto_pr` タスクと Pipeline の `--auto-pr` で PR を正常に作成・更新した後、`caccia.enabled` が true なら Caccia を自動実行するように戻しました(#1883)。実行した workflow または自動で始まる merge workflow に Caccia effect が明示されている場合は、後処理での Caccia を抑止します。そうでなければ merge 開始前に Caccia を完了します。Git push 自体では Caccia を開始しません。

### Fixed

- Copilot provider で、月間クォータ切れ(HTTP 402)を再試行せず使い切りとして扱うようにしました。`rate_limit_fallback.switch_chain` がすぐに provider を切り替えます。429 と 402 が同時に届いた場合は 402 を優先します。@kanae-chaika さん、ありがとうございます。

### Internal

- Codex SDK を 0.164.0 に更新しました。
- マシンの負荷が高いとタイムアウトしていた manager の結合テストで、待ち時間の上限を延ばしました。

## [0.72.0] - 2026-10-23

### Added

- `takt merge` で、PR 番号の代わりに選び方を文章で渡せるようにしました(例: `takt merge "プロンプト変更以外ぜんぶ"`)(#1809)。数字だけの引数は従来どおり PR 番号として扱います。CLI の絞り込みまたは `merge.where` と、下書き・fork の除外を先に適用し、残った open PR ごとに、AI がタイトル、本文、ラベル、ブランチ名、変更ファイルのパスから判定します。選んだ PR を理由付きで、除外した PR とあわせて表示し、選んだ PR だけを開始します。判定の欠落や不正、選定用データの取得不足があると、PR の workflow を始める前に失敗します。
- `takt merge` で GitLab の MR を扱えるようにしました。番号指定と一括選択の両方に対応します。GitLab では Caccia をスキップし、マージ方法の指定と head の制約には対応していません。
- 対話モードの `takt list` に **Delete selected…** を追加しました (#1855)。実行中でないタスクをチェックボックスで選び、1 回の確認(既定は No)で削除します。後片付けは単体の Delete と同じです。1 件が失敗しても残りは続行し、結果を `Deleted M of N tasks.` と表示します。削除中の pending タスクを `takt run` は取得しません。
- アシスタントの処理中、TUI の状態行に、いま何をしているか(思考中、推論中、Bash のコマンドやファイルパスなど入力の要約付きのツール名、ストリーム中の応答)と、そのターンの経過時間を表示するようにしました (#1832)。幅の狭い端末では中断のヒントを短くします。
- DeepSeek Harness の plugin を npm パッケージから読み込めるようにしました。`provider_options.deepseek_harness.plugins` に文字列で `npm:<package-spec>` を書くか、オブジェクトの `source` に指定します(`id` と `config` は省略可)。パッケージは lifecycle scripts を実行せずに一時 runtime へインストールし、runtime の終了時に削除します。npm の source では `ref` と認証情報を含む URL を拒否します。信頼の規則は Git の plugin と同じです。@eiei114 さん、ありがとうございます。
- workflow の step で `input_reports`(`from_step`、`reports`: 名前の一覧または `all`、`optional_if_unrun`)を宣言すると、同じ workflow の別 step の完了した実行からレポートを受け取れるようにしました。選んだレポートは `{report:name}` で参照でき、プレースホルダーのないものは Phase 1 の指示に追記します。レポートが見つからない、不完全、または特定できない場合は step を失敗させます。agent step、`workflow_call`、parallel の親と sub-step で使えます。

- 静的な parallel の sub-step に `description` を書けるようにし、動的プールの候補には選ぶ基準を書く任意の `selection_hint` を追加しました。selector は両方を受け取ります。ビルトインの全 step に役目を説明する `description` を書き、セキュリティレビュアーの選択条件は `selection_hint` に移しました。

### Changed

- `runtime.yaml` の profile(`provider.profiles`)で `model` を省略できるようにしました (#1856)。省略した場合は provider の CLI の既定モデルを使い、その step には優先度の低い model の設定を適用しません。OpenCode の profile では従来どおり `model` が必須です。
- BREAKING: Caccia は workflow の `caccia` effect を明示したときだけ実行するようにしました (#1804)。push、タスク後の PR 作成・更新、Pipeline モードでは起動しなくなりました。`caccia.enabled` は effect が CodeRabbit を待つかどうかだけを決め、false または未設定なら effect はスキップされます。ビルトインの `merge-review`、`merge-review-fix`、`merge-review-fix-simple` は push のあとにこの effect を呼び、Caccia が返した head で CI を確認します。自動の CodeRabbit ループに頼っていた自作 workflow には `caccia` step を追加してください。実行前に、GitHub 上の PR の head が push したコミットに一致するまで最大 60 秒待ちます。
- `merge-review-fix` と `merge-review-fix-simple` で、CI が失敗したときにコメントして止まるのではなく回復を試みるようにしました。読み取り専用の step が失敗したチェック、ジョブのログ、PR の累積差分、関連コードを調べます。フレークや main でも落ちる失敗を含むリポジトリの欠陥には、レビュー付きの根本修正を最大 2 周行います。証拠のある外部要因なら、失敗したジョブを 1 回だけ再実行します。証拠が足りない場合や回復の上限に達した場合は、回数、最後に失敗したチェック、調査の要点をコメントし、タスクを失敗として終えます(これまではコメント後に完了扱いでした)。workflow の部品として、system input の `pr_ci_failure`、effect の `rerun_ci`、`pr_status.rerun_from`、`comment_pr` の `body_format: plain_text` を追加しました。
- アシスタントの会話の `/requeue` と `/retry` で、AI がタスクや開始位置を決められないときや選択に失敗したときは、通知して止まるのではなく一覧から選べるようにしました (#1863)。AI はまず会話で合意した内容を要約し、その要約、インラインの指示、workflow/step の完全なパスを使って選ぶので、同名の step も区別できます。AI の回答が不正なら 1 回だけ訂正を求め、それでも不正なら手動のメニューに理由を表示します。`/requeue` では、停止位置が保存されていない上限超過のタスクでも開始位置を選べます。
- `/tell` と MCP の `takt_tell_run` で、実行中のマージタスクを対象にできるようにしました。requeue や retry のあとに `takt run` や `takt watch` で動いているマージタスクも含みます。
- worktree の clone で動く step も、同じ run の中では、persona・provider・model が同じ保存済みセッションを再開するようにしました(worktree を使わない場合は以前から再開していました)。ほかの clone やプロジェクトルートとはセッションを共有せず、retry、requeue、instruct では従来どおり各 persona を新しいセッションで始めます。
- `/verify` で Alloy の `run`/`check` を並列に実行するようにしました。既定は 2 並列です (#1852)。並列数と JVM のメモリは `TAKT_ALLOY_CONCURRENCY`、`TAKT_ALLOY_HEAP`(既定 `4g`)、`TAKT_ALLOY_STACK`(既定 `64m`)で変えられます。タイムアウトや失敗したコマンドがあっても残りを止めません。検証が通らなかったときは `.takt/runs/verify-*/` の仕様とログを残し、そのパスを表示します。
- Codex、Claude SDK、claude-headless、OpenCode、Copilot で、一時的な HTTP 429 と利用量・クレジット・上限の使い切り通知を区別し、一時的なものは同じ provider で再試行するようにしました (#1816)。Codex、Claude SDK、claude-headless、Copilot は 1 秒から 30 秒のバックオフで最大 8 回、OpenCode はほかの一時障害と予算を共有して最大 2 回再試行します。その試行でツールが動いたあとの 429 はどの provider も再試行しません。使い切り通知は再試行せず、`rate_limit_fallback.switch_chain` に進むか、フォールバックがなければ中止します。
- 更新通知を stderr の 1 行(`takt: Update available X → Y (npm install --global takt)`)にしました。`--no-update-notifier` や `NO_UPDATE_NOTIFIER` で従来どおり無効にできます。
- ビルトインのレビュー・修正 workflow で、エージェントにレポートディレクトリを探させるのをやめ、`input_reports` で必要な step にレポートを渡すようにしました。`review-fix-*` と `simple*` の workflow では、レビューの裁定で修正不要となった場合、レビューをもう一周せずに最終確認へ進みます。`simple`、`simple-mini`、`simple-core` をもとにした workflow では、修正後のレビューを別の follow-up review step で行います。
- step のレポート出力に失敗した場合、あとの step がそのレポートを読むなら、続行して古いレポートを読ませるのではなく、その step を失敗させるようにしました。parallel の sub-step も同様です。
- ビルトインのセキュリティレビュアーを、ドキュメントのみ・コメントのみ・テストのみ・小さな修正という理由だけではスキップしないようにしました。セキュリティ境界に影響しうる変更や、影響がないと言い切れないほど大きい変更では選ばれます。
- ビルトインのレビュー・裁定・セキュリティのプロンプトで、確認できない前提(根拠なく外部から来ると仮定した入力、同時に動くと仮定した操作、コードが生まないデータ量など)の上でしか成り立たない指摘を出さず、受け入れないようにしました。新しい `process-deviation` policy により、supervise、final-gate、裁定、fix-plan、fix-verifier の step は、取り消せず成果物にも何も残っていない過去の作業指示からの逸脱を理由に失敗させません。
- ビルトインの最終確認で、受け入れ条件や既存の契約が求めていない外部確認を理由に BLOCKED で止めないようにしました。未確認の項目は根拠として記録し、通常の判定を続けます。
- ビルトインのフロントエンドレビューで、画面(Web ではページ)を状態と操作判断を持つ最上位の Mediator として扱うようにしました。フレームワーク標準の状態保持や採用済みの状態管理ライブラリは許容し、画面の状態を独自の層に移してページを委譲だけにする構成は REJECT します。

### Fixed

- 同じセッションを引き継いだエージェントが、レポートや判定のフェーズの制限(ファイルを読まないなど)を次の作業フェーズにも持ち越してしまう問題を修正しました。システムプロンプトで workflow・step・フェーズの仕組みと、この run の workflow の木(現在の step 付き)を伝え、各フェーズの指示の先頭で、担当している step とフェーズ、そのフェーズでしてよいこと・しないことを伝えます。判定、レポートの書き直し、parallel の sub-step、team の part、loop monitor、selector にも同じ情報を渡します。
- `takt merge` で、同じ HEAD の古い GitHub Actions の run が並行実行制御でキャンセルされ、同じ workflow の後続の run が成功した場合に、CI 失敗として扱わないようにしました。リポジトリ、workflow、HEAD、開始時刻から後続の run を一意に特定できる場合だけ、古い run を除外します。
- 古い版の上に `npm install --global takt` で上書きしたとき、空のディレクトリが残って `takt` が起動時に `Cannot find package .../string-width/index.js` で失敗する問題を修正しました (#1851)。TAKT は `update-notifier` に依存しなくなりました。
- pending タスクの取得中にディスクがいっぱいになっても、`takt run` と `takt watch` がタスクの取得を止めないようにしました。警告を出して 5 秒ごとに再試行し、空きができたら再開します。
- プロジェクトのリポジトリで Git のガベージコレクションが同時に動くと、タスクの clone 作成がまれに失敗する問題を修正しました。
- clone を作る前に失敗した worktree タスクでも Requeue と Retry を使えるようにしました。保存済みの開始 step を保ったまま新しい clone で始めます。
- `/tell` や `takt_tell_run` で送った指示を、届いた時点でタスクの `order.md` に追記するようにしました。あとの step や再開した run からも読めます。
- Codex provider で、新規と再開のどちらのスレッドでも Codex SDK の Git リポジトリ確認を省くようにしました。Git リポジトリでない(または信頼されていない)ディレクトリでも動きます。

### Internal

- global install の検査に、公開済みの最新版への上書きを追加し、CI で npm 12 も対象にしました。
- ローカルの軽い結合テストを最大 2 worker で動かし、テスト中は通知を止めるようにしました。
- フロントエンドの Mediator レビュー、確認できない前提の指摘、外部確認、レポートの受け渡しの eval suite を追加しました。
- `check:release` で lockfile と `npmDepsHash` を同期しました。

## [0.71.0] - 2026-10-15

### Added

- `takt merge [pr-number]` で、PR のレビュー・修正・マージを行う workflow を実行できるようにしました (#1704)。番号を省くと、`--author`、`--label`、`--base`、`--head`、`--managed-by-takt`、`--include-forks`、`--include-draft`、または設定の `merge.where` で開いている PR を選びます。下書きと fork は既定で除外し、fork の PR は脅威チェックを通します。既定の workflow は `merge-review-fix-simple`(読み取り専用のレビュアー 1 人のあと、裁定・修正・検証を別の step で行う)で、並列レビューは `--workflow merge-review-fix` で使えます。既定では 2 件ずつ並行して処理し(`merge.concurrency`、`--concurrency`)、マージ方法の既定は `squash` です(`merge.method`)。PR ごとに `takt list` のタスクとして記録して隔離した clone で実行し、失敗したタスクは Requeue / Retry で再開できます。`caccia.enabled` が true なら、push のたびに CodeRabbit と Caccia を挟みます。処理した PR が 1 件でも未マージのまま残ると、終了コードは 1 です。
- `takt update [provider]` で、インストール済みの provider SDK を TAKT が指定する固定バージョンに更新できるようにしました。provider を省くと、そのバージョンと異なる SDK がインストールされている provider だけを更新します。
- DeepSeek Harness provider で、`provider_options.deepseek_harness.plugins`(`id`、`source`、`ref`、`config`)から Git の plugin を読み込めるようにしました。plugin は HTTPS か SSH で一時的な runtime に clone します。定義できるのは global 設定、信頼された global の runtime profile、`TAKT_PROVIDER_OPTIONS_DEEPSEEK_HARNESS_PLUGINS` だけで、プロジェクトで定義した plugin は拒否します。lifecycle scripts は実行せず、`config` の値はログに出しません。
- `/tell`、`/retry`、`/requeue`、指示書の修正で AI がタスクを選んだり指示を作ったりしている間、TUI の状態行に進捗を表示するようにしました。

### Changed

- BREAKING: Claude Agent SDK、Codex SDK、OpenCode SDK、Pi SDK を TAKT と一緒にはインストールしないようにしました (#1738)。provider を使う前に一度 `takt install <provider>`(`claude-sdk`、`codex`、`opencode`、`pi`)を実行してください。既定の provider は `claude-sdk` なので、多くの場合は `takt install claude-sdk` が必要です。SDK は、TAKT が固定したバージョンで TAKT の設定ディレクトリ内にインストールされます。端末では、SDK が無いと実行前にインストールするかを確認します。CI、pipeline モード、`takt watch` など対話できない実行では ``Run `takt install <provider>` `` で止まるので、ジョブの中で先にインストールしてください。OpenCode は従来どおり CLI も必要です。`claude-headless`、`claude-terminal`、`cursor`、`copilot`、`kiro` は影響を受けません。
- provider SDK の固定バージョンは Claude Agent SDK 0.3.300、Codex SDK 0.162.1 です。
- DeepSeek Harness の SDK と runtime を 0.2.1-alpha.2 に更新しました (#1755)。ローカルの JSONL セッション保存に加えて、セッションログの API へのアップロードも無効にしています。既存のインストールは `takt update deepseek-harness` で更新してください。
- Pi provider で、SDK の `codemode` ツールを既定で有効にしました (#1744)。`codemode` から呼ぶツールにも、ほかのツールと同じ権限モードと `allowed_tools` を適用します。`allowed_tools` を明示して `codemode` を含めていない場合は無効のままです。
- `/go`、`/tell`、`/retry`、`/requeue` のあと、TUI は実際の結果(保存したタスク、作成した Issue の番号、実行の成否と失敗の理由)を表示し、会話にも記録するようにしました。次の AI の応答と `/go` は何が起きたかを踏まえます。これに伴い、セッション状態の保存と、次回の対話モード起動時に前回の結果を表示する機能を削除しました。
- `/go` のメニューを「タスクにつむ / Issueを建てる / その場で実行する / 会話を続ける」の順にし、「タスクにつむ」を初期選択にしました。Issue を建てるときはタスクも保存するかを確認し(既定は Yes)、その場で実行するときは、workflow が終わるまで TUI が使えなくなるため確認を挟みます(既定は No)。Escape でメニューに戻ります。PR モードでは Issue の項目を出しません。
- 同じプロジェクトで `takt run` か `takt watch` が実行中のときは、もう一方を起動しないようにしました(`TAKT run is already running for this project (PID N)`)。
- `takt list` の Sync with root と workflow の `sync_with_root` で、AI による競合解消はファイルの編集だけを行い、TAKT が競合マーカー(diff3 を含む)が残っていないことを確かめてから stage と commit を行うようにしました。バイナリの競合、無関係な追跡済みの変更、未追跡ファイルがある場合は拒否します。関連するソース・テスト・lock ファイルの更新は許可し、元からあった利用者の未 stage の編集は残します。AI の出力は実行中にストリーム表示します。
- 有効なタスクがある Issue や PR を対象にしたタスクも、利用者が追加する場合は再び追加できるようにしました。重複を防ぐのは workflow からの自動投入だけです。指示書の `Issue: #N` 行は、作業がその Issue を扱うときだけ付けます。
- retry と requeue で、引き継ぐ run やレポートが見つからない場合は、警告して続行せず、最初の step の前で止めるようにしました。通常のファイルと symlink 以外は、警告を出して引き継ぎから外します。
- CodeRabbit のレート制限の通知にある再開時刻が待機期限より前なら、`takt caccia` はその時刻に `@coderabbitai review` を 1 回投稿して待機を続けるようにしました。
- ビルトインのレビュー・修正のプロンプトで、範囲内だと示せない入力や、計画に書かれただけの設計判断を、差し戻しや修正範囲を広げる理由にしないようにしました。ステータス判定は、入力の外を調べ直して結論を覆さないようにしました。

### Fixed

- CodeRabbit がレビューを明示的に skip したとき、`takt caccia` が期限まで待ち続けないようにしました。レビュー完了とレート制限の通知は、レビュー対象のコミットと照合します。
- ステータス判定の system prompt に、ビルトインの `conductor` persona の名前だけでなく、その内容が渡るようにしました。
- 端末のサイズを変えると、TUI の入力欄と考え中の表示が重複して残る問題を直しました (#1721)。
- 日本語 IME の未確定文字が、画面下部ではなく入力位置に表示されるようにしました (#1773)。
- TUI を長く使うと `beforeExit` の `MaxListenersExceededWarning` が出る問題を直しました。
- 自動生成するブランチ名が、ローカル・リモート・保存済みの clone にある名前や、Git の参照の親子関係で衝突する名前と重ならないようにしました。
- `GIT_SSH` のパスに空白や引用符が含まれていても、リモートを確認できるようにしました。
- TAKT の設定ディレクトリのパスに symlink(macOS の `/var` など)が含まれると、`takt install deepseek-harness` のインストール検査が失敗する問題を直しました。

### Internal

- `npm run check:release` の最初に依存を同期し、実際のグローバルインストールと managed provider のインストールを確認するようにしました(`test:global-install`、`test:managed-install`)。
- 実プロバイダーの E2E で、managed SDK を実行ごとに一度だけインストールするようにしました。
- `tasks.yaml` のロックを 1 段のファイルロックにしました。
- CI のテストで不安定だった待機とプロセスの識別を直しました。

## [0.70.0] - 2026-10-09

### Added

- GitHub の Issue と PR に貼られた画像をダウンロードし、タスクの添付として配置するようにしました (#792)。Issue または `--pr` を指定した `takt add` と、`--issue` または `--pr` を指定した pipeline モードで、本文・コメント・review thread にある GitHub 上の画像（Markdown の `![...](...)` と `<img src>`）を検出します。1 件 10 MiB までの PNG、JPEG、GIF、WebP を `image-N.<拡張子>` として保存し、タスク本文の参照を `[Image #N]` に置き換えます。ダウンロードできなかった画像は警告を出して飛ばします。ダウンロードには `gh` CLI の GitHub 認証情報を使います。

### Changed

- 連続する確認プロンプトの途中で Escape を押すと、残りの質問に答えずに一連の確認を抜け、呼び出し元のメニューへ戻るようにしました (#1729)。対象は requeue（workflow の再利用、前の run の参照）、PR 作成、worktree 作成、形式仕様の利用、`/retry`、`/tell` の確認です。
- `/go`、`/retry`、`/tell`、`takt list` からの指示書改訂に添えたテキストを、会話の最後のユーザー発言として扱うようにしました (#1726)。短い同意や訂正は直前の内容に反映され、新しい要件として指示書へそのまま書き写されなくなります。テキスト付きの `/tell` も、テキストなしの場合と同じく AI が追加指示を作成するようになり、テキストをそのまま送ることはなくなりました。
- `loop_monitors` の `cycle` に 1 ステップだけを指定できるようにしました。ビルトインの修正系 workflow はこれを使って `fix` ステップだけを監視し、どの再計画の経路を通っても修正ループを検出します。
- ビルトインのレビュー・修正プロンプト (#1715):
  - プロジェクトの文書が防御対象外と明記している脅威は、新しい入口から届くだけでは blocking にしなくなりました。攻撃主体、起動条件、入力、権限、到達できる資産が変わる場合や、既存の防御を迂回する場合は従来どおり判定します。
  - 副次的な環境（TAKT では Windows）での実機確認を受入条件にしなくなり、用意できない実機を待って修正ループが止まることがなくなりました。その環境での退行は、今の環境で実装・テストできる範囲で引き続き修正します。
  - 最新の裁定が要求や既存の契約に根拠がないとして外した条件を、final gate が完了判定に使わなくなりました。
- Pi provider の SDK（`@earendil-works/pi-ai` / `@earendil-works/pi-coding-agent`）を 1.1.0 に更新しました。
- Nix flake 版を、`npm install` で解決されるのと同じ依存バージョンで組み立てるようにしました。同梱の Claude Agent SDK も 0.3.295 になり、Nix 版だけ provider ランタイムが古いままになる問題を解消しました (#1719)。

### Fixed

- OpenCode と Pi の provider で `/verify` を最後まで実行できるようにしました (#1684, #1667)。結果解釈の呼び出しは、拒否されずに、Codex、Cursor、Copilot、Kiro と同じセッション単位の読み取り専用で実行します。
- アシスタントの応答中に Escape で中断した発言を、次の発言と一緒にアシスタントへ送るようにしました (#1730)。中断した発言をアシスタントが知らないまま応答することがなくなります。中断が続いた場合も未送達の発言を順番どおりすべて送ります。`/go` などのコマンドには結合しません。
- 端末で常時スピナーを表示しているとき、stream 出力の本文が消えて空行や記号だけになる問題を修正しました (#1734)。
- Linux と macOS で、中断されたタスクのプロセス ID が別のプロセスに再利用されていると、タスクを実行中と誤判定する問題を修正しました (#1717)。プロセスの開始時刻を記録して照合します。
- CodeRabbit がレビュー完了を push 後の head の `CodeRabbit` commit status だけで知らせた場合に、`takt caccia` がタイムアウトする問題を修正しました。status が 2 ページ目以降にある場合も検出します (#1739)。
- 0.69.1 から同梱している MCP SDK を 1.32.1 に、`proxy-addr` を 2.0.8 に更新しました。TAKT を依存に持つプロジェクトで検出されていた GHSA-6qxp-vccf-f47h（high）と GHSA-jqcg-44mw-7w3h（critical）を解消します。
- `takt-default` などのビルトイン workflow で、`fix-replan` が生成前の `fix-verification.md` を参照しているという警告が出なくなりました。fix からの計画見直しは修正計画と修正報告だけを読み、検証後の見直しは `fix-verification.md` も読む新ステップ `verification-replan` に分けました。古い検証結果を現在の阻害要因として扱うこともなくなりました。

### Internal

- リリース前に `package-lock.json` を `package.json` の範囲内で更新し、`npmDepsHash` を再計算する `npm run sync:nix-deps` を追加しました。`--check` はファイルを書き換えずに差分を出します (#1719)。
- `update-notifier` をバージョン固定してパッケージに同梱するようにしました。同梱していない場合、グローバルインストール時に `update-notifier` の `boxen` が要求する古い `wrap-ansi` / `widest-line` が Ink 用に同梱したものと競合し、TAKT が起動できませんでした。
- テストの型検査のヒープ上限を 4 GB にしました。
- インライン発話、セキュリティの脅威モデル、副次環境の裁定についての prompt eval を追加しました。

## [0.69.1] - 2026-10-08

### Changed

- BREAKING: DeepSeek Harness の SDK と runtime を TAKT 本体の npm 依存から外しました。provider を使う前に `takt install deepseek-harness` を実行してください。固定版の npm 依存を TAKT 管理ディレクトリへ導入し、検出した破損を修復できます。検査を通っても動作がおかしい場合は `takt install deepseek-harness --force` で入れ直せます。TAKT の通常のインストールだけでは SDK/runtime は導入されません。旧 `takt deepseek-harness install` は引き続き使えません。

### Fixed

- TAKT を依存に持つプロジェクトで `npm ci` が `EUSAGE` で失敗する問題と、TAKT のインストール時に全利用者で DeepSeek のネイティブ依存 `koffi` のビルドが走る問題を修正しました。どちらも 0.69.0 で DeepSeek Harness の SDK/runtime を TAKT のパッケージに同梱したことが原因です (#1716)。
- グローバルインストール（`npm install -g takt`）が成功しても MCP SDK とその依存が欠け、TAKT が起動できないことがある問題を修正しました。MCP SDK、Ink、React をバージョン固定してパッケージに同梱します (#1718)。

### Internal

- CI で未公開のビルドを pack し、Ubuntu と macOS で新規環境へのグローバルインストールを確認するようにしました（`--version`、`--help`、通常起動、MCP SDK の読み込み）。公開後も npm 上の同じバージョンで同じ確認を行います (#1718)。
- `package-lock.json` を npm 10 で再生成し、npm 10 と npm 11 の両方で `npm ci` が通るようにしました。

## [0.69.0] - 2026-10-06

### Added

- `--runtime-assignment <name>` で、グローバルとプロジェクトの `runtime.yaml` をマージした `provider.assignments` から名前付きの割り当てを 1 回の実行に限って選べるようにしました (#1601)。対話起動、直接実行、pipeline、`run`、`watch` などのサブコマンドで使え、`provider.directories` より優先します。既存の `--provider`、`--model`、`--auto-strategy` の上書きは引き続き優先されます。未知の名前はエージェント起動前に失敗し、利用できる名前を表示します。選択は設定ファイルやタスクレコードに保存しません。
- CLI/TUI の通常の `assistant`、`grill-me`、`persona` 会話で `/issue <番号>` を使うと、1 件以上の Issue を取得して現在の Source Context を置き換えられるようになりました (#1628)。会話履歴と AI セッションは維持され、以降の発言と `/go` は新しい文脈を使います。取得に失敗した場合は既存の文脈を保持します。`takt exec` では使えません。
- MCP の `takt_enqueue_task` が省略可能な `draftPr` を受け付け、明示した値をタスクの `draft_pr` に保存してプロジェクト・グローバル設定より優先させるようになりました (#1677)。投入成功時の結果には、保存された `worktree`、`autoPr`、`draftPr` も返します。

### Changed

- BREAKING: `deepseek-harness` provider が、uv で構築する Python ブリッジではなく、TAKT の npm 依存として固定した公式 DeepSeek Harness TypeScript SDK と runtime を使うようになりました。Python と uv は不要です。`takt deepseek-harness install` と provider の `python_path` オプションは削除しました。セッション履歴は runtime が生きている間だけ保持され、runtime の再起動や設定変更の後は古いセッションを拒否するため、新しいセッションが必要です。明示的なツール制限と、ツールなしの report / status フェーズには対応しておらず、実行前に失敗します。以前の Python/uv 環境のファイルは自動では削除しないので、手動での片付けは設定ガイドを参照してください。
- BREAKING: Pi provider が TAKT の runtime prompt を Pi 自身の system prompt に置き換えるのではなく、後ろに追加するようになりました。Pi の組み込みの指示とスキル一覧が保たれます。従来の動作を続ける場合は `provider_options.pi.system_prompt_mode: replace`（または `TAKT_PROVIDER_OPTIONS_PI_SYSTEM_PROMPT_MODE=replace`）を設定してください。
- BREAKING: OpenCode の既定を v2 に変更しました（`@opencode/client` / `@opencode/plugin` 2.0.18、検証済み CLI 2.0.18）。v1 CLI だけを導入している環境では `TAKT_OPENCODE_VERSION=v1` を明示するか v2 を導入してください。メジャーバージョンが異なる CLI はサーバー起動前に拒否します。
- OpenCode v2 の環境由来 Skill を既定で無効にしました (#1080)。`provider_options.opencode.skills.enabled: true` または OpenCode runtime profile の `options.skills.enabled` で Phase 1 の標準探索と permission を有効にできます。Phase 2 のレポート・Phase 3 のステータス判定・strict-readonly の内部呼び出しでは Skill tool を無効にします。CLI 2.0.18 の既知の制約として、Skill を有効にした Phase 1 を実行済みの同じセッションでは、これらの呼び出しや false への切替後も OpenCode に保存済みの一覧がモデル入力に残ることがあります。初回の system 一覧と、無効で開始した後に履歴へ追加された一覧の両方を含みます。TAKT は保存済みテキストを除去しません。tool は無効なので Skill は実行できません。Phase 2 の retry や strict-readonly の新規呼び出しを含め、Skill を無効にして始める新規セッションでは tool と環境由来の一覧はどちらも出ません。v1 の動作は維持します。組み込み development/simple workflow の暗黙の `enable-skills` 付与を外し、プリセットと `takt exec` の既定は維持しました。
- step の model が、別の provider 向けの設定から引き継がれなくなりました (#1564)。model は最初に model を指定した層から決まり、その設定が採用 provider と異なる provider を指定している場合は、model を渡さず未指定にします（たとえば `--provider copilot` に、Claude 向けの `provider_routing.tags` の `model: opus` が渡らなくなります）。こうして model が未指定のまま OpenCode が選ばれた場合は、OpenCode runtime が選ぶモデルを使います。
- `session: compact` の圧縮に失敗したとき、persona の文脈を失った新しいセッションで黙って続行するのではなく、Phase 1 の前で step を停止し、保存済みセッションを破棄するようにしました (#1268)。
- 保存済みの再開位置が解決できなくなった場合、黙って最初の step からやり直すのではなく、理由を表示して有効な再開位置または再実行位置を選べるようにしました (#1225)。選択をキャンセルするとタスクを再実行せず、非対話の経路では有効な位置がなければ停止します。
- `pr_failed` のタスクで `takt list` の **Create PR** を使えるようにしました。残りの変更をコミットして push し、workflow を再実行せずに PR を作成または既存の PR を再利用します。TAKT が行う push は HTTPS・askpass・Git Credential Manager の対話プロンプトで待たなくなりました。再試行の前に認証を設定してください（例: `gh auth setup-git`）。
- `takt workflow doctor` が、callable workflow 内の `{report:...}` 参照を、同じ workflow で先に生成されるレポートと、呼び出し前に祖先 workflow が生成するレポートに照らして検証するようになりました (#1155)。生成元がない参照は、参照する step、参照名、呼び出し経路とともに報告します。workflow ガイドに、レポート参照の探索順と、近い scope の同名レポートが優先される規則を記載しました。
- `takt caccia` が実行中の進捗（レビュー待ち、未解決スレッド数、一時クローンの作成、push したコミット、解決したスレッド、反復回数）を表示するようになりました (#1698)。workflow の出力は `takt run` と同じ表示です。`takt run` や pipeline から続けて実行する caccia は親タスクの表示モードとタスク名のプレフィックスを引き継ぎ、親が silent なら何も表示しません。
- `caccia.wait_timeout_ms` の既定値を 10 分から 30 分に延ばしました。CodeRabbit の再レビューが遅いときに `takt caccia` がタイムアウトしにくくなります。
- ビルトインのレビュー・修正プロンプトを次のように改善しました。
  - 残っているのが現在の環境では確かめられない確認だけになった場合、裁定役が修正への差し戻しを繰り返さず、final gate は確認先と方法を記録して BLOCKED を返します。
  - 裁定時に、求められた検証が本当に必要か、どこまで必要かを確認します。
  - 条件が変わらないまま検証や独立レビューを繰り返さないようにしました。
  - 修正と最終確認を、変更が直接影響する契約に限定します。
  - 実装レポートが、実装フェーズの要求・完了契約・証拠を引き継ぎます。
  - 日本語プロンプトの表現とタスク範囲の条件を明確にしました。

### Fixed

- 通常のインタラクティブモードで worktree 設定質問中に Esc を押すと保存を中断して行動選択メニューへ戻り、確定済みの指示書本文と添付を会話内に保持するようになりました (#1627)。これらのプロンプトで Ctrl+C を押すと終了します。
- ベースブランチがリモートにだけある場合に、worktree タスクが `Git clone failed` で失敗しなくなりました (#1676)。clone 後は取得したベースブランチからサブモジュールを初期化し、サブモジュールのコミットや URL の変更も反映します。
- Claude 系 provider で、通常の応答やファイル内容にレート制限の文言が含まれているだけで `rate_limited` と判定しなくなりました (#1674)。単独のレート制限通知だけを検出するため、`switch_chain` を消費して workflow が中断することがなくなりました。
- 子 workflow が反復上限、`ABORT`、`blocked`、実行エラーで中断し、親の `ABORT` ルールに一致しない場合、親が `rule_no_match` ではなく子の中断理由と失敗した step を報告するようになりました。
- MCP の `takt_list_tasks` で、1 件のタスクの worktree や run 情報を読めないときに一覧全体が失敗しなくなりました。そのタスクだけが `error` を持ちます (#1677)。
- `claude-headless` で、明示した空のツール一覧（`allowed_tools: []`）がツールなしで実行されるようになり、ツールなしの report フェーズで MCP ツールが公開されなくなりました (#1580)。
- 再実行の開始位置を選ぶ画面で、狭い端末でも Resume 行の失敗位置が切れなくなりました。ラベルを短くし、workflow の経路全体をその下に表示します (#1660)。
- `takt caccia` が、push 直後に GitHub が古い PR HEAD を返しても即座に失敗せず、push 済みの HEAD が反映されるのを待ってからスレッドを解決するようになりました。

### Internal

- 既知の脆弱性がある本番依存を更新し、Nix の依存ハッシュを更新しました。
- OpenCode の実 provider E2E を既定で v2 で実行し、OpenCode probe がストリーミングのプロンプトに SSE で応答するようにしました。
- DeepSeek Harness SDK probe の結合テストで終了と初期化の待ち時間を延ばし、負荷がかかっても失敗しないようにしました。
- 共通のテスト初期化で各テストの前にイベントループへ処理を返すようにし、同期的なテストが続くファイルで CI が vitest の 60 秒の RPC タイムアウト（`Timeout calling "onTaskUpdate"`）に当たらないようにしました。

## [0.68.0] - 2026-10-03

### Changed

- BREAKING: Claude の既定 provider を Claude Agent SDK に変更しました (#1633)。provider を設定していない場合は `claude-sdk` を使い、`provider: claude` は `claude-sdk` の別名になります。従来の headless Claude Code CLI の provider は `claude-headless` に改名しました。移行方法は次のとおりです。
  - headless CLI を使い続ける場合は、`provider: claude` を `provider: claude-headless` に変更し（`runtime.yaml` の profile または legacy `config.yaml`）、コマンドラインでは `--provider claude-headless` を指定してください。
  - 権限プロファイルは選択した provider 名で参照します。新しい既定または明示した `claude-sdk` を使う場合は `provider_profiles.claude` を `provider_profiles.claude-sdk` に、headless CLI に切り替える場合は `provider_profiles.claude-headless` に移してください。移さない場合、`claude` に設定した `readonly` などのプロファイルは既定の provider に適用されず、組み込みの `edit` で動きます。共通の設定キー `provider_options.claude` は変わりません。
  - 旧 `claude` 名で保存されたセッションは再開せず、次の実行から新しいセッションを開始します。`claude-terminal` の動作は変わりません。
- `takt watch` が `concurrency` に従ってタスクを並列実行するようになりました。`takt run` と同じ worker pool を使います (#1641)。pending タスクを待ち続ける常駐動作はそのままで、キューの確認間隔は `task_poll_interval_ms` に従います（以前は 2 秒固定）。起動時に既存の失敗タスクを一度だけ再キューし、実行中に失敗したタスクも再キューします。タスクが入力待ちの間は新しいタスクを取得せず、`concurrency` が 2 以上ならタスク名を付けて出力し、Ctrl+C では実行中のタスクの完了を待って終了します。
- `/verify` が Alloy の `check` だけでなく、すべての `run` コマンドも実行するようになりました (#1657)。`run` はスコープ内に成立例があれば成功（SAT）、`check` は反例がなければ成功（UNSAT）と判定するため、制約が矛盾するモデルで `check` がすべて空虚に成功して検証を通ることがなくなりました。生成する仕様には有限スコープの整合性確認 `run {}` を含め、`run` だけのモデルも検証できます。コマンドごとの結果と成立例・反例を保存し、結果の解釈に渡します。
- 会話から作る指示書に、ユーザーが指定または採用していない確認方法（目視、手動操作、実機確認）を必須条件として加えないようにしました (#1650)。
- worktree の作成時にプロジェクト設定を同期したことで、タスク開始前から存在する設定差分について、タスクと無関係だと確認できたものはレビューで指摘・差し戻しの対象にしないようにしました (#1653)。由来が不明な差分は従来どおりレビューします。

### Fixed

- Kiro provider で、大きなプロンプトが `spawn E2BIG` で失敗しなくなりました。プロンプトをコマンドライン引数ではなく stdin で `kiro-cli` に渡します (#1661)。
- `takt caccia` の一時クローンで、既存 origin の接続方式（HTTPS / SSH）と Push URL を引き継ぐようにしました。HTTPS だけで認証している環境でも `Permission denied (publickey)` で失敗しなくなりました (#1659)。
- MCP サーバーを割り当てたステップで、persona セッションを参照時と同じキーで保存するようにしました (#1651)。以前は Phase 2 が別の会話を再開したり、次のステップの Phase 1 が直前の Phase 1 を含まない会話を再開したりすることがありました。
- Copilot provider で、Copilot CLI のレート制限による失敗を `rate_limited` として報告するようにしました。`rate_limit_fallback.switch_chain` が働くようになります (#1563)。
- TUI で、送信済みのユーザー発言の背景が再び端末幅いっぱいに表示されるようになりました (#1654)。

### Internal

- 実 provider の E2E で `claude` の代わりに `claude-headless` を実行し、`npm run test:e2e:provider:claude-headless` を追加しました。
- 更新通知を別のワーカープロセスで実行し、そのシグナルハンドラーが CLI の Ctrl+C 処理に干渉しないようにしました。

## [0.67.1] - 2026-10-01

### Changed

- Pi provider の SDK（`@earendil-works/pi-ai`、`@earendil-works/pi-coding-agent`）を 0.85.1 から 0.99.1 に更新しました (#1640)。設定の書き方は変わらず、セッションの再利用、ツールの allowlist、`readonly` / `edit` の制限、明示した extension の検査は従来どおり動きます。

### Fixed

- Kiro provider で、対話モードの最初の応答が `unexpected argument '--mcp-config'` で失敗しなくなりました (#1644)。`kiro-cli` にはこのフラグがないため、Kiro を runtime MCP 非対応の provider として扱います。対話モードではタスク状態の参照が使えないことを通知して会話を続け、workflow で Kiro に `mcp_servers` を割り当てた場合はステップの実行前に失敗します。
- 高負荷時に、タスクの読み込みやロック中に TAKT が `ETIMEDOUT` で終了しなくなりました。タスクの保存に使う helper プロセスの制限時間を 5 秒から 30 秒に延ばしました (#1647)。
- OpenCode v2 で、セッション状態の記録（`idle`、agent・model・location の切り替え）を user メッセージとして扱わないようにしました (#1648)。`idle` は毎回の応答の後に付くため、v2 では無音タイムアウト後のレート制限の判定が最新の assistant メッセージを見つけられませんでした。

### Internal

- Nix パッケージで、本番依存を prune せずに lockfile から再構築するようにし、npm 依存の hash を更新しました。
- OpenCode E2E の既定モデルを `kimi-code-plan-global/k3` に変更しました。list ツールのシムの統合テストは OpenCode v1 のバイナリでだけ実行し、会話の E2E は v2 のセッション権限も読むようにしました。

## [0.67.0] - 2026-09-30

### Added

- `takt caccia <PR番号>` で GitHub PR の CodeRabbit レビュー対応ループを実行できるようになりました (#1609)。各反復で CodeRabbit のレビューを待ち、`coderabbitai` が開始した未解決スレッドを一時クローン上のビルトイン `caccia` ワークフローで処理し、判断レポートを `.takt/runs/` に保存し、修正を push して、その反復で評価したスレッドを resolve し、push したコミットへのレビューを待ちます。人間が開始したスレッドは残し、Caccia はコメントや返信を投稿しません。プロジェクトまたはグローバル設定で `caccia.enabled: true` にすると、TAKT が PR を作成・更新した後にも自動で実行されます（既定は無効）。待機時間・反復上限・使用ワークフローは `caccia.wait_timeout_ms`・`caccia.max_iterations`・`caccia.workflow` で設定します。認証済みの GitHub CLI（`gh`）が必要です。
- CLI/TUI の `assistant` と `grill-me` の会話で `/requeue [指針]` と `/retry [指針]` を使い、失敗したタスクをキューに戻せるようになりました (#1622)。対象タスクは assistant が会話から選びます。`/requeue` はタスク名・概要・ワークフロー・開始位置を表示し（exceeded のタスクは停止位置を維持）、Y/n の確認後に `order.md` を変えずに `pending` へ戻します。`/retry` は改訂した `order.md` 全体を表示し、**Save task** / **Continue** を選べます。保存すると以前の指示書をアーカイブして `pending` へ戻します。どちらもワークフローは開始しません。後ろに付けたテキストはタスク名ではなく指針として扱います。
- `TAKT_OPENCODE_VERSION=v2` と、OpenCode v2 CLI を指す `TAKT_OPENCODE_PATH` で OpenCode v2 を明示的に選択できるようになりました (#1634)。既定は引き続き v1 で、選択した世代とメジャーバージョンが一致しない CLI は拒否します。設定は TAKT プロセス全体に適用され、世代をまたいでセッションは引き継げません。詳細は [OpenCode v1/v2 の選択](./configuration.ja.md) を参照してください。
- DeepSeek Harness provider が公式 DeepSeek Harness の credential store（`$DSH_HOME/.credentials.yaml`、既定は `~/.dsh/.credentials.yaml`）を使うようになりました (#1603)。credential は公式 runtime が解決し、TAKT は保存された値を読み取りも書き換えもしません。参照名は `$DSH_HOME/settings.yaml` の `llm-deepseek.apiKeyEnv`（既定は `DEEPSEEK_API_KEY`）から取り、その参照名の環境変数が export されていれば保存済み credential より優先します。`llm-deepseek.baseURL` が保存されている場合は実際の接続先と一致する必要があり、一致しなければ HTTP 要求の前に失敗します。以前の TAKT が TAKT 管理の home 内に書いた `.credentials.yaml` は無視されます。既知の問題として、固定版の公式 runtime `0.1.5rc1` では、HTTP エラー本文に含まれた credential が runtime の通知や保存 session に残ることがあり、TAKT 側では除去できません。

### Changed

- `/go` は最新のタスクの話題から指示書を作り、テキストなしの `/tell` は選択したタスクについての最新の議論を使うようになりました (#1629)。以前の話題は明示的にまとめた場合だけ含め、会話中の調査結果は要件ではなく参考情報として扱います。
- `/verify` のモデル検査の既定制限時間 `assistant.formal_spec.model_check_timeout_seconds` を 300 秒から 900 秒に変更しました (#1636)。
- `/verify` の結果を解釈するとき、assistant がその回の検証成果物（仕様、`parse.json`、検証器の stdout/stderr ログ）を読み取り専用で読むようになり、ログに残る違反名や反例が説明に反映されます (#1630)。
- DeepSeek Harness の失敗メッセージに、runtime の stderr と判別できない上流のテキストを含めないようにしました (#1619)。既知の SDK の失敗（JSON-RPC エラー、接続の切断、タイムアウト、プロトコルエラー、runtime の欠落）は原因ごとの固定メッセージで報告し、上流のメッセージは既知の1行形式のものだけを、モデル名・ホスト・トークンらしき値を伏せたうえで表示します。

### Fixed

- Codex が通常の応答として返す usage limit の通知を、「no rule matched」でステップを失敗させるのではなく rate limit として扱い、通知にある再試行時刻をメッセージに表示するようにしました (#1005, #1604)。
- Kiro provider が現在の `kiro-cli` で動くようになりました。`--agent-engine` を使い、ACP の stream-json イベントから応答テキストを読み取ります (#1617)。
- Pi で、明示的に設定した extension が builtin と同名のツール（例: `read`）を登録した場合、その名前が消えるのではなく、権限の範囲内で extension のツールが builtin を置き換えるようになりました (#1602)。空文字や空白だけからなる `allowedTools` はすべてのツールを拒否します。
- OpenCode で、provider がネイティブの形式指定要求（`Unsupported parameter: 'response_format'` を含む）を拒否した場合に、形式指定なしの構造化出力へ切り替えるようにしました (#1594)。
- Codex SDK を 0.159.2 に更新し、ChatGPT 認証で `gpt-6.1-sol` を指定したときに 400 エラーにならないようにしました。
- judge の段階的判定で、stage 2 で provider が失敗したときにワークフローを中断せず次の段階へ進むようにしました (#1593, #1607)。
- Claude headless で、ストリームのコールバックが投げた例外により呼び出しが止まったままにならず失敗として返るようにし、呼び出しの終了後にストリームイベントを配信しないようにしました (#1595)。
- `quint parse` が失敗したとき、`/verify` が「Process exited with status 1」だけでなく、Quint の parse エラーをファイル・行・列付きで表示するようにしました (#1610)。
- `workflow_call` のサブワークフロー実行中にステップ番号の表示が飛ばなくなりました (#883)。
- コマンドの品質ゲートが、成功したコマンドを出力が 64KB を超えたことだけで失敗扱いにしないようにしました。結果は終了コードで判定し、出力を切り詰めた旨を付記します (#784)。
- 非常に長いタスクの失敗メッセージを、`tasks.yaml`・セッション状態・Web UI のタスクストア・リトライプロンプト・端末出力で `[TRUNCATED: N bytes]` 付きで切り詰めるようにしました。既存のレコードも読み込み時に正規化します (#1273, #1613)。
- Windows で、run ディレクトリのパスが 260 文字を超えるとヘルパープロセスが `ENOENT` で失敗する問題を修正しました (#1500, #1611)。
- TUI の会話で、回答の生成中も端末のスクロールで過去の発言をたどれるようになりました (#1625)。

### Internal

- CI での Windows のプロセス終了とファイルロック競合を安定させ (#1614)、文言のスナップショットや重複したテストを整理しました (#1615)。
- ドキュメントで OpenCode を、従来の挙動どおり CLI が必要な provider として記載するようにしました。
- OpenCode v2 の受け入れ確認用に `npm run test:opencode-v2-probe` を追加しました。

## [0.66.1] - 2026-09-24

### Added

- Codex provider が `permission_control: codex` のとき、`provider_options.codex.config_profile` で名前付き設定プロファイルを選択できるようになりました (#1539, #1583)。TAKT は Codex の TOML を読み込まず、名前を `codex exec --profile <name>` として渡し、Codex が `$CODEX_HOME/<name>.config.toml` から解決します。名前には ASCII の英字・数字・ハイフン・アンダースコアだけを使えます。`permission_control: codex` なしで指定すると設定エラーになります。`TAKT_PROVIDER_OPTIONS_CODEX_CONFIG_PROFILE` でも設定できます。
- DeepSeek Harness の推論強度を、`runtime.yaml` の provider profile の `options.reasoning_effort`（`off`・`low`・`high`・`max`）または `TAKT_PROVIDER_OPTIONS_DEEPSEEK_HARNESS_REASONING_EFFORT` で指定できるようになりました (#1492, #1588)。未指定時は SDK の既定値を使います。変更や指定解除は、session ID と履歴を保ったまま次の turn から適用されます。`config.yaml` の `provider_options`、workflow の step、persona からは指定できません。

### Changed

- 通常 step と parallel sub-step の provider error を、新しいセッションで 1 回だけ再実行するようになりました (#1582)。ストリームの解析エラー（`provider_stream_parse_error`）も再実行の対象になり、parallel review の 1 体が失敗しても、他のレビュー結果を保ったまま run 全体が abort しなくなります。ユーザーの中断や外部 timeout による失敗、rate limit は再実行しません。
- ビルトインのフロントエンド指針を、新しい `gui` の knowledge と policy を軸に整理しました (#1592)。`gui` は Root からの画面の階層、ユーザー操作を上位へ通知する表示部品、状態を持ち操作の受理・処理・次の表示を判断する部品を扱います。`frontend` はこれを継承して URL・HTML・通信・アクセシビリティを扱い、React の knowledge と policy はこれらの役割を React で実現する方法を示します。

### Fixed

- 外部ファセットプールのファセットが、同じディレクトリの親を `{extends:...}` で継承できるようになりました (#1592)。symlink の親ファイルやディレクトリ外への参照は拒否します。
- Codex SDK を 0.156.1 に更新し、ChatGPT 認証で `gpt-6-luna` と reasoning effort `max` を指定したときに 400 エラーにならないようにしました (#1597)。

### Internal

- parallel の再ラウンドでファセットを選び直すテストを、セレクタの呼び出し順に依存しないようにしました (#1599)。

## [0.66.0] - 2026-09-18

### Added

- `/verify` で現在の合意内容を形式仕様として検証できます (#1518, #1570, #1578, #1584)。形式仕様モード（`assistant.formal_spec`）が有効な対話セッションで `/verify` を実行すると、assistant が現在の合意を Quint と Alloy の仕様として出力し、抽出したコードブロックを検証器にかけ、結果を同じセッションへ戻して assistant が解釈します。Quint の `parse`・`typecheck`・`run` は追加インストール不要です（Quint CLI は TAKT に同梱）。`quint verify` と Alloy Analyzer によるモデル検査には Java 17 以降が必要で、Java がない場合はその旨を明示してスキップします。Apalache と Alloy Analyzer の JAR は初回利用時にダウンロードされます（`TAKT_ALLOY_JAR` で手元の JAR を指定可能）。時相プロパティを含む仕様は TLC バックエンドで検査し、TLC の失敗理由も結果に含めます。新設の `assistant.formal_spec.model_check_timeout_seconds`（1〜86400 の整数、既定 300）で `quint verify` と Alloy のモデル検査の制限時間を設定できます。`/verify` は provider を問わず利用できます。詳細は新設の [形式仕様検証](./formal-verification.ja.md) を参照してください。
- `takt deepseek-harness install` で DeepSeek Harness の実行環境を構築できます (#1562)。同梱の `pyproject.toml` と `uv.lock` から、グローバル TAKT ディレクトリ配下に uv 管理の CPython 3.12 環境を作成・修復します（`uv sync --locked`）。システムの Python や手動の `pip install` は不要になりました。uv `>= 0.11.0` が必要で、プラットフォーム・uv・同梱アセットの検査は既存環境を削除する前に行われます。対応プラットフォームは glibc `>= 2.28` の Linux x64/arm64 と macOS arm64 `>= 14.0` で、それ以外は即座に失敗します。
- Pi の `readonly` / `edit` で、明示的に設定した extension のツールを利用できます (#1565)。`provider_options.pi.extensions` に指定した各 extension が登録するツールは、これらの制限モードでまとめて有効になります。自動検出された extension のツールは無効のままです。`allowedTools` を明示した場合、自動検出された extension のツールは列挙していても除外され、`allowedTools: []` は引き続きすべてのツールを拒否します。明示した extension の読み込み失敗や出所検証の失敗は、Pi の呼び出しをエラーで停止します。
- Web UI のチャットで assistant の応答を Markdown として表示します (#1555)。ユーザーと system のメッセージ（Retry のタスクアクション指示を含む）は、改行を保ったリテラルテキストのままです。

### Changed

- **BREAKING:** DeepSeek Harness provider は管理環境でのみ動作します (#1562, #1571)。`deepseek-harness` provider を使う前に `takt deepseek-harness install` を一度実行してください。provider の起動は管理環境のインタプリタを使い、環境の欠落や不一致は原因別のエラーで報告し、自動でのインストールや修復は行いません。`provider_options.deepseek_harness` の `python_path`・`session_root`・`cordis` と、対応する `TAKT_PROVIDER_OPTIONS_DEEPSEEK_HARNESS_*` 環境変数は削除され、これらを設定したままの設定ファイルは検証エラーになります。パッケージインデックスへのアクセスを `pip` 向けに設定していた場合は、`UV_INDEX_URL` など uv の標準設定へ移行してください。
- `/tell` を `assistant`・`grill-me`・`persona` の各会話で利用できます（モード切り替え後も含む）(#1556)。送信先の選択には、引き続き TAKT 管理の worktree clone を持つ実行中タスクが必要です。Web UI は `/tell` を実行せず、そのテキストを通常のメッセージとして assistant へ送ります。Retry と Instruct の専用会話では `/tell` は使えません。
- ビルトインの development ワークフローが `reimplement` ステップで不足を補完し、停止判断を計画へ戻します (#1554, #1575)。採用済みの計画は有効だが実装・原因調査・必須検証に不足がある場合、`development-implement`（`-dynamic` / `-team` を含む）は `reimplement` を一度実行して補完します。それでも残る不足は繰り返さずに報告して `replan` へ渡します。計画自体の欠陥や、外部操作だけが残る状態も `replan` へ戻り、続行・計画変更・停止の最終判断は `replan` が行います。必須検証だけが残る場合も `replan` から実装へ戻れるようになりました。
- ビルトインの remediation ワークフローで `fix-replan` を `fix-plan` から分離しました (#1585)。修正が差し戻された後の `fix-replan` は、前回の計画と直前の修正報告を受け取り、同じ計画を返さずに進行を妨げた理由への方針を示し、解消できない事項は計画の留意点に記録します。修正で新たに発生・露出した問題は同じ修正単位に含め、指摘の前提の反証は前提そのものが誤りだった場合に限ります。レビュアーは計画の留意点を照合し、欠陥の証拠があるものだけを指摘にします。

### Fixed

- 生成した read-only task-state server が接続されている対話では、provider の権限 allowlist に `takt_list_tasks` と `takt_get_run` を追加し、これらの MCP tool が拒否されないようにしました。Grill Me の tool と権限設定も Assistant と統一しました (#1577, #1587)。
- 生成されるタスク指示書が、ユーザーが実際に了承した範囲を保つようになりました (#1579)。「OK」のような短い了承は、直前に assistant が明示した確認事項だけを承認したものとして扱います。沈黙や話題の変更は了承の根拠にせず、assistant の提案やワークスペースの観察結果を要求や制約へ昇格させません。調査前のファイル一覧を必須の変更範囲として固定することもなくなりました。
- ツール出力に U+2028 / U+2029 が含まれると Codex の実行が `Failed to parse item:` で失敗する問題を修正しました (#1581)。これらの文字が SDK の JSON イベント行を分断していたため、SDK が読む前に Codex 子プロセスの stdout 上でエスケープします。

### Internal

- Pi SDK の更新 (#1572)。`@earendil-works/pi-ai` と `@earendil-works/pi-coding-agent` を 0.84.1 → 0.85.1 に更新し、extension ツールのポリシーの互換性を維持しました。
- nested resume point の再利用防止に回帰テストを追加し (#1574)、高負荷時に失敗する時間依存テストを安定化しました (#1590)。指示書の引き継ぎと fix-plan の阻害要因の扱いに関するプロンプト eval を追加しました。
- README と CONTRIBUTING に、Issue とあわせた PR の提出を歓迎する旨を追記しました (#1567)。

## [0.65.0] - 2026-09-11

### Added

- 実行中の worktree clone タスクへのライブ介入 (#1531, #1545)。`takt list` で実行中タスクを選ぶと状態別のアクションメニューが表示され、新しい **Interactive** を選ぶと、そのタスクを `/tell` の初期対象にした通常の assistant 会話が開きます。新しい `/tell [instruction]` コマンドは実行中の worktree clone タスクを選択し、タスク名・ワークフロー・現在のステップ・追加指示を表示して、確認後に `.takt/runs/<slug>/interventions.jsonl` へ指示を記録します。実行中のエンジンは run を止めずに、次のステップ境界（`arpeggio` ステップでは次のバッチ境界）で保留中の指示を配信します。指示を省略した場合は会話全体を独立した指示本文へ変換します。対象は確認後に再検証されるため、完了した・clone がない・差し替えられたタスクには何も送られません。対話型ターミナルが必要です。
- MCP のタスク状態ツール (#1545)。`takt-mcp` に `takt_list_tasks`（ログ・レポート本文を含まないタスク/run の要約）、`takt_get_run`（1つの run の現在のステップ・フェーズ・ログ・レポート・ライブ介入の配信状態）、`takt_tell_run`（実行中の worktree clone タスク1件へ再検証のうえ追加指示を送信）が追加されました。`takt-mcp --tool-set read-only` は読み取り2ツールだけを公開します。通常の `takt` assistant 会話は provider が MCP をサポートする場合にこの読み取り専用セットを自動で使い、タスクや run の状態について答えられます。MCP 非対応の provider では会話は継続し、タスク状態の参照が利用できない旨を報告します。

### Changed

- `takt list` の Retry 会話は、更新した指示をその場で再実行せずキューへ戻します (#1546)。`/go` 後の確認画面に更新後の指示が表示され、**Save as Task**（既定）または **Continue editing** を選びます。保存すると既存のタスクレコードが更新されて `pending` に戻り、`takt run` / `takt watch` の対象になります。Retry 会話では `/replay` と即時実行の選択肢が使えなくなり、`/cancel` はタスクを変更しません。Web UI（experimental）の Retry ダイアログも同じ流れに従います。
- ビルトインのレビュー・裁定・修正プロンプトは、指摘を義務として扱う前にその前提を検証します (#1541, #1551)。共通の evidence-based-judgment ポリシーを計画・実装・テスト作成・レビュー・裁定・Companion・修正検証へ適用し、提案方式や過去の指摘を根拠の再確認なしに要件へ昇格させず、支持証拠だけでなく既存の防御や反証も確認し、前提が反証された指摘は ID を残したまま確認のみで完了します。修正後レビューは、元の受入条件を満たした指摘に新しいテスト要求を追加して未完了のままにすることをやめ、テスト追加要求には明示的な検証義務・変更した振る舞いの未検証条件・確認済みの欠陥のいずれかの根拠が必要になります。
- ビルトインのアーキテクチャポリシー・ナレッジ・裁定が取得と保持の資源境界を一般的に扱います (#1550)。レビューは現在の要求・入力上限・実在する経路から不要な全件取得や全件蓄積を判定し、取得量・処理量・保持量・未消費量・出力量（ページング、バッファ、バックプレッシャー）を区別し、必要な全件出力や正確な集計を壊す打ち切りも拒否します。裁定は、数値目標や障害実測がないという理由だけで確認済みの欠陥を免除しなくなりました。
- ビルトインの実装完了・再計画判定が無関係な既存失敗を無視します (#1547)。完了は元要件と必須検証の充足、および変更と失敗の因果関係で判定されるため、無関係な既存失敗を含む実装レポートや要求外の未試行作業の列挙が再計画の繰り返しを招かなくなりました。変更が依存・拡大・新規露出する既存問題、必須検証の未達、新規回帰、原因不明の失敗は引き続き残件として扱います。日英の通常・dynamic・team 実装ワークフローに適用されます。

### Fixed

- 注入レポートがサブワークフローと Phase 2 へ引き継がれます (#1538)。`workflow_call` サブワークフロー内の実装担当にも、ビルトインの development / maintenance instruction が参照する親の計画・テスト報告が届くようになり、Phase 1 で解決した report の参照名・scope・本文が Phase 2（初回・複数 report・新規セッション再試行・fallback）へ引き継がれます。これにより report フェーズが上流の契約 ID を参照でき、完了済みの実装を再計画が必要と誤報告しなくなりました。#1535 の残りの受入条件は未対応のためオープンのままです。

## [0.64.1] - 2026-09-05

### Internal

- プロバイダ SDK を更新しました (#1534)。`@anthropic-ai/claude-agent-sdk` 0.3.206 → 0.3.261、`@openai/codex-sdk` 0.147.0 → 0.153.3、`@opencode-ai/sdk` 1.18.2 → 1.18.28。

## [0.64.0] - 2026-09-01

### Added

- `takt make` が対話型 Workflow Maker を起動します (#1507)。TTY 専用で、会話の前に New workflow、または project / global / builtin / repertoire のワークフローを読み取り専用のベースとして選びます。選択したソースが編集されることはありません。会話中は `/workflow` でベースを差し替え、`/go` で完全な実装指示を準備します。承認画面には作成先の `.takt/make/<timestamp>/` パスが表示され、Execute・Continue editing・Cancel だけを提示します。承認された実行は静的に到達可能な依存クロージャを独立ディレクトリ（`workflows/`、`steps/`、`facet-pools/`、`facets/`）へコピーし、参照をコピー先へ書き換えたうえで、そのディレクトリを作業ディレクトリとして builtin の `workflow-maker` ワークフローを直接実行します。タスク・worktree・コミット・push・プルリクエストは作成しません。動的または未解決の依存は実行前に失敗し、完了・失敗した実行は表示されたパスにそのまま残ります。
- グローバル設定とプロジェクト設定のパス衝突を起動時に検出します (#1505)。ホームディレクトリで実行した場合やシンボリックリンクを経由した場合など、グローバル設定ディレクトリ（`TAKT_CONFIG_DIR` または `~/.takt`）とプロジェクトの `.takt` が同一の実体パスに解決されると、CLI はプロジェクト初期化の前に、両方のパス・原因・対処を示すエラーで終了します。グローバル設定がプロジェクト設定として誤読されることはなくなりました。
- DeepSeek Harness が route 付き model 参照をサポートします (#1485)。`model` フィールドは `openai/gpt-5.4` や `my-gateway/org/custom-model` のような `<route>/<model>` 形式を受け付けます。最初の `/` より前が provider route となり、残りは opaque な model ID としてそのまま公式 SDK へ渡されます（2つ目以降の `/` や `:` は保持されます）。route なしの model は後方互換の `deepseek-official` route を使います。`/gpt-5.4`、`openai/`、空値のような不正な参照はブリッジ起動前に拒否されます。TAKT は route の allowlist を持たず、未知の route や model ID の検証は SDK に委ねます。

### Changed

- **BREAKING:** Pi の thinking level は model 参照のサフィックスではなく `provider_options.pi.thinking_level` で設定します (#1493)。受け付ける値は `off`、`minimal`、`low`、`medium`、`high`、`xhigh`、`max`（環境変数 `TAKT_PROVIDER_OPTIONS_PI_THINKING_LEVEL` で上書き可能）で、不正な値は失敗し、未設定時は Pi SDK のデフォルト `medium` が使われます。設定された level は再利用セッションのターンを含む毎ターンの前に適用されます。Pi の model 参照は `/` でのみ分割されるようになり、model ID 中の `:` はリテラルです。`model: provider/model:high` は thinking level を選択せず、`model:high` を model ID として送信します。サフィックスを削除し、代わりに `provider_options.pi.thinking_level` を設定してください。
- Companion の指摘修正はデフォルトで advisory な1ターンのみ実行します (#1503)。新設の `companion.fix_policy` は `single`（デフォルト）と `loop` を受け付けます。`single` ではレビューを1回実行し、accept された指摘を参考情報として同じ実装セッションへ渡して修正ターンを1回だけ実行し（対応の要否は実装側が判断）、再レビューせずに終了します。accept された指摘が0件なら修正ターンも実行しません。従来のレビュー→修正→再レビューのループは `fix_policy: loop` として残り、新たに accept される指摘がなくなったラウンドで終了します。設定はグローバル粒度のみで、`completion` / `live` 両方の review mode に適用され、project 値が global 値を上書きします。
- Codex への権限委譲時に `network_access` を無視します (#1504)。`provider_options.codex.permission_control: codex` のとき、解決された `network_access` 値は警告なしに受理され、Codex の権限フィールドに対しては出所を問わず無視されます。従来はこの組み合わせで fail fast していました。`reasoning_effort`、`fast_mode`、`skills` のような権限以外のオプションは引き続き適用されます。
- ビルトインの fix-plan プロンプトが、実装前に、修正に関わる独立した処理経路をすべて確認するようになりました (#1519)。受け入れ基準が対象とする各結果について、単独で結果を変え得る入力・状態を列挙し、各経路を実際の入口から観測可能な結果まで辿り、経路ごとに成功例1つと違反を検出する反例1つを記録します。fix-plan レポートには Impact Paths テーブルが加わり、検証できない経路が残る間は計画を確定しません。
- ビルトインの ai-antipattern policy が、契約根拠のない文言固定テストを検出します (#1525)。宣言された機械可読な契約根拠なしに人間向け文言を完全一致で固定するテストを AI アンチパターンとして報告します（正本は testing policy）。宣言された契約トークンへのアサーションは検出対象になりません。
- Ink TUI が起動時に過去 run の結果を通知しなくなりました (#1509)。別ターミナルで完了した `takt run` など、以前の実行が保存した結果は TUI 起動時に黙って破棄されます。プレーンリーダーは従来どおり1回表示し、TUI セッション自身が開始したワークフローの完了通知は引き続き行われます。
- Web UI（experimental）の実行グラフを永続化された証跡から描画します (#1517)。observed participant / observed boundary のラベルはライフサイクルレコード由来で、`PREV` / `NEXT` はステップや境界のポートを示し、並列呼び出しは境界のポートを通る1つの fork と1つの join として描画されます。イベントの記録順で参加者同士が連結されることはありません。

### Fixed

- Retry が `-prompts.jsonl` をセッションログとして誤選択しなくなりました (#1516)。セッションログを探す際に、run ごとの補助ログ（prompts、provider events、usage events、OTLP shadow）を除外するようになりました。run ごとのプロンプト/レスポンスデバッグログが存在しても、retry はデバッグファイルで失敗せずタスクを再実行します。

### Internal

- E2E スモークテスト、eject rollback テスト、operation-journal store テストを Windows で動作するようにし (#1510)、DeepSeek Harness クライアントテストのプラットフォーム判定と Python 判定を分離しました (#1528)。

## [0.63.0] - 2026-08-27

### Added

- `assistant.formal_spec` の object 形式（`mode` と `comments`）(#1512)。従来どおり `true` / `false` / `"Y/n"` / `"y/N"` を直接指定でき、object 形式では Alloy/Quint の `mode` と `comments` フラグを独立して設定します。project と global の object はフィールド単位で解決され、project が優先されます。`comments` が `true`（既定値）のとき、アシスタントは Quint と Alloy の各コードブロック内に状態・遷移・時相要件・不変条件・所有関係・カーディナリティに隣接した自然言語の説明コメントを書き、各記法を単独で読んでも要件を把握できるようにします。`comments: false` はこの指示だけを外し、形式仕様の量・要件網羅・構文と正確性の指示は変わりません。
- `takt ui`（experimental）がローカル Web UI を `http://127.0.0.1:20525` で起動します (#1502)。タスクと run を辿る Viewer、実行グラフ、ライブログとレポート、`/setup` と `/go` でタスクを作成する会話画面、retry や instruct などの `takt list` のタスク操作を備えます。Web UI のタスク・run・セッションは `TAKT_CONFIG_DIR` 配下の中央 state に保存され、CLI の実行は従来どおりプロジェクトローカルです。同じプロジェクトを CLI と Web UI から同時に扱うことはサポートしません。プロセスは `takt ui stop` と `takt ui restart [--port <number>]` で管理します。仕様は予告なく変更されることがあります。

### Changed

- 対話モードのコードベース調査の範囲をモードごとに定めました (#1506)。Assistant モードは現行仕様・現在の振る舞い・前提・既存の制約を理解するための読み取り専用の調査を行い、ユーザーに質問せず自分で事実を確認します。Grill Me モードは要件を問い詰めるために必要な現状の事実だけを確認します。どちらも要件の明確化に必要な事実を確認したら調査を止めます。変更対象ファイルの特定、依存関係や呼び出し経路の解析、修正案や設計案の比較、実装手順の作成はワークフロー実行に委ねます。従来の Assistant プロンプトはコードベース調査自体を禁止していました。
- ビルトイン facet が、存続する実体に対する変化後の状態契約を要求します (#1498)。要求が特定の変化（入力、環境、設定、接続状態など）を名指しし、その後もその時点の状態に合わせて振る舞うことを求め、かつ同じ画面・プロセス・接続・セッション・キャッシュが変化をまたいで存続する場合、`plan`・`write_tests`・`implement` の instruction は観測単位をその実体の寿命に合わせます。同じ実体で変化前 → 変化 → 変化後を一続きに観測することが完了証拠となり、変化前に作られた成果物も追従の対象に含め、一度だけ作る・初回だけ計算する・キャッシュする構造は plan で構造変更を含めます。`testing` policy は、条件だけ変えて別の実体を作り直す証拠、変化前の成果物を対象外にする読み替え、テストで観測できる実体を手動確認だけに送ること、契約が該当するのに `State / Ownership` や `Continuous Execution, Ownership, and Concurrency` を「該当なし」にすることを REJECT します。変化をまたいで存続する実体がない要求には適用されません。

## [0.62.0] - 2026-08-25

### Added

- 対話モードの会話設定コマンド (#1471)。`/workflow`、`/interaction`、`/provider` は起動時と同じ選択 UI を開き直し、`/model <value>` と `/effort <value>` は会話中だけ有効な自由入力の上書きを設定します。選択は一時的で保存されません。workflow・モード・provider・model の変更は次の通常メッセージか `/go` の時点で新しいアシスタントセッションを開始し、それまでの会話履歴を参考情報として一度だけ引き継ぎます。effort だけの変更は次の呼び出しから適用され、provider を変更すると一時的な model・effort の上書きは解除されます。次の入力前に複数回実行した場合は設定ごとに最後の値だけが適用されます。これらの上書きは workflow 実行には影響しません。
- rule フィールド `command_gates` (#1127)。rule の condition と遷移先を確定してから command quality gate を実行するようになりました。`required`（省略時の既定値）は rule 確定後に step の gate を実行し、成功した場合だけ遷移を適用します。失敗時は従来どおり同じ step へ失敗情報を渡して再実行します。`skip` は gate を実行せずに選択された遷移を適用するため、gate が失敗する状況でも readonly のレビュー step から `needs_fix` や `ABORT` で抜けられます。不正な値はロード時に失敗し、parallel のサブ step も同じポリシーに従います。
- Team Leader step の Companion レビュー (#1435)。Team Leader step でも通常 agent step と同じ `companion` を宣言できます。各 part は専用の Companion runtime を持ち、part が応答した直後にその時点の累積 diff をレビューし、採用された finding を同じ part セッションへ届け、そのループが収束してから part の結果を公開します。ほかの part は並行して実行を続けます。全 part が完了し Team Leader が追加作業なしと判断すると、集約前に Team 全体の完了レビューを実行します。その finding は既存の追加 part 計画へ渡され、修正 part の後には再び完了レビューが行われます。`takt-default-team`、`development-implement-team`、`development-remediation-team` は Companion を Team Leader step に接続しました。

### Changed

- **BREAKING:** 対話モードの `quiet` と `passthrough`、および workflow の `interactive_mode` フィールドを削除しました (#1471)。対話モードは `assistant`、`grill-me`、`persona` の 3 種類です。`interactive_mode` を含む workflow YAML はロードに失敗するため、フィールドを削除してください。`passthrough` の代わりにはタスクをコマンドライン引数で渡してください。
- Gherkin ガイダンスを開発・実装タスクに限定し、Gherkin の予約語を常に英語にしました (#1471, #1497)。アシスタントはまずタスクがコード・設定・インフラ・テストを作成または変更するかを判断し、調査・分析・レビュー・企画・文書作成などの実装以外のタスクは Markdown だけで記述します。`Feature`、`Scenario`、`Given`、`When`、`Then` などの構造予約語は日本語の指示書でも英語で書き、`# language` ディレクティブは使用しません。予約語に続く説明は指示書の言語で記述できます。
- 会話 TUI で送信済みのユーザー発言を強調表示します (#1490)。送信済みの発言は表示幅いっぱいの背景帯に上下 1 行の余白と `❯ ` マーカー付きで描画されます。端末が背景色を報告する場合はその色に合わせ、報告しない場合は暗いグレーと白にフォールバックします。送信前の入力は通常の入力欄の表示のままです。
- `requeue` の開始位置選択で完全な再開経路を表示します (#1494)。既定の再開候補はルート workflow、各 `workflow_call` step、呼び出し先 workflow、最終 step を引用符付きで ` > ` 区切りに並べて表示し、`Selected start position` のログにも同じ経路を出力します。
- ループ分析（experimental）が完全版レポートの非公開コピーを保存します (#1495)。worker はサニタイズ前に完全版レポートと source run を記述する `source.json` をグローバル設定ディレクトリの `loop-analysis/<source-run-slug>-<hash>/` へ保存し、サニタイズ後のレポートと PR コメントの末尾に `source run: <slug>` 行を付けます。

### Fixed

- ループ分析レポートで相対パスがマスクされなくなりました (#1495)。`reports/subworkflows/**/plan.md` のようなパスは `**` 直後の `/` が絶対パスとして扱われ `[path]` に化けていました。共通のパス sanitizer はパス境界で判定するようになり、相対パス・glob・`//` コメント・HTML 閉じタグ・URL を保持したまま、レポートと外部向けエラーメッセージ内の POSIX・Windows・UNC・`file://`・`~/` のパスをマスクします。

### Internal

- プロンプト eval スイートを `eval/agents/<step>/` と `eval/scenarios/<flow>/` に整理し、再帰的なスイート検出と重複スイート ID の拒否を追加しました (#1482)。

## [0.61.0] - 2026-08-23

### Added

- Ink 製の会話 TUI を追加しました (#1452)。stdin と stdout が TTY の場合、タスク会話は Ink で描画されます。パイプ入力は従来のプレーンな読み取りのままで、`--tui` フラグは TTY 要件を明示するだけです（TTY が無い場合はフォールバックせず失敗します）。Enter で送信、Shift+Enter または Option+Enter で改行、Esc で応答中の回答を中断できます。応答中に送信した行はキューに積まれ次のターンとして送られ、入力中のドラフトはキュー送信や再マウントを越えて保持されます。workflow・モード・実行後の選択は従来のセレクタのままです。
- assistant 会話向けの形式仕様モードを追加しました (#1454, #1457, #1466)。`assistant.formal_spec` は `true`、`false`、`"Y/n"`、`"y/N"` を受け付け、project 値が global 値より優先されます。質問形式では TTY セッション開始時に1回だけ確認し、非 TTY と ACP は標準入力を消費せず設定の既定回答を採用します。有効なセッションでは各要件を Quint と Alloy の両記法で表現し、片方の記法を省く場合は要件ごとに表現不能な理由を示します。Gherkin のガイダンスは常時利用できます。
- `runtime.yaml` にランタイム MCP 設定を追加しました (#1137, #1218)。トップレベルの `mcp` セクションに MCP サーバ定義（`${ENV}` 補間つき）とエージェントへの割り当てを記述します。`mcp` セクションは単独でも有効で、provider 解決を legacy な `config.yaml` に残したまま MCP サーバだけを注入できます。secret を含み得る補間後の command・args・URL はログに安全に出せる情報源を使うことでログへの出力を防ぎ、読み取り専用と分離実行の経路には準備済みサーバを渡しません。`servers` 定義のみのセクションは legacy な workflow `mcp_servers` と共存できます。
- `runtime.yaml` にディレクトリ別のプロバイダ割り当てを追加しました (#1455)。`provider.assignments` はトップレベルの `defaults` / `targets` と同形の名前付きセットを宣言し、`provider.directories` は起動プロジェクトディレクトリ（`~` 展開・realpath 正規化・完全一致）を assignment 名に対応付けます。同一リポジトリの複数チェックアウトでプロジェクト設定を変えずに異なるプロバイダ割り当てを使い分けられます。マッチした assignment は宣言したキーだけを置換し、省略キーはトップレベルへフォールバックします。未知の assignment 名や assignment 内の未知の profile/pool/ladder 参照はロード時に失敗します。
- `takt workflow inspect` を追加しました (#1427, #1445)。workflow を検査し、実行時と同じ解決（`--auto-strategy` を含む）で設定と解決ソースを報告します。
- Companion のレビューモードを追加しました (#1434, #1447)。`companion.review_mode` は既定の `completion`（実装者の応答成功ごとに累積差分をレビュー）と `live`（応答中の quiet・強制・コミット契機のレビューを維持）から選べます。project 値が global 値より優先され、不正な値はロード時に失敗します。
- Codex の fast mode を追加しました (#1425, #1426)。`provider_options.codex.fast_mode` は `true` または `false` を明示した場合だけ `features.fast_mode` を Codex へ送り、省略時は Codex 自身の既定に任せます。環境変数の上書きは `TAKT_PROVIDER_OPTIONS_CODEX_FAST_MODE` で、runtime profile・`provider_routing`・project / global 設定という通常のプロバイダオプション解決に従います。`takt exec` の assistant セッションにも適用されます。
- workflow 選択メニューに説明を表示できるようにしました (#1456, #1459)。カテゴリファイルの `workflows` リストがインラインの `- 名前: 説明` 形式を受け付け、説明はカテゴリツリー・フラット・ブックマークの全選択経路で workflow 名の下に薄色の行として描画されます。ビルトインの全 workflow に両言語の説明を同梱しました。空の名前・空の説明と、同一ファイル内での同名 workflow への異なる説明はロードエラーです。
- Issue から Issue を作成したとき元 Issue へリンクを自動コメントするようにしました (#1416, #1417)。対話経路で新しい Issue を作成し起点の Issue がちょうど1件の場合、確認プロンプトなしで起点 Issue に新 Issue へのリンクコメントを付けます。コメントに失敗しても警告表示のみで、作成済みの Issue とタスクは維持されます。表示する失敗理由は固定の分類（認証・権限・不存在・レート制限・ネットワーク）だけで、プロバイダの stderr を含みません。
- OTLP メトリクスのエクスポートを追加しました (#869, #873)。`observability.enabled: true` のとき、トークン使用量・キャッシュ入力トークン・推定コスト・プロバイダ起因と分類されたエラー（リトライは別カウント）・コマンド quality gate の結果をカウンタとして出力します（observability ガイドに記載）。分類済みの失敗とリトライ数は parallel と arpeggio の集約を通しても保持されます。
- 実行後のループ分析を追加しました（実験的）(#1430, #1441)。オプトインのトップレベル設定 `loop_analysis` を有効にすると、終了した run をビルトインの `loop-analysis` workflow で非同期に分析し、workflow ルールと facet の修正案を分析 run の `reports/loop-analysis.md`（`output: pr-comment` なら PR コメント）に書き出します。実験的機能であり、提案の質はチューニング中です。

### Changed

- **BREAKING:** ビルトイン workflow のカタログを再編しました (#1424, #1433, #1448)。旧 `experimental` / `takt-experimental` が新しい `default` / `takt-default` になり、旧 `simple` は `pure` に改名され、`simple` はその dynamic facet 版になりました。`review-default` は `review` に改名され `development-review` 経由でレビュアーを自動選択します。`review-fix-default` は動的な `review-fix` に置き換わり、`default-high` / `default-mini` は削除されました。既存コードの流儀を尊重して開発する `maintenance` workflow を新設しました。削除された名前（`experimental`・`takt-experimental`・`review-default`・`review-fix-default`・`default-high`・`default-mini`）を明示参照している設定は更新してください。
- `assistant.gherkin` を廃止しました (#1431)。この旧キーは警告後に無視し、変換・永続化・設定ファイル更新は行いません。対話プロンプトと最終タスク指示書プロンプトでは Gherkin のガイダンスを常時有効にしました。
- Team Leader ステップで `companion` と `dynamic_facets` を使えるようにし (#1402, #1409)、team leader の selector と companion の呼び出しにも、プロバイダから通信がない場合の制限時間を適用しました。
- Companion レビュアーが自分でリポジトリを調査するようになりました (#1439)。インライン差分だけで判断せず、定義された調査範囲内でローカル作業ツリーを読み取り専用で調査し、ラウンドごとの独立した発見を保ちます。
- ビルトインのレビュー・検証プロンプトが記録済みの証拠で判断するようになりました (#1443, #1453, #1469, #1473)。レビューを終えられるかは証拠に基づいて問題の対応状況を追跡して判断し、レビュアーと最終 synthesis は記録済みの証拠だけから判定します。fix verifier は最終結果の前に各有限集合と状態軸を再列挙し、見つけた不足を要素ごとに分類つきで記録します。計画上の対象外の行を修正対象にはせず、変更せずに保つべき範囲の境界も必ず確認します。また fix verifier は読み取り専用を保ち、作業ツリーを編集せず所見の記録だけを行います。
- Node.js の要件を >= 22.22.0 へ引き下げました (#1451)。下限は依存パッケージの engines が決めます。コンパイル済みの `dist/` は従来から Node 22 で動作していました。

### Fixed

- ステータスラインとツールスピナーが端末出力を破壊しなくなりました (#1462)。複数行のツールプレビューは表示前に1行へ畳み、スピナー行は固定120桁の上書きではなくエスケープシーケンスで消去し、対話プロンプトが入力を読む間はステータスラインを一時停止します。
- Claude Code のサブスクリプション上限がレート制限フォールバックを発動するようになりました (#1429)。Claude CLI の「hit your weekly/5-hour/session limit」メッセージを、パース済みストリーム出力内にある場合も含めてレート制限として検出し、汎用のプロバイダ失敗として表面化しないようにしました。
- Pi の npm 拡張が一時インストールより先に project / user スコープから解決されるようになりました (#1422, #1423, #1458)。既存のインストールは再インストールせず再利用し、無効化されたリソースしか無いスコープと解決に失敗したスコープは一時インストールへフォールスルーします。ロードできない拡張は run を失敗させずフォールバックします。
- 再開位置を選ぶ画面が、実行可能なステップを1つのツリーにまとめて表示するようになりました (#1437)。`workflow_call` のコンテナ項目は提示せず、再開の起点になれる実ステップだけを選択できます。
- プロンプト/レスポンスのデバッグログが workflow run 単位になりました (#1428, #1446)。`.takt/runs/<run>/logs/<sessionId>-prompts.jsonl` に書き出すため、並列 run がプロセス共通の1ファイルで混線しません。一般デバッグログは従来どおりプロセス単位です。
- Retry と Instruct がタスクの指示書を確認つきで改訂するようになりました (#1442)。両経路とも改訂後の `order.md` を提案して承認を求め、承認時にタスクの指示書を置き換えます。再実行は古い指示書に会話メモを重ねる形ではなく改訂済みの指示書を実行します。ロケールと診断情報は保持され、否認した場合は会話へ戻ります。
- タスク実行中の Ctrl-C が効き続けるようになりました (#1475)。共有 stdin を使うプロンプトの cleanup が stdin を pause しても run / watch の割り込みハンドラが再開して監視を続けるため、プロンプト後に Ctrl-C が効かなくなることがなくなりました。
- Phase 3 の状態判定と AI judge が分離実行されるようになりました (#1476)。judge の呼び出しには空のツール allowlist を与え MCP サーバも渡さないため、判定が作業ツリーや外部ツールに触れることはありません。この問題への回避策だったビルトイン workflow の `use_judge: false` を削除しました。
- 対話モードの入力をユーザーコメントとして明示するようになりました (#1460)。assistant / grill-me の各メッセージにユーザーコメントであることを示すヘッダを付け、システムプロンプトに成果物は常にタスク指示書でありコード変更ではないことを明記しました。システムプロンプトをユーザーターンへ連結するプロバイダ（Codex など）が修正依頼の形のコメントを実装依頼として解釈しなくなります。

### Internal

- `npm test` のユニット shard を `availableParallelism()` ベースの適応型（上限8）にし、PR CI のユニット matrix を4から8へ拡大しました (#1464)。補助ゲートの `/ci` は厳格な1回限りの birpc ノイズ再計測にオプトインします。
- prompt-eval プローブのライフサイクルの Windows フレークを、プローブの報告と cleanup の分離で解消しました (#1438)。ACP プロンプトテストをユーザーコメントフレーミング後の契約に追従させ (#1461)、release 検証のフレークを安定化しました (#1420)。
- 未使用の LocalLLM 由来レビュー facet と取り残し facet を削除し、implement/fix 系の quality gate に軽量統合テストを追加し (#1467)、存在しないステップ名を指すゲート設定を削除し (#1468)、TAKT 開発のドッグフーディングでのテスト実行範囲を軽量化しました (#1472)。
- プロンプト評価スイートを suite registry に集約し、不要になった recurrence ledger 系のケースを削除しました (#1415)。
- README をランディングページとして再構成して内部仕様を docs へ退避し、日本語ドキュメント全体から AI 的な言い回しと過剰な読点を除去しました (#1450)。

## [0.60.0] - 2026-08-18

### Added

- 公式 DeepSeek Harness SDK プロバイダを追加しました (#1388)。新しい `deepseek-harness` プロバイダは、公式の DeepSeek Harness Python SDK を専用の JSON-RPC ブリッジ経由で駆動します。`provider_options.deepseek_harness` で `base_url`・`session_root`・`max_tokens`・`request_timeout_ms`・`shutdown_timeout_ms`・`runtime_mode` を設定できます（`python_path` と `cordis` は信頼済みグローバル設定と環境変数のみ）。認証情報は `DEEPSEEK_API_KEY` と任意の `DEEPSEEK_BASE_URL` から取得し、API キーはブリッジのプロセス環境にだけ渡され、コマンド引数や生成 workflow の設定には出力されません。実行には Python 3.10+ と、リリースの対応する `deepseek-harness-sdk` / `deepseek-harness-runtime-bin` が必要で、対応プラットフォームは Linux x64/arm64 と macOS arm64 のみです。Windows と macOS x64 は他プロバイダへ自動的に切り替えず、即座に失敗します。本プロバイダは developer preview として提供しており、上流の API・イベントの名称や種類はリリース間で変わり得るため、新しい SDK/runtime の組み合わせを使う前に Configuration Guide のオプトイン live smoke 手順を実行してください。
- `takt-experimental-team` workflow を追加しました (#1401, #1404)。`takt-experimental` の計画・テスト・レビュー・final-gate の契約をそのまま保ち、実装・修正・再修正だけを静的な Team Leader の coder 実行に切り替えた実験的な TAKT 開発 workflow です。新設の callable workflow `development-implement-team` / `development-remediation-team` を呼び出し、リーダーと part のステップにはそれぞれのルーティングタグが付きます。現在のスキーマ制約により、この派生では実装側の dynamic facets と companion は使用しません。
- `takt list` の failed タスクに instruct と PR 作成のアクションを追加しました (#1391, #1339)。failed の run に対して、completed に既にあった対話型の instruct と同じ流れを起動できます。failed から開く会話は run の未コミット作業ツリーを対象とし、最終裁定レポートの要約と作業ツリー差分の概要を初期コンテキストとして注入します。PR 作成アクションは completed / failed の両方から利用でき、既存の auto-commit と同じ命名でコミットし、shared clone に remote が無い場合はプロジェクトリポジトリ経由で push し、PR 本文を run の最終レポートから構成します。実行前にコミット対象のファイル一覧と本文プレビューを表示して確認を取ります。
- Codex の権限制御オプション `provider_options.codex.permission_control` を追加しました (#1397)。既定の `takt` は従来どおり TAKT の permission mode を Codex SDK の `sandboxMode` / `networkAccessEnabled` に対応付けます。`permission_control: codex` を指定すると、厳密分離の structured 呼び出しを含むすべての Codex 呼び出しで両方を省略し、Codex 側の `config.toml`・`default_permissions`・permission profile が実効権限を決めます（非対話実行のための `approvalPolicy: never` は引き続き設定されます）。`network_access` との併用はできず、両方が残る設定は fail fast します。環境変数の上書きは `TAKT_PROVIDER_OPTIONS_CODEX_PERMISSION_CONTROL` です。
- `instruction` が順序付き配列を受け付けるようになりました (#1395)。ステップと parallel サブステップで、複数の instruction facet やインラインテキストを合成できます。各要素はその位置で解決され、明示的な `---` の境界で連結されます。callable workflow では配列要素に `instruction` の `facet_ref` / `facet_ref[]` パラメータを置くこともでき、`facet_ref[]` の値は前後の順序を崩さずにその位置へ展開されます。スカラー指定の挙動は変わりません。
- 簡体字中国語のドキュメントを追加しました (#1385, #1408)。導入経路（README・チュートリアル・設定・CLI リファレンス）、workflow 作成、プロバイダと外部連携、タスク管理を `.zh-CN.md` サフィックスで提供します。入口は `docs/README.zh-CN.md` です。残りのページは意図的に複製せず、英語または日本語のままです。

### Changed

- **BREAKING:** workflow YAML からプロバイダ設定を削除しました (#1398)。`provider`・`model`・`provider_options`・`auto_routing`・`rate_limit_fallback`・`workflow_config.provider*`・`workflow_call.overrides` は workflow のフィールドではなくなり、これらを書いた workflow は読み込み時に移行先を示す診断を出して失敗します。`promotion` のエントリは厳密に `{at: N}` の形だけになり（provider・model・provider options・`condition` は拒否）、マッチすると runtime ターゲットの `ladder` の次段へ進みます。provider・model・options・ルーティングは `runtime.yaml`（または従来どおり動作する legacy な `config.yaml` モード）で設定し、CLI と環境変数の上書きは引き続き利用できます。workflow YAML では、プロバイダオプションに関する指定は `capabilities` だけが残ります。
- Team Leader へのフィードバックを、セッションに蓄積せずレポート経由で長さに上限のある要約として渡すようにしました (#1407)。part の結果はレポートとして書き出され、リーダーは上限付きの要約を受け取るため、分解が長く続いてもリーダーのコンテキストが肥大しません。リーダーにはレポート全文を開いて現物を確認することを求め、エンジンは分解フェーズと追加 part の判断フェーズに読み取り専用ツール（`read`・`glob`・`grep`）を既定で与えます（ツール allowlist をサポートするプロバイダの場合）。workflow 側で `inspect_tools` を書く必要はなくなりました。明示指定は既定を上書きし、明示的な空リストは空 allowlist として保持され、ツール制限を持たないプロバイダ（Codex など）では allowlist を設定しません。planning ステップの `{previous_response}` は従来どおり無損失で渡されます。
- ビルトインのレビュー指示を集約しました (#1395, #1390)。レビュー範囲・finding の取り扱い・用語・family 探索・再発の指示を instruction ごとの facet partial から共有の `workflows/rules/` へ移し、`all_steps.rules` 経由で適用します。ドメインごとのレビュー基準は独立した policy facet（architecture・backend・frontend・react・cqrs-es・failure-boundary・implementation-semantics・resource-ownership・robustness・takt）に分割しました。実験的なレビュアーセットは再利用可能な step fragment になり、内部用の `experimental-review-adapter` / `takt-experimental-review-adapter` workflow は削除しました。`{review_scope}` は削除された `instructions/review-round-scope` partial ではなく共有ルール `findings-handling` からビルトインの汎用レビュアーへ届きます。親子の workflow ルールは `ref`・位置・解決後の内容が同一なら 1 回だけ適用されます。
- ビルトインの判断系ステップから `review` タグを外しました (#1405)。裁定・修正計画・修正検証・final-gate・supervise / synthesis の完了ステップには役割どおりのタグ（`adjudication`・`plan`・`verification`・`final-gate`・`supervise`）だけを付け、レビュアー向けのルーティングがこれらを対象に含めないようにしました。これらのステップを `review` タグでルーティングしていた設定は、役割タグへ移してください。
- ビルトインの final gate が充足判定の前に呼び出し先の実装を確認するようになりました (#1406)。呼び出し箇所の存在だけで要件充足とはみなさず、呼び出し先の実装まで追って判断します。判定不能なケースは、従来どおり判定不能として報告します。

### Fixed

- 子プロセスの stdio エラーで TAKT プロセスが異常終了しなくなりました (#1410, #1411, #1412)。子プロセスの stdin/stdout/stderr で未処理の `error` イベント（多くは相手が既に終了したストリームへの EPIPE）が起きると run 全体が停止していました。共通ガードが Claude headless・Claude terminal（tmux）・Cursor・Kiro・clone-exec・companion の git diff の各経路でこのイベントを局所処理し、OpenCode の共有サーバは専用のサーバプロセスラッパー経由で起動して起動後の出力の末尾を上限付きで保持して異常終了の原因を提示します。Codex は SDK 内部の spawn をガードし、SDK 内で発生する stdin EPIPE でもプロセスが停止しないようにしました。
- OpenCode の exact repeat 検知が、呼び出しを即座に失敗させずツールガードの回復経路を通るようになりました (#1419)。同一入力に対して同一結果が規定回数連続した場合、まずそのツールの呼び出しを止めて実際の進捗を報告するよう修正を促す指示を送り、次に新規セッションで再試行し、両方の回復手段を使い切ってから失敗します。

### Internal

- ビルド前にビルド出力を掃除し、古い成果物がパッケージへ混入しないことをテストで検証するようにしました (#1387)。あわせてドキュメントと facet に残っていた Finding Contract の記述を削除しました。
- テストの整理として、変更の影響を受けやすいテキストやビルトイン内容のアサーションを削除し、プロンプト評価スイートを復元しました (#1396, #1399, #1400)。
- coding review メトリクスと final readiness 判定の eval を拡充し (#1395, #1406)、CI で DeepSeek ブリッジの Python 3.10 互換性を検証するようにしました (#1388)。

## [0.59.1] - 2026-08-16

### Fixed

- ビルトインの review-fix ループが `review-resolution.md` の過去 finding を再裁定しなくなりました (#1393)。裁定開始時に存在する `review-resolution.md` は裁定履歴および当該ステップの出力先として扱い、finding の提出元にはしません。actionable 集合に入れるのは、直前に完了したレビューラウンドのレビュアーレポートが提出した finding だけです。セレクターによるレビュアー継続は現在の `Actionable Families` セクションのみを根拠とし、履歴・disposition・carry-forward の行では継続されません。また、最新ラウンドが finding なしで承認しているのに検証済みの修正が resolution ファイル上で繰り返されるだけの場合、ループモニターはレビュアーや同じ修正の再実行ではなく、宣言済みの非再試行の結果を選びます。

## [0.59.0] - 2026-08-16

### Added

- ワークフロー全体ルール（`all_steps.rules`）を追加しました (#1366)。ワークフローが Markdown のルールファイルを宣言でき、全エージェントステップの Phase 1 プロンプトへ自動実行ルールの後、または `position: before_instruction` で instruction の直前に注入されます。ルールファイルは `workflows/rules/` 配下の `<ref>.md` で、プロジェクト → グローバル → ビルトインの順に解決されます。呼び出されたワークフローは親のルールを継承し、自分のルールより前に追加します。ルールは出力レポート・ステータスルーティング・companion レビュアーには適用されません。
- レビュアーの completion retry（`completion_retry`）を追加しました (#1312, #1337, #1341, #1353)。ステップが `completion_retry: { retry_instruction: <facet>, min_retry?, max_retry? }` で回数に上限のある完了性チェックを有効にできます。レビュアーの成功応答のたびに新規の completion judge がレポートを元の instruction・タスク・スコープ・証拠と突き合わせ、不完全な結果は同一レビュアーセッションで retry 上限（既定 4）まで再試行されます。judge は `runtime.yaml` の新設の割り当て先 `internal_agents.review-completion-judge` で割り当てられます。
- セレクターガイダンスを追加しました (#1205, #1338)。動的 parallel と `dynamic_facets` のセレクターに、ワークフロー既存の persona / instruction facet を参照する `selector` ブロック（`persona` は任意、`instruction` は必須）を指定できます。ガイダンスは候補 ID の選び方だけを記述し、証拠参照・読み取り専用の structured 実行・候補検証・出力契約は TAKT 側が保持します。
- 全プロバイダに無応答 deadline を導入しました (#1351, #1358)。`guards.call_timeout_ms` が `codex`、`opencode`、`claude` / `claude-sdk`、`claude_terminal`、`cursor`、`copilot`、`kiro`、`pi` に適用されます。タイマーは観測可能なプロバイダイベントごとにリセットされ（既定 60 分、60,000〜86,400,000 ms）、累積実行時間には上限を設けません。OpenCode では呼び出し単位の wall-clock 上限と別建ての 10 分ストリーム idle タイムアウトを置き換えます。イベントが流れ続ける限り、正常な呼び出しは長時間でも実行を継続し、in-flight のツール呼び出しは deadline の 6 倍経過で stale になります。`claude_terminal.timeout_ms` は `guards.call_timeout_ms` 未設定時のみ使われます。
- 要求シナリオ（experimental）を追加しました (#1309, #1310, #1313, #1314, #1364)。`experimental` / `takt-experimental` ワークフローが、変種列挙・数値境界カバレッジを持つ要求シナリオから計画・テスト作成・fix-plan・final gate を実行できます。シナリオとテストの紐付けはコードへのシナリオ ID 記載ではなくレポートの対応表で行います。

### Changed

- **BREAKING:** Finding Contract の設定・実行・永続化機構を削除しました (#1321)。旧構文を含む workflow は移行先を示す load error になり、既存の `finding-contract.sqlite` は削除・移行・読み込みを行わずそのまま保持します。レビュー構成は `review-adjudication`、要求シナリオ、`final-gate` を使用してください。Finding Contract 専用のランタイム割り当て先（`intake-normalizer`、`findings-manager`、`terminal-adjudicator`、`escalation-reviewer`）と profile の `escalate` 宣言も併せて削除され、`internal_agents` は `selector`、`assistant`、`loop-judge`、`review-completion-judge` になりました。
- **BREAKING:** `runtime.yaml` の auto routing は明示的な pool 割り当てを必須にしました (#1266, #1336)。`provider.defaults` は固定 `profile` または順序付き `ladder` のいずれかで、`pool` を指定できなくなりました。auto-routing されるのは `pool` を明示宣言した `personas` / `tags` / `steps` ターゲットだけです。pool のないターゲット、ワークフロー外の処理、その他の補助処理は `provider.defaults` を使い、暗黙のデフォルト pool はありません。`workflow_call` の子は親の auto-routing コンテキストを保持し、`takt workflow preview` は実行時と同じ割り当てを表示します。
- Companion レビュアーをオプトイン化し、ラウンド単位で指摘を渡すよう再設計しました (#1307, #1311, #1323, #1344, #1354, #1362, #1367)。Companion はデフォルト無効になり、`runtime.yaml` のトップレベル `companion.enabled: true` で有効化します（グローバルとプロジェクトの値は論理 AND で合成）。厳密分離のプロバイダ制限は撤廃され、companion の structured 呼び出しはプロバイダ中立の新規セッション transport を使い（OpenCode も対象）、companion のレビュアー・モデレーター・セレクター呼び出しは常に読み取り専用で実行されます。finding のライフサイクル管理はラウンド単位での受け渡しに置き換わりました。各レビューラウンドは新規の finding リストを作り、任意のモデレーターが個別に受理・棄却し、受理された finding は実装エージェントの次のフォローアッププロンプトへ直接埋め込まれ、JSONL メールボックスは監査ログ専用になります。companion の finding と失敗は参考情報であり、ワークフローの遷移は通常の条件と Phase 3 判定だけで決まります。5 分固定の companion 呼び出しタイマーは削除され、プロバイダ deadline に一本化されました。
- ビルトインの開発・レビュー系ワークフローは、独立した merge-readiness レビューに代えて supervisor の最終要件チェックで完了するようになりました (#1370, #1372)。`merge-readiness-reviewer` / `merge-readiness-supervisor` の persona とステップは削除され、final gate の責務は要件の充足・finding の解消・再発台帳の引き継ぎの判定に限定され、プロバイダルーティングは `final-gate` タグまたは `supervise` ステップを対象にします。
- ビルトインのセキュリティレビューは全系統で脅威モデルに基づいてレビュアーを選択するようになりました (#1380)。セキュリティレビュアーは peer-review 系・単体レビュー系の固定メンバーではなくなり、既定では選択しない基準を持つ外側 pool に置かれ、境界別のセキュリティナレッジが対象ごとに動的選択されます。
- ビルトインのレビュー・修正プロンプトが収束するようになりました (#1308, #1329, #1330, #1332, #1343, #1346, #1350, #1368, #1369, #1379, #1382)。裁定結果が後続のレビュー・修正ラウンドへ届くようになり、不変条件台帳は裁定を経由して remediation インスタンス間で引き継がれ、同じ担当箇所・同じ不変条件の finding は新規 family を開かず既存 family へ合流します。fix plan で状態に上限があると主張する場合は具体的な証拠を必須とし、原因未確認のまま修正計画を確定できません。レビュースコープ契約の強制、デフォルトの明示的優先度、主要実行パスの優先、文書化済み・未実装の設定キーの検出に加え、review-fix のセレクターは未解消 finding の提出者を解消まで選び続けます。
- ビルトインのレビュアーがテスト追加を要求するのは観測可能な未検出 failure に限られるようになりました (#1318)。実装の言い換えにすぎないテストをレビュアーが要求しないよう testing ポリシーを見直しました。

### Fixed

- 存在する report を参照し、欠落時にも run を継続するよう修正しました (#1377)。requeue でコピーされた report は resume report snapshot に記録され、連鎖 requeue を含む新しい run から確実に参照できます。欠落した report・成果物は読み出し経路（instruction の `{report:...}`、judge report、動的セレクター、exec / interactive の読み出し、trace 生成）で throw せず欠落を示す一文へ置換されます。破損・整合性・安全境界の fail-fast は維持しています。
- requeue を堅牢化しました (#1359, #1363, #1365, #1374)。pre-step 失敗後もタスクを requeue でき、ステップのレポート番号は継承成果物の続きから付けられ、restart path の突合は `call_instance` に依存せず、一意に解決できない旧形式成果物は run 全体を起動不能にせず index から除外されます（無いものとして扱い、namespace は衝突防止のため予約）。
- parallel ステップの terminal error を明示的に集約し、ビルトインのレビュー系ワークフローはレビュアーのプロバイダエラー時に回数に上限を設けて再試行するようになりました (#1360)。
- Codex: 深い推論中に無応答 watchdog が誤発火しないよう `model_reasoning_summary: auto` を常時有効化し、推論中もストリームイベントが流れるようにしました (#1344)。パース失敗は parallel 集約・ワークフロー中断を通じて failure カテゴリを保持したまま表面化し、空出力に見えなくなりました (#1272, #1316)。ツールシェルは呼び出し元の `PATH` を保持します (#1386)。
- Kiro: compaction のみの応答を空の成功出力として扱わず、エラーとして拒否するようになりました (#1297, #1298)。
- 動的セレクターへ渡す過大な diff は、セレクター入力を溢れさせず切り詰めるようになりました (#1328)。

### Internal

- prompt-eval ハーネスを `tools/opencode-probe` へ移設し (#1361)、Finding Contract 時代の eval スイートと評価資産を削除しました (#1320, #1334)。
- Mock E2E シャードにもユニットシャードと同じ birpc ノイズの一回限り再計測を適用しました (#1333)。
- `@openai/codex-sdk` を 0.147.0 へ更新しました (#1371)。
- レビュアー評価の合成・動的 facet 選択・CLI 実行境界の eval を拡充し、非挙動・冗長なテストを削減しました (#1315, #1317, #1372, #1375, #1378, #1381, #1383)。
- Pi プロバイダのグローバル設定境界とリソース読み込み例を文書化し (#1340, #1348, #1349)、Finding Contract の削除で参照や記述が不整合になった文書を修復しました (#1322)。

## [0.58.0] - 2026-08-11

### Added

- Pi SDK プロバイダを追加しました (#1283, #1302)。新プロバイダ `pi` は SDK 専用のインメモリセッションで Pi を実行し、ストリーミング・中断・ネイティブ画像添付をサポートします。パーミッションモードは Pi の active-tool 許可リスト（`readonly` / `edit` / `full`）へ対応付けられ、`provider_options.pi` でリソース読み込み（`extensions`、`no_extensions`、`no_skills`、`no_prompt_templates`、`no_themes`、`no_context_files`）を制御でき、対応する `TAKT_PROVIDER_OPTIONS_PI_*` 環境変数でも上書きできます。認証情報は Pi SDK の credential store またはプロバイダ固有の環境変数を使います。Pi のパーミッションモードは SDK の active-tool 許可リストであり OS サンドボックスではありません。明示的に指定した extension は TAKT プロセス内で実行され、プロジェクトローカルの暗黙 extension は読み込まれず、厳密な読み取り専用分離を要する動的内部エージェントには Pi は使えません。
- Companion レビュアーを追加しました (#1269, #1300)。通常のエージェントステップに `companion` を宣言すると、実装エージェントと並走する読み取り専用のステートレスなレビュアーを最大3体実行できます。TAKT は変更系ツールイベントを観測し、静穏期間または強制インターバル後に累積 diff をレビューし、実装完了時に未レビュー変更を確認し、findings を `.takt/runs/{run}/companion/` 配下の companion 別 JSONL メールボックスへ追記します。open な `must_fix` findings はステップの事後条件評価前に同一セッションの修正ループを駆動し、companion の findings はレビュー裁定フローに合流し、companion の失敗は fail-soft で実装をブロックせずリトライされます。定義は `.takt/companions/`、`~/.takt/companions/`、同梱の `companions/`（AI アンチパターンレビュー companion とモデレーターを同梱）の順に解決される YAML ファイルです。companion の利用には有効な `runtime.yaml` の provider セクションが必要で、参照する各 companion は `provider.targets.companions`（固定 profile のみ）で解決され、未指定なら `provider.defaults` にフォールバックします。解決されたプロバイダは厳密な分離実行と structured output をサポートしている必要があります。
- `takt-experimental` ワークフローを追加しました (#1263, #1276, #1296, #1299)。共有の裁定・検証付き修正・フォローアップレビュー・merge-readiness フローに、TAKT 固有のレビュアーと実装 companion を加えた実験的な TAKT 開発ワークフローです。新設の `experimental-review` / `takt-experimental-review` スイートとその adapter ワークフロー (#1299) を通じて、汎用の `experimental` ワークフローとレビュアースイートを共有します。
- parallel レビュアーでの dynamic facets を追加しました (#1299)。`dynamic_facets` が静的 `parallel` の子ステップと動的 parallel の `fixed` / `pool` エントリでも宣言可能になりました。参加者選択が先に走り、選択された動的な子ごとに facet セレクターが実行されてから parallel の子が開始します。共有契約を広げずにこの合成を可能にする callable ワークフローのパラメータ型を2つ追加しました (#1263, #1296)。`facet_pool_ref` は子ローカルの facet pool を束縛し（`dynamic_facets.pool: { $param: ... }`）、`companion_ref[]` は固定 companion を供給します（`companion: { $param: ... }`。空配列は `companion` フィールド自体を省略します）。

### Changed

- **BREAKING:** ビルトインの TAKT 開発系・Finding Contract 系ワークフロー変種を統廃合しました (#1296)。`takt-default-fc`、`takt-default-high`、`takt-default-team-high`、`takt-default-localllm`、`review-fix-takt-default-high`、および Finding Contract のビルトインサブワークフロー（`finding-contract-boundary-review`、`finding-contract-local-review`、`finding-contract-remediation`、`merge-readiness-finding-contract-final-gate`、`peer-review-finding-contract`、`peer-review-finding-contract-localllm`、`peer-review-suite-finding-contract-base`）を削除しました。TAKT 開発は `takt-default` と新設の `takt-experimental` に集約され、共有の `development-core` は差し替え可能な `development-implement` / `development-remediation` サブワークフロー（および `-dynamic` 変種）を裁定・検証付き修正・フォローアップレビュー・merge-readiness とともに合成し、実装 facet pool と companion をパラメータ化します。
- `experimental` ワークフローを共有 development core を使って再構成しました (#1263, #1296, #1299)。`development-core` を呼び出す wrapper となり、動的な実装・修復サブワークフローを使い、レビュアースイートは `experimental-review-adapter` 経由で割り当てられ、同梱の AI アンチパターンレビュー companion とモデレーターがデフォルトで有効です。`experimental` の実行には実装中の companion レビューが含まれるようになりました。
- `assistant.gherkin` がグローバル設定になりました (#1260)。従来はプロジェクト専用でしたが `~/.takt/config.yaml` にも書けるようになり、プロジェクトの明示値がグローバル値を上書きします。
- ビルトインのレビュー・裁定・計画プロンプトがタスクスコープを守るようになりました (#1262, #1284, #1291)。レビュー裁定は実行可能な品質指摘を保ちながら findings をタスクスコープ内に収め（新設の `review-adjudication` policy facet が裏付け）、共有レビューポリシーは収束時の修正の適用範囲を制御し、計画・レビューの instruction は開発ワークフローでのスコープ拡大を抑制します。
- ビルトインのセキュリティレビュー facet をシステムの対象領域別に再編しました (#1270, #1274)。セキュリティポリシーをレビュー用に特化し、既存のセキュリティナレッジをシステム内の対象領域に応じてルーティングし、peer review と audit review で共有します。今回の変更は facet の再編で、レビュー内容の追加はありません。
- プロセス resume 時に動的選択を再実行するようになりました (#1292)。プロセス resume は保存済みの参加者・facet 選択を復元せず、現在の pool に対してセレクターを再実行します。削除された動的選択フィールドを含む resume ポイントはサポートされません。

### Fixed

- プロバイダの `effort` 値がそのままプロバイダへ渡るようになりました (#1261)。`effort` / `reasoning_effort` はプロバイダ別の固定 enum で検証されていたため、プロバイダが受け付けるのに TAKT が列挙していないレベルはロード時に拒否されていました。空でない値はそのまま渡します。
- Finding Contract: manager 裁定の入力超過で観測結果が欠落しなくなりました (#1278, #1281, #1287)。call-site identity が冗長な約 1.2KB のスタック表現を全 raw finding ID に埋め込み、プロンプト描画が固定 24,000 バイトの入力上限を考慮していなかったため、raw タスクが上限を超え、観測結果（解消申告を含む）が通知なく欠落していました。raw ID は圧縮形の run-path segment を使い、描画される各フィールドには可視の切り詰めマーカー付き固定バイト上限を設け（逐語引用は発行時点で長さを制限し byte-exact 照合では切り詰めない）、1 raw タスクが必ず上限に収まることを静的な予算検算テストで保証し、提出された観測が台帳への記録と理由付きの明示的な失敗のどちらにも該当しない場合は、エンジンバグとして即座に失敗する整合性検査を追加しました。
- Finding Contract: conflict 裁定が進展なく繰り返される問題を修正しました (#1264, #1265, #1267, #1271)。実際にコードが変化した場合だけ再裁定を行い、同一主張の再観測は裁定予算をリセットせず、裁定リクエストは raw findings を縮約形で参照し裁定専用の 96KiB 入力上限に収め、conflict landing の永続 registry は追記順を保ちます。これにより、入力上限を使い切って run を終了させていた reviewer と裁定の往復を防ぎます。
- Finding Contract: 未決着の conflict landing を保有する finding の解消を保留し、run を継続するようになりました (#1285, #1288, #1290)。通常の解消経路が landing を settle しないままこうした provisional finding を解消でき、直後の裁定スナップショットが不変条件違反で run 全体を停止させていました。conflict が active な間は解消を保留し、申告は裁定根拠を変更しない監査専用の添付として記録して（検証レポートの専用フィールドで報告）、裁定決着後の次ラウンドで通常どおり解消します。
- リトライした run がレポート継承と操作系譜を分離して記録するようになりました (#1293)。以前の run のレポートを継承する fallback 実行が、その継承を検証済みの操作系譜として run メタデータに記録していました。2つの出所を分けて追跡します。

### Internal

- `check:release` から prompt-eval ゲートを外し (#1259)、package-lock のメタデータを正規化し、Nix flake lock の整合性を復旧しました。
- SQLite 負荷の高い統合テストスイートを serial グループへ移し、heavy 並列 CI シャードを4から6に増やしました (#1264)。

## [0.57.0] - 2026-08-09

### Added

- `capabilities` 参照を追加しました (#1231, #1237)。ワークフロー・ステップ・parallel の子ステップに `capabilities: <name>`（またはリスト。左から右へマージし、同じ leaf は後に指定したプリセットを優先）を宣言すると、inline の `provider_options` の代わりに意味ベースのプリセットを参照できます。同梱プリセットは `readonly`（読み取り・検索・シェル・Web 参照とネットワークアクセス）、`edit`（`readonly` + ファイル作成・編集）、`enable-skills`（Codex の repo/user スキル）です。受理されるのは能力系 leaf（`allowed_tools` / `network_access` / `sandbox` / `skills`）のみで、品質系・マシン系 leaf を含むプリセットや未解決の名前はロード時に fail fast します。ステップ自身の宣言はワークフロー既定を置換し、parallel 親の解決済み capabilities は子ステップの既定になります。
- `runtime.yaml` の profile ladder を追加しました (#1231)。`defaults` と各 `provider.targets` エントリは、固定の `profile`・自動ルーティングの `pool`・順序付き `ladder` のいずれか1つを指定します。ladder は先頭 profile が初期割り当てで、ステップの `promotion` が次の段へ進めます。自己参照・循環 ladder はロード時に拒否されます。あわせて、ステップからワークフロー最上位の `mcp_servers` 定義を `mcp: [name, ...]` で名前参照でき、未解決の名前は fail fast します。
- インタラクティブモード Grill Me を追加しました (#1251)。新モード `grill-me` は、判断が分かれる論点を1問ずつ推奨付きの質問で解消しながらタスクを詰め、要件が揃ったところで `/go` を提案します。モード選択プロンプトに加わり、`interactive_mode: grill-me` で既定にもできます。
- Markdown + Gherkin のタスク指示を追加しました (#1252)。プロジェクト専用設定 `assistant.gherkin: true` を有効にすると、アシスタント対話（quiet モード含む）から生成される最終タスク指示が、背景・スコープ・設計意図・制約・検証を Markdown に保ちつつ、重要な観測可能挙動・状態遷移・境界・失敗・不変条件だけを最小限の Gherkin シナリオで表現するようになります。未設定なら従来の Markdown 指示のままです。
- 実験的な動的コーディングワークフローを追加しました (#1247, #1275)。`experimental` / `takt-experimental` wrapper は、汎用または TAKT 固有の外部 security-review facet pool を束縛する reviewer-suite adapter を選び、共有 workflow 契約を広げずに `parallel` の security reviewer へ適用します。`dynamic_facets.max_selected` は省略可能で、省略時は selector が pool 内の全候補まで選択できます。selector 失敗は実行を停止し、全候補への暗黙 fallback はありません。

### Changed

- **BREAKING:** Finding Contract の合成ロールはワークフローから provider / model を指定しなくなりました (#1234)。`finding_contract.manager` / `finding_contract.adjudicator` は persona / instruction 等のカスタマイズのみを受け付け、残存する `provider` / `model` キーはロード時に拒否されます。ロールの割り当ては新設の `runtime.yaml` `provider.targets.internal_agents` seat（`findings-manager`・`terminal-adjudicator`・`loop-judge`・`escalation-reviewer`・`intake-normalizer`）で行います。seat はすべてオプショナルで、未指定 seat はそのロールの従来の既定解決を維持します。`escalation-reviewer` seat は、レビュアー profile の `escalate` 宣言が既に有効化した格上げの宛先だけを差し替え、発火の有無は変えません。
- **BREAKING:** ビルトインワークフローを inline `provider_options` から `capabilities` 参照へ移行し、provider-options プリセットもあわせて再編しました (#1238, #1239)。`review-readonly` は `readonly` へ改名、`review-files` は削除、`enable-skills` を新設し、`edit` は従来どおりです。`extends: review-readonly` / `review-files` を使っているユーザーワークフローやフラグメントは `readonly` / `edit` へ切り替えてください。
- レビューワークフロー `compound-eye` がプロバイダ中立になりました (#1239, #1241)。プロバイダ固定だった子ステップ `claude-eye`（claude-sdk）/ `codex-eye`（codex）は中立名の `eye1` / `eye2` になり、ワークフロー YAML からプロバイダ名が消えました。`runtime.yaml`（`provider.targets.steps`）で各 eye に異なるプロバイダを割り当てて初めて複眼レビューになり、割り当てるまでは両 eye とも既定プロバイダで動きます。旧子ステップ名を対象にしたルーティング設定は `eye1` / `eye2` へ切り替えてください。
- Finding Contract レビュー（実験的機能）を Markdown に統一した intake へ作り直しました (#1219, #1221, #1222, #1226, #1227, #1229, #1230, #1232, #1235, #1246)。すべての FC レビュアー（格上げ枠含む）は通常の Markdown レポートを書き、隔離された正規化係の1回の呼び出しがそれを指摘へ変換して、引用とアンカーをファイルとバイト一致で機械検証します。構造化・レガシーの publication 記述子は廃止しました。レビュアーは観察専任になり、何が・どこで・なぜ壊れているかと引用可能な証拠の場所だけを報告し、severity・title・family の分類は正規化係が付与します。これにより、分類項目の記入漏れで正しい観察が失われることを防ぎます。エンジンがレビュースコープを算出して `review_scope` 変数としてレビュアー指示へ注入し、REJECT 整合ゲートにより 有効な claim がゼロの REJECT 判定が通知なく無視されることも防ぎます。言い直しは次ラウンドでの実行から同じラウンド内のレビュアー別 slot へ移り、フォローアップがレビュー予算を消費しなくなりました。レビュアーの profile に `escalate: <profile>` を宣言すると、最終提示をより強いモデルの完全な再レビューへ委ねられます。
- ビルトインのレビューファセットに調査規律3原則を追加し、指摘の検出力を引き上げました (#1220)。
- Finding Contract レビュー（実験的機能）が、言い直しの上限到達や未確定の conflict で即座に ABORT しなくなりました (#1257)。提示上限に達した claim-bearing な anomaly には、終端処理の前にエンジン側の証拠探しを1回だけ行います。エンジンが対象ファイルを読み、主張された行の周辺の限定ウィンドウを隔離された正規化係へ渡し、バイト一致で検証された引用だけが昇格します（台帳には `promotionOrigin: evidence-search` として記録されます）。裁定が `verification_undetermined` に終わった conflict には、レビュースコープスナップショット由来の digest で内容を特定した周辺テキストを根拠に再裁定を1回行います。ビルトインの FC ワークフローは `findings.rounds.budgetExhausted == false` の間 conflict を fix/review ループに保ち、`ABORT` は予算枯渇時の出口だけになりました。

### Fixed

- `structured_output` とレポート出力契約を併用したステップが、Phase 1 の structured output JSON ではなく Phase 2 の Markdown レポートを再び書くようになりました (#1242, #1245)。0.56.0 の Finding Contract 刷新でステップのスキーマがレポートフェーズへ渡るようになり、レポートファイルがスキーマ形の JSON になっていました。
- OpenCode の idle timeout ガードが、長い無音のツール実行中に誤発火しなくなりました (#1243)。OpenCode は `tool_use` から `tool_result` までストリームイベントを流さないため、テストスイート実行のような長いツール呼び出しがアイドルとみなされ、健全な実行が10分で切断されていました。in-flight のツール呼び出し中はアイドル計測を止めます。
- タスクのリトライ時に正しいセッションログを選択するようになりました (#1254)。phase-usage / OTel shadow ログを候補から除外し、選択を決定的にしました。

### Internal

- テストゲートを再編しました (#1249, #1250, #1253, #1255, #1258)。軽量統合ゲート（`npm run test:it`）を重量ゲート（`npm run test:it:heavy`）から分離し、観測された統合境界をユニットゲートから移し、重量統合ジョブを CI の独立ランナーへシャーディングし、直列ワークフロー統合グループを安定化しました。
- vitest の birpc `onTaskUpdate` タイムアウトノイズだけで落ちたユニットシャードは、ローカルでは1回だけ再測定するようにしました (#1244)。CI では従来どおり厳格です。

## [0.56.0] - 2026-08-07

### Added

- 実験的機能の Finding Contract を刷新しました (#1128, #1193, #1187, #1188, #1201, #1180)。指摘は run 単位の SQLite 台帳で機械検証されたレコードとして管理され、intake の契約化により弱いレビュアーモデルでもラウンドが止まらなくなりました。ワークフロー版 `takt-default-fc` を追加し、manager / adjudicator はワークフローから構成できます。一本化より前の台帳は読めません。`finding_contract:` を持たないワークフローは影響を受けません。
- 動的ファセットプールを追加しました (#1138)。通常のエージェントステップに `dynamic_facets: { pool, max_selected }` を宣言すると、内部のセレクターエージェントが指定プールからそのラウンドに注入する policy / knowledge を選びます。プールは `.takt/facet-pools/`、`~/.takt/facet-pools/`、レパートリーパッケージに置けます。未知の選択はステップ開始前に失敗し、プール全体を自動的に選び直すことはありません。再開時は保存済みの選択を復元し、セレクターを再実行しません。`parallel` の子ステップは `dynamic_facets` をスキーマレベルで拒否します。`takt eject` は参照されたプールもあわせてコピーします。
- プロバイダ設定専用のレイヤー `runtime.yaml` を追加しました (#1136)。`~/.takt/runtime.yaml` と `<project>/.takt/runtime.yaml`（プロジェクト優先）が、プロバイダ・モデル・プロバイダオプション・自動ルーティング・内部エージェント割り当てを1か所で持ちます。これまで `config.yaml` に散在していたプロバイダ設定の置き換えです。`runtime.yaml` が置き換えるのは `config.yaml` の旧プロバイダキーが担っていた設定レイヤーの既定値で、`promotion`・step 直接指定・`workflow_call`・`provider_routing`・auto routing といった上位の解決はこれまでどおり適用されます。この時点では step の provider と model はフィールド単位で独立に解決されていました。#1564 以後は、provider を伴う最初の model 指定を採用 provider と照合し、不一致なら model を未指定にします。旧プロバイダキーとの混在は、問題のファイルと移行先キーを示す診断つきで拒否され、どちらの設定も自動採用しません。CLI と環境変数の上書き（`TAKT_PROVIDER` / `TAKT_MODEL`）は引き続き最優先で、ワークフロー外の処理とセレクターの呼び出しでも同じです。`runtime.yaml` がなければ `config.yaml` は従来どおり動作します。
- `development-core` に `replan` ステップを追加しました (#1206)。`need_replan` はこれまでワークフロー全体を先頭から再走させていましたが、専用の replan ステップへ遷移して計画をその場で改訂し継続するようになりました。実行途中の再計画で完了済みの作業を捨てなくなります。
- ビルトインの implement / fix instruction に編集後のセルフスキャンを追加しました (#1179)。編集後にエージェントが変更箇所を読み直し、宣言された契約と突き合わせてから引き渡します。

### Changed

- OpenCode が分離した環境での構造化実行に対応しました (#1198)。構造化された結果を必要とするステップが、他のプロバイダーと同じように OpenCode でも動きます。
- `peer-review` の reviewers サイクル loop monitor しきい値を 5 から 3 へ下げました (#1211)。review/fix のサイクルをより早く検出します。

### Fixed

- OpenCode の構造イベント計数から content delta を除外しました (#1185)。ストリーミングされるテキストがガードの予算を消費しなくなります。
- ツール入力の繰り返し更新で機密ソースを二重計上しないようにしました (#1184)。

### Internal

- テストスイートの統合とプール再配分、および sanitize の二次オーダー経路の修正 (#1176)。
- テストタイムアウトの是正。4シャード並列で共通の15秒上限を超えていた observability wiring テストへのケース単位の予算付与 (#1212)、2つある正当な競合経路の一方を決め打ちしていた並行CASテストの修正 (#1215)、Windows 限定の60秒タイムアウト（直近の Windows CI 失敗4件のうち3件が15秒タイムアウトだったため）(#1216)。
- ドキュメント。`CLAUDE.md` を現行アーキテクチャへ全面書き直し (#1189)、全マニュアルを実装と整合 (#1177)、TAKT ロゴの追加と調整 (#1186, #1194, #1213)。

## [0.55.1] - 2026-08-04

### Changed

- 従来からある「勝手な後方互換追加の禁止」を厳密化し、契約として検証される形にしました (#1172)。明示的な互換要求が効力を持つのは記載された対象とスコープのみで、互換対象（スキーマ移行・データバックフィル・イベントアップキャスト・Read Model 再構築・API 互換）ごとに個別の根拠が必要です。既存コンシューマーを新契約へ移行する作業はレガシーサポートではなく通常の置き換え作業として区別されます。既存コードの動作・既存テスト・保存済みデータ・リリース済みであることは影響分析の証拠であって、旧経路を残す根拠にはなりません。計画の出力契約にはサポート対象とスコープを記録し、レビュアーはその契約に基づいて互換対応を検証します。契約置換の判定基準を1つの共有ポリシーに集約し、persona・工程別instruction・出力契約には各レイヤー固有の責務だけを残します。

### Fixed

- 新規インストールで ACP 連携が壊れる問題を修正しました (#1171)。`@agentclientprotocol/sdk` を `^1.3.0` へ更新し、MCP サーバー ID フィールドの改名と elicitation レスポンス契約の拡張へ追随しました。lockfile なしのインストールでは 1.0.x 向けのコードに対して 1.3.0 が解決されていました。

## [0.55.0] - 2026-08-03

### Added

- 再利用可能なワークフローステップフラグメント (#852, #1131)。任意のワークフローのステップに `uses: <name>` を書くと、`.takt/steps/`、`~/.takt/steps/`、ビルトインの `steps/`、またはレパートリーパッケージの `steps/`（`@owner/repo/name` 形式）から単一ステップのフラグメント YAML をロード時に展開します。フラグメントは必須の型付き `params`（`facet_ref`、`facet_kind` に `policy` / `knowledge` / `instruction` / `persona` / `report_format` を指定する `facet_ref[]`、`workflow_ref`）を宣言でき、呼び出し側が `with:` で値を渡し、フラグメント本体は `$param` で参照します（`policy` / `knowledge` へのファセットリストの展開も可能）。ルーティングは呼び出し側の責務で、フラグメントは `rules` を宣言できず、parallel フラグメントの呼び出し側はサブステップ用のルールツリーを渡します。展開はバリデーション前に行われるため、`takt workflow doctor`・プレビュー・プロンプトには通常のステップとして見えます。レパートリーパッケージは `steps/` ディレクトリを同梱でき、`takt eject` は参照中のフラグメントをワークフローと一緒にコピーします。
- 動的 parallel ステップ (#1139)。`parallel` ステップをオブジェクト形式にして、常に実行される `fixed` サブステップと、それぞれ `description` を持つ候補の `pool` を宣言できます。ステップ開始時に内部の読み取り専用セレクターエージェントが、タスク・スコープ内のレポート・現在の差分からそのラウンドの pool 参加者を選び、厳格な `{ selected_ids, rationale }` 構造化出力を返します。不正な選択や未知の ID は全 pool へのフォールバックではなく、参加者の起動前に失敗します。`selection.mode: replace`（デフォルト）はラウンドごとに再選択し、`cumulative` は過去の選択を保持します。ラウンドの再開時は保存済みの選択を復元してセレクターを再実行せず、`all()` / `any()` はそのラウンドの実参加者だけを集計します。`takt_providers.selector` でセレクター専用の provider / model / provider_options を指定でき、要求される読み取り専用の隔離と構造化出力の契約を満たすのは Claude・Codex・Mock です。
- 修正前のレビュー裁定 (#1154)。peer-review フローでは、レビュアーと修正ループの間に裁定ステップが入りました。review-adjudicator ペルソナが並列レビューレポートを単一の `review-resolution.md` の裁定へ統合し、修正ステップは各レポートを個別に扱う代わりに、この裁定に基づいて修正します。独立した最終ゲートは merge-readiness の監督へ統合されました。
- Retry / Requeue でネストしたサブワークフロー内のステップから開始できるようになりました (#1129)。`takt list` の開始位置プロンプトはページング付きのブラウズ可能なツリーになり、`Resume failed position` は保存済みチェックポイント（コールスタック・iteration カウンター・経過時間）を維持し、`Restart from` はそれらを引き継がずに選択位置から新しい論理実行を開始し、`Browse child workflow from` は `workflow_call` の子ワークフローへ降りてそのステップを選択できます。パスは完全修飾で表示され、深さの異なる同名ステップを区別できます。選択は実行直前に再検証され、ステップやワークフローの同一性が変わっていれば拒否されます。即時実行とタスク保存の両方が選択を引き継ぎます。
- `workflow_call` ステップの `vars` (#1157)。スカラーの実行コンテキスト（文字列・有限数値・真偽値）がネストした workflow call を通じて継承され、call ごとに上書きでき、インストラクションファセットから `{var:name}` で参照できます。未定義の値は `unspecified` として展開されます。
- `loop_monitors.ignore_steps` (#1158)。サイクル監視から任意の検証・リトライステップを除外できるため、間にオプションのステップが挟まっても論理的な `review ↔ fix` サイクルを検出できます。

### Changed

- **BREAKING:** `workflow_call` をカウントしない制御ノードへ変更し、ルート workflow の `max_steps` をすべての子孫の実 step が共有するようにしました (#1133)。callable workflow は `max_steps` を定義できず、明示するとロード時にエラーになり、callable workflow のルート直接実行も拒否されます。call wrapper 自身は provider / model を解決・記録しません。session log と trace では、call invocation と完全な call stack をキーにした provider 非依存の lifecycle record を確認できます。iteration 上限の判定はカウント対象ステップの直前だけで行われるため、上限到達時でも `workflow_call` への進入は許可され、子の最初の実 step の直前で停止します。対話的な上限延長と `--ignore-exceed` は共通の上限を引き上げます。`.takt/runs/*/reports/` 配下のサブワークフローのレポートディレクトリは `iteration-N--step-X--workflow-Y` 形式から `call-…` 形式へ変わり、旧形式の run の読み取り・resume サポートは完全に削除されました (#1170)。run の状態は各 run 内で完結するため、移行処理は提供しません。iteration 番号・wrapper の provider 情報・レポートパスを解析する利用者は更新が必要です。
- **BREAKING:** Claude 系 provider はデフォルトでファイルシステムの Skill を継承しなくなりました (#1078)。新しい `provider_options.claude.skills.enabled` フラグ（環境変数 `TAKT_PROVIDER_OPTIONS_CLAUDE_SKILLS_ENABLED` でも上書き可能）が `claude-sdk`・`claude`・`claude-terminal` の Skill 検出を制御し、デフォルトは `false` です。`claude-sdk` には `skills: []` が渡され、CLI ベースの `claude` と `claude-terminal` は `--disable-slash-commands` 付きで起動されるため、それらのセッションではカスタムスラッシュコマンドも無効になります。従来どおりの検出に戻すには `enabled: true` を設定してください。CLI ベースのセッションは起動前にフラグ対応を検証します。検証済みの最低バージョンは Claude Code 2.1.220 です。これはコンテキストフィルタでありサンドボックスではないため、Skill ファイル自体は Read や Bash から到達可能です。
- ビルトインの開発系ワークフローを共有ステップフラグメントで再構成しました (#1132, #1140, #1141, #1163)。`takt-default`、`default`、`default-high`、ドメイン別ワークフロー、`*-mini` ファミリー、`simple` ファミリーが `development-core` / `mini-core` の計画・テスト・実装・レビュー・修正フラグメントを共有し、レビュアーと修正の間に専用の `fix-plan` ステップが入りました。`default-high` と `dual` は Team Leader への委譲をやめて直接実装するようになりました。リーダー方式は `takt-default-team-high` を使用してください。
- ビルトインの計画・テスト作成・実装プロンプトが契約を追跡できるようにし、要求の根拠を必須とするようになりました (#1162, #1164, #1165, #1166)。現行モデルが確実に扱える水準に合わせたプロンプトチューニングです。計画は独立検証可能な完了義務ごとに安定した ID を割り当て、その ID を追記専用のままテストレポートから新しい `implementation-report.md` 成果物へ引き継ぎ、契約ごとの検証ステータスが記録されます。実装は ID を追加できますが、上流の ID の付け替えや転用はできません。すべての要求と完了契約は出所の明示が必須になり、現行コード・WIP 差分・テスト・レビューレポート・ナレッジ/ポリシーファセットは証拠にとどまり、要求を生み出せません。プランナーは提示された目的・制約・受け入れ基準を固定したまま扱い、タスクの読み替えやレビュアーの提案の要求への昇格を行いません。また、すべてのステップの Phase 2 レポート生成が元のワークフロータスクを要求の根拠として受け取るようになり、レポートが Phase 1 の応答内容だけに左右されることを防ぎます。
- レビューと修正が問題ファミリー単位で収束するようになりました (#1153, #1157, #1158, #1160)。レビュアーは各指摘の背後にある欠陥ファミリー全体を走査して報告し、初回レビューラウンドと上限付きのフォローアップラウンドが分離され、検証が不完全な修正は再計画ではなく専用の `fix-retry` ステップへルーティングされます。

### Removed

- **BREAKING:** ビルトインのレビューワークフローから QA レビュアーを削除しました (#1153)。`qa-reviewer` ペルソナ、`qa` ポリシー、`qa-review` 出力契約が削除され、独自の観点は coding ポリシーへ統合されました。これらを参照しているユーザーワークフローは残りのレビュアーファセットへ切り替えてください。

### Fixed

- OpenCode の実行が reasoning の多いステップで `OpenCode stream tracking limit exceeded` により中断しなくなりました (#1130)。reasoning のデルタが応答テキストとして追跡され、応答テキストのバイト予算を消費していました。part の種類を追跡し、reasoning は応答内容ではなく thinking ストリームへルーティングされ、追跡上限の失敗はどのガードに達したかを報告します。
- タスクの requeue をまたいでワークフローの進捗が保持されるようになりました (#1156, #1159)。自動 requeue やリトライされたタスクは、ネストした再開チェックポイント・リトライ iteration メタデータ・ステップカウンターを失わずに引き継ぎ、復元された iteration のステップ上限は倍々ではなくワークフローの `max_steps` ずつ線形に拡張されます。
- パスがファイルシステムルートのシンボリックリンク（macOS の `/tmp` → `/private/tmp` など）を経由するプロジェクトで、private artifact の検証が trusted root のシンボリックリンクエラーで失敗しなくなりました (#1141)。信頼境界より下のシンボリックリンクは引き続き拒否されます。
- ワークフローファイルの参照がシンボリックリンクを通じて正規化されるようになり (#1158)、同じワークフローへ異なるパスから到達しても信頼と同一性が一貫します。
- エージェントに提示される finding ledger のサマリーが、コミット前に予測した状態ではなく、コミット済みの ledger 状態を反映するようになりました (#1157)。

### Internal

- README とティーザーサイトの冒頭にチュートリアル動画プレビューを配置しました (#1121)。
- `eval/` のプロンプト評価ハーネスに、計画・修正プロンプトの変更をカバーするケースとアサーションを追加しました (#1153, #1154, #1158, #1160, #1164)。

## [0.54.1] - 2026-07-29

### Fixed

- strict structured output スキーマの不整合により、Codex の auto-routing が全ルーティング対象ステップで fallback していた問題を修正しました (#1123)。ルーター出力スキーマを estimator 生成時に検証し、スキーマの非互換が確定する場合は即座に失敗します。実行時の推定失敗では、設定された pool fallback を引き続き使用します。Codex と Claude の共通スキーマ経路は、Claude Agent SDK の query 境界まで統合テストで検証します。

## [0.54.0] - 2026-07-28

### Added

- `simple` ワークフローファミリー (#1117)。有能なモデルの判断を信頼し、オーケストレーションを最小限に抑えた 7 つのビルトインワークフローです。`simple`（計画 → テスト作成 → 実装 → コードレビュー → 修正ループ → 最終監督）、`simple-mini`（専用のテスト作成と最終監督を省略）、およびドメイン別の `simple-frontend`、`simple-backend`、`simple-cqrs`、`simple-dual`、`simple-dual-cqrs` で、各バリアントは共有の内部サブワークフロー `simple-core` に対応するナレッジとポリシーを注入します。各ステップはモデル自身に関連する利用可能スキルの選択を指示し、codex ではリポジトリ・ユーザーの Skill を継承します（`provider_options.codex.skills.repo/user: true`）。カタログに ✨ Simple カテゴリが追加され、🚀 Quick Start カテゴリの先頭が `simple` になりました。

### Internal

- スキルドキュメントのテストから特定の文面に依存したアサーションを削除し、ビルトインファセット配備テストが新しい `use-relevant-skills` インストラクションパーシャルをカバーするようにしました (#1117)。

## [0.53.0] - 2026-07-27

### Removed

- **BREAKING:** `for-local-llm` ワークフローファミリーを削除しました (#1070)。対象は `takt-default-for-local-llm`、`frontend-for-local-llm`、`backend-for-local-llm`、`backend-cqrs-for-local-llm`、`dual-for-local-llm`、`peer-review-for-local-llm` です。代わりに `takt-default` / `takt-default-high` または対応するドメインワークフローを使用してください。削除されたワークフローを参照している保存済みタスクや run は、リトライ・再開の前にワークフローを切り替えるか作り直す必要があります。
- **BREAKING:** MCP ツール `takt_create_issue_and_enqueue_task` と `takt_run_next_task` を削除しました (#1104)。MCP ツールは `takt_enqueue_task` のみになります。既存 issue の紐付けは `issue: { number }`、enqueue 前の issue 作成は `issue: { title?, labels? }` を渡してください。積んだタスクの実行は `takt run` または `takt watch` で行います。

### Added

- `takt-default-team-high` ワークフロー (#1055)。`takt-default-high` の Team Leader 版です。計画、テスト、Team Leader 主導の実装、6 つのコンパクトな専門レビュー、Team Leader 主導の修正、fail-closed な最終ゲートで構成されます。
- Team Leader の Finding Contract 修正モード (#1089, #1090, #1091, #1100)。`team_leader.mode: finding_contract_fix` を設定すると team_leader ステップが Finding Contract の修正専用ステップになります。各 part は明示的な actionable finding に割り当てられ、`complete` には検証成功とステップ開始時点の全 actionable finding の `fixCoverage` が必要で、判定は `when(structured.fix.decision == "complete")` のような機械的条件でルーティングします。ワイルドカードの contract path は拒否され (#1090)、part の `writePaths` はサンドボックスではなく並行作業間の協調契約として扱われます (#1100)。
- findings-manager が判定者に拡張されました (#1053)。dismiss 裁定と重複統合が ledger に実際に反映されるようになり、manager の状態が review-fix の judge に注入され、manager / interpreter の LLM 呼び出しが usage イベントに記録され、トークン使用量を集計できるようになりました。
- ファセットのマルチセレクト選択 (#1065)。exec のファセットエディタがマルチセレクトプロンプトに対応し、ファセット参照をまとめて選択できるようになりました。
- Codex Skill 継承の制御 (#1081)。新しい `provider_options.codex.skills.repo` / `.user` フラグ（および `TAKT_PROVIDER_OPTIONS_CODEX_SKILLS_*` 環境変数オーバーライド）で、Codex がリポジトリ（`.agents/skills`）とユーザー（`~/.agents/skills`、`$CODEX_HOME/skills`）の Skill を発見するかを制御できます。ワークフローはデフォルトでどちらのスコープも継承しなくなりました。`takt exec` はデフォルトで継承し、解決済みの値を生成ワークフローにスナップショットします。
- 再開した run がレビューレポートを引き継ぐようになりました (#1059)。run の再開時に過去のレビューレポートをベストエフォートで引き継ぐため、再開後の修正ステップがゼロから始まりません。同一 run 内の requeue では resume スナップショットをスキップします。
- 共有 fix ステップが構造化された `fix-report` を保存するようになりました (#1116)。共有 fix instruction を使うビルトインワークフローが、対応済み・未対応の finding、検証結果、family coverage を非判定の output contract として書き出すため、次の反復や再開した run が修正の続きから始められます。rules・遷移・完了判定は変更ありません。

### Changed

- **BREAKING:** Node.js `>=24.15.0` が必須になりました (#1111)。従来は `^20.20.0 || >=22.22.0` でしたが、Finding Contract authority が組み込みの `node:sqlite` モジュールを使うためです。
- **BREAKING:** Auto Routing の candidates をプールとティア中心に再設計しました (#1103)。`cost_tier` は `routing_tier`（`high` | `medium` | `low`）にリネームされ、`default_pool` と `candidate_pools`（各プールにプールローカルな `fallback`）が必須になりました。任意の `pool_rules` で tags / steps / personas をプールに固定できます。router は正規化されたタスク・ステップ指示・現在の残作業から必要ティアの推定のみを行い、候補は TAKT が決定的に選択します。`cost` と `balanced` は選択プール内で必要ティアを満たす最小の `routing_tier` を、`performance` は最大を選びます。既存の設定は `cost_tier` のリネームと `default_pool` / `candidate_pools` の追加が必要です。
- high 系ワークフローのステップ上限を 50 にしました (#1061)。`takt-default-high`、`review-fix-takt-default-high`、`takt-default-team-high` の `max_steps` を 200 から 50 に引き下げました。
- high 系ワークフローで merge-readiness を最終監督より前に実行するようにしました (#1060)。Finding Contract 用の最終ゲートは `merge-readiness-finding-contract-final-gate` として切り出されました。
- stop budget の時間上限をオプトインにしました (#1052)。`stop_budget.max_minutes` の既定値（90 分）を廃止しました。停止対象の無駄な反復（churn）はラウンド数で検出できる一方、経過時間での判定は正常な大型 run も誤停止させていたためです。ラウンド上限（既定 40）は決定的な停止保証として残ります。また、品質ゲートの実行証跡を要求する指摘を finding として起票することを全レビュアーで禁止しました。検証結果の評価は最終ゲートが担当します。
- Team Leader の総 part 数上限を撤廃しました (#1084)。leader は作業完了と判断するまでバッチを追加でき、`initial_max_parts` は最初の分解バッチのみを制限します。

### Fixed

- Team Leader の堅牢化。旧 part を取り消し、完了判定で実行中 part を待つようになりました (#1105)。不正な分解は検証診断付きで再生成され、直ちに失敗とはなりません (#1113)。中断時にフィードバックフォールバックが停止します (#1085)。reviewer anomaly の不変条件が loop monitor に渡されます (#1114)。実装判定にエージェントの完了報告が引き継がれます (#1101)。
- Finding Contract の収束と復旧の強化 (#1056, #1058, #1063, #1067, #1069, #1072, #1074, #1086, #1087, #1092, #1093)。findings-manager は dedup と証拠衝突で出力全体を破棄せず、空の結果ではなく機械分類へ縮退します (#1056)。収束状態がリトライを跨いで維持され (#1058)、finding コンテキストが再開を跨いで維持されます (#1074)。滞留した Finding Contract ワークフローは再計画し、最終ゲートの `needs_fix` 判定が尊重されます (#1069)。レビュー対象スナップショットは構造化出力契約に束縛され (#1086)、reviewer anomaly は再照合後も保持されます (#1087)。不正な manager 判定はリトライされ (#1092)、その復旧が強化されました (#1093)。説明的な裁定証拠の引用が受理されます (#1063)。修正後の loop monitor 状態が区別されます (#1067)。外部要因のみを理由とする再計画はループせず中断します (#1072)。
- 環境要因で検証不能な場合、修正ループが明示的な判定付きで中断するようになりました (#1102)。修正不能な finding に対するループを防ぎます。
- PR 由来タスクと Instruct の差分基準を統一しました (#1106)。PR の diff ref を実体化し、レビューコンテキストが実際にマージされる内容と一致します。
- 並行実行時の clone / worktree パス衝突を修正しました (#1110)。clone ディレクトリに一意なランダムサフィックスが付き、同一秒のタスク開始や PR 同期 worktree でも衝突しません。
- 隔離一時パスを短縮しました (#1071)。プラットフォームのパス長制限に収まるようにし、Windows の一時ディレクトリ環境変数の優先順位もカバーしています。
- `auto-improvement-loop` が codex で Issue → 実装 → PR → セルフレビュー → マージの一巡を完走できるようになりました (#1045)。従来は `plan_from_issue` で即座に中断していました。
- ローカルモデルでの OpenCode 実行を安定化しました (#1017)。ツール呼び出し失敗時に問題の引数が debug ログに記録されるようになり、弱いモデルで Finding Contract が進まなくなる問題を解消しました。

### Internal

- Finding Contract の状態管理を SQLite に一本化しました (#1111)。finding の状態を run のライフサイクルを記録する成果物から分離し、`.takt/runs/<run>/finding-contract.sqlite` で管理するよう再構成しました。
- ビルトインの TAKT ワークフローをルールの first-match セマンティクスに統一しました (#1083)。
- MCP stdio 統合テストが隔離済み `TAKT_CONFIG_DIR` を起動したサーバーに渡すようになり、実行者の実際の `~/.takt/config.yaml` を読まなくなりました。
- ドキュメント: 再利用可能な TAKT 概要アセット (#1108, #1109) と YouTube チュートリアルリンク (#1112) を追加しました。

## [0.52.0] - 2026-07-19

### Removed

- **BREAKING:** `{current_report}`、`{previous_report}`、`{peer_reports}`、`{report_history}` のインストラクションプレースホルダーを後方互換なしで削除しました。必要なレポート本文の展開には `{report:filename}` を使用してください。

### Added

- 自動ルーティングが実際に使えるようになりました (#1040)。0.51.0 で告知した `provider: auto` は実際には機能しておらず、よりシンプルな有効化方式に置き換えました。トップレベルの `provider` には具体的なプロバイダを指定したまま、有効な `auto_routing` candidates を定義すると、その存在によってステップごとの provider/model 自動ルーティングが有効になります。ワークフローステップ文脈のない処理（AI によるタスク slug 生成など）はトップレベルの provider/model を使い、`auto_routing.router` や candidates が暗黙のデフォルトになることはありません。`provider: auto` は受け付けなくなったため、設定していた場合は具体的なプロバイダへ書き換えてください。
- 設定キー `auto_requeue_max_attempts` と `ignore_exceed` (#935, #937)。`takt run` がワークフロー実行に失敗したタスクを設定回数まで自動で再キューできるようになりました（デフォルトの `0` は無効）。`ignore_exceed: true` は `--ignore-exceed` フラグと同様にイテレーション上限のバイパスを `takt run` と `takt watch` に適用します。CLI フラグの明示指定が優先されます。どちらのキーもグローバル設定・プロジェクト設定の両方で使えます。
- Kiro CLI プロバイダの `model` 対応 (#1034)。`kiro` プロバイダが設定された `model` を `--model` として Kiro CLI へ渡すようになりました。
- phase usage イベントへのステップメタデータ追加 (#1033)。usage イベントにステップ名・ステップ種別・ペルソナ・タグが provider/model と併せて記録され、`tools/token-usage.sh` のサマリ出力もステップを区別します。ステップ単位のトークン集計に手作業でのスパン突合が不要になりました。

### Changed

- CLI 起動の遅延ロード化 (#1035, #1047)。サブコマンド実装と設定・Git・ログ初期化を実行時に動的ロードするようにし、`--help` / `--version` の起動時間を約 84% 短縮しました（196ms → 32ms）。更新確認は親プロセスでの処理負荷の小さい同期キャッシュ読み取りと、キャッシュを更新するバックグラウンドワーカーの2段構成に分離しました。
- レビュアーの検証責務の分担 (#1048)。レビューポリシーが、レビュアーに全体テストスイートの再実行ではなく自分の指摘の再現とリスクベースの対象検証へ時間を使うよう指示するようになりました。スイート全体の検証は、それを品質ゲートとして課されたステップ（merge-readiness の最終ゲートなど）の責務です。
- review↔fix の収束強化 (#1038, #1039, #1046)。fix は同一 finding family の全分岐を一括で修正し、family カバレッジ表の報告が必須になりました。兄弟分岐を残す部分修正は非生産的なループ反復として数えられます。ピアレビューの収束ゲートは検証済みの解決で進捗を判断し、レビュー範囲をブロッキング依存に揃え、生産的なループは維持します。

### Fixed

- codex 安全フィルタの拒否応答がルール評価失敗としてワークフローを ABORT させる問題を修正 (#1050)。拒否応答（拒否パターンに一致する短い本文）を検出すると新セッションで最大2回リトライし、尽きた場合はルール評価へ流さず明示的なプロバイダエラーとして報告します。純粋な structured output 応答は拒否として扱われません。またレビューポリシーの冒頭に防御的監査であるという前提を明記し、拒否の発生率自体を下げています。
- `takt_providers.assistant` が対話プランニングだけでなく instruct / retry ペルソナにも適用されるようになりました (#1011, #1018)。0.51.0 のリリースノートに記載していましたが、実際の変更は 0.51.0 タグの後にマージされており、本リリースに含まれます。
- OpenCode のプロンプトがグローバルに直列化される問題を修正 (#1026)。プロンプトのキューイングがセッション単位になり、別セッションで走る並列ステップが同時実行されます。暗黙のリトライは従来どおり新セッションを使います。
- Kiro のセッション継続性を修正 (#781, #1036)。Kiro CLI 出力の ANSI エスケープを除去し、初回ターン後に `kiro-cli chat --list-sessions` でセッション ID を解決、以降のターンは `--resume-id` で再開するため、複数ターンのワークフローで会話文脈が失われなくなりました。セッション解決にはタイムアウトと abort シグナル伝播も追加しています。
- 自動ルーティングの structured output に strict スキーマを適用 (#1030)。未知のキーを含むルーター応答は暗黙に受理されず拒否されます。
- command 品質ゲートの `timeout_ms` が `workflow_call` の解決時にも保持されるよう修正 (#1021)。callable ワークフローの command ゲートは設定正規化の過程でタイムアウトが失われていました。

### Internal

- `.takt/config.yaml` の dogfood 品質ゲートを段階化 (#1048, #1049)。ループ内の fix/implement 系ステップは軽量ゲート（build・lint・ファイル個別のテスト・smoke E2E）を実行し、フルスイートは merge-readiness ゲートへ移動しました。
- OpenCode E2E の対象モデルを、提供終了した `qwen3-coder-next` から `ollama-cloud/qwen3.5:397b` へ更新。設定例に残っていた旧モデル名も除去しました。
- `auto_routing` のドキュメント例を実運用例に刷新し、`assistant` ルーティングの注記を追加しました。

## [0.51.0] - 2026-07-11

### Added

- オートルーティング: `provider: auto` (#921, #964)。TAKT がステップごとにプロバイダ/モデルを選択できるようになりました。`auto_routing` ブロックに `strategy`（`cost`・`balanced`・`performance`）、各ステップを分類する軽量な `router` モデル、名前付きの `candidates`（provider + model + `cost_tier`）を設定します。`rules.tags` でステップタグを特定の candidate へ決定的に固定できます。ルーティングの決定は `.takt/events/` 配下に NDJSON としてローカル記録されるだけでアップロードはされません。ローカル記録は `telemetry.routing_decisions` または `takt telemetry status|enable|disable` で制御できます。
- exec 入力での画像添付 (#934, #936)。exec の入力行を編集中に、macOS では `/paste-image` または `Ctrl+V` でクリップボード画像を添付でき、対応ターミナルからの OSC 1337 インライン画像も受け付けます。TAKT は `[Image #N]` プレースホルダを挿入し、Assistant メッセージや `/go` のノートでそれを参照するとそのリクエストに画像が送られます。`/go` 実行時には参照された画像が生成タスクスペックへコピーされます。対応フォーマットは PNG・JPEG・GIF・WebP で上限は 10 MiB。ネイティブ画像入力のないプロバイダにはローカルパス参照としてプロンプトに渡されます。
- `session: compact` モード (#994, #995)。ステップと並列サブステップで `session: compact` を指定すると、保存済みペルソナセッションを resume したうえで Phase 1 の前にプロバイダへセッション圧縮を依頼し、長時間走るペルソナをコンテキスト上限内に保てます。圧縮は Phase 1 前のみ実行され、圧縮 capability のないプロバイダはそのまま続行、圧縮失敗時は warning を出して未圧縮セッションで継続します。
- Finding Contract マネージャのプロバイダ/モデル指定 (#970, #1008)。`finding_contract.manager` に Finding Manager 合成ステップ専用の `provider` / `model` を指定できるようになりました。設定時は `provider_routing`、非推奨の `persona_providers`、ワークフローデフォルト、解決済み入力プロバイダ/モデルより優先されます。

### Changed

- Finding Manager の機械分類 (#1007)。決定可能な raw finding — 解決確認と、open finding への location+familyTag 完全一致 — をコードで分類し、マネージャ LLM には残余の判断だけを（スリム化した台帳とともに）渡すようになりました。残余ゼロかつ異議申告がなければ LLM 呼び出し自体をスキップします。実測ベンチではマネージャが毎ラウンド約 200 KB の台帳を処理し、最も多くのトークンを消費していました。
- `for-local-llm` ファミリーで `implement` の行き詰まりを ABORT ではなく `plan`（再計画）へ流すようにしました (#1009)。`write_tests` と `fix` の既存挙動に揃えたものです。ABORT はループモニターの裁定・要件不明確・レビュー対立に限定されます。
- 同梱 SDK を更新: `@openai/codex-sdk` 0.144.1 / `@anthropic-ai/claude-agent-sdk` 0.3.206 (#1015)。同梱の Codex CLI が GPT-5.6 モデルファミリー（`gpt-5.6-sol`・`gpt-5.6-terra`・`gpt-5.6-luna`）を認識するようになり、codex プロバイダの `model` に指定できます。

### Removed

- `takt-default-refresh-all` と `takt-default-refresh-fast` を削除しました。代わりに `takt-default` または `takt-default-high` を使用してください。削除済み workflow を参照する保存済み task/run は、再試行または resume の前に workflow を切り替えるか、再作成が必要です。

### Fixed

- `takt_providers.assistant` が `instruct` / `retry` 対話にも適用されるよう修正（従来はインタラクティブ計画会話のみ）(#1011)。
- OpenCode の無音タイムアウト時にセッションを調べ、プロバイダの 429 を `rate_limited` として分類 (#985, #1010)。OpenCode サーバはプロバイダの 429 を内部でリトライし、`session.error` を通知しないため、レート制限されたセッションが進捗のない停止状態とみなされ、無音ウォッチドッグがエンジンのレート制限バックオフを使わずに中断していました。無音タイムアウトで abort した場合に限り、セッションの最後の assistant メッセージを（5 秒の上限付きで）照会し、429 系エラーを `rate_limited` として返します。
- Finding Contract の異議申告が `language: ja` でも機能するようになり、index 状態由来の finding を防止 (#1012, #1014)。FC の指示文が英語固定で ja では異議申告が機能しにくかったため、機械照合されるトークン（`## Disputed Findings`・フィールド名）は英語のまま散文をローカライズしました。正当な異議を封じていた coder ペルソナの「レビュワーの指摘は絶対。反論しない」という姿勢を証拠の規律へ書き換えました。git ルールに「index/staging の状態を証拠として扱わない」を追加し、TAKT 管理の実行で充足不能な「このファイルをコミットせよ」finding を防ぎます。
- 異議申告ルートで陳腐化した finding をエンドツーエンドでカバー (#993)。異議申告ガイダンスが現行コードと矛盾する finding（再修正の前に実態と照合し、新しい file:line 証拠で異議を申告する）をカバーするようになり、review-fix のループ判定は「修正済みでも finding が残り続ける」状態を、中断ではなく再計画+異議申告で解ける findings 側のデッドロックとして扱います。
- 実走ベンチ運用からの夜間堅牢化 (#999)。ユーザー設定の部分的な `provider_profiles` がデフォルトマップ全体を置き換えるのではなくプロバイダ単位のオーバーレイになりました。`edit: true` が 権限の下限として `edit` を適用し、編集を宣言したステップが読み取り専用ツールマップで走ることがなくなりました。ツール名を変えながら同じ失敗を繰り返すループを止める呼び出し単位のツールエラーバジェット（25、リセットなし）と、テキスト断片だけを繰り返し出力するループを止める assistant メッセージサイクル上限を追加しました。

### Internal

- ファセットガイダンスの明確化: 出力契約と境界 (#1013)、アクターと認証のナレッジ (#1004)、宣言的バリデーション (#1000)、例外変換の境界 (#998)、MCP の worktree/autoPr 説明 (#997)。

## [0.50.0] - 2026-07-06

### Added

- MCP サーバーエントリポイント `takt-mcp` (#938, #943)。TAKT を stdio Model Context Protocol サーバーとして起動できるようになりました。MCP クライアント（Codex、Claude Code など）から `takt add` / `takt run` を経由せずに TAKT を操作できます。公開ツールは 3 つです。`takt_enqueue_task`（`.takt/tasks.yaml` に pending タスクを保存）、`takt_create_issue_and_enqueue_task`（設定済み issue プロバイダで issue を作成し、その番号でタスクを積む）、`takt_run_next_task`（次の pending タスクを取得して実行）。各ツールの `cwd` は `realpath` で解決され、サーバーの許可プロジェクトルート内に収まる必要があります。Codex には `codex mcp add takt -- takt-mcp` または `[mcp_servers.takt]` ブロックで登録します。ツールスキーマの詳細は CLI Reference を参照してください。
- ACP エージェントエントリポイント `takt-acp` (#913, #916)。TAKT を stdio JSON-RPC 上の Agent Client Protocol エージェントとして起動できるようになりました。ACP 互換クライアントから起動します。`session/prompt` は既定でタスクを保存し、実行は後で行います。「タスクを積んで」のようなプロンプトは `.takt/tasks.yaml` に pending タスク（`worktree: true`）を追加し、後で `takt run` で実行できます。「今すぐ実行」のような明示的なプロンプトのみ直接実行します。`initialize`、`session/new`、`session/prompt`、`session/cancel`、`session/update` をサポートし、`session/new` で渡された stdio MCP サーバーはワークフロー実行へ引き継がれます。
- `for-local-llm` ワークフローファミリー (#958, #974, #982)。ローカルまたは非力なモデル向けに調整した 5 つのワークフロー（`takt-default-for-local-llm`、`frontend-for-local-llm`、`backend-for-local-llm`、`backend-cqrs-for-local-llm`、`dual-for-local-llm`）を追加。それぞれ 4 つ（dual は 5 つ）の並列の詳細レビュアーを Finding Contract（台帳、解決確認、異議申告の裁定）で支え、階層化しないマージレディネス最終ゲートを備えます。コンパイルを通過する挙動上の欠陥を捉える新しい `implementation-semantics` レビュアー（ペルソナ、ナレッジ、インストラクション、finding-contract 出力契約）を追加。レビュー専用の `peer-review-for-local-llm` ワークフローも同梱します。
- `cli` ワークフロー (#947)。CLI 開発向けワークフローです（plan → write_tests → draft（実装 + AI セルフレビュー）→ peer-review（並列レビュアー + fix）→ supervise → COMPLETE）。
- Finding Contract の異議申告/waiver ライフサイクル (#969)。妥当だが修正できない finding に対し、コーダーが固定見出し `## Disputed Findings` の下で異議（finding id / 理由 / file:line）を申告できるようになりました。findings マネージャは finding を waive（理由と根拠を記録してブロッキング集合から除外）するか、異議を却下（open のままブロッキング継続）します。ゲートは従来通り `findings.open.count == 0` 条件を保つため、妥当だが修正不能な finding でデッドロックしていた実行を再開できます。
- エンジン評価条件のための `when()` 構文 (#977)。ルール条件内の決定的な状態式を、既存の `ai()` / `all()` / `any()` ファミリーと同様に `when(...)` で明示的に宣言するようになりました（例: `condition: when(findings.conflicts.count > 0)` や `approved && when(findings.open.count == 0)`）。ルールレベルの `when:` キーを使うと、式を自動的にラップできます。カスタムワークフローについては後述の BREAKING を参照してください。
- 最終ゲート用のプロバイダルーティングタグ (#954)。ビルトインの最終ゲートステップに `final-gate` タグが付与され、`provider_routing.tags.final-gate` でマージレディネスゲートだけを他のレビューステップと独立して強いプロバイダ/モデルへルーティングできます。
- マージレディネスレビューゲート (#949)。ビルトインの開発・メンテナンスワークフローに、マージ可能かどうかだけを判定する並列の最終マージレディネスゲート（`merge-readiness-final-gate` / `merge-readiness-dual-final-gate`）を追加しました。
- OpenCode ネイティブ `json_schema` 構造化出力 (#965) と、レビュアーが不正な構造化出力を出した際の 1 回限りの是正リトライ (#963)。OpenCode レビュアーステップは、キー構造を OpenCode 側で強制するネイティブの `format: json_schema` で構造化出力を要求するようになりました。それでも不正な JSON が出た場合、失敗させる前に同一セッションへ一度だけ修正済みペイロードの再出力を求めます。

### Changed

- **BREAKING:** 決定的なルール条件に `when()` ラッパーが必須になりました (#977)。ルール `condition` 内のラッパーのない比較式（例: `findings.open.count == 0`）はエンジン評価される事実ではなく、通常の文章によるタグ条件として扱われます。ラッパーのない式を含む集約ガードは移行ヒント付きで設定エラーになります。これは、`coverage >= 80%` のような文章をマッチ不能なルールとして扱っていた、比較演算子による推測処理を置き換えるものです。この推測処理に依存していたカスタムワークフローは、決定的な句を `when(...)`（またはルールの `when:` キー）でラップする必要があります。ビルトインは移行済みです。
- **BREAKING:** `-with-fc` ワークフロー系統を削除 (#974)。`takt-default-with-fc` と `peer-review-with-fc`（0.47.0 で追加）は、新しい `for-local-llm` ファミリーに置き換えられました。これが Finding Contract のラインナップになります。旧ワークフロー名への参照は更新してください。
- fixer が「続行不能」で実行を中断しなくなりました (#986)。fixer がブロッカーを諦めた場合、実行全体を捨てる代わりに planner へ戻して再分解します（planner には強いモデルを割り当て可能）。新しい再計画サイクルのループモニターは、連続する再計画が同じ行き詰まりを繰り返したときだけ、人間向けの引き継ぎサマリーとともに中断します。5 つの開発ワークフローに適用されます。
- Codex の `approval_policy` を `never` に固定。TAKT は Codex を非対話で実行するためエスカレーションを承認する人間がいません。そのためサンドボックスモードが唯一の書き込み境界となり、`readonly` は書き込みを完全にブロック、`edit`/`full` は従来通りに動作します（Codex の既定承認ポリシーが読み取り専用サンドボックスを越えてエスカレーションを自動承認する挙動を防止）。
- Codex のモデル能力チェックをプロバイダへ委譲 (#983)。

### Fixed

- OpenCode のアイドルウォッチドッグがストールしたセッションで発火するようになりました (#984)。10 分のアイドルウォッチドッグは、サーバー全体のイベント（LSP、ファイルウォッチャー、兄弟セッション）でタイマーがリセットされるためストールを見逃すことがありました。リセットをそのセッション自身のイベントに限定しました。
- OpenCode セッションがステップフェーズ間でプロンプト単位のツール制限により保持されるようになり (#948)、ワークスペース外へのアクセスは拒否しつつ、実行は継続します (#957)。
- OpenCode 構造化出力のリカバリ: ネイティブ構造化出力が生成されないときはフォーマットなしのリトライにフォールバックし (#967)、ゲートウェイが `json_schema` を拒否したときも復帰、空または誤字の raw-finding の location/suggestion フィールドは未設定として扱います (#962)。
- finding-contract の解決が到達可能になり、ガード付きタグルールをサポート (#961)。異議申告のガイダンスは open な finding が存在するときだけ注入されます (#973)。
- Cursor CLI の設定ディレクトリが実行間で保持されるようになりました (#960)。
- シンボリックリンクされた stdio エントリポイントを実パスへ解決 (#955)。`takt-mcp` / `takt-acp` をシンボリックリンク経由で起動しても動作します。
- レポートフェーズの失敗と空の Phase 1 出力がソフトエラーになりました (#907, #911, #927)。レポート生成の失敗は中断せず Phase 3（ステータス判定）へ継続し、空の Phase 1 出力はエラーとして検出され内容のないまま後続フェーズが実行されることを防ぎ、レポートのフォールバック経路を追加しました。
- 分離クローンの fetch が、親リポジトリの HEAD が対象ブランチにある場合に失敗しなくなりました (#924)。fetch 前に HEAD をデタッチします。
- OpenCode の readonly・ツールなしフェーズでの `bash` ツール処理を修正 (#918, #919)。
- `takt list` の追加指示 + 再キューのフローを修正 (#942)。
- 全領域の監査に基づき判定・findings・OpenCode 処理を堅牢化 (#981)。

### Internal

- CQRS+ES のナレッジとガイダンスを強化 (#925, #940, #941, #979, #988)。
- プロンプト品質ツール: promptfoo ベースのファセット品質 eval (#946) と、implementation-semantics レビュアー向けの rescan-semantics eval スイート (#951, #952, #959)。
- レビュアーはレビューレポートに再スキャンの証跡を記載する必要があり (#951)、published-state の不変性とファミリーレベルの finding 集約を指示に追加し (#953)、ガード付き Record を指摘しなくなりました (#968)。
- review / write-tests / test-policy のファセット契約を厳格化 (#915, #917, #932, #944, #966, #987)。
- Codex: テストゲートの並列化 (#920)、MCP タスクワークフローと auto-PR の判断 (#972)。
- `when()` ヘルパーをコーディング規約に沿って整理 (#978)。

## [0.49.0] - 2026-06-28

### Added

- `takt exec` — ワークフロー YAML を書かずにマルチエージェントを即座に実行するインスタントモード (#880, #893, #908)。対話セッションでは Assistant エージェントがリクエストを明確にし、`/go` で会話をワークフローに変換します。Worker エージェントがタスクを実装し、Review エージェントがレビューします。Replanning エージェントは必要に応じてユーザーに方針を確認し、ループ検出は進展のない繰り返しを防ぎます。ビルトインプリセット (`backend`, `frontend`, `dual`, `research`) を同梱。`/setup` でエージェント、ループ閾値、プリセット、参照ファセットを編集でき、変更は `~/.takt/exec.yaml` に保存されます。プリセットはプロジェクトまたはグローバルスコープで保存・削除でき、`/setup` メニューからスタンドアロンのワークフロー YAML としてエクスポートも可能です。
- `session_key` ワークフローフィールド。通常のエージェントステップ、並列サブステップ、`loop_monitors.judge` で `session_key` を指定して、ステップ間でペルソナセッションを共有または分離できるようになりました。ランタイムキーは `session_key` に解決済みプロバイダサフィックスを付加して構築されます（例: `shared-coder:claude`）。省略時は従来通りペルソナキーまたはステップ名が使用されます。
- 外部コントラクト検証ポリシー (#891)。コンパイル成功やモック成功を外部サービスコントラクトの証明として扱うことを防止する新ポリシールールを追加。`existing-system-respect`、`review`、`testing` ポリシーに追加されました。

### Fixed

- チームリーダーの分解ターン制限 (#904, #906)。チームリーダーの `decomposeTask` および `requestMoreParts` 呼び出しが、大規模プロジェクトで「最大ターン数 (15) に到達」エラーで失敗する問題を修正。読み取り専用の分解呼び出しからハードコードされたターン制限を削除しました。
- OpenCode 利用不可ツールのループ検出 (#886)。`UnavailableToolLoopDetector` がエラー以外のすべてのツール状態（`running` を含む）でリセットされていた問題を修正。`completed` 状態のみでカウンターをリセットするように変更しました。
- OpenCode のツールなしフェーズでのツール拒否 (#887)。ツールなしフェーズでワイルドカード拒否を使用するように変更し、ツールを使わないフェーズで呼び出しが許可されることを防ぎます。
- OpenCode の実行時指示におけるツールの列挙方法を変更しました (#890)。禁止するツールから利用可能なツールの列挙に切り替え、どのツールを使えるかを明確にしました。
- OpenCode の存在しないツール呼び出し (#892)。OpenCode のデフォルトの few-shot 例に含まれる存在しない `list` および `task` ツールの呼び出しを防止するため、カスタム TAKT エージェントを定義しました。

### Internal

- Product Hunt ランディングページを `docs/index.html` に追加。
- ドキュメント更新: TAKT ランタイムアセットの境界を明確化、Headroom はオプション、`--no-telemetry` オプションの追記。
- `review-web` プロバイダオプションを削除（`review-readonly` に統合）。

## [0.48.0] - 2026-06-21

### Added

- プロバイダ `base_url` サポート (#867)。`provider_options.claude.base_url` および `provider_options.codex.base_url` でカスタム API エンドポイントを設定可能に。グローバル設定・プロジェクト設定・ワークフローで指定できる。セキュリティ上、プロジェクト/ワークフロー設定ではループバック以外の URL はブロックされる。
- チームリーダー `inspect_tools` (#857, #858)。`team_leader` ブロックで `inspect_tools` を指定し、タスク分解時にリーダーが使えるツールを制限可能に。`read`、`glob`、`grep` をサポート。OpenCode と Claude プロバイダで利用可能。
- チームリーダーパートタグ (#855)。チームリーダーが分解したワーカーパートに `tags` を付与可能に。`provider_routing.tags` によるパートレベルのプロバイダ/モデル切り替えが可能。
- Nix flake パッケージング (#837)。TAKT を Nix flake として提供開始。`x86_64-linux`、`aarch64-linux`、`x86_64-darwin`、`aarch64-darwin` で再現可能なビルドを提供。Node.js 22 と Bun を含む dev shell 付き。
- `backend-maintenance` ビルトインワークフロー。本番システム保守向けの厳密なワークフローテンプレート。複数レビューフェーズ（アーキテクチャ、テスト、セキュリティ、QA、ピュアレビュー、コーディングレビュー）、ループモニター、デュアルスーパーバイザーによる最終承認を備える。
- `token-usage.sh` 分析ツール。`tools/` 配下のシェルスクリプトで、TAKT 実行のトークン消費量を集計。上位 N 件のラン表示、ステップ別内訳、キャッシュ率、CSV エクスポートに対応。

### Fixed

- OpenCode の no-tools フェーズでツールガイダンスを省略 (#874)。`allowedTools` が空のフェーズではツール命名ガイダンスを返さないように修正。
- ワークツリークローンの `.takt/.gitignore` 処理を修正 (#862, #864)。deny-by-default テンプレートがクローンに正しく作成され、`.takt/runs/` 配下のランタイム成果物がコミットされないように修正。
- E2E テストの安定性向上。mock E2E テストで `git` 認証プロンプトによるハングを防止（`GIT_TERMINAL_PROMPT=0`）。プロバイダテスト用に GitHub credential helper を isolated gitconfig に継承。

### Internal

- レビュー・テスト facet の強化 (#859, #868)。テストポリシーに absence-only テストや非継承値テストの REJECT 条件を追加。E2E knowledge facet を新設。review-test instruction を更新。
- ワークフローカテゴリに `backend-maintenance` の順序を追加。
- Codex faceted-prompting 依存を更新 (#863)。

## [0.47.0] - 2026-06-18

### Added

- Finding Contract — レビューワークフロー向けの構造化された指摘ライフサイクル管理 (#816, #826, #839, #840, #842, #845)。レビュー指摘が正式な台帳（`findings-ledger.json`）でライフサイクル状態（`new`・`persists`・`resolved`・`reopened`）、重要度、重複排除とともに追跡されるようになった。専用の `findings-manager` ペルソナが複数レビュアーの生の指摘を台帳と照合し、安定した ID（`F-0001`、`F-0002`、…）を割り当てて競合を検出する。`src/core/workflow/findings/` に reconciler・store・manager-runner・validation を新設し、全レビュータイプ（coding・architecture・security・QA・frontend・testing・terraform・CQRS/ES・pure・AI antipattern）に finding-contract 出力契約を追加した。Finding Contract 対応の新ワークフロー `takt-default-with-fc` と `peer-review-with-fc` を同梱。ワークフロー YAML に `finding_contract` セクションを追加することで有効化できる
- ペルソナ・タグ・ステップ名による `provider_routing` 設定を追加 (#844, #846)。新しい `provider_routing` 設定セクションで、次の 3 種類の指定でプロバイダー/モデル/provider_options を選択できる。`personas`（生のペルソナキー別）、`tags`（ステップタグ別）、`steps`（ステップ名別）。解決優先順位はステップ直接指定 > `provider_routing.steps` > `provider_routing.tags` > `provider_routing.personas` > 非推奨の `persona_providers` > ワークフロー > CLI。プロジェクト（`.takt/config.yaml`）またはグローバル（`~/.takt/config.yaml`）で設定可能
- ビルトインワークフローの全ステップにタグを追加 (#851)。すべてのビルトインワークフローステップに `tags` 配列（例: `plan`・`coding`・`review`・`implementation`・`edit`）を付与した。タグは `provider_routing.tags` の主キーで、個別のステップ名ではなくカテゴリ単位でプロバイダー/モデルをオーバーライドできる。並列サブステップのタグもサポート
- OTel スパンから実行トレースを検索する機能を追加 (#843, #847)。新しい `traceDiscovery` モジュールが、構造化された `WorkflowTraceDiscovery` オブジェクト（サービス名・runId・ワークフロー名・タスクメタデータ・Git ブランチ/ベース情報）と検索可能なクエリ文字列を構築し、Grafana Tempo などの外部オブザーバビリティツールでワークフロー実行を関連付けられるようにする
- トレースにタスクメタデータを追加 (#827, #829)。タスクメタデータ（ソース・Issue/PR 番号・ブランチ・スラッグ・要約）が構造化された `WorkflowTraceTaskMetadata` として抽出され、OTel スパンとトレース検索用の出力に引き継がれるようになった
- provider options とファセット向けの名前付きリソースリゾルバーを追加 (#820, #824)。セキュアな 3 層リゾルバー（`namedResourceResolver.ts`）が `.takt/provider-options/` → `~/.takt/provider-options/` → ビルトイン `provider-options/` ディレクトリをパスを含まない名前で、拡張子（`.yaml`/`.yml`）を補いながら検索し、パストラバーサルを検証しシンボリックリンクが許可ディレクトリ内に留まることを確認する。新しい `extends` キーワードで使用される

### Changed

- **BREAKING:** `provider_options.$ref` を `provider_options.extends` にリネーム (#820, #824)。ステップ/ワークフローの `provider_options` で共有 YAML ファイルを参照していた `$ref` キーが `extends` にリネームされた。値は相対ファイルパス（例: `$ref: provider-options/edit.yaml`）ではなく、3 層の名前付きリソースリゾルバーで解決されるパスを含まない名前（例: `extends: edit`）になった。`$ref` を使用しているカスタムワークフローは更新が必要。ビルトインの provider options ファイルは `builtins/{lang}/workflows/provider-options/` から `builtins/{lang}/provider-options/` に移動した。ユーザーオーバーライドは `.takt/provider-options/` または `~/.takt/provider-options/` に配置する
- **BREAKING:** `persona_providers` を非推奨化し `provider_routing` を推奨 (#844, #846)。`persona_providers` 設定キーは引き続き動作するが非推奨となった。表示名の変更に影響されやすく、`provider_routing.personas` は代わりに生のペルソナキーでマッチする。移行方法: `persona_providers` のエントリを `provider_routing.personas` に移動する
- レポートフェーズのツール呼び出し検出を強化。レポートフェーズがプロバイダーのツール呼び出し（このフェーズでは禁止）を積極的に検出・拒否し、不正な出力を生成することを防ぎ、リトライ可能なエラーを返すようになった。レポートファイル書き込みロジックを共有 `report-writer.ts` モジュールに抽出
- レビューとコーディングのポリシーを強化。レビューポリシーにコントラクトカバレッジ・コントラクト整合性・仕様完全性・要件との対応・解決判断に関する新しい REJECT 条件を追加。これまで欠落していたレビューワークフローにコーディングポリシーを適用した (#848)
- スーパーバイザーインストラクションを通常モード・メンテナンスモードの両方で全面改訂し、スコーピングと検証基準を明確化
- 知識ファセットを拡充: アーキテクチャパターン、バックエンドの例外変換スコープ、CQRS/ES ドメインパターン

### Fixed

- Cursor CLI の並列実行時に cli-config.json リネームの ENOENT が発生する問題を修正 (#802, #819)。Cursor CLI が並列レビュアーステップ実行時に内部の `cli-config.json.tmp` → `cli-config.json` リネームが競合し ENOENT で断続的に失敗することがあった。致命的なプロバイダーエラーとして扱う代わりに、指数バックオフ付きリトライ（最大 8 回、1〜30 秒遅延）を行うようにした
- OpenCode の利用不可ツールループを修正 (#822)。OpenCode プロバイダーがエージェントの利用不可ツール繰り返し呼び出しで無限ループに陥ることがあった。新しい `UnavailableToolLoopDetector` が連続 2 回の利用不可ツールエラーでセッションを中断し、明確な失敗メッセージを表示する
- レビュー指摘を元の要件に照らして判断するよう修正 (#830)。レビュアーが指摘を評価する際に元のタスク要件から逸脱することがあった。インストラクションと出力契約で、プランおよび元のタスク記述に照らしてレビュー判断を行うことを必須にした

### Internal

- AI antipattern レビューポリシーを finding-contract 出力契約を持つ独立ファセットとして再構成
- テストポリシーファセットを追加し、不在のみテストに対するガイダンスを含む
- README にステータスバッジを追加 (#835)
- finding contract・provider routing・trace discovery・trace task metadata・report phase retry・named resource resolver・workflow spans 等をカバーする 20 以上の新テストファイル
- 設定とワークフローのドキュメントを `provider_routing` と `extends` に対応して更新
- `WorkflowEngineSetup` を抽出してエンジンの初期化処理を整理
- `WorkflowRunLoop` に失敗メタデータとコマンドゲートの改善を追加
- レパートリー pack-summary を名前付きリソース解決と `extends` 参照に対応して書き直し

## [0.46.0] - 2026-06-13

### Added

- OTLP エクスポートにプロバイダーサブプロセスの span ネストと実行中トレースを検索する機能を追加 (#808, #812, #814)。`observability.enabled: true` と `OTEL_EXPORTER_OTLP_ENDPOINT` が揃った場合のみ、既存のローカル exporter と並走して span と metric を OTLP HTTP で送信する。`OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` / `OTEL_EXPORTER_OTLP_METRICS_ENDPOINT` による個別 endpoint 上書きも標準環境変数として利用できるが、TAKT 独自の OTLP config キーは追加していない。0.42.0 の「標準 `OTEL_*` 環境変数で自前の collector に接続する」という記述は、#753 以降 `spanProcessors` / `metricReaders` を明示指定したことで成立していなかったため、本変更で実際に送信できるようにした。さらに、起動するプロバイダーのサブプロセスへ W3C トレースコンテキストを伝播するようにし、各プロバイダー CLI の span が独立したトレースにならず親ワークフローのトレース配下にネストするようにした (#812)。あわせて、長時間続くルート span が閉じる前でも実行中のワークフローを Grafana Tempo で発見できるよう、短命な `workflow_start.<name>` span を出力する (#814)
- OpenCode のツール許可リストと共有 `provider_options` ファイルを追加 (#804)。`provider_options.opencode.allowed_tools` で、ステップやワークフローが利用できる OpenCode ツールを小文字のツール名（例: `read`・`glob`・`grep`・`bash`・`websearch`・`webfetch`）で絞り込める。`provider_options` ブロックはワークフローファイルからの相対パスで共有 YAML ファイルを `$ref` 参照できるようになり、インライン値が一致するリーフを上書きする。再利用できるビルトイン `provider-options/{edit,review-files,review-readonly,review-web}.yaml` プリセットも同梱した
- Kiro のステップ単位カスタムエージェントを追加 (#796)。`provider_options.kiro.agent` で、ステップ・ワークフロー・ペルソナ・プロジェクト・グローバルの各設定に Kiro CLI のカスタムエージェント名（`kiro-cli chat --agent`）を渡せるようになった。`TAKT_PROVIDER_OPTIONS_KIRO_AGENT` 環境変数による上書きも可能。指定がないステップは Kiro CLI の既定エージェントを使う

### Changed

- `team_leader` の同時実行数と初回分解を分離 (#799)。`max_concurrency`（最大 3）は同時に走るワーカーパート数を制限し、任意の `initial_max_parts` は最初の分解 batch だけを制限する。以降はリーダーが作業完了と判断するまで batch を追加できる。従来の `max_parts` キーは `max_concurrency` の互換エイリアスとして引き続き受け付ける
- ビルトインのレビュー系・開発系ワークフローに純粋レビューパスを追加。汎用の `pure-reviewer` ペルソナ（`review-pure` インストラクションと `pure-review` 出力契約を伴う）が「この変更は今マージできるか」だけを判定し、未対応の要求・既存挙動の破壊・テスト不足・スコープ外の変更を検出する。peer-review・review・review-fix・backend(-cqrs)・frontend・dual(-cqrs)・terraform・maintenance の各ワークフローに組み込んだ。これにより従来の要件レビュアー（`requirements-reviewer` ペルソナと `requirements-review` 出力契約）は削除した
- ビルトインのレビュー・テスト系ファセットを強化。レビュアーとテスト作成ガイダンスが、置き換えられた仕様が消えたことだけを確認する「不在のみ」テストを防ぐ基準を設け、coding・review・testing ポリシー全体で挙動検証・レビュー検証・命名ポリシーのガイダンスを強化した

### Fixed

- レート制限の誤検出を低減 (#809)。レート制限検出のパターンが過度に広く、単独の `429`、通常の文章に含まれる `rate limit` という記述、通常のエージェント出力に含まれる `resets H:MM` のような時刻表記までレート制限と誤読してフォールバックを誘発していた。検出により具体的な表現（例: "too many requests" を伴う `429`、"rate limited" / "rate limit exceeded" / "rate limit error"、"exceeded/hit/reached rate limit"）を要求し、緩い単独時刻のストリームマーカーを廃止した
- OpenCode のパーミッション処理を修正 (#801, #803, #807)。OpenCode の `doom_loop` パーミッション要求が、有効なパーミッションモードによって拒否される代わりに自動応答されるようになり、非対話実行が停止しなくなった (#803)。パーミッション要求と解決済みパーミッションの要約をログ出力するようにした (#801, #807)。さらに OpenCode 連携を再構成し、編集系ツールが OpenCode の編集パーミッションに対応付くようにし、共有 OpenCode サーバープールを設定ごとにキー分けして適切な取得・解放・中断処理を行うようにした (#807)

## [0.45.0] - 2026-06-10

### Added

- フェーズ単位の使用量イベントと使用量分析スクリプトを追加 (#785)。`observability.enabled: true` と `observability.usage_events_phase: true` を設定すると、実行ごとにフェーズ単位のトークン使用量イベントを `.takt/runs/<run>/logs/<session>-usage-events.phase.jsonl` に出力する（既存の `logging.usage_events` 出力とは別ストリーム）。イベントはワークフローフェーズ（`phase1_execute`・`phase2_report`・ステータス判定の `phase3_structured` / `phase3_tag` / `phase3_fallback`）ごとに記録される。使用量を取得できなかった呼び出しは `usage_missing: true` として記録し、0 トークンとしては扱わない。新しい `npm run analyze:usage` スクリプトは、イベントファイルや実行ディレクトリを step × phase × provider × model 単位の Markdown / CSV テーブルに集計し、トークン合計と呼び出しごとの統計を出力する。詳細は新設の [Observability ガイド](./observability.ja.md) に記載
- インタラクティブモードでクリップボード画像ペーストに対応 (#791)。インタラクティブ入力中に Ctrl+V（または新しい `/paste-image` コマンド）で OS のクリップボードから画像を直接添付できるようになった。これまではターミナルがインライン画像（OSC 1337）エスケープシーケンスを送出する場合にのみペーストが機能していた。添付画像はプロバイダー抽象も通るようになり、`claude-sdk` と `codex` はネイティブの画像入力として受け取り、その他のプロバイダーにはプロンプト内に添付ファイルパスの参照が展開されるため、エージェントが自身のツールで画像を開ける

### Changed

- **BREAKING:** 中断された `running` タスクは自動再キューされなくなった (#791)。`takt run` や `takt watch` が中断（プロセスクラッシュ・強制終了）された場合、`running` 状態のまま残ったタスクは次回起動時に `pending` へ復旧されて再実行されていたが、今後は説明付きのエラーとともに `failed` にマークされる。再実行するには明示的に再キューする

### Fixed

- ワークツリー分離クローンが、fetch 済みの base branch コミットから分岐する際に missing object エラーで失敗しなくなった (#791)。`git reset --hard` の前に base branch のコミットをメインリポジトリから分離クローンへ fetch するようにし、reset 対象が常にクローン内に存在するようにした
- OpenCode の readonly パーミッションモードで読み取りツールが許可されるようになった (#797)。`readonly` モードは `read`・`glob`・`grep` を含むすべてのツールを拒否していたため、レビューなどの読み取り専用ステップがコードベースをまったく参照できなかった。これら 3 つの読み取りツールを許可し、編集・bash・ネットワーク系ツールは引き続き拒否する

### Internal

- Claude Agent SDK と Codex SDK の依存関係を更新 (#789, #795)
- リポジトリ自身の `.takt/config.yaml` から implement 系ステップの `takt-quality-check` コマンドゲートを削除

## [0.44.0] - 2026-06-03

### Added

- `kiro` プロバイダーを追加 (#773)。Claude・Codex・OpenCode・Cursor・Copilot に加えて、Kiro CLI を AI エージェントプロバイダーとして利用できるようになった。`--provider kiro` または設定で選択する。認証は設定の `kiro_api_key`（または環境変数 `TAKT_KIRO_API_KEY`）を使い、CLI バイナリは `kiro_cli_path` / `TAKT_KIRO_CLI_PATH` で上書きできる
- OpenTelemetry の可観測性機能にエクスポーターを実装し、スパンの対象を拡充 (#753)。0.42.0 で導入したスパンの仕組みに、実行ごとのワークフローメトリクスをローカルの `monitor.json` に出力する機能（`observability.monitor: true` で有効化）と、OTel スパンから生成するシャドウセッションログ（`observability.sessionLogExporter: true`）を追加し、スパンの対象をフェーズ実行とステータス判定（judge）フェーズにも広げた。エクスポーターは実行 ID ごとに振り分けられる。シャドウセッションログでも正規の NDJSON セッションログと同じように機密情報を除去するため、機微なエージェント出力はサニタイズされたままになる。引き続きデフォルトでは無効で、`observability.enabled: true` を設定すると有効になる

### Changed

- コーディングレビューをすべてのビルトインのレビュー・開発ワークフローに拡張。これまで `default-peer-review` のみに含まれていた coding-review 並列サブステップ（`review-coding` インストラクションと `coding-review` 出力契約を持つ `coding-reviewer` ペルソナ）を、すべてのビルトインの review / review-fix ワークフローと、開発ワークフロー（backend・frontend・dual・terraform とその派生）の並列レビューワーウェーブに追加した。モデル自身のコーディング判断を用いて実装上のバグ・リグレッション・セキュリティリスク・テスト不足を指摘する、ほぼインストラクションを持たない汎用パスである。意図的に最小構成の `*-mini` と `compound-eye` の派生はそのままにしている

### Fixed

- Codex の `Reconnecting...` イベントで実行が中断されなくなった (#775)。Codex SDK の一時的な再接続が致命的なプロバイダーエラーとして表面化し、ワークフロー全体を停止させることがあったが、回復可能な再接続として扱い再試行するようになった
- ワークツリークローンの分離を強化 (#778)。`git clone --shared` の分離パスとクローン実行に対する修正（gitdir 分離処理の正規化を含む）により、ワークツリー分離タスクがメインリポジトリから正しく分離された状態を保つ

### Internal

- TAKT 自身の `.takt/config.yaml` にリポジトリの品質ゲートを組み込み、ドッグフーディングしているレビュー・開発ステップがコマンドゲート経由で build・lint・ユニット・モック E2E のチェックを実行するようにした

## [0.43.0] - 2026-05-29

### Added

- 画像添付に対応（実験的, #751）。画像を TAKT 全体で受け渡しできるようになった。対話モードではプロンプトに画像を直接ペーストでき（ターミナルのインライン画像 OSC 1337 シーケンスを保留中の添付としてデコードする）、`takt add` や再実行ではタスク仕様とともに画像添付が引き継がれ、エージェントはテキスト指示と一緒に画像を受け取る。assistant / passthrough / quiet / retry の各入力モードで動作し、1 画像あたり 10 MB の上限がある。動作確認中の実験的機能であり、挙動は変わる可能性がある
- ダイレクト run 向けの `takt resume` コマンドを追加 (#759)。失敗・中断したダイレクト（ワンショット・キュー外）run を `takt resume` で再開できるようになった。直近の失敗・中断したダイレクト run を探し、その続きから再開する。再開時は既存の run ディレクトリを再利用し、専用のスコアリングプロンプトがワークフローの再開方法を判断する
- コマンド品質ゲートを追加 (#761)。ステップの `quality_gates` が、AI 指示の文字列に加えて、機械実行される `type: command` エントリを受け付けるようになった。コマンドゲートはエージェントステップ完了後に実行され、コマンドが終了コード `0` で終わった場合のみ通過する。失敗時は、コマンドのメタデータ・cwd・終了コード（またはタイムアウト / 出力上限の詳細）・出力ログのパス・上限付きでサニタイズした stdout/stderr を同じエージェントステップに差し戻して再試行させる。ワークフロー YAML のコマンドゲートを使うには設定で `workflow_command_gates.custom_scripts: true` が必要。`system` / `workflow_call` ステップは `quality_gates` を受け付けない
- ビルトインワークフロー `frontend-maintenance` を追加（実験的）。既存フロントエンドプロダクトの改修向けに、保守の範囲を扱う plan / implement / write-tests / fix / supervise インストラクション、`existing-system` ナレッジファセット、既存の規約を尊重させる `existing-system-respect` ポリシー、`maintenance-scope` 出力契約を同梱する。現状はやや過剰に動くことがあるため、既存プロダクトの改修に使う場合はコードベースに合わせて調整することを推奨する
- デフォルトのピアレビューに coding review を追加。ビルトインの `default-peer-review` ワークフローに、新しい `coding-reviewer` ペルソナ・`review-coding` インストラクション・`coding-review` 出力契約に基づく coding-review サブステップが加わり、既存の専門レビューワと並んで一般的なコード品質もレビューされるようになった

### Changed

- レビュー系ファセットを fix ↔ review ループでのスコープクリープに強くした（en + ja）。レビューの基準点をタスクのベースに固定し、各レビューワは直前イテレーションの増分ではなく merge-base からの累積差分全体を評価するようにした。これにより、過去のイテレーションで紛れ込んだ要求外の変更（無関係なコメント削除・リネーム・再フォーマット・テストの弱体化など）が、差分が直近の fix に狭まったときに見逃される問題を防ぐ。`ai-antipattern` のスコープクリープ検証を累積差分ベースに変更し、あわせて review と React のファセットガイダンスを精緻化した

### Fixed

- `claude-terminal` のプロンプト検出が Claude Code v2.1 で動作するようにした (#766, refs #765)。末尾行の正規表現がプロンプト行を厳密に `❯` / `❱` / `>` と一致させる必要があったが、v2.1 は `❯ Try "..."` のように描画するため `waitForClaudeInputReady` が一致せず 60 秒でタイムアウトしていた。プロンプト文字の後に空白または行末が続くものを受け付けるようパターンを緩和しつつ、busy 状態のゲートで誤検知を防いでいる
- Codex の `Reconnecting...` を致命的エラーとして扱わないようにした (#767)。Codex SDK の一時的な `Reconnecting... N/5` イベントが最終的な `provider_error` として表面化し、ワークフロー全体を abort させていたが、回復可能な再接続として扱い retry するようにした
- `team_leader` の part タイムアウトで run が abort しないようにした (#764)。worker part が `part_timeout` や feedback failure に達すると `TeamLeaderRunner` が即座に abort していたが、タイムアウト fallback で run を継続させ、さらに leader が巨大な単一 part を作りにくくなるよう分解インストラクションとファセットを調整した
- 並列レビューの集約が、1 つのレビューワのエラーでステップ全体を失敗させないようにした (#770)。並列 `reviewers` ステップで 1 レビューワの Phase 1 が `provider_error` になると、他のレビューワが完了していても集約が壊れていたが、`ParallelRunner` の terminal-status 処理を修正して正しく集約するようにした
- `review-fix-takt-default` がスーパーバイザの findings を正しくルーティングするようにした。review-fix スーパーバイザが挙げた findings が意図通りに fix ループへ戻されていなかったため、ワークフローのルールを修正した

### Internal

- 三段階ステップモデルのチュートリアルをドキュメントに追加 (#735)

## [0.42.0] - 2026-05-20

### Added

- `claude-terminal` プロバイダを追加 (#727)。Anthropic SDK（`claude-sdk`）や headless CLI（`claude`）を呼ぶ従来の方式とは異なり、tmux ペイン内で対話型 Claude Code CLI セッションを起動し、セッションのトランスクリプトから結果を読み取る新しい実行方式。`--provider claude-terminal` または設定ファイルで選択する。structured output / MCP サーバ / allowed-tools に対応し、権限確認や ask-user-question のプロンプトはターミナル経由で受け渡しする。プロバイダオプションは `provider_options.claude_terminal` 配下（`backend: tmux`, `timeout_ms`, `keep_session`, `transcript_poll_interval_ms`）。利用には `tmux` のインストールが必要で、`maxTurns` は非対応。API 使用量はトランスクリプトに含まれないため取得できない
- オプトインの OpenTelemetry オブザーバビリティを追加 (#706, #745)。`~/.takt/config.yaml`（グローバル）または `.takt/config.yaml`（プロジェクト）で `observability.enabled: true` を設定する（環境変数 `TAKT_observability__enabled` でも上書き可）と、ワークフロー実行の OTel スパンを出力する。各 run は `workflow.<name>` スパンを生成し、その子として `step.<name>` スパンが付き、ワークフロー / ステップ名・ステップ種別・iteration 回数・解決された provider / model（とその設定ソース）・最終ステータス（abort 種別を含む）といった属性を持つ。スパンは通常実行と並走する非ブロッキングの「シャドウ」として出力され、run の挙動は一切変えない。基盤は OTel Node SDK（サービス名 `takt`）を初期化するが exporter は同梱しないため、標準の `OTEL_*` 環境変数で自前のコレクタに接続する。デフォルトは無効
- `/accept` 対話コマンドを追加 (#733)。対話アシスタントモードで、`/accept` は直近のアシスタント発言をそのままタスクとして実行する（`/go` による要約を経由しない）。アシスタント発言がまだ無い場合は、先にタスク内容を入力するよう促す
- アシスタント init ファイルを追加 (#734)。`.takt/config.yaml` の `assistant.init_files` にプロジェクトのコンテキストファイルを列挙すると、対話アシスタントの会話ごとに「Assistant Init Context」セクションとして自動的に読み込まれる。これによりアーキテクチャメモ・規約・独自指示などのプロジェクト固有コンテキストを毎回手作業で渡さずに済む。パスはプロジェクト内の相対パスに限られ、機微なファイル（`.env*`, `.pem`, `.key`, `.npmrc`, `.netrc`, `.git/` など）は拒否される。上限は 16 ファイル / 1 ファイル 256 KB / 合計 1 MB
- GitHub PR のレビュースレッドを解決状態で分類するようにした (#746)。PR レビューコメントをタスクに取り込む際、スレッドを Active・Outdated だが未解決・解決済み / Outdated の各セクションに分け、それぞれ誰が解決したか・outdated かどうかを注記する。レビューポリシーにより、エージェントは active スレッドに集中し、outdated だが未解決のものは現在も該当するか再確認し、解決済みスレッドは同じ問題がコードに残っていない限りスキップする。これにより対応済みのフィードバックを蒸し返さない
- enqueue effect の `base_branch` でブランチを必要時に作成できるようにした (#725)。システムワークフローの enqueue effect の `base_branch` が、従来の文字列に加えてオブジェクト形式 `{ name, create_if_missing: { from, push } }` を受け付けるようになった。指定したベースブランチが存在しない場合、TAKT が `from` から作成する（`push: true` のときは push も行う）。ビルトインの `auto-improvement-loop` はこれを使って `improve` ベースブランチを `main` から自動作成するため、手動のブランチ準備なしでループを実行できる

### Changed

- ビルトインのレビュー系ファセットを補強（en + ja）。`cqrs-es` ナレッジにイベント進化と抽象境界に関するガイダンスを追加し、ai-antipattern / coding / qa / review / testing ポリシーの REJECT / APPROVE 基準を強化、frontend ナレッジと frontend-review 出力契約に canonical state（正規の状態）に関するガイダンスを追加した。ワークフロー構造は変えずに、ビルトインレビューワが何を強制するかを精緻化している

### Fixed

- OpenCode の応答で、SDK が差分（delta）と全文スナップショットの両方を出すときにコンテンツが二重化する問題を修正 (#749)。従来は両ストリームを連結していたため、アシスタントのテキストが応答に二重に現れていた
- プロバイダの rate-limit メッセージを、汎用的なプロセスエラーへ置き換えずに保持するようにした (#730)。プロバイダが rate limit を報告した際、元のメッセージが応答に残るため原因を確認できる

### Internal

- 設定ドキュメントとバリデーションエラーメッセージの表記を snake_case に統一 (#747)。設定リファレンスとエラー文が camelCase 名（`workflowArpeggio`, `syncConflictResolver`, `taktProviders` ……）を使っていたが、これらはパーサが実際に期待する snake_case の YAML キー（`workflow_arpeggio`, `sync_conflict_resolver`, `takt_providers` ……）とは一致していなかった。ドキュメントとメッセージが TAKT が実際に読み取るキーを示すようになった。挙動・スキーマの変更はない
- リポジトリレビュー向けに CodeRabbit 連携を追加。`.coderabbit.yaml` 設定、TAKT ファセットを `code_guidelines` として参照、probe 結果に基づく設定チューニング、スポンサー記載 (#737, #738, #742, #744)
- CI を統合し、トリガーを `/review` に変更。`issue_comment` 駆動の 4 ワークフローを単一の `pr-comment-commands.yml` に統合し、takt-review のコメントトリガーを `/takt-review` から `/review` に変更した (#726, #728, #736)
- ドキュメントを再編成。Design Philosophy ページと External Integrations ページを追加し、workflows ガイド（`workflows.ja.md` を含む）を最新化、古い内部ドキュメント（data-flow / provider-sandbox / report-phase-permissions / agents）を削除した (#723, #729, #739)
- 実行されない成果物に対する脆いテスト（README 用語 / instruction テンプレートのチェック）を削除し、testing ポリシーにそうしたテストを避ける指針を追加 (#730)

## [0.41.0] - 2026-05-14

### Added

- ステップレベルの `promotion` フィールドを追加 (#349)。同一ステップの実行回数や AI 判定に応じて `provider` / `model` / `provider_options` を昇格させる仕組み。各エントリは `at: <実行回数>`（その回以降にマッチ）と `condition: ai("...")` を任意で指定でき、昇格先として `provider` / `model` / `provider_options.*` のいずれかを 1 つ以上指定する。複数エントリは宣言順に評価し、最後にマッチしたものを採用。例として「2 回目までは速い軽量モデル、3 回目以降は Opus に昇格」「レビューが連続 reject されたら Claude Opus に昇格」といった用途を想定している。promotion はモデル / プロバイダ解決の最優先ソース（CLAUDE.md の解決順位を参照）。並列サブステップでは未サポート
- Rate-limit fallback chain を追加 (#716)。`rate_limit_fallback.switch_chain` 設定（workflow `workflow_config` / プロジェクト `.takt/config.yaml` / グローバル `~/.takt/config.yaml`）により、Claude / Codex / OpenCode の rate-limit ヒット時にワークフローを中断させず、チェーン上の次プロバイダで同じステップを再実行できる。新セッションには fallback notice instruction (`facets/instructions/_system/fallback-notice.md`) が挿入され、中断理由・再実行対象ステップ・`report_dir` や commit diff からコンテキストを再構築する手順が伝わる。チェーン内の試行履歴は workflow state に追跡され、ステップ成功でリセットされる
- `auto-improvement-loop` で AI が GitHub Issue タイトルを生成するようにした (#333)。followup-task / pr-followup-task の structured output スキーマを `title`, `type`, `scope`, `summary`, `goals`, `acceptance_criteria`, `labels` に拡張。プランニング instruction は AI に対し、Issue に適した短いタイトル（`# タスク指示書` / `# Task Order` のような汎用見出しは禁止）と構造化メタデータの出力を要求する。TAKT 側は `summary` / `goals` / `acceptance_criteria` を `## 概要 / ## 目的 / ## 受け入れ条件` の Markdown テンプレートに埋め込んで Issue 本文を生成する。タイトルが空 / 短すぎ / 禁止パターンに該当する場合は `fallback_reason` メトリクス付きで安全にフォールバックする
- OpenCode `provider_options.opencode.variant` を追加 (#694)。OpenCode の `prompt` 呼び出しに渡す model variant（`high` / `low` 等）を文字列としてパススルー。step `provider_options`、workflow / persona / project / global 設定、`TAKT_PROVIDER_OPTIONS_OPENCODE_VARIANT` 環境変数のいずれからも指定可能
- `PromptBasedStructuredCaller` の JSON パース失敗時リトライを追加 (#695)。`decomposeTask` / `requestMoreParts` を `withRetry`（最大 3 回、1000 ms 間隔）でラップし、\`\`\`json ... \`\`\` 抽出失敗・スキーマバリデーション失敗・provider の `status: 'error'` 応答などの一時的失敗で team-leader 全体が abort しないようにした。各リトライは `log.info` で `attempt` / `maxAttempts` / `error` を構造化ログ出力し、頻度を観測可能にしている。最終リトライも失敗した場合は元のエラーをそのまま伝播する。リトライによる `phase:start` 重複発火は dedup ガードで抑止し、`phase:start` / `phase:complete` の対称性を維持する

### Changed

- レビュー系インストラクションの観点列挙を廃止し、レビューワが policy / knowledge を直接読み込むように統一 (#718)。`review-arch` / `review-cqrs-es` / `review-frontend` / `review-qa` / `review-requirements` / `review-security` / `review-terraform` / `review-test` / `ai-antipattern-review` の 9 ファイルおよび `supervise` / `implement` / `implement-after-tests` から固有の「レビュー観点」リストを削除。代わりに「Knowledge / Policy の Source Path を Read で開く → `##` セクションを全列挙 → 各セクションの判定基準を差分と照合する」の 3 ステップ手順に統一した。複数レビューに転記されていた共通手順（設計判断の参照 / 前回指摘の追跡 / 判定の最終手順）は `policies/review.md` の「レビューの基本手順」に集約。これにより、policy / knowledge に章を追加しても instruction に追記しないと反映されない drift（PR #713 で ai-antipattern policy のデッドコード章が観点に未登録だった事例）を解消。`INSTRUCTION_STYLE_GUIDE.md` にも「レビュー系インストラクションでの観点列挙の禁止」を明文化した
- Phase 1 プロンプトテンプレに「判断ルール」セクションを追加（en + ja）。全ステップ共通の指示として「未確認の値を推測しない」「同一セッションの過去 iteration の『修正済み / 確認済み』記憶を信用せず、判断直前に現在のファイル / ワーキングツリーで再確認する」の 2 ルールを注入する。長時間セッションでの context rot 対策
- `cqrs-es` ナレッジに Aggregate の判断境界を明示。イベント再生で再現できる状態（Aggregate の責務）と、外部識別子の形式解釈や所有権確認（API 層 / UseCase 層の責務）を判定テーブルで切り分け、外部識別子の解釈を Aggregate に持ち込まない原則を追加した
- Frontend / React 系ナレッジを補強（knowledge `frontend.md` / `react.md`、en + ja）。既存章に対するレビュー判定基準のピンポイント追記

### Fixed

- `claude-sdk` プロバイダが overage 未提供の組織で毎ステップ rate-limit 扱いになる問題を修正。`rate_limit_event` は呼び出しごとに情報イベントとして必ず流れ、overage 非対応組織では `overageStatus = 'rejected'` が恒常状態となる。これまでの OR 判定では単独の `rejected` overage を rate-limit ヒットと誤検出し、ステップが即時 abort していた。`isRejectedRateLimitEvent` はベース `status === 'rejected'` かつ overage が救済しない場合のみ true を返すよう訂正し、誤った仕様を固定していたテストも併せて修正した

### Internal

- `delay()` ヘルパーを `shared/utils/delay.ts` に集約し、`ArpeggioRunner` と `PromptBasedStructuredCaller` で共用するようにリファクタリング。`src/__tests__/delay.test.ts` にユニットテストを追加

## [0.40.0] - 2026-05-10

### Added

- `takt list` の failed タスクに `Requeue` アクションを追加 (#435)。これまで failed タスクの選択肢は会話モード必須の `Retry` と `Delete` のみで、別タスクの作業中にすぐ再実行キューへ戻す手段がなかった。`Requeue` は会話を経由せず直接 pending に戻すため、原因分析が不要なケースを最短で再投入できる。`retry_note` は失敗 step 名 / エラー要約 / 「ユーザーが対処済みと判断したため再投入」というコンテキストから自動生成し、再実行時のエージェントが `## 再投入メモ` で読み取れる。既存の `retry_note` は上書きせず累積追記する
- AI アンチパターンレビューを reviewers サイクル毎に実行するように追加。`default` / `default-mini` / `default-high` / `backend` / `backend-cqrs` / `dual` / `dual-cqrs` / `frontend` / `terraform` / `takt-default` の reviewers parallel ステップに `ai-antipattern-review-2nd` を追加し、`fix` 後に混入した過剰防御や幽霊コメントを毎サイクルで検出するようになった。split 構成（`backend` / `dual` / `frontend` 系）では `reviewers_1` のみに配置している（`fix` は常に `reviewers_1` に戻るため）

### Changed

- **BREAKING:** AI アンチパターン系ファセットの命名を `ai-antipattern-*` に統一し、1st / 2nd で分離。`ai_review` (standalone) -> `ai-antipattern-review-1st`、`ai_review` (parallel sub-step) -> `ai-antipattern-review-2nd`、`ai_fix` / `ai_no_fix` -> `ai-antipattern-fix` / `ai-antipattern-no-fix`、`ai_fix_parallel` -> `ai-antipattern-fix-parallel` にリネーム。`review-ai.md` は `ai-antipattern-review.md` に統合して削除。`loop-monitor-ai-fix.md` も `loop-monitor-ai-antipattern-fix.md` にリネーム。これらの step 名 / instruction / report format を参照しているカスタムワークフローは追従更新が必要
- レビューポリシーで CHANGELOG / RELEASE_NOTES / MIGRATION を「過去時点の記録」として扱うよう変更 (#710)。リネームや仕様変更後に過去エントリの設定キー・API 名が現行コードと一致しないことだけを根拠にレビュアーが REJECT する挙動を抑制した。新規追加エントリの対象リリース時点での事実誤認や Markdown 崩れ・重複・リンク切れは引き続き REJECT 可。判別はファイル名（`CHANGELOG.md` 等）または慣用的見出し（`### Changed` / `### Added` / リリース日付つき見出し）で行う
- `default` / `default-mini` / `default-high` / `takt-default` ワークフローを subworkflow ベースに再編。default 系は `default-draft` / `default-peer-review`、takt-default 系は `draft` / `peer-review` を共有する。親ワークフローは `workflow_call` で構成され、subworkflow は `params`（`impl_knowledge` / `fix_knowledge` / `arch_knowledge` 等）で各親の knowledge facet を差し替えられる。subworkflow は `visibility: internal` でワークフロー選択 UI から見えない。ユーザーから見た挙動は同一
- quiet / passthrough モードに専用イントロ表示を導入 (#593)。これまで両モードでも `/go` / `/cancel` 等の slash command を案内するアシスタントモード共通のイントロが表示されていたが、これらのモードでは実際にはそれらのコマンドが解釈されず誤誘導になっていた。quiet モードは `interactive.ui.introQuiet`、passthrough モードは `interactive.ui.introPassthrough` を表示するように変更し、英日両方の i18n ラベルを追加した
- `auto-improvement-loop` の structured output schema を Codex 互換に強化。`followup-task` で `task_markdown` / `issue` を required に、`pr-followup-task` で `task_markdown` を required に変更。各 action でこれらのフィールドをどう埋めるか（`wait_before_next_scan` / `prepare_merge` / `reject_pr` では空文字列、`enqueue_new_task` 等では実体を埋める）を planning instruction で明示するようにした。Codex provider が部分的な `agent_message` を返した場合に schema 側で弾けるようになった

### Fixed

- Codex provider の structured output 抽出を、連結済み stream content ではなく最後の `agent_message` text ベースに変更 (#707)。Codex セッションが `agent_message` を複数回出すケース（途中 JSON 草案の後に最終応答が来るパターン）で、従来実装は全 text を連結して 1 個の JSON object として parse しようとし、JSONL のような形になって `Structured output response is missing` で abort していた。`outputSchema` 指定時は最後の `agent_message.text` を独立して parse するよう変更し、途中の古い JSON を誤採用せず `auto-improvement-loop` が abort しなくなった

### Internal

- CI: `takt-review` ワークフローに `concurrency.cancel-in-progress: true` を追加し、同一 PR への新規 commit 時に古いレビュー実行をキャンセルするようにした。古いリビジョンに対する無駄なレビュアー実行が走らなくなる

## [0.39.0] - 2026-05-02

### Added

- ファセット継承構文 `{extends:<parent>}` を追加 (#690)。ファイル由来のファセットが同じ種類の親ファセットを継承できるようになった。親はファセット種別とレイヤ順で解決し、自己参照除外と循環検知はソースパスベースで行う。instructions / policies / knowledge / output contracts / loop monitor の judge instructions に適用される。親名は bare なファセット名のみ（path 参照や `@scope` 参照は不可）、persona ファセットは継承非対応
- step レベルの `allow_git_commit` フィールドを追加 (#587)。Phase 1 / Phase 2 のインストラクションに注入される「git add / commit / push を実行しない」制約を、step 単位でオプトイン解除できる（デフォルト `false`）。1 つのタスクで多数の issue を消化するワークフローなど、作業単位ごとに git commit したいユースケースに使う
- ビルトイン workflow `default-mini` を追加。`default` から `write_tests` を抜いたミニ版（`plan -> implement -> AI antipattern review -> parallel review -> complete`）。Quick Start カテゴリと Mini カテゴリ、builtin カタログに登録
- run チェックポイント再開を追加 (#568)。run 実行中の `currentStep` / `phase` / `iterations` / `resumePoint` を `.takt/runs/<slug>/meta.json` に継続的に保存するようになり、`tasks.yaml` が `start_step`（`start_movement` は後方互換のエイリアスとして保持）を受け付けることで中断 run の再開時に最後に動いていた step から続行できる
- エージェント失敗のカテゴリ分類を追加 (#678)。team leader part の失敗を `external_abort` / `part_timeout` / `provider_error` / `stream_idle_timeout` に分類し、trace report / session log / 集約エラーメッセージに分類を残すようになった。これまで「execution aborted」としか表示されなかった失敗の原因を判別できる。Codex クライアントは abort cause（`timeout` / `external`）を保持し、failure detail に渡す

### Changed

- `mode: system` ワークフローを project workflows root の外でも実行できるように緩和 (#691)。`mode: system` / workflow-level `runtime.prepare` / step `allow_git_commit: true` は従来 `.takt/workflows/` 配下でないと拒否されていたが、ビルトイン workflow（`auto-improvement-loop` 等）と `~/.takt/workflows/` 配下の global workflow を許可するようになった。再利用可能な orchestration workflow を global に置いて名前指定で実行できる。path-based に workflow を再分類していた旧 trust boundary は撤去され、loader 確定済みの `WorkflowTrustInfo` を後段でも使うようにした
- `auto-improvement-loop` の PR 分岐 action セットを整理 (#676)。`comment_on_pr` と `noop` を削除し、`reject_pr` を追加。PR 分岐の選択肢は `enqueue_from_pr` / `prepare_merge` / `reject_pr` の 3 種に固定。`reject_pr` は `close_pr` effect で PR を close するのみで、コメント追加・ブランチ削除・タスク再エンキューは行わない。`pr-followup-task` schema の enum も同期して更新
- `auto-improvement-loop` の Issue 分岐 / fresh planning を強化 (#685)。`plan_from_issue` / `plan_fresh_improvement` から `noop` を削除し、planning instruction で低価値・cosmetic-only・曖昧・既存 PR / Issue と重複するタスクを明示的に拒否、具体的な成果物・完了条件を必須化。`followup-task` schema の action enum は `enqueue_new_task` / `wait_before_next_scan` の 2 種に縮小
- レートリミット原因を workflow abort 経由でも保持 (#569)。Claude のレートリミットが provider events で観測された場合、後段の phase / parallel / workflow エラー表示が、汎用的な `Claude Code process exited with code 1` から `Rate limit exceeded. Please try again later.` に変わった。`AgentResponse.errorKind` をプロバイダとの接続部分で正規化することで、session resume / report phase retry の処理でも原因を保持する

### Fixed

- OpenCode 共有サーバーが takt 終了後に残り続ける問題を修正 (#550)。OpenCode provider を使った takt の終了後、opencode サーバープロセスがバックグラウンドで残ってリソースを消費し続ける状態だった。takt 終了時に共有サーバーを deterministic にクリーンアップするようになった
- 対話モードの `/go` が事前会話履歴なしでも動作するように修正 (#680)。会話履歴が空の状態で `/go` を実行すると失敗していたが、初回入力をそのままワークフロー実行に渡せるようになった。既存の対話ありフローは維持
- `takt watch` 停止後の stdin ハンドラ未解放を修正。即時 SIGINT exit インストーラーが cleanup フックを返すように変更し、`parseAsync` / slash fallback いずれの経路でも cleanup を呼ぶようにしたため、watch が組み込んだ stdin ハンドラが解放されてプロセス終了がブロックされなくなった
- 対話モードに AI 応答中の進捗表示を追加。ユーザー入力送信後は `Assistant is thinking...`、`/go` での会話要約中は `Creating instruction...` を表示するようになり、takt が固まっているように見える状態を解消した。AI 呼び出し中は stdin を pause する。多段入力エディタの送信キーが CR (`\r`) に加えて LF (`\n`) でも反応するようになり、貼り付けや `\n` 終端の入力もそのまま送信される。改行を入力したい場合は `Shift+Enter`（CSI `13;2u`）を使う

## [0.38.0] - 2026-04-25

### Added

- `persona_providers.<persona>.provider_options` をサポート (#623)。persona ごとに `provider` / `model` と並んで `provider_options`（`claude.effort`、`codex.reasoning_effort` 等）を設定可能になり、各 step に同じ provider option を重複記述する必要がなくなった。優先順位: step > workflow > persona > project > global > default
- インストラクションテンプレート変数に report handle (`{current_report}` / `{previous_report}` / `{report_history}` / `{peer_reports}`) を追加 (#627)。reviewer / fix / supervise 系 step で、自ステップ最新／直前レポートや peer ステップ最新レポート群を、ファセットに具体的なファイル名を直書きせず抽象的に参照できる
- レビュー系 output contract に検証証跡セクションを標準化 (#628)。`architecture-review`、`qa-review`、`testing-review`、`security-review`、`requirements-review` でビルド / テスト / 動作確認の確認対象・確認内容・結果（または「未確認」の明示）を共通フォーマットで記録するようになり、Supervisor 側で証跡判定が安定する
- `default-high` workflow を追加。team-leader 実装＋5並列レビュー＋仲裁付き AI アンチパターンレビュー＋監督を組み合わせたフルスペック汎用 workflow（`plan -> write_tests -> team-leader implement -> AI review -> 5並列 review -> fix -> supervise -> complete`）。Quick Start カテゴリも `default` / `default-high` / `frontend` / `backend` / `dual` に再構成
- `takt-default-refresh-all` / `takt-default-refresh-fast` workflow を追加。TAKT 開発 workflow の `session: refresh` 比較版で、`refresh-all` は全 step を refresh、`refresh-fast` は文脈肥大しやすい step（`write_tests`、`ai_review`、各 reviewer、`fix`）にのみ refresh を入れる
- `takt watch --ignore-exceed` オプションを追加 (#651)。`takt run --ignore-exceed` と同じ意味で、workflow の `max_steps` 超過を無視して継続実行し `exceeded` 扱いにしない
- `provider_options.*.effort` の値と解決ソースを console / NDJSON に表示 (#647)。active な provider の effort（`claude.effort` / `codex.reasoningEffort` / `copilot.effort`）が console の `Provider:` / `Model:` と並んで表示され、debug / verbose 時には `(source: step|persona|global|...)` も表示される。NDJSON `step_start` には全追跡パスの `providerOptions` / `providerOptionsSources` が常時記録される
- Issue を紐づけずに作成された task ベース PR の `## Summary` で `order.md` 全文を本文として使うように変更 (#600)。従来は空セクションだったが、PR 上で「何をやる task だったのか」を直接読めるようになった

### Changed

- `<!-- takt:managed -->` hidden marker をデフォルト付与から opt-in に変更 (#665)。通常の `--auto-pr` / `autoPr` で作成される PR には marker が付かなくなり、`auto-improvement-loop` などの orchestration 由来 task のみが marker を付与する。通常の pipeline / task 実行で作られる PR は人手作成 PR と区別がつかなくなる
- workflow の `source` / `trust` 解決を loader 入口で一本化 (#660)。parser / normalizer / doctor / `workflow_call` の子ロード経路がいずれも loader が確定した `WorkflowTrustInfo` を使うようになり、後段の path-based fallback で再分類されなくなった。`auto-improvement-loop` のようなビルトインの privileged workflow が discovery / runtime / doctor で一貫して builtin として扱われる
- インタラクティブモードで `--pr` のソースコンテキストを会話履歴から分離 (#656)。`--pr` で取得した PR レビューコメントは hidden な User 発話として `history` に積まず、独立した「Source Context」枠で保持する。`/go` 要約時に PR コメント全文をユーザー要求として誤解して指示書が肥大することを防ぐ
- `takt-default` の `implement` step（team leader / part worker）に親 `takt run` の PID を protected PID として注入し、短い process-safety policy を適用 (#603)。AI が cleanup 判断時に `pkill` / `killall` / 名前ベース kill で親 run を巻き込む事故を防ぐ
- Retry / re-execution の開始前に、既存 worktree の project-local `.takt/` を root の最新状態で同期するように変更 (#607)。root 側の facet / workflow / output-contract 修正が retry でも反映されるようになり、初回実行と retry の挙動が揃う
- PR 同期系 system effect（`sync_with_root`、`resolve_conflicts_with_ai`）を PR スコープ実行に整理 (#661)。専用の一時 worktree / checkout で PR branch を直接対象化するため orchestration step の `cwd` に依存せず、`auto-improvement-loop` の `prepare_merge` が orchestration の実行場所に関わらず deterministic に成功する

### Fixed

- `team_leader + output_contracts.report` の step で、root session 不在を理由に report phase が abort する問題を修正 (#655)。`runReportPhase()` が team leader の集約 `lastResponse` を fallback として受け付けるようになり、root session も `lastResponse` も無い場合のみ失敗する
- takt 自身のリポジトリで discovery 経由のロード時、ビルトイン workflow の `source` / `trust` 情報が path-based に project workflow へ再分類されてしまう問題を修正 (#659)。`auto-improvement-loop` を含む privileged ビルトイン workflow が discovery 経路でも builtin として正しく扱われる（恒久対応は #660）
- 設定の保存・再読み込みで `provider_options.copilot.effort` の値が失われる問題を修正 (#626)。`denormalizeProviderOptions()` が `copilot.effort` を raw 形式へ書き戻すようになり、設定の保存時に値が消えなくなる
- managed PR の判定で `takt-managed` GitHub label への依存を撤去。hidden marker `<!-- takt:managed -->` を managed PR の唯一の識別子に統一

### Internal

- SDK 依存を更新: `@anthropic-ai/claude-agent-sdk` ^0.2.71 -> ^0.2.119、`@openai/codex-sdk` ^0.114.0 -> ^0.125.0（バンドル `@openai/codex` バイナリも 0.114.0 -> 0.125.0）、`@opencode-ai/sdk` >=1.2.10 <1.3.0 -> ^1.14.24（v2 export は維持）
- `claude` provider で `provider_options.allowed_tools` が `claude --allowed-tools` に伝搬し、`Bash(python3 -m pytest:*)` が approval なしで通ることを実 claude provider で検証する E2E テストを追加
- レビュー系 workflow で行数閾値をテスト失敗扱いしないようガイダンスを更新

### Experimental

以下の機能は調整中です。挙動・スキーマ・命名は今後のリリースで変更される可能性があります。破壊的変更を許容できる場合のみ利用してください。

- `auto-improvement-loop` ビルトイン workflow (#653)。リポジトリを定期スキャンし、優先度（PR -> Issue -> fresh improvement -> wait -> route）でタスクを振り分ける無限ループのオーケストレーション workflow
- `max_steps: infinite`（step 上限なし、`exceeded` にならない）。現状は `auto-improvement-loop` で利用
- `pr_list` system input（`author` / `base_branch` / `head_branch` / `draft` で絞り込み可能な open PR 一覧）
- `issue_list` / `issue_selection` system input (#662)。orchestration workflow からリポジトリ全体の open Issue を観測できる
- `task_queue_context.items`（キュー内容を `when:` から参照可能）
- `when:` の配列参照と `exists(list, item.field == "X")` 関数。初期スコープは `==` と `&&` のみ
- `followup-task` ビルトイン構造化出力 schema（`enqueue_new_task` / `comment_on_pr` / `enqueue_from_pr` / `prepare_merge` / `noop` の action）

## [0.37.0] - 2026-04-20

### Added

- callable subworkflow に `params` / `returns` / `visibility: internal` を追加 (#635)。親 `workflow_call.args` から子 workflow に引数を渡し、子は `return` で論理結果を親に返せるようになった。param の対応型は `facet_ref` / `facet_ref[]`、`facet_kind` は `knowledge` / `policy` / `instruction` / `report_format`。子 workflow 内では `$param:` で facet field を差し替え可能。`visibility: internal` で内部用 subworkflow をワークフロー選択 UI から隠せる
- provider / model の解決ソースを log に表示 (#370)。`cli` / `persona_providers` / `step` / `project` / `global` / `default` のどの層で確定したかを debug または verbose 時にコンソール表示し、NDJSON `step_start` イベントの `providerSource` / `modelSource` フィールドには常時記録。期待と異なる provider / model が選ばれたときの原因特定が容易になる
- `provider_options.claude.effort` に `xhigh` を追加。Opus 4.7 のみサポートされる reasoning level（`high` と `max` の中間）。Claude Agent SDK を 0.2.114 へバンプ。モデル能力テーブルで早期検証し、`claude-opus-4-6` + `xhigh` のような非互換組み合わせは具体的なエラーメッセージで弾く。alias (`opus` / `sonnet` / `haiku`) と未知モデルは permissive に SDK 側へ委ねる
- `takt run` に `--ignore-exceed` オプションを追加 (#629)。指定時は workflow の `max_steps` 超過を無視して最後まで実行継続する。未指定時は従来通り `exceeded` 扱いで requeue される

### Changed

- **BREAKING:** 旧用語 `piece` / `movement` のレガシー環境変数サポートを完全に削除 (#637)。`TAKT_PIECE_*` / `TAKT_MOVEMENT_*` 形式の環境変数はマッピングされなくなる。`TAKT_WORKFLOW_*` / `TAKT_STEP_*` など新名称の環境変数への移行が必須

### Fixed

- Codex プロバイダーでタイムアウト（`abortCause === 'timeout'`）発生時に workflow が停止していた問題を修正 (#640)。タイムアウトをリトライ対象に追加し、最大 2 回までリトライする。外部からの明示的な中止（`abortCause === 'external'`）はリトライ不可のまま維持

## [0.36.0] - 2026-04-15

### Added

- サブワークフロー呼び出し（`call:` ステップ）を追加: ステップに `call: <workflow-name>` を指定すると、別のワークフローをサブルーチンとして実行可能。呼び出し先ワークフローは `subworkflow: { callable: true }` 宣言が必要。`overrides:` でプロバイダ/モデルの上書きも可能。再帰呼び出し検知・最大ネスト深度 5 (#153, #624)
- システムステップ（`kind: system`）を追加: AI エージェントを介さずに実行されるステップ。`system_inputs:` でランタイムコンテキスト（タスク、ブランチ、PR、Issue、タスクキュー）をワークフロー状態にバインドし、`effects:` で副作用（`enqueue_task`, `comment_pr`, `sync_with_root`, `resolve_conflicts_with_ai`, `merge_pr`）を実行 (#586, #622)
- 決定論的 `when:` ルール条件を追加: ルールに `condition:` の代わりに `when:` を指定すると、比較演算子（`==`, `!=`, `>`, `<`, `>=`, `<=`）やブール論理（`&&`, `||`）、ワークフロー状態参照（`context.*`, `structured.*`, `effect.*`）で AI を介さずルーティング (#586, #622)
- ステップの構造化出力（`structured_output:`）を追加: `structured_output: { schema_ref: "<name>" }` でワークフロー定義の `schemas:` マップ内の JSON スキーマを参照し、エージェント出力をバリデーション・保存。他ステップから `{structured:step.field}` で参照可能 (#586, #622)
- インタラクティブモードにスラッシュコマンド補完メニューを追加: `/` 入力時にインライン補完ドロップダウンを表示。矢印キーで選択、Tab で適用、Enter で確定。コンテキストに応じて `/retry` `/replay` の表示を制御 (#580)
- Copilot プロバイダに `effort`（推論の深さ）設定を追加: `provider_options.copilot.effort` で `low` / `medium` / `high` / `xhigh` を指定可能 (#625)
- `takt workflow init <name>` コマンドを追加: ワークフローのスキャフォールドを生成。`--template minimal|faceted`、`--steps <count>`、`--description <text>`、`--global` オプション対応 (#597)
- `takt workflow doctor [targets]` コマンドを追加: ワークフロー YAML の定義を検証。ターゲット未指定時は `.takt/workflows/` 内の全ワークフローを検証。ワークフロー名またはファイルパスを指定可能 (#597)
- 画面専用 API ポリシー（`screen-api`）を追加: 画面単位の専用エンドポイント、サーバー主導のページネーション、サーバーサイド集約、スコープ付きタブ通信を強制。全 dual 系ワークフローに適用
- AI アンチパターンポリシーに早期キャッシュ戦略の禁止ルールを追加: 明示的な要求や計測なしにキャッシュレイヤー・localStorage キャッシュ・過度な memoization を導入することを REJECT

### Changed

- **BREAKING:** 旧用語 `piece` / `movement` を完全に廃止し、`workflow` / `step` に統一 (#602, #609)。ワークフロー YAML の `piece_config:` → `workflow_config:`、`movements:` → `steps:`、`initial_movement:` → `initial_step:`、`max_movements:` → `max_steps:` への移行が必須。ディレクトリも `~/.takt/pieces/` → `~/.takt/workflows/`、`.takt/pieces/` → `.takt/workflows/` に変更。レガシー環境変数（`TAKT_PIECE_*`）は引き続きマッピングされる
- 非対応プロバイダ向けのプロバイダ固有オプション（`claude.allowed_tools`、`mcp_servers`、`team_leader.part_allowed_tools`）を、通知せずに無視するよう変更。ワークフローをプロバイダに依存せず使えるように改善
- 全レビュー系インストラクションのエビデンスガイダンスを統一: `reopened` ステータスの追加、検証ターゲット・確認内容・観測結果の記録を必須化、オープン指摘事項の脱落防止ルールを追加

### Fixed

- 全 audit 系ワークフロー（7 種）で supervise ↔ review 間のデッドロックを修正。review ステップに `output_contracts` を追加し、ループモニターの閾値を 4→3 に調整、ジャッジの選択肢を 3 択（十分/進捗あり/停滞）に変更

### Internal

- `piece*` → `workflow*` のファイル名一括リネーム（84 ファイル、テスト・E2E フィクスチャ・ドキュメント含む）
- `WorkflowEngine` をリファクタリング: `WorkflowEngineSetup`、`WorkflowEngineStepCoordinator`、`WorkflowRunLoop` に責務を分離
- セッションロガーを `sessionLoggerPhaseTracker.ts`、`sessionLoggerRecordFactory.ts` に分割
- `CapabilityAwareStructuredCaller` を追加し、プロバイダの構造化出力対応可否に応じたルーティングを実装
- ルール評価を 10 段階フォールバックに拡張（`when:` 条件の評価ステージを追加）
- `workflow-state-access.ts` でテンプレート参照（`{context:*}`、`{structured:*}`、`{effect:*}`）の統一解決を実装

## [0.35.4] - 2026-04-11

### Changed

- レビューポリシーにツール出力の信頼性検証ルールを追加: ツール出力が正常に読めることを確認してから指摘すること、検索失敗だけでコード不在と断定しないことをルール化

### Fixed

- ターミナルの行数が少ない環境で選択メニューが正常に動作しない問題を修正。ビューポートベースのスクロールを追加 (#608)
- Windows で `.cmd` shim の spawn が失敗する問題を修正（Claude Headless、Cursor、Copilot プロバイダ）

### Internal

- 選択メニューを `select-menu.ts`、`select-viewport.ts` に分離し、純粋関数化とビューポートテストを追加
- ワークフロードキュメントの例で古いフィールド名を使っていた問題を修正 (#619)

## [0.35.3] - 2026-04-10

### Added

- `loop_monitors` の judge に `provider`/`model` フィールドを追加。ジャッジムーブメントのプロバイダーとモデルを明示的に指定可能に (#599)
- `takt list --action sync` を非インタラクティブモードでサポート

### Changed

- Codex プロバイダーのリトライ戦略を強化: 最大リトライ回数を 3→9 に増加、ベース遅延を 250ms→1000ms に変更、"at capacity" エラーを自動リトライ対象に追加 (#614)

### Fixed

- ループモニタージャッジが常にデフォルトプロバイダーで実行される問題を修正。トリガー元ムーブメントのプロバイダー/モデル設定を継承するよう変更 (#599)
- 完了済みタスクのブランチ操作（merge/try-merge/diff）でルートブランチが欠落している場合にエラーとなる問題を修正。クローンから自動復元するよう改善 (#616)
- Phase 2 エラーイベント（`phase:complete`）が `phase:start` より先に発火されることがある問題を修正

### Internal

- テストを多数追加（codex-client-retry, engine-loop-monitors, it-completed-task-root-branch, it-piece-loader, provider-resolution, taskBranchLifecycleActions 等）
- `providerModelCompatibility` をコアモジュール（`src/core/piece/`）に移動
- タスク実行後のプッシュ処理を簡素化（clone 内フォールバック push を廃止し、ルートリポジトリ経由に一本化）
- git コマンドのエラーメッセージに stderr 詳細を含めるよう改善

## [0.35.2] - 2026-04-09

### Added

- `takt list` で進まなくなった実行中タスクを強制的に失敗扱いにできる「Mark as failed」アクションを追加 (#604)
- タスクレコードに `run_slug` を追加し、実行中タスクの現在のステップ情報を `meta.json` から取得可能に

### Changed

- `write_tests` ムーブメントの出力契約を `test-scope.md` + `test-decisions.md` の2ファイルから `test-report.md` の1ファイルに簡素化

### Internal

- CI auto-tag ワークフローから冗長な build・test ステップを削除
- `RunMeta` 型を `src/core/piece/run/run-meta.ts` に抽出し、`currentStep`/`currentIteration` トラッキングを追加

## [0.35.1] - 2026-04-09

### Added

- タスク実行中に常時スピナーを表示: TTY 環境でタスク実行中にアニメーションスピナーを表示し、処理中であることを可視化
- Claude Headless の thinking ストリーム表示: ヘッドレスモードで thinking トークンをリアルタイム表示。parallel モードでは色分け表示に対応

### Changed

- SIGINT（Ctrl+C）でクローン作成中でも即座にプロセスを終了できるよう改善: `run`/`watch` コマンドで raw mode による即時検知を導入し、git サブプロセスを AbortSignal で中断可能に

### Fixed

- Codex プロバイダが Git リポジトリ外での実行を拒否する問題を修正

### Internal

- StatusLine の wrapWrite をアロー関数にリファクタリング
- StreamDisplay のハンドラーをムーブメントごとにキャッシュするよう最適化
- クローン作成関連のテスト追加・更新

## [0.35.0] - 2026-04-07

### Added

- Claude Headless プロバイダを追加: Claude CLI のヘッドレスモード（`claude --print`）をサブプロセスとして実行する新プロバイダ。`claude` プロバイダ名で利用可能 (#584)
- trace ログレベルを追加: `poll_tick`/`no_new_tasks` などの高頻度ログを抑制し、デバッグログの可読性を向上。`logging.trace: true` で有効化
- レガシー設定キーの非推奨警告: `piece_*`/`movement*` 系の旧キー使用時に deprecation warning を表示し、新しい `workflow_*`/`step*` キーへの移行を促進 (#581, #594)
- Mock プロバイダで `delayMs` と AbortSignal をサポート: SIGINT テスト等で利用可能に (#595)

### Changed

- **BREAKING:** `claude` プロバイダがヘッドレス CLI モードをデフォルトに変更。従来の SDK ベースプロバイダは `claude-sdk` として引き続き利用可能 (#584)
- クローン環境からのプッシュに relay push パターンを導入: 一時 ref 経由でプッシュすることで、チェックアウト中のブランチへの直接プッシュによるデータ損失を防止 (#592)
- PR 由来タスクのメタデータ伝搬を改善: `shouldPublishBranchToOrigin` フラグにより、ローカルプッシュ失敗時にクローンから直接 origin へプッシュするフォールバックを追加 (#592)
- dual/backend ワークフローの `max_steps` を 60 に増加

### Fixed

- `pr_body_template` が `--task` オプション実行時に無視される問題を修正 (#538)
- 既存 PR ブランチの更新時に、リモートの状態に合わせて worktree を作成するよう修正 (#557)
- SIGINT（Ctrl+C）が AI レスポンス待機中に正しくアボートされない問題を修正 (#595)
- mise 等のバージョン管理ツール環境下で Claude SDK サブプロセスの PATH が安定しない問題を修正 (#591)
- ジャッジムーブメントのプロバイダフォールバック解決が正しく機能しない問題を修正 (#577)
- exceeded 時のワークツリーパスが正しく解決されない問題を修正 (#575)
- PR 作成時のエラー詳細が失われる問題を修正
- non-fast-forward プッシュ拒否時にヒントメッセージを表示するよう改善

### Internal

- `.takt/config.yaml` の非推奨キーをリネーム
- レガシーワークフローキー非推奨警告の重複排除 (#594)
- `AgentSetup` から `claudeAgent`/`claudeSkill` フィールドを削除（Headless プロバイダ移行に伴い不要に）
- 型定義ファイルから冗長な JSDoc コメントを整理
- review-fix-takt-default ワークフローの max_steps を増加

## [0.34.0] - 2026-04-03

### Added

- StructuredCaller インターフェースを導入: プロバイダーのネイティブ構造化出力（Structured Output）をサポートし、ステータス判定・条件評価・タスク分解でテキストパースに代わる JSON ベースの応答抽出が可能に (#570)
- Traced Config を導入: `traced-config` パッケージによる設定値の出所追跡（環境変数・設定ファイル・デフォルト値）をサポート (#558)
- 並列ステップに `concurrency` フィールドを追加: セマフォベースの同時実行数制御が可能に
- 無効なワークフロー YAML のロード時に警告を表示するようになった（スキーマバリデーションエラーの詳細を表示） (#540)
- 計画・レビュー用ファセットを強化: planner・requirements-reviewer・supervisor のペルソナ、plan・requirements-review・supervisor-validation の出力契約、coding ポリシーを新規追加
- `takt add` コマンドで `--workflow` オプションによるワークフロー指定に対応

### Changed

- **BREAKING:** ワークフロー YAML のキーをリネーム: `movements` → `steps`、`initial_movement` → `initial_step`、`max_movements` → `max_steps`、`piece_config` → `workflow_config`。旧キーは互換エイリアスとして引き続き使用可能 (#576)
- **BREAKING:** ビルトインワークフローのディレクトリを `builtins/{lang}/pieces/` から `builtins/{lang}/workflows/` に移動。設定キーも `piece_categories` → `workflow_categories`、`enable_builtin_pieces` → `enable_builtin_workflows` にリネーム。旧キーは互換エイリアスとして引き続き使用可能 (#571, #561)
- **BREAKING:** CLI オプション `-w, --piece` を `-w, --workflow` にリネーム。`--piece` はレガシーエイリアスとして使用可能 (#576)
- **BREAKING:** ワークフロー YAML の `instruction_template` フィールドを削除。`instruction` フィールドを使用すること (#539)
- `takt-default` ワークフローの `max_steps` を 50 に増加（`default` は 30 のまま）
- 設定キーのエイリアス解決時に旧キーと新キーの両方が異なる値で存在する場合はエラーを発生させるよう変更

### Fixed

- Claude SDK のエラーペイロードが正しく処理されない問題を修正
- ワークフロー用語の統一: CLI ヘルプ、エラーメッセージ、ドキュメントを `workflow` / `step` 用語に更新
- ワークツリーモードで PR の Issue 解決がプロジェクト cwd から正しく行われるよう修正
- Cursor Agent のヘッドレスワークツリー実行で `--trust` フラグが渡されるよう修正
- ワークツリー環境下で `runtime.prepare` が設定されている場合にセルフホスト GitLab の `glab` CLI 認証が失敗する問題を修正 (#563)
- ピースプロバイダー解決の統一化

### Internal

- Zod スキーマを `schemas.ts` から `schema-base.ts`・`workflow-schemas.ts`・`config-schemas.ts` に分割
- 環境変数オーバーライドを spec ベースの宣言的定義にリファクタリング
- レガシーの `step_provider`・`step_model` フィールドを削除
- TeamLeader のパートタイムアウト処理を簡素化
- `yaml` パッケージを v2.8.3 に更新
- ドキュメント（README、CLI リファレンス、設定ガイド等）をワークフロー用語に全面更新

## [0.33.2] - 2026-03-26

### Added

- 読み取り専用の監査ピースを追加: `audit-architecture`, `audit-architecture-frontend`, `audit-architecture-backend`, `audit-architecture-dual`, `audit-e2e`, `audit-unit`。コードを変更せずにモジュール境界やカバレッジギャップを列挙し、Issue 作成可能なレポートを出力

### Changed

- `security-audit` ピースを `audit-security` にリネーム（監査ピース群の命名規則を統一）
- ビルトインピースカテゴリを再構成: 🧪 Testing カテゴリを廃止し、監査ピースを 🔍 Review カテゴリに統合
- `fill-unit`, `fill-e2e` ピースを削除（`audit-unit`, `audit-e2e` に置き換え）

### Fixed

- GitLab セルフホスト環境で worktree（共有クローン）実行時に MR 作成が失敗するバグを修正。Git プロバイダーの `cwd` がクローンパスに正しく伝播するよう変更 (#552)

### Internal

- Git プロバイダーの `cwd` 伝播に関するテストカバレッジを追加
- 設定ドキュメントから `verbose` オプションの記載を削除し、`logging.level` による設定方法に統一 (#543)

## [0.33.1] - 2026-03-24

### Changed

- ファイナルレビューとセキュリティレビューのガードレールを強化: supervisor のファセット、セキュリティナレッジ、レビューポリシー・インストラクションを拡充

### Fixed

- GitLab セルフホスト環境で `gitlab.com` の認証がない場合にタスク完了後の MR 作成が必ず失敗するバグを修正。`glab auth status` がリモートのホスト名を指定して認証チェックするよう変更 (#545)

### Internal

- GitLab プロバイダーのテストカバレッジを拡充（セルフホスト環境の認証チェック、ホスト名ベースの CLI ステータス検証）

## [0.33.0] - 2026-03-22

### Added

- GitLab VCS プロバイダーを追加: `glab` CLI を使った Issue 取得・マージリクエスト作成・レビューコメント取得に対応。git リモート URL からの自動検出をサポートし、`vcs_provider: gitlab` による明示的な設定も可能 (#512)
- インタラクティブモード用プロバイダー設定 (`takt_providers.assistant`) を追加: ピース実行とは独立したプロバイダー/モデルをインタラクティブモードに指定可能 (#483)

### Changed

- BREAKING: ピース YAML の MCP サーバー設定をデフォルト拒否に変更。使用するには `piece_mcp_servers` でトランスポート別に明示的に許可が必要 (#524)
- BREAKING: ピース YAML の Arpeggio カスタムコード（カスタムデータソース、インライン JS、外部マージファイル）をデフォルト拒否に変更。使用するには `piece_arpeggio` で明示的に許可が必要 (#521)
- BREAKING: ピース YAML の runtime prepare カスタムスクリプトをデフォルト拒否に変更（ビルトインプリセットは常に許可）。使用するには `piece_runtime_prepare.custom_scripts: true` が必要 (#520)
- BREAKING: sync conflict resolver の自動ツール承認をデフォルト拒否に変更。使用するには `sync_conflict_resolver.auto_approve_tools: true` が必要 (#522)
- team leader のタスク分解における最大ターン数を 4 → 5 に引き上げ (#511)
- supervisor ファセットを強化: 要件カバレッジのエビデンスベース検証を追加
- ペルソナファセットからクロスエージェント参照を除去し、ピース横断での再利用性を向上

### Fixed

- パイプラインモードで auto-commit の push 失敗時に PR 作成が無診断で失敗する問題を修正 (#532)
- `.takt/.gitignore` のファセットパスが実際のディレクトリ構造と不一致だった問題を修正 (#535)
- レビューピースの gather モードでブランチ検出が不正確だった問題を修正（完全一致を要求するよう変更） (#523)
- レビューピースで reject findings のフォーマットが正しく処理されない問題を修正 (#528)
- パイプラインモードでタスクブランチが PR 作成前に push されず、PR 作成が失敗する問題を修正

### Internal

- GitLab プロバイダーのテストカバレッジを追加（issue, pr, provider, utils）
- VCS プロバイダーの自動検出・ファクトリ・フォーマットのテストカバレッジを追加
- MCP サーバー・Arpeggio・runtime prepare・conflict resolver のデフォルト拒否に関するテストカバレッジを追加
- ピースローダーのテストカバレッジを大幅に拡充
- プロジェクト設定・グローバル設定のテストカバレッジを追加
- MCP サーバーヘルパー、ポリシー正規化、conflict resolver ヘルパーのリファクタリング
- ドキュメント更新（レビューピース名の修正、ビルトインカタログ更新）
- ビルド/lint/テスト品質ゲートの追加と E2E テスト環境の CLAUDECODE 環境変数分離
- テスト契約チェックのビルトインファセット強化（review-test, write-tests-first, testing-review）
- タスク auto-PR の E2E テストを追加

## [0.32.2] - 2026-03-17

### Added

- 到達経路（Reachability）ファセットを追加: 新しい画面・機能を追加する際に、ルーティング・メニュー・ボタン等のエントリーポイントを同時に整備することを計画・実装・レビューの各段階で検証
- 再取得ループ防止ファセットを追加: `useEffect` の依存配列に不安定な Context/Provider 関数参照を含めることで起きる無限ループを検出・防止するナレッジとポリシー
- UIライブラリ統合ファセットを追加: サードパーティ UI コンポーネント（データグリッド、日付ピッカー等）導入時のバージョン互換性・実マウント検証のナレッジとポリシー
- React ナレッジファセット (`react.md`) を新規追加: Effects の再実行制御、Context/Provider の値安定性に関する判断基準テーブル付き
- デザイン計画ポリシー (`design-planning.md`) を新規追加: デザインリファレンスが存在する場合の要素インベントリ・スコープ決定の基準
- フロントエンド専用プランフォーマット (`plan-frontend.md`) を新規追加: デザイン要素の Keep/Change 判定テーブルを含むプラン出力契約

### Changed

- フロントエンド系ピース（`frontend`, `frontend-mini`, `dual`, `dual-mini`, `dual-cqrs`, `dual-cqrs-mini`）の plan ムーブメントに `design-planning` ポリシーと `react` ナレッジを統合
- フロントエンド系ピースのプランフォーマットを `plan` から `plan-frontend` に変更
- `frontend` ピースの全ムーブメント（テスト、レビュー、修正等）に `react` ナレッジを追加

### Internal

- `@openai/codex-sdk` を 0.112.0 → 0.114.0 に更新
- team leader worker pool の E2E テストを安定化

## [0.32.1] - 2026-03-14

### Fixed

- `--pr` 経由のタスクで `autoPr` が無効になっていたため origin push がスキップされる問題を修正
- PR レビューコメントの取得が `gh pr view` の `reviews.comments` に依存していたため、インラインコメントを取りこぼす問題を修正。GitHub REST API によるページネーション取得に変更 (#489)
- config のパス指定で `~` チルダ展開が効かない問題を修正（`worktree_dir`、`*_cli_path`、`analytics.events_path` 等） (#496)
- auto-commit 時に git hooks/filter がそのまま実行され、TAKT 管理下のコミットが意図しない hooks の影響を受ける問題を修正。デフォルトで無効化し、`allow_git_hooks` / `allow_git_filters` で opt-in に変更 (#503)
- インタラクティブモードで初回入力時に不要な AI 呼び出しが発生していた問題を修正 (#504)
- Cursor provider でプロンプト文字列が CLI オプションとして解釈される可能性がある問題を修正（`--` セパレータを追加） (#500)
- snapshot ファイル名にムーブメント名がそのまま使われ、パストラバーサルが可能だった問題を修正 (#498)
- `provider_options` の優先順位で、環境変数・プロジェクト設定がムーブメント定義より低くなっていた問題を修正（セキュリティ設定がムーブメントで上書きされないよう変更） (#497)
- worktree パスの再利用時に、クローンベースディレクトリ外のパスが受け入れられる問題を修正 (#502)
- terraform ピースから不要な強制 full パーミッションを削除 (#507)

### Internal

- テスト系ピース・ファセットの全面整備（e2e-test → audit-e2e、unit-test → audit-unit にリネーム、ナレッジ・ポリシー追加）
- デザイン忠実度ポリシーの追加とフロントエンド系ピースへの統合
- audit-security ピースの追加
- ファセットデプロイメントのリファクタリング（templates ディレクトリの廃止、facets ディレクトリへの統合） (#505)
- `isPathInside` ユーティリティを追加し、クローン削除・worktree 再利用のパス検証を強化
- ループモニターの閾値調整とレビューポリシーの改善

## [0.32.0] - 2026-03-09

### Added

- `takt export-codex` コマンド: ピース/ファセットを Codex スキルとしてエクスポート (`~/.agents/skills/takt/`) (#475)
- `frontend` / `backend` / `backend-cqrs` ピースにテストファースト（`write_tests`）ムーブメントを追加し、レビューを2段階化（Stage 1: 構造・実装品質 → Stage 2: 安全性・品質保証）
- セキュリティナレッジにログ・マスキングセクションを追加（パスワード露出、`toString()` によるフィールド漏洩の検出基準）
- CQRS+ES ナレッジにマスタデータと CRUD の使い分けセクションを追加（6つの判断基準テーブル付き）
- `/ci` コメントで PR の CI を手動トリガーするワークフローを追加
- devcontainer で worktree クローン先の親ディレクトリが書き込み不可の場合に `.takt/worktrees/` へフォールバック
- インタラクティブモードのアシスタントが設計判断を勝手にしないようポリシーを追加

### Changed

- BREAKING: ピース YAML の `instruction_template` フィールドを非推奨化。`instruction` に統一（後方互換あり、deprecated 警告を表示） (#476)
- レビュー系ピースの命名規則を `review-{variant}` / `review-fix-{variant}` に統一
- タスク分解の REJECT 基準をナレッジからポリシーに分離
- faceted-prompting を npm パッケージ (`@anthropic-ai/faceted-prompting`) に移行し、内蔵コードを削除

### Fixed

- `takt run` の Slack 通知が当該 run で実行したタスクのみを送信するよう修正（従来は全タスクを通知していた）
- `ProviderPermissionProfilesSchema` に `copilot` が欠落していた問題を修正 (#487)
- PR fix フローで既存ブランチ存在時に `baseBranch` 検証をスキップするよう修正
- `review-fix-takt-default` の fix 後フローを `takt-default` と統一
- `write-tests-first` インストラクションからビルド検証手順を削除
- `cc-resolve` ワークフローに `actions: write` パーミッションを追加

### Internal

- SDK 依存パッケージを最新化
- `deploySkill` のコア処理を `deploySkillInternal` に抽出し、`deploySkillCodex` と共有
- clone ブランチ解決をリモートブランチ対応に拡張（`localBranchExists` / `remoteBranchExists` に分離）
- README の起動フローを整理し「タスクにつむ」を通常フローとして記載

## [0.31.0] - 2026-03-06

### Changed

- `dual` ピースを大幅強化: テストファースト（`write_tests`）ムーブメント追加、`implement` を team_leader 化（FE/BE 分割）、レビューを2段階化（`reviewers_1`: arch/frontend/testing → `reviewers_2`: security/qa/requirements）
- `takt-default-team-leader` ピースを `takt-default` に統合し削除。`takt-default` の `implement` を team_leader 化
- `quality_gates` のペルソナ単位オーバーライドをサポート: `piece_overrides.personas.<name>.qualityGates` で特定ペルソナのムーブメントに品質ゲートを追加可能に (#472)
- Status 型を `done` / `blocked` / `error` の3値に整理し、ステータスハンドリングを厳格化。`blocked` / `error` 時は即座に ABORT するよう変更 (#477)

### Fixed

- `git check-ref-format` コマンドから不要な `--` を削除し、ブランチ名の検証が正しく動作するよう修正 (#481)
- `log_level` → `logging.level` の設定キー不整合を修正（E2E テスト全滅の原因）
- Phase 3 ステータス判定が失敗した際に Phase 1 のルール評価にフォールバックするよう修正（従来はエラーで中断していた） (#474)
- Parallel ムーブメントの Phase 3 判定失敗時も同様にフォールバック対応 (#474)
- タスクリトライ・追加指示時のピース名取得元を `runInfo?.piece` から `task.data?.piece` に変更（worktree 内で `runInfo` が常に null になる問題を修正）

### Internal

- config 3層モデルの整理: `PersistedGlobalConfig` → `GlobalConfig` にリネーム、マイグレーション用フォールバック処理を削除、`persisted-global-config.ts` → `config-types.ts` にリネーム
- supervisor ペルソナからインラインの知識・ポリシーをファセットファイルに分離
- team leader の分解品質を改善するナレッジ（`task-decomposition.md`）とインストラクション（`dual-team-leader-implement.md`）を追加
- `~/.takt/config.yaml` テンプレートに不足していた設定項目を追加
- Provider Sandbox & Permission ガイドのドキュメントを拡充

## [0.30.0] - 2026-03-05

### Added

- トレースレポートの自動生成: piece 実行完了時に movement の遷移・フェーズ・ルール評価結果を Markdown レポートとして `.takt/runs/` に自動出力。`logging.trace: true` で全文モード、デフォルトは redacted モード (#467)
- 使用量イベントログ: プロバイダー呼び出しごとのトークン使用量を NDJSON 形式で記録。`logging.usage_events: true` で有効化 (#470)
- タスクリトライ時のピース再利用確認: `takt list` からリトライ・追加指示する際に、前回と同じピースを使うか選び直すかを選択可能に (#468)

### Changed

- BREAKING: `takt switch` コマンドを削除。ピース選択はインタラクティブモード起動時（`takt`）に毎回行う方式に変更 (#465)
- Claude プロバイダーの `allowed_tools` をビルトインピースの YAML 定義からエグゼキューター側に移動し、ピース YAML の簡素化と保守性を向上 (#469)
- 設定構造をリファクタリング: `globalConfig.ts` を `globalConfigCore.ts`・`globalConfigAccessors.ts`・`globalConfigResolvers.ts`・`globalConfigSerializer.ts` に分割。プロジェクトローカル設定（`.takt/config.yaml`）のフォールバック優先度を明確化 (#460)
- observability モジュールを `core/logging/` に再編成: `providerEventLogger` と `usageEventLogger` を統一的なログ基盤として整理 (#466)
- レビュアー全体に `coder-decisions.md` の参照を追加し、コーダーの設計判断を考慮したレビューで誤検知を抑制
- レビュー↔修正ループの収束を支援: レポート履歴の参照、ループモニター、修正方針のガイドラインを整備

### Fixed

- runtime 環境の `XDG_CONFIG_HOME` 上書きで `gh` CLI の認証が失敗する問題を修正。`GH_CONFIG_DIR` を元の設定から保持するよう変更
- `.takt/config.yaml` に `runtime.prepare` を記述するとエラーになる問題を修正（プロジェクトレベルでの runtime 設定を許可） (#464)
- インタラクティブモードで iteration limit 到達時にプロンプトが表示されず、exceeded 状態が保持されない問題を修正
- PR 作成失敗時のタスクステータスを `failed` から `pr_failed` に分離し、実行成功だが PR 作成のみ失敗したケースを区別可能に
- リトライ時にタスクにピース情報が引き継がれるよう修正
- `.gitignore` の `.takt/` ディレクトリ ignore を削除し `.takt/.gitignore` に委譲（プロジェクト設定ファイルの追跡を可能に）
- CI: push トリガーから `takt/**` を削除し二重実行を防止
- `cc-resolve` ワークフローで push 後に CI を自動トリガーするよう修正

### Internal

- deprecated config マイグレーション処理を削除
- プロジェクトローカル設定の優先度に関する統合テストを追加
- テストヘルパーとテストセットアップの改善

## [0.29.0] - 2026-03-04

### Added

- レビュー＋修正ループピース群を追加: `review-fix`（多角レビュー）、`frontend-review-fix`、`backend-review-fix`、`dual-review-fix`、`dual-cqrs-review-fix`、`backend-cqrs-review-fix` および対応するレビュー専用ピース群を追加。コードレビューと自動修正を反復するワークフロー
- `takt-default-review-fix` ピースを追加: TAKT 自己開発向けのレビュー＋修正ループワークフロー
- `quality_gates` のグローバル/プロジェクトレベルオーバーライドをサポート: `~/.takt/config.yaml` および `.takt/config.yaml` の `piece_overrides.quality_gates` でビルトインピースの品質ゲートを上書き可能に (#384)
- タスクの `base_branch` 設定: `takt add` 時に現在のブランチを base_branch として記録し、タスク実行時にそのブランチから分岐するよう設定可能に (#455)
- プロバイダー設定の統一: `.takt/config.yaml` で `provider` ブロックに `type`/`model`/プロバイダー固有オプション（`network_access` 等）をまとめて記述可能に (#457)
- ワーカープール超過時のリキュー: タスク実行がワーカー上限を超えた場合、タスクを自動的に再キューイングするよう対応 (#366)
- `--pr` インタラクティブモードで `create_issue` アクションを除外し、`save_task` 時に PR のブランチ名を `base_branch` として自動設定
- team_leader の `decomposeTask`/`requestMoreParts`/Phase 3 ステータス判定のプロバイダーイベントをロギング: `provider-events.jsonl` に記録されるようになり、デバッグ・分析が可能に

### Fixed

- `export-cc` で `facets/` のサブディレクトリ構造（`personas/`、`policies/` 等）が出力先に再現されなかった問題を修正 (#8dcb23b)
- `cc-resolve` コマンドがコンフリクト解決後にマージコミットを生成するよう修正 (#1b1f758)
- グローバル設定 (`~/.takt/config.yaml`) の `piece` フィールドがピース解決チェーンで無視されるバグを修正 (#458)
- Codex プロバイダーでプロバイダー優先のパーミッションモード解決が機能しない問題と EPERM エラーの E2E テストを追加 (#d2b48fd)
- レビューコメントがない PR で `--pr` を使用した際にエラーになる問題を修正
- `--auto-pr`/`--draft` オプションをパイプラインモード専用に制限（インタラクティブモードでの誤用を防止）
- team_leader のストリーミングでバウンダリの先行フラッシュによる断片化を修正 (#769bd87, #bddb66f)
- team_leader のエラーメッセージが空文字列になるバグを修正 (#52968ac)
- `decomposeTask`/`requestMoreParts` の `maxTurns` を 2 から 4 に増加（複雑なタスク分解でタイムアウトしていた問題を緩和）
- Copilot プロバイダーのクライアント実装のバグを修正 (#434)

### Internal

- E2E プロバイダー別テストをコンフィグレベル（`vitest.config.e2e.provider.ts`）で振り分けるよう変更。テストファイル内の `skip` ロジックを廃止し、JSON レポート出力を追加
- 共有ノーマライザを `configNormalizers.ts` に抽出してプロバイダー設定解析を整理
- `agent-usecases`/`schema-loader` を移動し `pieceExecution` の責務を分割
- `check:release` で全プロバイダー（claude/codex/opencode）の E2E を実行するよう変更
- CI: PR と push の重複実行を concurrency グループで抑制
- CI: feature ブランチへの push と手動実行に対応

## [0.28.1] - 2026-03-02

### Changed

- BREAKING: `expert` / `expert-mini` / `expert-cqrs` / `expert-cqrs-mini` ピースを `dual` / `dual-mini` / `dual-cqrs` / `dual-cqrs-mini` にリネーム。カスタマイズしている場合はピース名の更新が必要
- `default-mini` / `default-test-first-mini` ピースを `default` に統合。`default` ピースが「テスト優先モード」を内包するよう拡張
- `coding-pitfalls` ナレッジの主要項目を `coding` ポリシーに移動し、ポリシーとして実際に適用されるよう強化
- `implement` / `plan` インストラクションにセルフチェック・コーダー指針を追加

### Removed

- `passthrough` ピースを削除
- `structural-reform` ピースを削除

### Internal

- `expert-supervisor` ペルソナを `dual-supervisor` にリネーム
- ビルトインカタログに不足していた `terraform`、`takt-default` 系、`deep-research` を追加
- カテゴリ設定に `deep-research` を追加
- 全ドキュメントに `copilot` プロバイダーの説明を追加し、Claude Code 寄りの記述をプロバイダー中立に修正

## [0.28.0] - 2026-03-02

### Added

- GitHub Copilot CLI プロバイダーを追加: `copilot` プロバイダーとして GitHub Copilot CLI を利用可能に。セッション継続、パーミッション制御（readonly/edit/full）に対応。`copilotCliPath` / `TAKT_COPILOT_CLI_PATH` で CLI パスを指定、`copilotGithubToken` / `TAKT_COPILOT_GITHUB_TOKEN` で認証トークンを設定 (#425)
- `--pr` オプションを追加: PR のレビューコメントを取得してタスクとして実行。パイプラインモードとインタラクティブモードの両方で利用可能 (#421)
- `takt add --pr N` で PR のレビューコメントをタスクとして追加可能に。PR のブランチ名で worktree を自動作成し、レビュー指摘の修正タスクとしてキューイング (#426)
- `takt list` に「Pull from remote」アクションを追加: リモートの変更を worktree に取り込み、再プッシュ可能に (#395)
- プロジェクト単位の CLI パス設定: `.takt/config.yaml` で `claudeCliPath` / `cursorCliPath` / `codexCliPath` / `copilotCliPath` をプロジェクトごとに設定可能に (#413)
- インタラクティブモードのスラッシュコマンドを行末でも認識可能に（例: `タスクの内容 /go`）(#406)
- takt-default / takt-default-team-leader ビルトインピースを追加（TAKT 自己開発用のワークフロー定義）
- TAKT ナレッジファセット（`takt.md`）を追加: TAKT のアーキテクチャとコード規約を体系化
- ai-antipattern ポリシーに冗長な条件分岐パターン検出を追加: 同一関数を if/else で呼び分けるコードを検出し、三項演算子やスプレッド構文での統一を促す

### Fixed

- 不正な `tasks.yaml` を検出した場合、ファイルを削除せず保持してエラーメッセージで停止するよう修正 (#418)
- shallow clone リポジトリで worktree 作成が失敗する問題を修正: `--reference` 付きクローンが失敗した場合に通常クローンへフォールバック (#376, #409)
- グローバル/プロジェクト設定の `model` がモデルログに反映されない不具合を修正 (#417)
- fork PR レビュー時に `GH_REPO` を設定して正しいリポジトリの issue を参照するよう修正
- takt-review ワークフローの PR コメント投稿ステップにも `GH_REPO` を設定

### Internal

- `resolveConfigValue` の不要な `defaultValue` 引数を削除し、設定解決ロジックを簡素化 (#391)
- PRコメント `/resolve` でコンフリクト解決・レビュー指摘修正を行う GitHub Actions ワークフロー（cc-resolve）を追加
- takt-review ワークフローを `pull_request_target` に変更し、fork PR でもシークレットを利用可能に
- CI に `ready_for_review` / `reopened` トリガーを追加
- CONTRIBUTING にレビューモードの例を追加、日本語版（`CONTRIBUTING.ja.md`）を追加

## [0.28.0-alpha.1] - 2026-02-28

### Added

- GitHub Copilot CLI プロバイダーを追加: `copilot` プロバイダーとして GitHub Copilot CLI を利用可能に。セッション継続、パーミッション制御（readonly/edit/full）に対応。`copilotCliPath` / `TAKT_COPILOT_CLI_PATH` で CLI パスを指定、`copilotGithubToken` / `TAKT_COPILOT_GITHUB_TOKEN` で認証トークンを設定 (#425)
- `--pr` オプションを追加: PR のレビューコメントを取得してタスクとして実行。パイプラインモードとインタラクティブモードの両方で利用可能 (#421)
- `takt add --pr N` で PR のレビューコメントをタスクとして追加可能に。PR のブランチ名で worktree を自動作成し、レビュー指摘の修正タスクとしてキューイング (#426)
- `takt list` に「Pull from remote」アクションを追加: リモートの変更を worktree に取り込み、再プッシュ可能に (#395)
- プロジェクト単位の CLI パス設定: `.takt/config.yaml` で `claudeCliPath` / `cursorCliPath` / `codexCliPath` / `copilotCliPath` をプロジェクトごとに設定可能に (#413)
- インタラクティブモードのスラッシュコマンドを行末でも認識可能に（例: `タスクの内容 /go`）(#406)
- takt-default / takt-default-team-leader ビルトインピースを追加（TAKT 自己開発用のワークフロー定義）
- TAKT ナレッジファセット（`takt.md`）を追加: TAKT のアーキテクチャとコード規約を体系化
- ai-antipattern ポリシーに冗長な条件分岐パターン検出を追加: 同一関数を if/else で呼び分けるコードを検出し、三項演算子やスプレッド構文での統一を促す

### Fixed

- 不正な `tasks.yaml` を検出した場合、ファイルを削除せず保持してエラーメッセージで停止するよう修正 (#418)
- shallow clone リポジトリで worktree 作成が失敗する問題を修正: `--reference` 付きクローンが失敗した場合に通常クローンへフォールバック (#376, #409)
- グローバル/プロジェクト設定の `model` がモデルログに反映されない不具合を修正 (#417)
- fork PR レビュー時に `GH_REPO` を設定して正しいリポジトリの issue を参照するよう修正
- takt-review ワークフローの PR コメント投稿ステップにも `GH_REPO` を設定

### Internal

- `resolveConfigValue` の不要な `defaultValue` 引数を削除し、設定解決ロジックを簡素化 (#391)
- PRコメント `/resolve` でコンフリクト解決・レビュー指摘修正を行う GitHub Actions ワークフロー（cc-resolve）を追加
- takt-review ワークフローを `pull_request_target` に変更し、fork PR でもシークレットを利用可能に
- CI に `ready_for_review` / `reopened` トリガーを追加
- CONTRIBUTING にレビューモードの例を追加、日本語版（`CONTRIBUTING.ja.md`）を追加

## [0.27.0] - 2026-02-28

### Added

- Cursor Agent CLI プロバイダーを追加: `cursor-agent` CLI を介して Cursor を AI プロバイダーとして利用可能に。API キー（`TAKT_CURSOR_API_KEY` / `cursor_api_key`）または `cursor-agent login` セッションで認証、JSON 出力解析、セッション継続（`--resume`）、モデル指定（`--model`）、パーミッション制御（`full` → `--force`）に対応 (#403)
- Cursor プロバイダーの E2E テスト設定を追加（`vitest.config.e2e.cursor.ts`、`npm run test:e2e:cursor`）

### Fixed

- Phase 1 が error または blocked を返した場合に Phase 2（レポート出力）をスキップするよう修正。Phase 1 失敗時に不要なレポート生成が実行される問題を解消
- Codex 互換性のため、runtime prepare で Gradle デーモンを無効化するよう修正

### Internal

- エージェント/カスタムペルソナのドキュメントを整合

## [0.26.0] - 2026-02-27

### Added

- TeamLeader に refill threshold と動的パート追加を導入: 実行中のパートが `refill_threshold` 以下になると、リーダーが完了済みパートの結果を評価して追加パートを動的に生成。`max_parts` は同時並行数、`refill_threshold` で追加計画のタイミングを制御（最大合計 20 パートまで）
- deep-research ピースの dig ムーブメントに `team_leader` 設定を追加し、リサーチの並列実行が可能に
- TeamLeader が Phase 2（レポート出力）/ Phase 3（ステータス判定）を通常ムーブメントと同様にサポート（`applyPostExecutionPhases` の共通化）
- ParallelLogger が動的なサブムーブメント追加に対応（`addSubMovement`）し、TeamLeader の動的パート追加時にもストリーミング出力を表示
- `LineTimeSliceBuffer` を導入し、並列ストリーミング出力のバッファリングを時間スライスベースで最適化
- プロジェクト設定（`.takt/config.yaml`）で `model` 指定をサポート

### Changed

- BREAKING: カスタムエージェント定義（`~/.takt/personas/*.md`）の `provider` / `model` を解釈しない方針とし、エージェントのプロバイダー・モデルはピース側の解決ロジック（CLI → persona_providers → ステップ → ローカル → グローバル）に統一 (#390)
- エージェントの provider/model 解決ロジックを `resolveAgentProviderModel` に一元化し、ムーブメント解決と同じ優先順位チェーンを使用するよう変更 (#386)
- `movement:start` イベントが `providerInfo` を含むよう変更し、表示側でのプロバイダー再解決を不要に (#390)
- `takt list` の「Sync with root」を「Merge from root」にリネーム (#394)
- インタラクティブモードの要約 AI がセッション非継承で実行されるよう修正し、会話コンテキストの汚染を防止 (#368)
- interactive policy のガイドラインを改善: ユーザーが「自分で調べて」と指示した場合と、ピースへの指示作成を区別するルールを明確化

### Fixed

- default / default-test-first-mini ピースの `write_tests` ムーブメントで、テスト対象が未実装の場合にスキップして implement へ進むルールを追加（従来は ABORT になっていた）(#396)
- `takt add` の GitHub Issue タイトル抽出を改善: Markdown 見出し（h1-h3）を優先的にタイトルとして使用するよう変更（従来は先頭行がそのまま使われていた）(#368)
- quiet モードの要約 AI がセッションを引き継がない問題を修正 (#368)
- `repertoire add` の `gh api` 呼び出しにバッファサイズ上限（100MB）を設定し、大きなリポジトリでのバッファオーバーフローを防止
- E2E テストで `gh` ユーザー検索が無効な場合にローカルリポジトリへフォールバックするよう修正

### Internal

- TeamLeaderRunner をリファクタリング: 実行ロジック（`team-leader-execution.ts`）、集約（`team-leader-aggregation.ts`）、共通ユーティリティ（`team-leader-common.ts`）、ストリーミング（`team-leader-streaming.ts`）に分離
- `more-parts.json` スキーマと `loadMorePartsSchema` ローダーを追加
- AGENTS.md を更新（プロジェクト構成とガイドラインの改訂）
- テスト拡充: provider/model 解決マトリクス、TeamLeader refill threshold / worker pool / aggregation / execution、OptionsBuilder、stream-buffer、conversationLoop resume、quietMode session、createIssueFromTask、schema-loader

## [0.25.0] - 2026-02-26

### Added

- Terraform/AWS ピース: IaC 開発用の完全なピースとファセット一式を追加。plan → implement → 並列3レビュー（architect/QA/security）→ supervise → complete の15ムーブメント構成（EN/JA）
- GitProvider 抽象化: Git/GitHub 操作を `GitProvider` インターフェースに統一し、将来の複数 Git プロバイダー対応の基盤を構築 (#375)
- プロジェクト設定で submodule の自動取得をサポート: `submodules: all` または `submodules: [path1, path2]` で指定可能に (#387)
- `takt add` で GitHub Issue 作成時にラベルをインタラクティブに選択可能に (#377, #111)
- deep-research ピースにデータ保存・レポート出力機能を追加（dig/analyze ムーブメントに Write・Bash ツール許可、supervise に research-report 出力契約）
- GitHub Discussions・Discord・X への一斉アナウンス GitHub Actions ワークフローを追加

### Changed

- default ピースをテスト先行開発構成に変更: plan の後に `write_tests` ムーブメントを追加し、テストを先に書いてから実装する流れに。並列レビューに testing-review を追加（3→4 レビュアー）。レポートファイル名をセマンティック命名に統一（`00-plan.md` → `plan.md` 等）
- sync with root をピースエンジン経由からプロバイダー抽象化を利用した単発エージェント呼び出しに簡素化。コンフリクト解決プロンプトをテンプレートファイル化（EN/JA 分離）

### Fixed

- lineEditor でサロゲートペア（絵文字等）のカーソル位置がずれる問題を修正。Ctrl+J による改行挿入を追加
- `--task` オプションでの直接実行時に tasks.yaml へ不要な記録がされる問題を修正
- `--task` でワークツリー作成時は tasks.yaml に記録するよう修正（`takt list` でのブランチ管理に必要）
- プロバイダー解決: 暗黙の `claude` フォールバックを廃止し、プロバイダーを解決できない場合は Fail Fast で終了するよう修正 (#386)
- プロバイダー解決: 表示用と実行用の provider/model 解決を `movement:start` イベントの providerInfo に一元化し、表示されるプロバイダーと実行プロバイダーの一致を構造的に保証 (#390)
- E2E テスト config-priority の不安定性を修正 (#388)

### Internal

- GitProvider 抽象化に伴うテスト追加（github-provider, taskGit）と既存テストのインポート更新
- CLAUDE.md 更新

## [0.24.0] - 2026-02-24

### Added

- AskUserQuestion 対応: AI エージェントが実行中に対話的にユーザーへ質問可能に。単一選択・複数選択・自由入力の TTY UI を提供。ピース実行中は自動的に拒否しエージェントの自律性を維持 (#161, #369)
- `review` ビルトインピースを3モード自動判定に拡張: PR 番号・ブランチ名・フリーテキストから自動でレビューモード（PR/ブランチ/作業中差分）を判定し、5並列レビュー（arch/security/qa/testing/requirements）を実行
- `testing-reviewer` と `requirements-reviewer` ビルトインペルソナを追加（専門レビュー観点）
- `testing` ポリシー: インテグレーションテスト必要条件を追加（3+モジュールのデータフロー、ワークフローへの状態マージ、コールチェーンを通じたオプション伝搬）
- `gather-review` インストラクションと `review-gather` 出力契約を追加（review ピースの gather ムーブメント用）
- `requirements-review` インストラクションと出力契約を追加（要件レビュー用）
- `testing-review` 出力契約を追加（テストレビュー用）
- SDK オプションに `settingSources: ['project']` を追加: CLAUDE.md の読み込みを Claude SDK に委譲し、プロジェクトレベル設定を適切に解決

### Changed

- **BREAKING:** `review-only` ピースを `review` にリネームし、`review-fix-minimal` ピースを削除。これらのピース名を参照している場合は `review` に更新が必要
- `write-tests-first` インストラクションに具体的なインテグレーションテスト判断基準を追加（「適宜 E2E テストを作成」から置き換え）

### Fixed

- planner ペルソナ: バグ修正の波及確認ルール（関連ファイルで同一パターンを grep）と、確認事項の判断保留禁止を追加

### Internal

- ドキュメント整備: 音楽メタファーの由来説明追加、カタログ漏れ・リンク切れ・孤立ドキュメント・イベント名・API Key 参照・eject 説明を修正、YAML 例から不要な personas セクションマップを削除、レガシー用語をコードベースの実態に合わせて修正
- 新規テストスイート: `StreamDisplay`、`ask-user-question-handler`、`pieceExecution-ask-user-question`、`review-piece`、`opencode-client-cleanup`
- レガシー `review-only-piece` テストと session モジュールの `loadProjectContext` を削除（CLAUDE.md 読み込みは SDK に委譲）

## [0.23.0] - 2026-02-23

### Added

- `default-test-first-mini` ビルトインピースを追加（テストファースト開発ワークフロー）
- `auto_fetch` グローバル設定: クローン作成前にリモートを fetch してクローンを最新に保つオプション（`default: false`）
- `base_branch` 設定（グローバル/プロジェクト）: クローン作成のベースブランチを指定（デフォルトはリモートのデフォルトブランチ）
- `model` プロジェクト設定: プロジェクトレベルでモデルを上書き（`.takt/config.yaml`）
- `concurrency` プロジェクト設定: プロジェクトごとに `takt run` の並列タスク数を設定
- パイプラインモードで `--create-worktree` をサポート（worktree ベースの実行）
- `skipTaskList` オプション: 対話モードの「実行する」アクションで `tasks.yaml` への追加をスキップ
- `takt list` でタスク名の横に GitHub Issue 番号を表示
- 失敗タスクのリトライ時、ピース選択の前に前回使用したピースの再利用を提案
- パイプラインモードの Slack 通知: タスク詳細、実行時間、ブランチ、PR URL を含むサマリを送信
- CI ワークフロー: PR に対して lint、test、e2e:mock チェックを自動実行 (#364)

### Changed

- Provider/Model 解決を `resolveProviderModelCandidates()` に一元化。`AgentRunner` と `resolveMovementProviderModel` で同じ解決関数を使用
- パイプライン実行を薄いオーケストレーター (`execute.ts`) + ステップ実装 (`steps.ts`) にリファクタリング
- クローンディレクトリのデフォルト名を `takt-worktree`（単数）から `takt-worktrees`（複数）に変更（レガシーディレクトリの自動マイグレーション付き）
- PR タイトルに Issue 番号プレフィックスを追加（例: `[#6] Fix the bug`）
- タスクステータスに PR 作成の失敗を反映するよう改善。以前はピース実行の成功のみを記録していた
- `auto-tag.yml` がマージコミットではなく PR head SHA にタグを付与（ホットフィックスの正しいコード publish のため）
- セッションリーダーが `sessions-index.json` が欠損・不正な場合に JSONL ファイルスキャンにフォールバック
- `ProjectLocalConfig` 型をキャメルケースに正規化（`auto_pr`→`autoPr`、`draft_pr`→`draftPr`）。YAML のスネークケースは維持
- `getLocalLayerValue` を switch-case から動的プロパティルックアップに簡素化

### Fixed

- `repertoire add` のパイプ stdin: readline がバッファ済み行を破棄するため複数の `confirm()` 呼び出しが失敗する問題を修正 (#334)
- `AgentRunner` での movement provider 上書き優先順位: step provider がグローバル設定に誤って上書きされていた問題を修正
- プロジェクトの `model` 設定が無視されていた問題を修正。`getLocalLayerValue` に `model` ケースが欠けていた
- PR 作成失敗がタスク失敗として適切に伝搬されるよう修正（エラーメッセージ付き）(#345)
- Claude セッション resume 候補が `sessions-index.json` 利用不可時に JSONL ファイルスキャンにフォールバック

### Internal

- CI: PR チェック用に lint、test、e2e:mock を追加（`ci.yml`）
- repertoire の e2e テストカバレッジを拡充 (#364)
- 新規テストスイート: clone、config、postExecution、session-reader、selectAndExecute-skipTaskList、taskStatusLabel、pipelineExecution
- リファクタリング: プロジェクト設定のケース正規化 (#358)、クローンマネージャー (#359)、パイプラインステップ抽出、confirm パイプリーダーシングルトン、provider 解決 (#362)

## [0.22.0] - 2026-02-22

### Added

- **Repertoire パッケージシステム** (`takt repertoire add/remove/list`): GitHub から外部 TAKT パッケージをインポート・管理できる。`takt repertoire add github:{owner}/{repo}@{ref}` でパッケージを `~/.takt/repertoire/` にダウンロード。アトミックなインストール、バージョン互換チェック、ロックファイル生成、確認前のパッケージ内容サマリ表示に対応
- **@scope 参照**: piece YAML のファセット参照で `@{owner}/{repo}/{facet-name}` 構文をサポート。インストール済み repertoire パッケージのファセットを直接参照可能（例: `persona: @nrslib/takt-fullstack/expert-coder`）
- **4層ファセット解決**: 3層（project → user → builtin）から4層（package-local → project → user → builtin）に拡張。repertoire パッケージのピースは自パッケージ内のファセットを最優先で解決
- **ピース選択に repertoire カテゴリ追加**: インストール済みの repertoire パッケージがピース選択 UI の「repertoire」カテゴリにサブカテゴリとして自動表示
- **implement/fix インストラクションにビルドゲート追加**: `implement` と `fix` のビルトインインストラクションでテスト実行前にビルド（型チェック）の実行を必須化
- **Repertoire パッケージドキュメント追加**: repertoire パッケージシステムの包括的なドキュメントを追加（[en](./repertoire.md), [ja](./repertoire.ja.md)）

### Changed

- **BREAKING: ファセットディレクトリ構造の変更**: 全レイヤーでファセットディレクトリが `facets/` サブディレクトリ配下に移動。移動先は `builtins/{lang}/{facetType}/` → `builtins/{lang}/facets/{facetType}/`、`~/.takt/{facetType}/` → `~/.takt/facets/{facetType}/`、`.takt/{facetType}/` → `.takt/facets/{facetType}/`。カスタムファセットファイルを新しい `facets/` サブディレクトリに移動してください
- 契約文字列のハードコード散在防止ルールをコーディングポリシーとアーキテクチャレビューインストラクションに追加

### Fixed

- オーバーライドピースの検証が repertoire スコープを含むリゾルバー経由で実行されるよう修正
- `takt export-cc` が新しい `builtins/{lang}/facets/` ディレクトリ構造からファセットを読み込むよう修正
- `confirm()` プロンプトがパイプ経由の stdin に対応（例: `echo "y" | takt repertoire add ...`）
- イテレーション入力待ち中の `poll_tick` デバッグログ連続出力を抑制
- ピースリゾルバーの `stat()` 呼び出しでアクセス不能エントリ時にクラッシュせずエラーハンドリング

### Internal

- Repertoire テストスイート: atomic-update, repertoire-paths, file-filter, github-ref-resolver, github-spec, list, lock-file, pack-summary, package-facet-resolution, remove-reference-check, remove, takt-repertoire-config, tar-parser, takt-repertoire-schema
- `src/faceted-prompting/scope.ts` を追加（@scope 参照のパース・バリデーション・解決）
- faceted-prompting モジュールの scope-ref テストを追加
- `inputWait.ts` を追加（ワーカープールのログノイズ抑制のための入力待ち状態共有）
- piece-selection-branches および repertoire の e2e テストを追加

## [0.21.0] - 2026-02-20

### Added

- **Slack タスク通知の拡張**: Slack Webhook 通知にリッチなタスクコンテキストとフォーマットを追加 (#316)
- **`takt list --delete-all` オプション**: タスクリストから全タスクを一括削除 (#322)
- **`--draft-pr` オプション**: `--draft-pr` フラグでドラフト PR を作成可能に (#323)
- **`--sync-with-root` オプション**: ワークツリーブランチをルートリポジトリの変更と同期 (#325)
- **ペルソナプロバイダーごとのモデル指定**: persona-provider レベルでモデルオーバーライドを指定可能に (#324)
- **Analytics のプロジェクト設定・環境変数オーバーライド対応**: Analytics 設定をプロジェクトごとに設定し、環境変数で上書き可能に
- **CI 依存パッケージヘルスチェック**: 依存パッケージの破損を検知する定期 CI チェックを追加

### Changed

- **設定システムの刷新**: `loadConfig()` による一括マージを廃止し、`resolveConfigValue()` によるキー単位の解決に移行。global < piece < project < env の優先順位で、設定元の追跡と `OptionsBuilder` のマージ方向を制御 (#324)

### Fixed

- **retry コマンドの有効範囲と案内文を修正**: 正しい範囲と案内テキストを表示するよう修正
- **retry タスクの `completed_at` クリア漏れ**: `startReExecution` で失敗タスクを running に戻す際、`completed_at` を null にリセットするよう修正（Zod バリデーションエラーを防止）
- **OpenCode の2ターン目ハング修正**: `streamAbortController.signal` をサーバー起動から除外し、`sessionId` の引き継ぎを復元することで複数ターンの会話継続を実現
- **ローマ字変換のスタックオーバーフロー防止**: 長いタスク名でのローマ字変換時にスタックオーバーフローが発生する問題を修正

## [0.20.1] - 2026-02-20

### Fixed

- `@opencode-ai/sdk` を `<1.2.7` に固定。v1.2.7 以降のビルド成果物で v2 exports に不具合があり、`npm install -g takt` 時に `Cannot find module` エラーが発生する問題を修正 (#329)

## [0.20.0] - 2026-02-19

### Added

- **Faceted Prompting モジュール** (`src/faceted-prompting/`): ファセット合成・解決・テンプレートレンダリング・トランケーションの独立したライブラリ。TAKT 内部には依存しない。ファセットの保存先を差し替えるための `DataEngine` インターフェースと `FileDataEngine`、`CompositeDataEngine` 実装を含む
- **Analytics モジュール** (`src/features/analytics/`): ローカル専用のレビュー品質メトリクス収集。イベント型（レビュー指摘、修正アクション、ムーブメント結果）、日付ローテーション付き JSONL ライター、レポートパーサー、メトリクス計算を含む
- **`takt metrics review` コマンド**: レビュー品質メトリクスを表示（再報告カウント、ラウンドトリップ率、解決イテレーション数、ルール別 REJECT カウント、反論解決率）。`--since` で時間枠を設定可能
- **`takt purge` コマンド**: 古いアナリティクスイベントファイルを削除。`--retention-days` で保持期間を設定可能
- **`takt reset config` コマンド**: グローバル設定をビルトインテンプレートにリセット（既存設定の自動バックアップ付き）
- **PR 重複防止**: 現在のブランチに既に PR が存在する場合、新規作成ではなく既存 PR へのプッシュとコメント追加で対応 (#304)
- リトライ時のムーブメント選択で失敗箇所にカーソルを初期配置
- run-recovery と config-priority シナリオの E2E テストを追加

### Changed

- **README を大幅改訂**: 約950行から約270行に短縮。詳細情報を専用ドキュメント（`docs/configuration.md`、`docs/cli-reference.md`、`docs/task-management.md`、`docs/ci-cd.md`、`docs/builtin-catalog.md`）に分離し、日本語版も作成。プロダクトコンセプトを4軸（すぐ始められる、実用的、再現可能、マルチエージェント）で再定義
- **設定システムのリファクタリング**: 設定解決を `resolveConfigValue()` と `loadConfig()` に統一し、コードベース全体に散在していた設定アクセスパターンを解消
- **`takt config` コマンド削除**: デフォルトへのリセットを行う `takt reset config` に置き換え
- ビルトイン設定テンプレートのコメントと構造を刷新
- `@anthropic-ai/claude-agent-sdk` を v0.2.47 に更新
- タスク再指示のインストラクトモードプロンプトを改善

### Fixed

- ビルトインピースのファイル参照が相対パスではなく絶対パスを使用していた問題を修正 (#304)
- 複数ファイルにまたがる未使用 import・変数を削除

### Internal

- `loadConfig`、`resolveConfigValue`、ピース設定解決、設定優先順位パスの統一
- config-priority と run-recovery シナリオの E2E テストを追加
- PR 作成フローテスト用の `postExecution.test.ts` を追加
- 未使用 import・変数のクリーンアップ

## [0.19.0] - 2026-02-18

### Added

- 失敗タスク専用のリトライモードを追加。失敗コンテキスト（エラー詳細、失敗ムーブメント、最終メッセージ）、実行セッションデータ、ピース構成をシステムプロンプトに含める対話ループ
- 完了/失敗タスクの再指示用に専用 instruct システムプロンプトを追加。タスク名・内容・ブランチ変更・リトライノートを、この専用プロンプトに直接含める
- `takt list` からの直接再実行に対応。"execute" アクションで既存ワークツリー内で即座にタスクを実行でき、pending への再キューも引き続き使える
- `startReExecution` によるアトミックなタスクステータス遷移。completed/failed から直接 running に遷移し、requeue → claim のレースコンディションを回避
- タスク実行時にワークツリーを再利用。既存のクローンディレクトリがディスク上に残っていれば、ブランチ名生成やクローン作成をスキップしてそのまま再利用
- 対話モードおよびサマリーシステムプロンプトにタスク履歴を追加。completed/failed/interrupted タスクのサマリーをコンテキストとして提供
- 対話モードおよび instruct システムプロンプトに前回実行の参照機能を追加。ログとレポートを参照可能に
- `findRunForTask` / `getRunPaths` ヘルパーを追加。タスク内容に基づいて実行セッションを自動検索
- `isStaleRunningTask` プロセスヘルパーを TaskLifecycleService から抽出し再利用可能に

### Changed

- interactive モジュール分割: `interactive.ts` を `interactive-summary.ts`、`runSelector.ts`、`runSessionReader.ts`、`selectorUtils.ts` にリファクタリング
- `requeueTask` が汎用の `allowedStatuses` パラメータを受け取るように変更（`failed` のみだった制約を解除）
- `takt list` の instruct/retry アクションがプロジェクトルートではなくワークツリーパスを使用して対話と実行データの参照を行うように変更
- `save_task` アクションはタスクを再キュー（後で実行用に保存）、`execute` アクションは即座に実行

### Internal

- `DebugConfig` をモデル・スキーマ・グローバル設定から削除し、verbose モードのみに簡素化
- stdin シミュレーションテストヘルパー（`stdinSimulator.ts`）を追加し、E2E 対話ループテストを実現
- リトライモード、対話ルーティング、実行セッション注入の包括的な E2E テストを追加
- `check:release` npm スクリプトを追加（リリース前検証用）

## [0.18.2] - 2026-02-18

### Added

- グローバル設定に `codex_cli_path` オプションと `TAKT_CODEX_CLI_PATH` 環境変数を追加。Codex SDK が使用する CLI バイナリのパスを上書き可能に (#292)
  - 厳密なバリデーション付き: 絶対パス、ファイル存在確認、実行権限、制御文字の禁止
  - 優先順位: `TAKT_CODEX_CLI_PATH` 環境変数 > config.yaml の `codex_cli_path` > SDK 同梱バイナリ

## [0.18.1] - 2026-02-18

### Added

- セキュリティナレッジにマルチテナントデータ分離セクションと認可・リゾルバー整合性のコード例を追加
- コーディングポリシーに「プロジェクトスクリプト優先」ルールを追加。npm スクリプトがあるのにツールを直接呼び出すケース（例: `npx vitest`）を検出

## [0.18.0] - 2026-02-17

### Added

- `deep-research` ピースを追加。計画→深掘り→分析→統括の4ステップで、複数の観点からリサーチするワークフロー
- プロジェクトレベルの `.takt/` ファセット（pieces, personas, policies, knowledge, instructions, output-contracts）をバージョン管理可能に (#286)
- リサーチ系ファセットを新規追加（research ポリシー、ナレッジ、比較分析ナレッジ、専用ペルソナ・インストラクション）

### Changed

- `research` ピースをリファクタリング。ペルソナに埋め込まれていたルール・知識をポリシー・ナレッジ・インストラクションに分離し、ファセット設計に準拠
- 既存ピース（expert, expert-cqrs, backend, backend-cqrs, frontend）に knowledge/policy 参照を追加

### Fixed

- `.takt/.gitignore` テンプレート（dotgitignore）のパスが `.takt/` プレフィックス付きで記述されていたため、ファセットディレクトリが追跡されないバグを修正

### Internal

- ナレッジファセットのスタイルガイド（KNOWLEDGE_STYLE_GUIDE.md）を作成
- dotgitignore パターンの回帰テストを追加

## [0.17.3] - 2026-02-16

### Added

- ビルトインの AI アンチパターンポリシーとフロントエンドナレッジに API クライアント生成の一貫性ルールを追加。生成ツール（Orval 等）があるプロジェクトに、手書きのクライアントが混在しているケースを検出

### Fixed

- タスクストアのロック解放時に EPERM クラッシュが発生する問題を修正。ファイルベースロックからインメモリガードに置き換え

### Internal

- e2e テストの vitest 設定を共通化し、forceExit オプション追加でゾンビワーカーを防止

## [0.17.2] - 2026-02-15

### Added

- `expert-mini`、`expert-cqrs-mini` ピースを追加。Expert ピースの軽量版として、plan → implement → 並列レビュー（AI アンチパターン＋スーパーバイザー）→ 修正のワークフローを提供
- ピースカテゴリの「⚡ Mini」「🔧 エキスパート」に新ピースを追加

### Fixed

- パーミッションモードを解決できないときにエラーをスローしていた問題を修正。`readonly` にフォールバックするよう変更

## [0.17.1] - 2026-02-15

### Changed

- `.takt/.gitignore` テンプレートをホワイトリスト方式に変更。デフォルトで全ファイルを無視し、`config.yaml` のみを追跡対象に。新しいファイルが追加されても ignore 漏れが発生しない

## [0.17.0] - 2026-02-15

### Added

- **mini ピースシリーズ**: `default-mini`、`frontend-mini`、`backend-mini`、`backend-cqrs-mini` を追加。`coding`/`minimal` の後継として、並列レビュー（AI アンチパターン＋スーパーバイザー）付きの軽量開発ピースを提供
- ピースカテゴリに「⚡ Mini」カテゴリを追加
- `supervisor-validation` 出力契約を追加。要件充足チェックテーブル（Requirements Fulfillment Check）で要件ごとにコード上の根拠を提示する形式
- `getJudgmentReportFiles()`: `use_judge` フラグにより Phase 3 ステータス判定の対象レポートをフィルタリング可能に
- Output contract に finding_id トラッキングを追加（new/persists/resolved セクションによる指摘の追跡）

### Changed

- **BREAKING: `coding` ピースと `minimal` ピースを削除**。mini ピースシリーズに置き換え。`coding` → `default-mini`、`minimal` → `default-mini` への移行を推奨
- **BREAKING: Output contract を item 形式に統一**。`use_judge`（boolean）と `format`（string）フィールドを必須化し、`OutputContractLabelPath`（label:path 形式）を廃止
- ランタイム環境ディレクトリを `.runtime` から `.takt/.runtime` に移動
- スーパーバイザーの要件充足検証を強化: 要件を個別に抽出し、コード（file:line）に対して1件ずつ検証する方式に変更。「おおむね完了」は APPROVE の根拠にならない

### Fixed

- クローン/worktree ディレクトリの削除にリトライ機構を追加（`maxRetries: 3`, `retryDelay: 200`）。ファイルロックによる一時的な削除失敗を軽減

### Internal

- `review-summary` 出力契約を削除（`supervisor-validation` に統合）
- 全ビルトインピース、e2e フィクスチャ、テストを output contract の新形式に更新

## [0.16.0] - 2026-02-15

### Added

- **プロバイダー別パーミッションプロファイル（`provider_profiles`）**: グローバル設定（`~/.takt/config.yaml`）およびプロジェクト設定（`.takt/config.yaml`）で、プロバイダーごとのデフォルトパーミッションモードとムーブメント単位のオーバーライドを定義可能に。5段階の優先順位で解決する（project override → global override → project default → global default → `required_permission_mode` 下限補正）

### Changed

- **BREAKING: `permission_mode` → `required_permission_mode`**: ムーブメントの `permission_mode` フィールドを `required_permission_mode` にリネーム。下限（フロア）として機能し、実際のパーミッションモードは `provider_profiles` で解決される設計に変更。旧 `permission_mode` は `z.never()` で拒否されるため後方互換性なし
- ビルトイン `config.yaml` テンプレートを全面リライト: コメント整理、`provider_profiles` の説明と使用例を追加、OpenCode 関連設定の追加

### Internal

- プロバイダープロファイル関連のテスト追加（global-provider-profiles, project-provider-profiles, permission-profile-resolution, options-builder）
- 並行実行テストに不足していた `loadProjectConfig` モックを追加

## [0.15.0] - 2026-02-15

### Added

- **ランタイム環境プリセット**: `piece_config.runtime.prepare` およびグローバル設定の `runtime.prepare` で、ピース実行前に環境準備スクリプトを自動実行可能に。ビルトインプリセット（`gradle`, `node`）で依存解決・キャッシュ設定を `.runtime/` ディレクトリに隔離
- **ループモニターの judge インストラクション**: `loop_monitors` の judge 設定で `instruction_template` フィールドをサポート。ループ判定の指示をインストラクションファセットとして外部化し、ビルトインピース（expert, expert-cqrs）に適用

### Internal

- ランタイム環境関連のテスト追加（runtime-environment, globalConfig-defaults, models, provider-options-piece-parser）
- provider e2e テスト追加（runtime-config-provider）

## [0.14.0] - 2026-02-14

### Added

- **`takt list` インストラクトモード (#267)**: 既存ブランチに追加指示を出せるインストラクトモードを追加。会話ループで要件を詳しくしてからピースを実行可能に
- **`takt list` 完了タスクアクション (#271)**: 完了タスクに対する diff 表示・ブランチ操作（マージ、削除）を追加
- **Claude サンドボックス設定**: `provider_options.claude.sandbox` でサンドボックスの除外コマンド（`excluded_commands`）やサンドボックス無効化（`allow_unsandboxed_commands`）を設定可能に
- **`provider_options` のグローバル/プロジェクト設定**: `provider_options` を `~/.takt/config.yaml`（グローバル）および `.takt/config.yaml`（プロジェクト）で設定可能に。ピースレベルの設定に対して、優先順位が最も低いフォールバックとして機能

### Changed

- **provider/model の解決ロジックを AgentRunner に集約**: provider 解決でプロジェクト設定をカスタムエージェント設定より優先するよう修正。ステップレベルの `stepModel` / `stepProvider` による上書きを追加
- **ポストエクスキューションの共通化**: インタラクティブモードとインストラクトモードで post-execution フロー（auto-commit, push, PR 作成）を `postExecution.ts` に共通化
- **スコープ縮小防止策をインストラクションに追加**: plan, ai-review, supervise のインストラクションに要件の漏れを検出する手順を追加。plan では要件ごとの「変更要/不要」判定と根拠の提示を必須とし、supervise では計画レポートをそのまま信用することを禁止

### Fixed

- インタラクティブモードの選択肢が非同期実行時に表示されてしまうバグを修正 (#266)
- OpenCode のパラレル実行時にセッション ID を引き継げない問題を修正。サーバーをシングルトン化し、並列実行時の競合を解消
- OpenCode SDK サーバー起動タイムアウトを 30 秒から 60 秒に延長

### Internal

- タスク管理の大規模リファクタリング: `TaskRunner` の責務を `TaskLifecycleService`、`TaskDeletionService`、`TaskQueryService` に分離
- `taskActions.ts` を機能別に分割: `taskBranchLifecycleActions.ts`、`taskDiffActions.ts`、`taskInstructionActions.ts`、`taskDeleteActions.ts`
- `postExecution.ts`、`taskResultHandler.ts`、`instructMode.ts`、`taskActionTarget.ts` を新規追加
- ピース選択ロジックを `pieceSelection/index.ts` に集約（`selectAndExecute.ts` から抽出）
- テスト追加: instructMode, listNonInteractive-completedActions, listTasksInteractiveStatusActions, option-resolution-order, taskInstructionActions, selectAndExecute-autoPr 等を新規・拡充
- E2E テストに Claude Code サンドボックス対応オプション（`dangerouslyDisableSandbox`）を追加
- `OPENCODE_CONFIG_CONTENT` を `.gitignore` に追加

## [0.13.0] - 2026-02-13

### Added

- **Team Leader ムーブメント**: ムーブメント内でチームリーダーエージェントがタスクを動的にサブタスク（Part）へ分解し、複数のパートエージェントを並列実行する新しいムーブメントタイプ。`team_leader` 設定（persona, maxParts, timeoutMs, partPersona, partEdit, partPermissionMode）をサポート (#244)
- **構造化出力（Structured Output）**: エージェント呼び出しに JSON Schema ベースの構造化出力を導入。タスク分解（decomposition）、ルール評価（evaluation）、ステータス判定（judgment）の3つのスキーマを `builtins/schemas/` に追加。Claude / Codex 両プロバイダーで対応 (#257)
- **`provider_options` ピースレベル設定**: ピース全体（`piece_config.provider_options`）および個別ムーブメントにプロバイダー固有オプション（`codex.network_access`、`opencode.network_access`）を設定可能に。全ビルトインピースで Codex/OpenCode のネットワークアクセスを有効化
- **`backend` ビルトインピース**: バックエンド開発に特化したピースを新規追加。バックエンド、セキュリティ、QA の専門家による並列レビューに対応
- **`backend-cqrs` ビルトインピース**: CQRS+ES に特化したバックエンド開発ピースを新規追加。CQRS+ES、セキュリティ、QA の専門家による並列レビューに対応
- **AbortSignal によるパートタイムアウト**: Team Leader のパート実行にタイムアウト制御と親シグナル連動の AbortSignal を追加
- **エージェントユースケース層**: `agent-usecases.ts` にエージェント呼び出しのユースケース（`decomposeTask`, `executeAgent`, `evaluateRules`）を集約し、構造化出力の注入を一元管理

### Changed

- **BREAKING: パブリック API の整理**: `src/index.ts` の公開 API を大幅に絞り込み。内部実装の詳細（セッション管理、Claude/Codex クライアント詳細、ユーティリティ関数等）を非公開化し、安定した最小限の API のみを公開 (#257)
- **Phase 3 判定ロジックの刷新**: `JudgmentDetector` / `FallbackStrategy` を廃止し、構造化出力ベースの `status-judgment-phase.ts` に統合。判定の安定性と保守性を向上 (#257)
- **Report フェーズのリトライ改善**: Report Phase（Phase 2）が失敗した場合、新規セッションで自動リトライするよう改善 (#245)
- **Ctrl+C シャットダウンの統一**: `sigintHandler.ts` を廃止し、`ShutdownManager` に統合。グレースフルシャットダウン → タイムアウト → 強制終了の3段階制御を全プロバイダーで共通化 (#237)
- **スコープ外削除の防止ガードレール**: coder ペルソナにタスク指示書の範囲外の削除・構造変更を禁止するルールを追加。planner ペルソナにスコープ規律と参照資料の優先順位を追加
- フロントエンドナレッジにデザイントークンとテーマスコープのガイダンスを追加
- アーキテクチャナレッジの改善（en/ja 両対応）

### Fixed

- clone 時に既存ブランチの checkout が失敗する問題を修正。`git clone --shared` で `--branch` を渡してからリモートを削除するよう変更
- Issue 参照付きブランチ名から `#` を除去（`takt/#N/slug` → `takt/N/slug`）
- OpenCode の report フェーズで deprecated ツール依存を解消し、permission 中心の制御へ移行 (#246)
- 不要な export を排除し、パブリック API の整合性を確保

### Internal

- Team Leader 関連のテスト追加（engine-team-leader, team-leader-schema-loader, task-decomposer）
- 構造化出力関連のテスト追加（parseStructuredOutput, claude-executor-structured-output, codex-structured-output, provider-structured-output, structured-output E2E）
- ShutdownManager のユニットテスト追加
- AbortSignal のユニットテスト追加（abort-signal, claude-executor-abort-signal, claude-provider-abort-signal）
- Report Phase リトライのユニットテスト追加（report-phase-retry）
- パブリック API エクスポートのユニットテスト追加（public-api-exports）
- provider_options 関連のテスト追加（provider-options-piece-parser, models, opencode-types）
- E2E テストの大幅拡充: cycle-detection, model-override, multi-step-sequential, pipeline-local-repo, report-file-output, run-sigint-graceful, session-log, structured-output, task-status-persistence
- E2E テストヘルパーのリファクタリング（共通 setup 関数の抽出）
- `judgment/` ディレクトリ（JudgmentDetector, FallbackStrategy）を削除
- `ruleIndex.ts` ユーティリティを追加（1-based → 0-based インデックス変換）

## [0.12.1] - 2026-02-11

### Fixed

- セッションが見つからない場合に通知なしで新規セッションに進む問題を修正。セッション未検出時に info メッセージを表示するよう改善

### Internal

- OpenCode プロバイダーの report フェーズを deny に設定（Phase 2 での不要な書き込みを防止）
- プロジェクト初期化時の `tasks/` ディレクトリコピーをスキップ（TASK-FORMAT が不要になったため）
- ストリーム診断ユーティリティ (`streamDiagnostics.ts`) を追加

## [0.12.0] - 2026-02-11

### Added

- **OpenCode プロバイダー**: 第3のプロバイダーとして OpenCode をネイティブサポート。`@opencode-ai/sdk/v2` による SDK 統合、権限マッピング（readonly/edit/full → reject/once/always）、SSE ストリーム処理、リトライ機構（最大3回）、10分タイムアウトによるハング検出に対応 (#236, #238)
- **Arpeggio ムーブメント**: データ駆動バッチ処理の新ムーブメントタイプ。CSV データソースのバッチ分割、テンプレート展開（`{line:N}`, `{col:N:name}`, `{batch_index}`）、並行 LLM 呼び出し（Semaphore 制御）、concat/custom マージ戦略をサポート (#200)
- **`frontend` ビルトインピース**: フロントエンド開発に特化したピースを新規追加。React/Next.js 向けの knowledge、coding/testing ポリシー、並列アーキテクチャレビューに対応
- **Slack Webhook 通知**: ピース実行完了時に Slack へ自動通知。`TAKT_NOTIFY_WEBHOOK` 環境変数で設定し、10秒でタイムアウトする。失敗しても他の処理は止めない (#234)
- **セッション選択 UI**: インタラクティブモード開始時に Claude Code の過去セッションから再開可能なセッションを選択可能に。最新10セッションを一覧表示し、初期入力・最終応答のプレビューを含む (#180)
- **プロバイダーイベントログ**: Claude/Codex/OpenCode の実行中イベントを NDJSON 形式で `.takt/logs/{sessionId}-provider-events.jsonl` に記録。長大なテキストは自動圧縮 (#236)
- **プロバイダー・モデル名の出力表示**: 各ムーブメント実行時に使用中のプロバイダーとモデル名をコンソールに表示

### Changed

- **`takt add` の刷新**: Issue 選択時にタスクへの自動追加、インタラクティブモードの廃止、Issue 作成時のタスク積み込み確認 (#193, #194)
- **`max_iteration` → `max_movement` 統一**: イテレーション上限の用語を統一し、無限実行指定として `ostinato` を追加 (#212)
- **`previous_response` 注入仕様の改善**: 長さ制御と Source Path 常時注入を実装 (#207)
- **タスク管理の改善**: `.takt/tasks/` を長文タスク仕様の置き場所として再定義、`completeTask()` で completed レコードを `tasks.yaml` から削除 (#201, #204)
- **レビュー出力の改善**: レビュー出力を最新化し、過去レポートは履歴ログへ分離 (#209)
- **ビルトインピース簡素化**: 全ビルトインピースのトップレベル宣言をさらに整理

### Fixed

- **Report Phase blocked 時の動作修正**: Report Phase（Phase 2）で blocked 状態の際に新規セッションでリトライするよう修正 (#163)
- **OpenCode のハング・終了判定の修正**: プロンプトのエコー抑制、question の抑制、ハング問題の修正、終了判定の誤りを修正 (#238)
- **OpenCode の権限・ツール設定の修正**: edit 実行時の権限とツール配線を修正
- **Worktree へのタスク指示書コピー**: Worktree 実行時にタスク指示書が正しくコピーされるよう修正
- lint エラーの修正（merge/resolveTask/confirm）

### Internal

- OpenCode プロバイダーの包括的なテスト追加（client-cleanup, config, provider, stream-handler, types）
- Arpeggio の包括的なテスト追加（csv, data-source-factory, merge, schema, template, engine-arpeggio）
- E2E テストの大幅な拡充: cli-catalog, cli-clear, cli-config, cli-export-cc, cli-help, cli-prompt, cli-reset-categories, cli-switch, error-handling, piece-error-handling, provider-error, quiet-mode, run-multiple-tasks, task-content-file (#192, #198)
- `providerEventLogger.ts`, `providerModel.ts`, `slackWebhook.ts`, `session-reader.ts`, `sessionSelector.ts`, `provider-resolution.ts`, `run-paths.ts` の新規追加
- `ArpeggioRunner.ts` の新規追加（データ駆動バッチ処理エンジン）
- AI Judge をプロバイダーシステム経由に変更（Codex/OpenCode 対応）
- テスト追加・拡充: report-phase-blocked, phase-runner-report-history, judgment-fallback, pieceExecution-session-loading, globalConfig-defaults, session-reader, sessionSelector, slackWebhook, providerEventLogger, provider-model, interactive, run-paths, engine-test-helpers

## [0.11.1] - 2026-02-10

### Fixed

- AI Judge がプロバイダーシステムを経由するよう修正。`callAiJudge` を Claude 固定実装からプロバイダー経由（`runAgent`）に変更し、Codex プロバイダーでも AI 判定が正しく動作するように
- 実行指示が長大化する問題を緩和。implement/fix 系ムーブメントで `pass_previous_response: false` を設定し、Report Directory 内のレポートを一次情報として優先する指示に変更（en/ja 両対応）

### Internal

- stable release 時に npm の `next` dist-tag を `latest` と自動同期するよう CI ワークフローを改善（リトライ付き）

## [0.11.0] - 2026-02-10

### Added

- **`e2e-test` ビルトインピース**: E2Eテストに特化したピースを新規追加。E2E分析 → E2E実装 → レビュー → 修正のフロー（VitestベースのE2Eテスト向け）
- **`error` ステータス**: プロバイダーエラーを `blocked` から分離し、エラー状態を明確に区別可能に。Codex にリトライ機構を追加
- **タスク YAML 一元管理**: タスクファイルの管理を `tasks.yaml` に統合。`TaskRecordSchema` による構造化されたタスクライフサイクル管理（pending/running/completed/failed）
- **タスク指示書ドキュメント**: タスク指示書の構造と目的を明文化 (#174)
- **レビューポリシー**: 共通レビューポリシーファセット（`builtins/{lang}/policies/review.md`）を追加
- **SIGINT グレースフルシャットダウンの E2E テスト**: 並列実行中の Ctrl+C 動作を検証する E2E テストを追加

### Changed

- **ビルトインピース簡素化**: 全ビルトインピースからトップレベルの `policies`/`personas`/`knowledge`/`instructions`/`report_formats` 宣言を削除し、名前ベースの暗黙的解決に移行。ピース YAML がよりシンプルに
- **ピースカテゴリ仕様更新**: カテゴリの設定・表示ロジックを改善。グローバル設定でのカテゴリ管理を強化 (#184)
- **`takt list` の優先度・参照改善**: ブランチ解決のパフォーマンス最適化。ベースコミットキャッシュの導入 (#186, #195, #196)
- **Ctrl+C シグナルハンドリング改善**: 並列実行中の SIGINT 処理を安定化
- **ループ防止ポリシー強化**: エージェントの無限ループを防止するためのポリシーを強化

### Fixed

- オリジナル指示の差分処理が正しく動作しない問題を修正 (#181)
- タスク指示書のゴールが不適切にスコープ拡張される問題を修正。ゴールを常に実装・実行に固定

### Internal

- タスク管理コードの大規模リファクタリング: `parser.ts` を廃止し `store.ts`/`mapper.ts`/`schema.ts`/`naming.ts` に分離。`branchGitResolver.ts`/`branchBaseCandidateResolver.ts`/`branchBaseRefCache.ts`/`branchEntryPointResolver.ts` でブランチ解決を細分化
- テストの大幅な拡充・リファクタリング: aggregate-evaluator, blocked-handler, branchGitResolver-performance, branchList-regression, buildListItems-performance, error-utils, escape, facet-resolution, getFilesChanged, global-pieceCategories, instruction-context, instruction-helpers, judgment-strategies, listTasksInteractivePendingLabel, loop-detector, naming, reportDir, resetCategories, rule-evaluator, rule-utils, slug, state-manager, switchPiece, task-schema, text, transitions, watchTasks 等を新規追加
- Codex クライアントのリファクタリング
- ピースパーサーのファセット解決ロジック改善

## [0.10.0] - 2026-02-09

### Added

- **`structural-reform` ビルトインピース**: プロジェクト全体をレビューし、`loop_monitors` を使ってコードベースを繰り返し再構成するワークフロー。ファイルを段階的に分割する
- **`unit-test` ビルトインピース**: ユニットテストに特化したピース。テスト分析 → テスト実装 → レビュー → 修正のフローで、`loop_monitors` によるサイクル制御付き
- **`test-planner` ペルソナ**: コードベースを解析し、包括的なテスト戦略を立案する専用ペルソナ
- **インタラクティブモードのバリアント**: ピース選択後に4種のモードから選択可能。`assistant`（デフォルト: AI 支援による要件整理）、`persona`（最初のムーブメントのペルソナとの会話）、`quiet`（質問なしで指示書を生成）、`passthrough`（ユーザー入力をそのまま使用）
- **`persona_providers` 設定**: ペルソナごとのプロバイダーオーバーライド（例: `{ coder: 'codex' }`）— ハイブリッドピースを作成せずに特定ペルソナを別プロバイダーへルーティング可能
- **`task_poll_interval_ms` 設定**: `takt run` が実行中に新規タスクを検出するポーリング間隔を設定可能（デフォルト: 500ms、範囲: 100〜5000ms）
- **`interactive_mode` ピースフィールド**: ピースレベルのデフォルトインタラクティブモードを上書き可能（例: AI 計画が不要なピースに `passthrough` を設定）
- **タスクレベル出力プレフィックス**: `takt run` の並列実行時、全出力行に色付きの `[taskName]` プレフィックスを付与し、並行タスク間の行途中混在を防止
- **レビューポリシーファセット**: ピース間でレビュー基準を統一する共通レビューポリシー（`builtins/{lang}/policies/review.md`）

### Changed

- **BREAKING:** ハイブリッド Codex ピース（`*-hybrid-codex`）を全廃。`persona_providers` 設定で同等の機能を実現できるため、ピースファイルの重複が不要に
- `tools/generate-hybrid-codex.mjs` を削除（`persona_providers` により不要）
- 並列実行時の出力改善: ムーブメントレベルプレフィックスに並行実行時のタスクコンテキストとイテレーション情報を追加
- Codex クライアントがストリームのハングを検出するように（10分間アイドルタイムアウト）。タイムアウト vs 外部中断をエラーメッセージで区別
- 並列タスク実行（`takt run`）で、タスク完了の合間と実行中の両方で、新規追加タスクをポーリングするよう変更
- 並列タスク実行でタスクごとの時間制限を廃止（従来はタイムアウトあり）
- Issue 参照がインタラクティブモードをスキップせず、最初の入力としてインタラクティブモードを経由するよう変更
- ビルトイン `config.yaml` を更新し、GlobalConfig の全フィールドをドキュメント化
- インタラクティブモードのバリアント間で会話ロジックを共有する `conversationLoop.ts` を抽出
- ラインエディタの改善: キーバインドの追加とエッジケースの修正

### Fixed

- ストリームがアイドル状態になった際に Codex プロセスが無期限にハングする問題を修正。10分間アクティビティがない場合に中断し、ワーカープールのスロットを解放

### Internal

- 新規テスト追加: engine-persona-providers, interactive-mode（532行）, task-prefix-writer, workerPool 拡充, pieceResolver 拡充, lineEditor 拡充, parallel-logger 拡充, globalConfig-defaults 拡充, pieceExecution-debug-prompts 拡充, it-piece-loader 拡充, runAllTasks-concurrency 拡充, engine-parallel
- 並列出力管理のための `TaskPrefixWriter` を抽出
- `modeSelection.ts`, `passthroughMode.ts`, `personaMode.ts`, `quietMode.ts` をインタラクティブモジュールから抽出
- `InteractiveMode` 型モデルを追加（`src/core/models/interactive-mode.ts`）
- `PieceEngine` が構築時に `taskPrefix`/`taskColorIndex` ペアの整合性を検証するよう変更
- 実装メモを追加（`docs/implements/retry-and-session.ja.md`）

## [0.9.0] - 2026-02-08

### Added

- **`takt catalog` コマンド**: 各レイヤー（builtin/user/project）にわたって利用可能なファセット（personas, policies, knowledge, instructions, output-contracts）を一覧表示
- **`compound-eye` ビルトインピース**: 同じ指示を Claude と Codex に同時送信し、両者の回答を統合するマルチモデルレビュー
- **並列タスク実行**: `takt run` がワーカープールによる並行タスク実行をサポート（`concurrency` 設定で制御、デフォルト: 1）
- **インタラクティブモードのリッチなラインエディタ**: Shift+Enter で複数行入力、カーソル移動（矢印キー、Home/End）、Option+Arrow で単語単位移動、Ctrl+A/E/K/U/W 編集、ブラケットペーストモード対応
- **インタラクティブモードでのムーブメントプレビュー**: ピースのムーブメント構造（ペルソナ＋インストラクション）を AI プランナーに注入してタスク分析を改善（`interactive_preview_movements` 設定、デフォルト: 3）
- **MCP サーバー設定**: ムーブメントごとの MCP（Model Context Protocol）サーバー設定。stdio/SSE/HTTP トランスポートをサポート
- **ファセット単位の eject**: `takt eject persona coder` のようにタイプと名前でファセットを指定し、個別にエジェクトしてカスタマイズ可能に
- **3層ファセット解決**: ペルソナ、ポリシー、その他のファセットを project → user → builtin の順で解決（名前ベースの参照をサポート）
- **`pr-commenter` ペルソナ**: レビュー所見を GitHub PR コメントとして投稿する専用ペルソナ
- **`notification_sound` 設定**: 通知音の有効/無効を設定可能（デフォルト: true）
- **プロンプトログビューア**: デバッグ時のプロンプトと回答のペアを可視化する `tools/prompt-log-viewer.html`
- auto-PR のベースブランチをブランチ作成前の現在のブランチに設定するよう変更

### Changed

- プランナーとアーキテクト・プランナーを統合: 設計知識をナレッジファセットに抽出・統合。default/coding ピースからアーキテクトムーブメントを削除（plan → implement への直接遷移に変更）
- インタラクティブモードを readline からローモードのラインエディタに置き換え（カーソル管理、行間移動、Kitty キーボードプロトコル）
- インタラクティブモードの `save_task` を `takt add` の worktree セットアップフローに統合
- caffeinate に `-d` フラグを追加してディスプレイスリープ中の App Nap によるプロセスフリーズを防止
- Issue 参照がインタラクティブモードをスキップせず、最初の入力としてインタラクティブモードを経由するよう変更（従来は直接実行）
- SDK 更新: `@anthropic-ai/claude-agent-sdk` v0.2.34 → v0.2.37
- インタラクティブセッションのスコアリングプロンプトにピース構造情報を追加

### Internal

- ファセット解決ロジックのための `resource-resolver.ts` を抽出（`pieceParser.ts` から分離）
- `parallelExecution.ts`（ワーカープール）、`resolveTask.ts`（タスク解決）、`sigintHandler.ts`（共通 SIGINT ハンドラ）を抽出
- `session-key.ts` によるセッションキー生成の統一
- 新規 `lineEditor.ts`（ローモードターミナル入力、エスケープシーケンス解析、カーソル管理）
- 大幅なテスト追加: catalog, facet-resolution, eject-facet, lineEditor, formatMovementPreviews, models, debug, strip-ansi, workerPool, runAllTasks-concurrency, session-key, interactive（大規模拡充）, cli-routing-issue-resolve, parallel-logger, engine-parallel-failure, StreamDisplay, getCurrentBranch, globalConfig-defaults, pieceExecution-debug-prompts, selectAndExecute-autoPr, it-notification-sound, it-piece-loader, permission-mode（拡充）

## [0.8.0] - 2026-02-08

alpha.1 の内容を正式リリース。機能変更なし。

## [0.8.0-alpha.1] - 2026-02-07

### Added

- **Faceted Prompting アーキテクチャ**: プロンプト構成要素を独立ファイルとして管理し、ピース間で自由に組み合わせ可能に
  - `personas/`: エージェントの役割・専門性を定義するペルソナプロンプト
  - `policies/`: コーディング規約・品質基準・禁止事項を定義するポリシー
  - `knowledge/`: ドメイン知識・アーキテクチャ情報を定義するナレッジ
  - `instructions/`: ムーブメント固有の手順を定義するインストラクション
  - `output-contracts/`: レポート出力フォーマットを定義するアウトプットコントラクト
  - ピースYAMLのセクションマップ（`personas:`, `policies:`, `knowledge:`）でキーとファイルパスを対応付け、ムーブメントからキーで参照
- **Output Contracts と Quality Gates**: レポート出力の構造化定義と品質基準の AI ディレクティブ
  - `output_contracts` フィールドでレポート定義（`report` フィールドを置き換え）
  - `quality_gates` フィールドでムーブメント完了要件の AI ディレクティブを指定
- **Knowledge システム**: ドメイン知識をペルソナから分離し、ピースレベルで管理・注入
  - ピースYAMLの `knowledge:` セクションマップでナレッジファイルを定義
  - ムーブメントの `knowledge:` フィールドでキー参照して注入
- **Faceted Prompting ドキュメント**: 設計思想と実践ガイドを `docs/faceted-prompting.md`（en/ja）に追加
- **Hybrid Codex ピース生成ツール**: `tools/generate-hybrid-codex.mjs` で Claude ピースから Codex バリアントを自動生成
- 失敗タスクの再投入機能: `takt list` から失敗タスクブランチを選択して再実行可能に (#110)
- ブランチ名生成戦略を設定可能に（`branch_name_strategy` 設定）
- auto-PR 機能の追加と PR 作成ロジックの共通化 (#98)
- Issue 参照時にもピース選択を実施 (#97)
- ピース実行中の macOS アイドルスリープ防止を設定で有効化 (#100)

### Changed

- **BREAKING:** `resources/global/` ディレクトリを `builtins/` にリネーム
  - `resources/global/{lang}/` → `builtins/{lang}/`
  - package.json の `files` フィールドを `resources/` → `builtins/` に変更
- **BREAKING:** `agent` フィールドを `persona` にリネーム
  - ピースYAMLの `agent:` → `persona:`、`agent_name:` → `persona_name:`
  - 内部型: `agentPath` → `personaPath`、`agentDisplayName` → `personaDisplayName`、`agentSessions` → `personaSessions`
  - ディレクトリ: `agents/` → `personas/`（グローバル・プロジェクト・ビルトイン全て）
- **BREAKING:** `report` フィールドを `output_contracts` に変更
  - 従来の `report: 00-plan.md` / `report: [{Scope: ...}]` / `report: {name, order, format}` 形式を `output_contracts: {report: [...]}` 形式に統一
- **BREAKING:** `stances` → `policies`、`report_formats` → `output_contracts` にリネーム
- 全ビルトインピースを Faceted Prompting アーキテクチャに移行（旧エージェントプロンプト内のドメイン知識をナレッジに分離）
- SDK 更新: `@anthropic-ai/claude-agent-sdk` v0.2.19 → v0.2.34、`@openai/codex-sdk` v0.91.0 → v0.98.0
- ムーブメントに `policy` / `knowledge` フィールドを追加（セクションマップのキーで参照）
- 対話モードのスコアリングにポリシーベースの評価を追加
- README を刷新: agent → persona、セクションマップの説明追加、制御・管理の分類を明記
- ビルトインスキル（SKILL.md）をFaceted Prompting対応に刷新

### Fixed

- レポートディレクトリパスの解決バグを修正
- PR の Issue 番号リンクが正しく設定されない問題を修正
- `stageAndCommit` で gitignored ファイルがコミットされる問題を修正（`git add -f .takt/reports/` を削除）

### Internal

- ビルトインリソースの大規模再構成: 旧 `agents/` ディレクトリ構造（`default/`, `expert/`, `expert-cqrs/`, `magi/`, `research/`, `templates/`）を廃止し、フラットな `personas/`, `policies/`, `knowledge/`, `instructions/`, `output-contracts/` 構造に移行
- Faceted Prompting のスタイルガイドとテンプレートを追加（`builtins/ja/` に `PERSONA_STYLE_GUIDE.md`, `POLICY_STYLE_GUIDE.md`, `INSTRUCTION_STYLE_GUIDE.md`, `OUTPUT_CONTRACT_STYLE_GUIDE.md` 等）
- `pieceParser.ts` にポリシー・ナレッジ・インストラクションの解決ロジックを追加
- テスト追加: knowledge, policy-persona, deploySkill, StreamDisplay, globalConfig-defaults, sleep, task, taskExecution, taskRetryActions, addTask, saveTaskFile, parallel-logger, summarize 拡充
- `InstructionBuilder` にポリシー・ナレッジコンテンツの注入を追加
- `taskRetryActions.ts` を追加（失敗タスクの再投入ロジック）
- `sleep.ts` ユーティリティを追加
- 旧プロンプトファイル（`interactive-summary.md`, `interactive-system.md`）を削除
- 旧エージェントテンプレート（`templates/coder.md`, `templates/planner.md` 等）を削除

## [0.7.1] - 2026-02-06

### Fixed

- Ctrl+C がピース実行中に効かない問題を修正: SIGINT ハンドラで `interruptAllQueries()` を呼び出してアクティブな SDK クエリを停止するように修正
- Ctrl+C 後に EPIPE クラッシュが発生する問題を修正: SDK が停止済みの子プロセスの stdin に書き込む際の EPIPE エラーを二重防御で抑制（`uncaughtException` ハンドラ + `Promise.resolve().catch()`）
- セレクトメニューの `onKeypress` ハンドラで例外が発生した際にターミナルの raw mode がリークする問題を修正

### Internal

- SIGINT ハンドラと EPIPE 抑制の統合テストを追加（`it-sigint-interrupt.test.ts`）
- セレクトメニューのキー入力安全性テストを追加（`select-rawmode-safety.test.ts`）

## [0.7.0] - 2026-02-06

### Added

- Hybrid Codex ピース: 全主要ピース（default, minimal, expert, expert-cqrs, passthrough, review-fix-minimal, coding）の Codex バリアントを追加
  - coder エージェントを Codex プロバイダーで実行するハイブリッド構成
  - en/ja 両対応
- `passthrough` ピース: タスクをそのまま coder に渡す最小構成ピース
- `takt export-cc` コマンド: ビルトインピース・エージェントを Claude Code Skill としてデプロイ
- `takt list` に delete アクション追加、non-interactive モード分離
- AI 相談アクション: `takt add` / インタラクティブモードで GitHub Issue 作成・タスクファイル保存が可能に
- サイクル検出: ai_review ↔ ai_fix 間の無限ループを検出する `CycleDetector` を追加 (#102)
  - 修正不要時の裁定ステップ（`ai_no_fix`）を default ピースに追加
- CI: skipped な TAKT Action ランを週次で自動削除するワークフローを追加
- ピースカテゴリに Hybrid Codex サブカテゴリを追加（en/ja）

### Changed

- カテゴリ設定を簡素化: `default-categories.yaml` を `piece-categories.yaml` に統合し、ユーザーディレクトリへの自動コピー方式に変更
- ピース選択UIのサブカテゴリナビゲーションを修正（再帰的な階層表示が正しく動作するように）
- Claude Code Skill を Agent Team ベースに刷新
- `console.log` を `info()` に統一（list コマンド）

### Fixed

- Hybrid Codex ピースの description に含まれるコロンが YAML パースエラーを起こす問題を修正
- サブカテゴリ選択時に `selectPieceFromCategoryTree` に不正な引数が渡される問題を修正

### Internal

- `list` コマンドのリファクタリング: `listNonInteractive.ts`, `taskDeleteActions.ts` を分離
- `cycle-detector.ts` を追加、`PieceEngine` にサイクル検出を統合
- ピースカテゴリローダーのリファクタリング（`pieceCategories.ts`, `pieceSelection/index.ts`）
- テスト追加: cycle-detector, engine-loop-monitors, piece-selection, listNonInteractive, taskDeleteActions, createIssue, saveTaskFile

## [0.6.0] - 2026-02-05

RC1/RC2 の内容を正式リリース。機能変更なし。

## [0.6.0-rc1] - 2026-02-05

### Fixed

- ai_review ↔ ai_fix 間の無限ループを修正: ai_fix が「修正不要」と判断した場合に plan へ戻ってフルパイプラインが再起動する問題を解消
  - `ai_no_fix` 調停ステップを追加（architecture-reviewer が ai_review vs ai_fix の対立を判定）
  - ai_fix の「修正不要」ルートを `plan` → `ai_no_fix` に変更
  - 対象ピース: default, expert, expert-cqrs（en/ja）

### Changed

- default ピースの並列レビュアーを security-review → qa-review に変更（TAKT 開発向けに最適化）
- qa-reviewer エージェントを `expert/` から `default/` に移動し、テストカバレッジ重視の内容に書き直し
- ai_review instruction にイテレーション認識を追加（初回は網羅的レビュー、2回目以降は修正確認を優先）

### Internal

- auto-tag ワークフローを release/ ブランチからのマージのみに制限し、publish ジョブを統合（GITHUB_TOKEN 制約による連鎖トリガー不発を解消）
- postversion フック削除（release ブランチフローと競合するため）
- テスト更新: security-reviewer → qa-reviewer の変更に対応

## [0.6.0-rc] - 2026-02-05

### Added

- `coding` ビルトインピース: 設計→実装→並列レビュー→修正の軽量開発ピース（plan/supervise を省略した高速フィードバックループ）
- `conductor` エージェント: Phase 3 判定専用エージェント。レポートやレスポンスを読んで判定タグを出力する
- Phase 3 判定のフォールバック戦略: AutoSelect → ReportBased → ResponseBased → AgentConsult の4段階フォールバックで判定精度を向上 (`src/core/piece/judgment/`)
- セッション状態管理: タスク実行結果（成功/エラー/中断）を保存し、次回インタラクティブモード起動時に前回の結果を表示 (#89)
- TAKT メタ情報（ピース構造、進行状況）をエージェントに引き渡す仕組み
- `/play` コマンド: インタラクティブモードでタスクを即座に実行
- E2Eテスト基盤: mock/provider 両対応のテストインフラ、10種のE2Eテストスペック、テストヘルパー（isolated-env, takt-runner, test-repo）
- レビューエージェントに「論理的に到達不可能な防御コード」の検出ルールを追加

### Changed

- Phase 3 判定ロジックをセッション再開方式から conductor エージェント＋フォールバック戦略に変更（判定の安定性向上）
- CLI ルーティングを `executeDefaultAction()` として関数化し、スラッシュコマンドのフォールバックから再利用可能に (#32)
- `/` や `#` で始まる入力をコマンド/Issue 未検出時にタスク指示として受け入れるよう変更 (#32)
- `isDirectTask()` を簡素化: Issue 参照のみ直接実行、それ以外はすべてインタラクティブモードへ
- 全ビルトインピースから `pass_previous_response: true` を削除（デフォルト動作のため不要）

### Internal

- E2Eテスト設定ファイル追加（vitest.config.e2e.ts, vitest.config.e2e.mock.ts, vitest.config.e2e.provider.ts）
- `rule-utils.ts` に `getReportFiles()`, `hasOnlyOneBranch()`, `getAutoSelectedTag()` を追加
- `StatusJudgmentBuilder` にレポートコンテンツ・レスポンスベースの判定指示生成を追加
- `InstructionBuilder` にピースメタ情報（構造、反復回数）の注入を追加
- テスト追加: judgment-detector, judgment-fallback, sessionState, pieceResolver, cli-slash-hash, e2e-helpers

## [0.5.1] - 2026-02-04

### Fixed

- Windows 環境でのファイルパス処理と文字エンコーディングの問題を修正 (#90, #91)
  - Windows 向けの `.git` 検出を改善
  - Codex 向けに `.git` の必須チェックを追加（未検出時はエラー）
  - 文字エンコーディングの問題を修正
- Codex のブランチ名サマリー処理のバグを修正

### Internal

- テストのメモリリークとハング問題を解消
  - `PieceEngine` と `TaskWatcher` にクリーンアップハンドラを追加
  - テストの安定性向上のため vitest をシングルスレッド実行に変更

## [0.5.0] - 2026-02-04

### Changed

- **BREAKING:** コードベース全体で "workflow" から "piece" への用語移行を完了
  - 全 CLI コマンド、設定ファイル、ドキュメントで "piece" 用語を使用
  - `WorkflowEngine` → `PieceEngine`
  - `workflow_categories` → `piece_categories`（設定ファイル）
  - `builtin_workflows_enabled` → `builtin_pieces_enabled`
  - `~/.takt/workflows/` → `~/.takt/pieces/`（ユーザーピースディレクトリ）
  - `.takt/workflows/` → `.takt/pieces/`（プロジェクトピースディレクトリ）
  - ワークフロー関連のファイル名・型をすべてピース相当に改名
  - 全ドキュメントを更新（README.md, CLAUDE.md, docs/*）

### Internal

- ディレクトリ構造を全面リファクタリング:
  - `src/core/workflow/` → `src/core/piece/`
  - `src/features/workflowSelection/` → `src/features/pieceSelection/`
- ファイル名変更:
  - `workflow-types.ts` → `piece-types.ts`
  - `workflowExecution.ts` → `pieceExecution.ts`
  - `workflowLoader.ts` → `pieceLoader.ts`
  - `workflowParser.ts` → `pieceParser.ts`
  - `workflowResolver.ts` → `pieceResolver.ts`
  - `workflowCategories.ts` → `pieceCategories.ts`
  - `switchWorkflow.ts` → `switchPiece.ts`
- 全テストファイルを新用語に対応（194ファイル変更、約3,400行の追加・削除）
- リソースディレクトリを更新:
  - `resources/global/*/pieces/*.yaml` を新用語で更新
  - 全プロンプトファイル（`*.md`）を更新
  - 設定ファイル（`config.yaml`, `default-categories.yaml`）を更新

## [0.4.1] - 2026-02-04

### Fixed

- 前のステップのレスポンスが後続ステップに誤ってバインドされるワークフロー実行バグを修正
  - `MovementExecutor`、`ParallelRunner`、`state-manager` を修正してステップ間のレスポンスを適切に分離
  - インタラクティブサマリープロンプトを更新してレスポンスの漏えいを防止

## [0.4.0] - 2026-02-04

### Added

- プロンプトの外部化: 内部プロンプトをすべてバージョン管理可能・翻訳可能なファイルに移行（`src/shared/prompts/en/`, `src/shared/prompts/ja/`）
- i18n ラベルシステム: UI ラベルを別ファイルに抽出（`labels_en.yaml`, `labels_ja.yaml`）し `src/shared/i18n/` モジュールを追加
- プロンプトプレビュー機能（`src/features/prompt/preview.ts`）
- ワークフローのフェーズ認識を改善するためのフェーズシステムをエージェントに注入
- 新しいデバッグログビューア（`tools/debug-log-viewer.html`）によるデバッグ機能の強化
- 包括的なテストカバレッジ:
  - i18n システムテスト（`i18n.test.ts`）
  - プロンプトシステムテスト（`prompts.test.ts`）
  - セッション管理テスト（`session.test.ts`）
  - Worktree 統合テスト（`it-worktree-delete.test.ts`, `it-worktree-sessions.test.ts`）

### Changed

- **BREAKING:** 内部用語の改名: `WorkflowStep` → `WorkflowMovement`、`StepExecutor` → `MovementExecutor`、`ParallelSubStepRawSchema` → `ParallelSubMovementRawSchema`、`WorkflowStepRawSchema` → `WorkflowMovementRawSchema`
- **BREAKING:** 不要な後方互換コードを削除
- **BREAKING:** インタラクティブプロンプトオーバーライド機能を無効化
- ワークフローリソースディレクトリを改名: `resources/global/*/workflows/` → `resources/global/*/pieces/`
- 可読性・保守性向上のためプロンプトを再構成
- 会話フローからタスク要件の不要なサマリー化を削除
- ワークフロー実行中の不要なレポート出力を抑制

### Fixed

- worktree 操作に関する `takt worktree` バグを修正

### Internal

- `src/shared/prompts/index.ts` にプロンプト管理を抽出（言語認識ファイルロード）
- `src/shared/i18n/index.ts` でラベル管理を一元化
- `tools/jsonl-viewer.html` に機能を追加
- 162ファイルにわたる大規模リファクタリング（約5,800行追加、約2,900行削除）

## [0.3.9] - 2026-02-03

### Added

- ワークフローカテゴリ化のサポート (#85)
  - `resources/global/{lang}/default-categories.yaml` にデフォルトカテゴリ設定を追加
  - `~/.takt/config.yaml` の `workflow_categories` でユーザー定義カテゴリを設定可能に
  - 無制限の深さでネストしたカテゴリをサポート
  - ワークフロー選択 UI でカテゴリベースのフィルタリングに対応
  - `show_others_category` と `others_category_name` の設定オプションを追加
  - `builtin_workflows_enabled` と `disabled_builtins` でビルトインワークフローのフィルタリングに対応
- エージェントなしのステップ実行: `agent` フィールドをオプションに (#71)
  - `instruction_template` のみでステップを実行可能（システムプロンプトなし）
  - インラインシステムプロンプトをサポート（ファイルが存在しない場合は agent 文字列をプロンプトとして使用）
- `takt add #N` がブランチ名に Issue 番号を自動反映 (#78)
  - Issue 番号をブランチ名に埋め込み（例: `takt/issue-28-...`）

### Changed

- **BREAKING:** パーミッションモード値をプロバイダー非依存形式に統一 (#87)
  - 新しい値: `readonly`, `edit`, `full`（`default`, `acceptEdits`, `bypassPermissions` を置き換え）
  - TAKT がプロバイダー固有のフラグに変換（Claude: default/acceptEdits/bypassPermissions、Codex: read-only/workspace-write/danger-full-access）
  - 全ビルトインワークフローを新しい値に更新
- ワークフロー名の変更:
  - `simple` ワークフローを `minimal` と `review-fix-minimal` に置き換え
  - 読み取り専用コードレビュー向けに `review-only` ワークフローを追加
- エージェントプロンプトを更新: レガシー対応禁止ルールを追加（後方互換ハックの禁止）
- ドキュメントの更新:
  - README.md と docs/README.ja.md を v0.3.8+ の機能で更新
  - CLAUDE.md をアーキテクチャの詳細と実装メモで大幅に拡充

### Internal

- カテゴリ管理のための `src/infra/config/loaders/workflowCategories.ts` を作成
- ワークフロー選択 UI のための `src/features/workflowSelection/index.ts` を作成
- カテゴリ表示サポートのため `src/shared/prompt/select.ts` を拡張
- ワークフローカテゴリの包括的なテストを追加（`workflow-categories.test.ts`, `workflow-category-config.test.ts`）

## [0.3.8] - 2026-02-02

### Added

- ワークフロー/設定ファイルパスを指定する CLI オプションを追加: `--workflow <path>` と `--config <path>` (#81)
- CI フレンドリーなクワイエットモードによる最小限のログ出力 (#70)
- ワークフロー実行テスト用のモックシナリオサポート
- 包括的な統合テスト（7テストファイル、約3000行のテストカバレッジ）

### Changed

- ルール評価の改善: `detectRuleIndex` が最初のマッチではなく最後のマッチを使用するよう変更 (#25)
- `ai_fix` ステップを大幅に改善:
  - リトライ試行回数を表示する `{step_iteration}` カウンターを追加
  - 明示的な修正手順を定義（Read → Grep → Edit → Test → Report）
  - coder エージェントがレビュアーのフィードバックを仮定より優先するよう変更
- README とドキュメントを更新: CLI 使用法と CI/CD の例を明確化

### Fixed

- ワークフローのロード優先順位を修正（ユーザーワークフローがビルトインより優先されるよう変更）
- テストの安定性を改善（不安定なテストをスキップ、ai_fix テストを更新）
- Slack 通知設定を修正

### Internal

- インストラクションビルダーをリファクタリング: コンテキスト組み立てとステータスルールロジックを抽出 (#44)
- DRY な git コミット操作のために `src/infra/task/git.ts` を導入
- `getErrorMessage()` によるエラーハンドリングの統一
- コードベース全体で `projectCwd` を必須化
- 非推奨の `sacrificeMode` を削除
- 一貫性のため 35 ファイルを更新（`console.log` → `blankLine()` 等）

## [0.3.7] - 2026-02-01

### Added

- パイプライン/非インタラクティブモード実行のための `--pipeline` フラグを追加 (#28)
- パイプラインモードで `--task` と `--issue` オプションの両方を使用可能に

### Changed

- ログファイルの命名を base36 から人間が読める `YYYYMMDD-HHmmss-random` 形式に変更 (#28)
- `--task` オプションの説明を更新: GitHub Issue の代替であることを明確化

## [0.3.6] - 2026-01-31

### Fixed

- `ai_review` ワークフローステップに `pass_previous_request` 設定が正しく含まれていない問題を修正

## [0.3.5] - 2026-01-31

### Added

- worktree の確認プロンプトをスキップする `--create-worktree <yes|no>` オプションを追加

### Fixed

- 各種 CI/CD の改善と修正 (#66, #67, #68, #69)

## [0.3.4] - 2026-01-31

### Added

- 変更なしのコードレビュー向けレビューオンリーワークフローを追加 (#60)
- 各種バグ修正と改善 (#14, #23, #35, #38, #45, #50, #51, #52, #59)

## [0.3.3] - 2026-01-31

### Fixed

- `takt add #N` がIssue内容をAI要約に通してしまい、タスク内容が壊れる問題を修正 (#46)
  - Issue参照時は `resolveIssueTask` の結果をそのままタスクとして使用するように変更

## [0.3.1] - 2026-01-31

### Added

- インタラクティブタスク計画モード: `takt`（引数なし）が実行前に AI との会話でタスク要件を整理 (#47, #5)
  - takt 再起動をまたいだセッション継続
  - コードベース調査のための読み取り専用ツール（Read, Glob, Grep, Bash, WebSearch, WebFetch）
  - 会話中のコード変更を防止するプランニング専用システムプロンプト
  - 確認して実行する `/go`、終了する `/cancel`
- レビュアー/スーパーバイザーのエージェントテンプレートに Boy Scout Rule の徹底を追加

### Changed

- CLI をスラッシュコマンド（`takt /run-tasks`）からサブコマンド（`takt run`）に移行 (#47)
- `/help` と `/refresh-builtin` コマンドを削除、`eject` を簡素化
- SDK オプションビルダーが定義済みの値のみを含むよう変更（ハング防止）

### Fixed

- `model: undefined` などの undefined オプションをキーとして渡した際に Claude Agent SDK がハングする問題を修正

## [0.3.0] - 2026-01-30

### Added

- ルールベースのワークフロー遷移と5段階フォールバック評価 (#30)
  - タグベースの条件: エージェントが出力する `[STEP:N]` タグをインデックスでマッチング
  - `ai()` 条件: エージェント出力に対してフリーテキストの条件を AI が評価 (#9)
  - 並列ステップ結果を集約する `all()`/`any()` 条件 (#20)
  - 5段階の評価順序: aggregate → Phase 3 tag → Phase 1 tag → AI judge → AI fallback
- 3フェーズのステップ実行モデル (#33)
  - Phase 1: メイン作業（コーディング、レビュー等）
  - Phase 2: レポート出力（`step.report` が定義されている場合）
  - Phase 3: ステータス判定（タグベースのルールが存在する場合）
  - コンテキスト継続のためフェーズをまたいでセッションを再開
- `Promise.all()` による並列サブステップの同時実行 (#20)
- GitHub Issue 統合: Issue 番号でタスクを実行・追加（例: `takt #6`）(#10, #34)
- リアルタイムストリーミング書き込みによる NDJSON セッションログ (#27, #36)
- ビルトインリソースを npm パッケージに内包し、カスタマイズ用の `/eject` コマンドを追加 (#4, #40)
- ステップごとのファイル編集制御のための `edit` プロパティ
- ルールマッチング方法の可視化とログ記録
- YAML の `report.format` からレポート出力を自動生成
- ビルトインワークフローでの並列レビューと仕様適合チェックをサポート (#31)
- WorkflowEngine モックの統合テスト (#17, #41)

### Changed

- レポートフォーマットを自動生成に統一: レポートの手動 `order`/`instruction_template` を削除
- `gitdiff` レポートタイプを削除し、フォーマットベースのレポートに移行

### Fixed

- レポートディレクトリに `.takt/reports/` プレフィックスが正しく含まれるよう修正 (#37, #42)
- eject.ts の未使用インポートを削除 (#43)

## [0.2.3] - 2026-01-29

### Added

- ブランチ管理のための `/list-tasks` コマンドを追加（マージ試行、マージ＆クリーンアップ、削除）

### Changed

- Claude Code SDK がメインリポジトリに遡らないよう、分離実行を `git worktree` から `git clone --shared` に移行
- クローンのライフサイクル変更: タスク完了後の自動削除を廃止。クリーンアップには `/list-tasks` を使用
- `worktree.ts` を `clone.ts` と `branchReview.ts` に分割
- SDK の遡りを防ぐためクローンから origin リモートを削除
- 全ワークフローのレポートステップに Write パーミッションを付与
- `git clone --shared` を `--reference --dissociate` に変更

### Fixed

- バージョンをハードコードの `0.1.0` ではなく `package.json` から読み込むよう修正 (#3)

## [0.2.2] - 2026-01-29

### Added

- タスクブランチへの指示実行のための `/review` インストラクトアクションを追加
- ブランチ名用の英語スラッグへの AI によるタスク名サマリー化
- Worktree のセッション継承
- 実行ルールのメタデータ（git コミット禁止、cd 禁止）

### Changed

- ステータス出力ルールのヘッダーを自動生成
- インストラクションに worktree の変更コンテキストを自動包含
- マージ試行をスカッシュマージに変更
- `expert-review` を `expert-cqrs` に改名、共通レビュアーを `expert/` に統合

### Fixed

- 異常終了時にタスクが誤って `completed` に遷移する問題を修正

## [0.2.1] - 2026-01-28

### Added

- 言語設定（`ja`/`en`）を追加
- `/add-task` での複数行入力をサポート
- `/review-tasks` コマンドを追加
- 数値入力から矢印キーによるカーソルベースのメニュー選択に変更
- `answer` ステータス、`autoCommit`、`permission_mode`、詳細ログオプションを追加

### Fixed

- 複数の worktree 関連バグを修正（ディレクトリ解決、セッション処理、作成フロー）
- ESC キーでワークフロー/タスク選択をキャンセル可能に

## [0.2.0] - 2026-01-27

### Added

- `.takt/tasks/` からのタスクをファイルシステムポーリングで自動実行する `/watch` コマンドを追加
- ビルトインリソース更新のための `/refresh-builtin` コマンドを追加
- インタラクティブなタスク作成のための `/add-task` コマンドを追加
- デフォルトワークフローを強化

## [0.1.7] - 2026-01-27

### Added

- ワークフロー検証のためのスキーマパーミッションサポートを追加

## [0.1.6] - 2026-01-27

### Added

- テスト用のモック実行モードを追加

### Changed

- `-r` オプションを省略、デフォルトを会話継続モードに変更

## [0.1.5] - 2026-01-27

### Added

- 合計実行時間の出力を追加

### Fixed

- ワークフローが実行中に意図せず停止する問題を修正

## [0.1.4] - 2026-01-27

### Changed

- ワークフロープロンプトを強化
- 遷移プロンプトをワークフロー定義に統合

## [0.1.3] - 2026-01-26

### Fixed

- イテレーションが停滞する問題を修正

## [0.1.2] - 2026-01-26

### Added

- Codex プロバイダーのサポートを追加
- ステップ/エージェントごとのモデル選択
- パーミッションモード設定
- 分離タスク実行のための Worktree サポート
- プロジェクト `.gitignore` の初期化

### Changed

- エージェントプロンプトを改善

## [0.1.1] - 2026-01-25

### Added

- npm 公開のための GitHub Actions ワークフローを追加

### Changed

- インタラクティブモードを削除、CLI を簡素化
