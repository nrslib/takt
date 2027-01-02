# 設定

[English](./configuration.md) | [日本語](./configuration.ja.md) | [简体中文](./configuration.zh-CN.md)

TAKT の全設定オプションを掲載しています。クイックスタートは [README](../README.md) を参照してください。
フェーズごとの使用量イベントと集計方法は[可観測性ガイド](./observability.ja.md)を参照してください。

## グローバル設定

`~/.takt/config.yaml` で TAKT のデフォルト設定を行います。このファイルは初回実行時に自動作成されます。すべてのフィールドは省略可能です。

daemon はグローバルの `config.yaml` とプロジェクトの `.takt/config.yaml` で通常ファイルへのシンボリックリンクを使用できます。home-manager や GNU Stow で管理する設定も対象です。リンク先は256 KiB以下の通常ファイルである必要があります。リンク切れや不正なリンク先はエラーになり、設定ファイル自体がない場合は既定値を使います。この対応は設定ファイルに限り、daemon のほかの非公開ファイルには適用されません。

グローバル設定ディレクトリと現在のプロジェクトの `.takt/` が同じ場所を指す場合、TAKT は起動時にエラーを返します。ホームディレクトリやシンボリックリンク経由で重なる場合は、`TAKT_CONFIG_DIR` を別のディレクトリに設定してください。

```yaml
# ~/.takt/config.yaml
language: en                  # UI 言語: 'en' または 'ja'
director:
  slack:
    channel_id: C0DIR
    allowed_user_ids: [U0AAA]
logging:
  level: info                 # ログレベル: debug, info, warn, error
provider: claude-sdk              # デフォルト provider: claude-sdk, claude, claude-headless, claude-terminal, codex, opencode, deepseek-harness, cursor, copilot, kiro, devin, pi, または mock
model: sonnet                 # デフォルトモデル（省略可、provider にそのまま渡される）
branch_name_strategy: romaji  # ブランチ名生成方式: 'romaji'（高速）または 'ai'（低速）
prevent_sleep: false          # 実行中に macOS のアイドルスリープを防止（caffeinate）
notification_sound: true      # 通知音の有効/無効
notification_sound_events:    # イベントごとの通知音切り替え（省略可。全イベントがデフォルト有効）
  iteration_limit: false      # 例: このイベントだけ false で無効化
  workflow_complete: true
  workflow_abort: true
  run_complete: true
  run_abort: true
concurrency: 1                # takt run / takt watch の並列タスク数（1-10、デフォルト: 1 = 逐次実行）
task_poll_interval_ms: 500    # takt run / takt watch での新規タスクポーリング間隔（100-5000、デフォルト: 500）
interactive_preview_steps: 3  # インタラクティブモードでの step プレビュー数（0-10、デフォルト: 3）
auto_requeue_max_attempts: 0  # takt run / takt watch 中の失敗 workflow task 自動 requeue 上限（非負整数、デフォルト: 0 = 無効）
ignore_exceed: false          # takt run / takt watch で --ignore-exceed 相当を適用（デフォルト: false）
assistant:
  formal_spec:
    mode: 'y/N'                # Alloy／Quint モード: true, false, Y/n, y/N（デフォルト: y/N）
    comments: true             # 各形式構造への自然言語の意味コメント（デフォルト: true）
    model_check_timeout_seconds: 900  # /verify の quint verify と Alloy モデル検査の上限秒数。1〜86400 の整数（デフォルト: 900）
# auto_fetch: false           # クローン作成前にリモートを fetch（デフォルト: false）
# base_branch: main           # クローン作成のベースブランチ（デフォルト: リモートのデフォルトブランチ）

# ランタイム環境デフォルト（workflow_config.runtime で上書きしない限りすべての workflow に適用）
# runtime:
#   prepare:
#     - gradle    # .runtime/ に Gradle キャッシュ/設定を準備
#     - node      # .runtime/ に npm キャッシュを準備

# workflow step の provider routing（推奨）
# raw persona キー、step tag、step name で provider / model / provider_options を切り替え
# provider_routing:
#   personas:
#     coder:
#       provider: codex
#       model: gpt-5
#       provider_options:
#         codex:
#           reasoning_effort: high
#   tags:
#     implementation:
#       provider: codex
#       model: gpt-5
#     review:
#       provider: opencode
#       model: opencode/qwen3-coder-next
#     final-gate:
#       provider: codex
#       model: gpt-5
#       provider_options:
#         codex:
#           reasoning_effort: high
#     edit:
#       provider_options:
#         codex:
#           network_access: true
#   steps:
#     ai-antipattern-review-2nd:
#       provider: opencode
#       model: opencode/qwen3-coder-next

# display name ベースの旧設定（deprecated。新規設定では provider_routing を推奨）
# persona_providers:
#   coder:
#     provider: codex
#     model: gpt-5

# provider 固有のパーミッションプロファイル（省略可）
# 優先順位: プロジェクト上書き > グローバル上書き > プロジェクトデフォルト > グローバルデフォルト > required_permission_mode（下限）
# provider_profiles:
#   codex:
#     default_permission_mode: full
#     step_permission_overrides:
#       ai_review: readonly
#   claude-sdk:
#     default_permission_mode: edit

# 認証情報はプロジェクトの `.takt/credentials.yaml` またはグローバルの `~/.takt/credentials.yaml` に置きます。空のひな形には `.takt/credentials.sample.yaml` を使います。値を入れたファイルは Git に含めないでください。

# CLI パス上書き（省略可）
# provider の CLI バイナリを上書き（実行可能ファイルの絶対パスが必要）
# 環境変数 TAKT_CLAUDE_CLI_PATH / TAKT_CODEX_CLI_PATH / TAKT_CURSOR_CLI_PATH / TAKT_COPILOT_CLI_PATH / TAKT_KIRO_CLI_PATH で上書き可能
# claude_cli_path: /usr/local/bin/claude
# codex_cli_path: /usr/local/bin/codex
# cursor_cli_path: /usr/local/bin/cursor-agent
# copilot_cli_path: /usr/local/bin/github-copilot-cli
# kiro_cli_path: /usr/local/bin/kiro-cli
# devin_cli_path: /usr/local/bin/devin

# VCS プロバイダー（省略可）
# git リモート URL から自動検出（github.com → github、gitlab.com → gitlab）
# セルフホスト環境では明示的に設定
# vcs_provider: github                   # 'github' または 'gitlab'

# assistant プロバイダー（省略可）
# assistant 会話（インタラクティブモードの計画会話、既存タスクへの追加指示 (instruct)、
# リトライ対話）と Report phase fallback provider をルーティング
# Report fallback は OpenCode の report retry が失敗した場合のみ、この設定を使用します。
# project assistant は global assistant を上書きします。assistant 未設定時、Report fallback は
# top-level provider/model へ暗黙フォールバックしません。
# takt_providers:
#   assistant:
#     provider: claude-sdk
#     model: opus
#   selector:              # dynamic parallel・dynamic_facets・companion pool の選択に使う任意の selector 設定
#     provider: codex
#     model: gpt-5
#     provider_options:
#       codex:
#         reasoning_effort: medium
```

`takt_providers.selector` は dynamic parallel、`dynamic_facets`、Companion pool の選抜に使います。provider と model は CLI・環境変数による明示指定、project の selector、global の selector、project の最上位設定、global の最上位設定の順に選ばれます。model は選ばれた provider に対応する設定を使います。

selector の `provider_options` は global と project の selector 設定を項目単位で統合し、対応する provider の環境変数で上書きできます。最上位、persona、pool 内 step の options は selector に引き継がれません。Codex selector で `config_profile` または `readonly_permission_base` を指定する場合は、同じ selector の有効な options に `permission_control: codex` も指定してください。空の selector 設定や空の `provider_options` はエラーになります。

dynamic parallel と `dynamic_facets` の selector は読み取り専用で、`Read`、`Glob`、`Grep` だけを許可します。Companion selector には固定のツール一覧を渡さず、設定した `allowed_tools` を使えます。ツール制限は対応する provider が適用します。

```yaml
# ~/.takt/config.yaml（続き）

# ワークフローセキュリティポリシー（すべてデフォルト拒否）
# 信頼されていないワークフロー YAML が実行できる内容を制御
# workflow_mcp_servers:                  # MCP サーバートランスポートポリシー
#   stdio: true                          # stdio トランスポートを許可（デフォルト: false）
#   sse: false                           # SSE トランスポートを許可（デフォルト: false）
#   http: false                          # HTTP トランスポートを許可（デフォルト: false）
# workflow_arpeggio:                     # Arpeggio カスタムコードポリシー
#   custom_data_source_modules: false    # カスタムデータソースモジュールを許可（デフォルト: false）
#   custom_merge_inline_js: false        # インライン JS マージ関数を許可（デフォルト: false）
#   custom_merge_files: false            # 外部マージファイルを許可（デフォルト: false）
# workflow_runtime_prepare:              # ランタイム prepare ポリシー
#   custom_scripts: false                # カスタムスクリプトを許可（デフォルト: false、ビルトインプリセットは常に許可）
# workflow_command_gates:                # legacy command quality gate ポリシー
#   custom_scripts: false                # workflow YAML の command gate を許可（デフォルト: false）
# workflow_machine_checks:               # custom command 機械検査ポリシー
#   custom_scripts: false                # global/project の command executor を許可（デフォルト: false）
# workflow_system_commands:             # workflow の system command input を許可するポリシー
#   custom_scripts: false
# sync_conflict_resolver:                # sync conflict resolver ポリシー
#   auto_approve_tools: false            # ツールの自動承認を許可（デフォルト: false）

# ビルトイン workflow フィルタリング（省略可）
# enable_builtin_workflows: true         # false ですべてのビルトイン workflow を無効化
# disabled_builtins: [magi]              # 特定のビルトイン workflow（name）を無効化

# pipeline 実行設定（省略可）
# ブランチ名、コミットメッセージ、PR 本文をカスタマイズ
# pipeline:
#   default_branch_prefix: "takt/"
#   commit_message_template: "feat: {title} (#{issue})"
#   pr_body_template: |
#     ## Summary
#     {issue_body}
#     Closes #{issue}

# routing decision telemetry は local-only です。
# telemetry:
#   routing_decisions: true       # auto-routing decision を .takt/events/ に書き込む（デフォルト: false。`takt telemetry enable` またはこのキーで有効化）
```

### グローバル設定フィールドリファレンス

| フィールド | 型 | デフォルト | 説明 |
|-----------|------|---------|------|
| `language` | `"en"` \| `"ja"` | `"en"` | UI 言語 |
| `director.slack.channel_id` | string | - | director の Slack チャンネル。グローバル設定のみ。[Slack で director と会話する](#slack-で-director-と会話する)を参照。 |
| `director.slack.allowed_user_ids` | string[] | - | Slack から director への発言と、director の登録・問い合わせボタンの操作を許可するユーザー。`director.slack` を設定するときは必須。空配列では誰の発言や操作も受け付けない。 |
| `manager.slack.allowed_user_ids` | string[] | - | 全 manager 共通の Slack 許可リスト。グローバル設定のみ。未指定・空配列では誰の発言やボタン操作も受け付けない。`channel_id` はリポジトリ設定に残す。 |
| `logging.level` | `"debug"` \| `"info"` \| `"warn"` \| `"error"` | `"info"` | ログレベル |
| `logging.trace` | boolean | `false` | trace レベルのログを有効化（高頻度のデバッグノイズを抑制） |
| `logging.debug` | boolean | `false` | デバッグログを有効化（`debug.log` + `prompts.jsonl`） |
| `logging.provider_events` | boolean | `false` | provider stream イベントを永続化 |
| `logging.usage_events` | boolean | `false` | usage イベントログを永続化 |
| `provider` | `"claude"` \| `"claude-sdk"` \| `"claude-headless"` \| `"claude-terminal"` \| `"codex"` \| `"opencode"` \| `"deepseek-harness"` \| `"pi"` \| `"cursor"` \| `"copilot"` \| `"kiro"` \| `"devin"` \| `"mock"` | `"claude-sdk"` | デフォルトの具体 AI provider（`claude-sdk` = Agent SDK モード、`claude` = `claude-sdk` のエイリアス、`claude-headless` = ヘッドレス CLI モード、`claude-terminal` = experimental interactive terminal モード、`pi` = Pi SDK モード、`deepseek-harness` = 公式 DeepSeek Harness TypeScript SDK/runtime `0.3.0-rc.4`） |
| `model` | string | - | デフォルトモデル名（provider にそのまま渡される） |
| `branch_name_strategy` | `"romaji"` \| `"ai"` | `"romaji"` | ブランチ名生成方式 |
| `prevent_sleep` | boolean | `false` | macOS アイドルスリープ防止（caffeinate） |
| `notification_sound` | boolean | `true` | 通知音の有効化 |
| `notification_sound_events` | object | - | イベントごとの通知音切り替え |
| `concurrency` | number (1-10) | `1` | `takt run` / `takt watch` の並列タスク数。daemon のゴールタスクではプロジェクトごとの上限 |
| `task_poll_interval_ms` | number (100-5000) | `500` | 新規タスクのポーリング間隔 (`takt run` / `takt watch`) |
| `interactive_preview_steps` | number (0-10) | `3` | インタラクティブモードでの step プレビュー数 |
| `assistant.formal_spec` | boolean \| `"Y/n"` \| `"y/N"` \| object | mode `"y/N"`、comments `true` | Alloy／Quint のガイダンスを追加し、要件を両方の記法でも表現します。object 形式では `mode`、`comments`、`model_check_timeout_seconds` を独立して指定できます。`comments: false` は自然言語の意味コメント指示だけを外し、形式仕様の量・要件網羅・構文と正確性の指示は維持します。`model_check_timeout_seconds` は `/verify` の `quint verify` と Alloy Analyzer に適用する上限秒数（1〜86,400 の整数、デフォルト 900）で、`parse`／`typecheck`／`run` の 60 秒は変わりません。project と global の object はフィールド単位で解決され、project が優先されます。`true` と `false` は質問せず使用します。TTY では `"Y/n"` と `"y/N"` を Yes／No の既定回答として会話セッションごとに1回質問し、非 TTY では標準入力を消費せず既定回答を採用します。Gherkin のガイダンスは開発・実装タスクにだけ適用されます。 Manager は対話の `/verify` で、質問せずこのモードの既定回答を使います。Manager と Director の登録案を検査するときは「Quint で検証」を選びます。 |
| `auto_requeue_max_attempts` | 非負整数 | `0` | `takt run` / `takt watch` 中に失敗した workflow task を自動 requeue する上限回数。`0` で無効 |
| `ignore_exceed` | boolean | `false` | `takt run` / `takt watch` の iteration 上限無視を設定します。CLI で `--ignore-exceed` を指定した場合は CLI 指定が優先されます |
| `sync_project_local_takt_on_retry` | boolean | `true` | 既存 worktree の再試行位置を選ぶ前、または SDK を確認する前にルートの project-local `.takt` を同期します。SDK 導入を断った場合や選択を中止した場合も同期済みのファイルは残ります。`false` では worktree 側のコピーを維持します。 |
| `worktree_dir` | string | - | 共有クローンのディレクトリ（デフォルトは `../{clone-name}`） |
| `manager.main_merge` | `"approve"` \| `"auto"` \| `"branch"` \| `"local"` | `"approve"` | manager がゴールを完成させる方式。プロジェクトの値がグローバルより優先されます。[ゴールの完成方式](#ゴールの完成方式)を参照。 |
| `manager.final_review.enabled` | boolean | `false` | ゴール PR の仕上げ時に[最終レビュー](#ゴール-pr-の最終レビュー)を行います。 |
| `manager.preserve_goal_worktree` | boolean | `false` | manager がゴールタスクの成果を取り込んだ後も worktree と run 証跡を保持します。[ゴールタスクの worktree 保持](#ゴールタスクの-worktree-保持)を参照。 |
| `allow_git_hooks` | boolean | `false` | TAKT 管理の auto-commit 時に git hooks を許可 |
| `allow_git_filters` | boolean | `false` | TAKT 管理の auto-commit 時に git filter を許可 |
| `auto_pr` | boolean | - | worktree 実行後に PR を自動作成 |
| `caccia` | object | `{ enabled: false, wait_timeout_ms: 1800000, max_iterations: 3, workflow: "caccia" }` | CodeRabbit レビューループの設定 |
| `draft_pr` | boolean | `false` | 自動作成する PR を draft として作成 |
| `minimal_output` | boolean | `false` | AI 出力を抑制（CI 向け） |
| `runtime` | object | - | ランタイム環境デフォルト（例: `prepare: [gradle, node]`） |
| `provider_routing` | object | - | 推奨設定。raw persona キー、step tag、step name による workflow step の provider / model / provider_options ルーティング |
| `auto_routing` | object | - | 候補プールからの provider / model 自動選択（[Auto Routing](#auto-routing) 参照） |
| `persona_providers` | object | - | deprecated の旧設定。persona display name ごとの provider / model / provider_options 上書き。新規設定では `provider_routing` を推奨 |
| `provider_options` | object | - | グローバルな provider 固有オプション |
| `provider_profiles` | object | - | provider 固有のパーミッションプロファイル |
| `rate_limit_fallback` | object | - | rate limit 到達時のフォールバック。`switch_chain` に `{provider, model}` を列挙した順に切り替える |
| `anthropic_api_key` | string | - | Claude 用 Anthropic API キー |
| `openai_api_key` | string | - | Codex 用 OpenAI API キー |
| `gemini_api_key` | string | - | Gemini API キー |
| `google_api_key` | string | - | Google API キー |
| `groq_api_key` | string | - | Groq API キー |
| `openrouter_api_key` | string | - | OpenRouter API キー |
| `opencode_api_key` | string | - | OpenCode API キー |
| `cursor_api_key` | string | - | Cursor API キー（省略時は login セッションへフォールバック） |
| `copilot_github_token` | string | - | Copilot CLI 認証用 GitHub トークン |
| `kiro_api_key` | string | - | Kiro API キー |
| `codex_cli_path` | string | - | Codex CLI バイナリパス上書き（絶対パス） |
| `claude_cli_path` | string | - | Claude Code CLI バイナリパス上書き（絶対パス） |
| `cursor_cli_path` | string | - | Cursor Agent CLI バイナリパス上書き（絶対パス） |
| `copilot_cli_path` | string | - | Copilot CLI バイナリパス上書き（絶対パス） |
| `kiro_cli_path` | string | - | Kiro CLI バイナリパス上書き（絶対パス） |
| `devin_cli_path` | string | - | Devin CLI バイナリパス上書き（絶対パス） |
| `enable_builtin_workflows` | boolean | `true` | ビルトイン workflow の有効化 |
| `disabled_builtins` | string[] | `[]` | 無効化するビルトイン workflow（YAML の `name`） |
| `pipeline` | object | - | pipeline テンプレート設定 |
| `bookmarks_file` | string | - | ブックマークファイルのパス |
| `auto_fetch` | boolean | `false` | クローン作成前にリモートを fetch してクローンを最新に保つ |
| `base_branch` | string | - | クローン作成のベースブランチ（デフォルトはリモートのデフォルトブランチ） |
| `workflow_categories_file` | string | - | カテゴリファイルのパス（[Workflow カテゴリ](#workflow-カテゴリ) 参照。デフォルトのユーザー上書きは `workflow-categories.yaml`） |
| `vcs_provider` | `"github"` \| `"gitlab"` | 自動検出 | VCS プロバイダー。自動検出するのは `github.com` と `gitlab.com` のリモートだけです。`*.ghe.com` やセルフホストを含むそれ以外のホストでは設定してください（[clone でのリポジトリの指定](#clone-でのリポジトリの指定)） |
| `takt_providers` | object | - | TAKT 内部プロバイダー上書き。`assistant` は assistant 会話（インタラクティブモードの計画会話、既存タスクへの追加指示 (instruct)、リトライ対話）をルーティングし、OpenCode の report retry 失敗後の Report phase fallback provider としても使われます。project の `takt_providers.assistant` は global の `takt_providers.assistant` を上書きします。どちらも未設定の場合、Report phase fallback は無効で、top-level `provider` / `model` は暗黙 fallback として使われません。 |
| `telemetry` | object | `{ routing_decisions: false }` | local-only の routing decision 記録。デフォルト無効（opt-in）です。`takt telemetry enable` または `routing_decisions: true` で有効化すると、auto-routing decision を project `.takt/events/` 配下に NDJSON として書き込みます。TAKT は routing decision をアップロードしません。 |
| `analytics` | object | 無効 | local-only の analytics 収集。`enabled` で有効化し、`events_path` でイベントディレクトリを変更（デフォルト `~/.takt/analytics/events`）、`retention_days` で `takt purge` が適用する保持期間を設定します（デフォルト: 30日）。TAKT は analytics イベントをアップロードしません。 |
| `workflow_mcp_servers` | object | すべて `false` | MCP サーバートランスポートポリシー（`stdio`, `sse`, `http` トグル） |
| `workflow_arpeggio` | object | すべて `false` | Arpeggio カスタムコードポリシー（`custom_data_source_modules`, `custom_merge_inline_js`, `custom_merge_files`） |
| `workflow_runtime_prepare` | object | `{ custom_scripts: false }` | ランタイム prepare ポリシー（ビルトインプリセットは常に許可） |
| `workflow_command_gates` | object | `{ custom_scripts: false }` | legacy workflow YAML command quality gate ポリシー |
| `workflow_machine_checks` | object | `{ custom_scripts: false }` | global/project custom command 機械検査のポリシー。legacy command gate とは独立 |
| `workflow_system_commands` | object | `{ custom_scripts: false }` | workflow の system command input を許可するポリシー |
| `workflow_overrides` | object | - | トップレベル / step / persona 単位の legacy `quality_gates`、トップレベル / step 単位の `machine_checks`、`quality_gates_edit_only`、`machine_checks_edit_only` |
| `sync_conflict_resolver` | object | `{ auto_approve_tools: false }` | sync conflict resolver ポリシー |
| `observability` | object | 無効 | OpenTelemetry foundation の opt-in 設定。`enabled` で SDK を初期化し、`monitor` は workflow metric を `.takt/runs/<run>/monitor.json` に出力し、`session_log_exporter` は span 由来の shadow session log を出力します。`usage_events_phase` は phase 粒度の usage events を `.takt/runs/<run>/logs/<session>-usage-events.phase.jsonl` に出力します。`enabled: true` と `OTEL_EXPORTER_OTLP_ENDPOINT` が揃うと、TAKT は標準の `OTEL_EXPORTER_OTLP_*` 環境変数で span と metric も OTLP 送信します。TAKT 独自の OTLP config キーはありません。 |

Codex、Claude SDK、claude-headless、Copilotの一時的なHTTP 429は同じproviderで最大8回再試行します。待機時間は1、2、4、8、16、30、30、30秒です。Codex、Claude SDK、claude-headless、Copilot、OpenCodeでツール実行イベントを観測した試行では429を受けても操作の重複を防ぐため自動再試行しません。OpenCodeは通常の一時障害と試行予算を共有し、250ms・500ms待機して最大2回再試行します（合計3試行）。再試行で成功すれば通常完了します。使用枠・クレジット・spend capの使い切り通知は再試行せず、直ちに`rate_limit_fallback.switch_chain`へ進みます。ツールイベントを観測せずに429が続く場合は再試行予算を消費してから同じ切り替え処理へ進みます。使い切りと429の両方を含む失敗は使い切りとして扱います。Copilotの`session.error`が月間クォータ切れ（`statusCode` 402、`errorType: quota`、`errorCode: quota_exceeded`のいずれか）を示す場合も使い切りとして扱い、再試行せず直ちに`rate_limit_fallback.switch_chain`へ進みます。切り替え先がなければ従来どおり停止します。再試行の設定項目はありません。429以外の既存の再試行条件は維持します。

## daemon worker pool

### Manager の GitHub アカウント

`daemon.manager_github_accounts` は Manager ID と gh のユーザー名の対応表です。`takt_list_managers` で ID と現在の `githubAccount` を確認できます。

```yaml
daemon:
  manager_github_accounts:
    manager-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa: nrslib
```

キーは実際の Manager ID に置き換えてください。

`takt_add_manager` の `githubAccount: "nrslib"`、設定ファイルの編集、Director の `takt_set_manager_github_account`（`managerId` と `githubAccount`）は同じ保存先を使います。ツールで `githubAccount: null` を指定するか対応表から ID を削除すると解除できます。workspace Manager は全リポジトリで1つのアカウントを使います。

変更・解除は同じ daemon の後続操作に反映されます。指定がなければ daemon の `GH_TOKEN`、`GITHUB_TOKEN` の順に使い、どちらもなければ gh の keyring で選択中のアカウントを使います。指定時は `gh auth token --hostname github.com --user <name>` で取得したトークンを担当操作の子環境だけに渡します。取得できない場合は別アカウントへ切り替えず操作を止め、ユーザー名と `gh auth login --hostname github.com` による対処方法を返します。TAKT がログインを代行することはありません。

割り当て時は github.com の SSH URL も操作の環境内で HTTPS に変換し、gh の credential helper で認証します。保存済みの remote URL は変更しません。

保存するのはユーザー名だけです。トークンを設定、リポジトリの `.takt`、ログ、通知、`.takt/.runtime/env.sh` に書きません。対象は github.com のローカル実行です。remote worker の `credentials.gh` は別設定です。

### Worker の設定

`daemon` はグローバルの `~/.takt/config.yaml` 専用です。`TAKT_CONFIG_DIR` を指定した場合は、そのディレクトリの `config.yaml` を使います。プロジェクト設定には置きません。導入手順は [worker pool ガイド](./worker-pool.ja.md)を参照してください。

```yaml
daemon:
  builtin_worker:
    concurrency: 1
  remote_worker:
    host: 127.0.0.1
    port: 54322
    credentials:
      git: ${WORKER_GIT_TOKEN}
      gh: ${WORKER_GH_TOKEN}
      providers:
        openai: ${WORKER_OPENAI_KEY}
```

| フィールド | 値と動作 |
|------------|----------|
| `daemon.builtin_worker.concurrency` | 0以上の安全な整数。全プロジェクトで共有する組み込み worker の上限。未指定なら共有上限を設けず、各プロジェクトの `concurrency` を使う。0なら組み込みでは実行しない |
| `daemon.remote_worker.host` | 待受アドレス。`remote_worker` を設定する場合は必須 |
| `daemon.remote_worker.port` | 必須の0〜65535の整数。0はOSが空きポートを選ぶため、固定の前段には通常固定ポートを使う |
| `daemon.remote_worker.credentials.git` | Git トークンの環境変数参照。タスク子環境の Git credential helper で使う |
| `daemon.remote_worker.credentials.gh` | gh トークンの環境変数参照。タスク子環境の `GH_TOKEN` と `GITHUB_TOKEN` に渡す |
| `daemon.remote_worker.credentials.providers` | 下表の provider 認証情報の環境変数参照 |

`remote_worker` を省略するとネットワーク待受は開始しません。組み込み上限を明示しても、プロジェクト側の `concurrency` を超えて実行しません。PRマージ用タスクと origin のないタスクは組み込み限定で、組み込み上限が0だと進みません。登録済み worker の名前と上限は daemon 側の `takt worker list` で確認し、登録・削除は [worker CLI](./cli-reference.ja.md#worker)で行います。登録一覧を YAML に直接書く設定はありません。

`port: 0` の実ポートは `~/.takt/daemon-logs/*.json` にある起動infoの `message` で確認できます。`TAKT_CONFIG_DIR` を指定した場合の保存先は `$TAKT_CONFIG_DIR/daemon-logs/*.json` です。`Daemon started (12345), worker port: 49152` のPIDを現在の daemon のPIDと照合してください。手動起動（`takt daemon --resident`）と自動起動の両方で記録されます。待受ホストと記録されたポートから worker の接続URLを作ります。たとえばホストが `127.0.0.1` で実ポートが `49152` なら `http://127.0.0.1:49152` です。localhost以外への接続にはHTTPSが必要です。リバースプロキシを使う場合は公開HTTPS URLを worker に指定し、daemon内部の待受ホストと実ポートへ転送します。公開ポートとログに記録された内部ポートは異なる場合があります。

配布対象の欄には `${ENV_NAME}` 形式の参照を書きます。daemon の環境変数を先に参照し、未設定なら割り当て先プロジェクトとグローバルの秘密ファイルを順に調べます。環境変数が空の場合も未設定時と同じ順序で秘密ファイルを調べます。秘密ファイルでは `daemon.remote_worker.credentials` 配下の対応する欄に値を書きます。値が未設定か8192バイトを超える場合は配布に失敗します。配布対象は daemon 設定で指定した欄に限ります。

| `providers` のキー | タスク子環境の変数 |
|--------------------|--------------------|
| `anthropic` | `ANTHROPIC_API_KEY` |
| `openai` | `OPENAI_API_KEY` |
| `gemini` | `GEMINI_API_KEY` |
| `google` | `GOOGLE_API_KEY` |
| `groq` | `GROQ_API_KEY` |
| `openrouter` | `OPENROUTER_API_KEY` |
| `copilot` | `COPILOT_GITHUB_TOKEN` |
| `kiro` | `KIRO_API_KEY` |
| `opencode` | `OPENCODE_API_KEY` |
| `cursor` | `CURSOR_API_KEY` |

配布値はタスクごとの子プロセス環境へ重ね、provider の対応する TAKT 認証設定にも適用します。明示した配布値を worker の既存認証より優先し、配布しない項目は worker の既存認証を使います。worker 自体や同時実行中の別タスクの環境は変更しません。接続トークンはタスク用認証と別で、子プロセスへ渡しません。Git トークンは origin URL や保存 Git config に埋め込まず、割り当ての origin と protocol・host が一致する要求に使います。

リモートタスクで使う MCP サーバーの認証値は `${MCP_TOKEN}` などの環境変数参照で指定し、参照先の変数は worker 側で設定します。HTTP・SSE の認証ヘッダーでは `${env:MCP_TOKEN}` も使えます。認証値を直接書くと、daemon はリモートタスクの入力を保存する前に拒否します。

daemon 設定は起動時に読むため、変更後は `takt daemon stop` で停止してから起動し直します。配布元の環境変数を変更した場合も、起動サービスへ反映して再起動してください。登録削除では配布済み Git トークンは失効せず、必要な失効は GitHub 側で行います。

## Caccia レビューループ

`caccia` は `~/.takt/config.yaml` と `.takt/config.yaml` のどちらにも設定できます。

```yaml
caccia:
  enabled: false          # PR 公開後の自動 Caccia と明示効果のレビュー待機を有効化
  wait_timeout_ms: 1800000 # 初回レビューとPush後の各コミットのレビューを待つ上限（ミリ秒）
  max_iterations: 3       # 修正と再レビューの最大反復回数
  workflow: caccia        # 各スレッド群の判断と修正に使う workflow
```

`caccia` 効果は `enabled: true` の場合だけ CodeRabbit を待ちます。無効ならレビューを待たずに `outcome: skipped` と `skipReason: config_disabled` を返します。単独実行の `takt caccia <PR番号>` はこのフラグに関係なく利用できます。既定値は無効、1,800,000 ミリ秒、3 回、workflow `caccia` です。project に `caccia` ブロックがある場合は global のブロックより優先し、省略した項目には上記の既定値を適用します。`workflow` に workflow 識別子を指定するとビルトイン workflow を差し替えられます。

同じ `enabled` は worktree タスクの `auto_pr` と Pipeline の `--auto-pr` による PR 作成・更新成功後の自動 Caccia も制御します。PR 公開失敗、PR がない場合、goal 管理タスク、GitHub 以外では後処理の Caccia を実行しません。実行した workflow に呼び出し先も含めて `caccia` system 効果がある場合、または `merge.auto_start: true` で選択されたマージ用 workflow に同じ効果がある場合も後処理を抑止します。それ以外は Caccia が完了してからマージ用 workflow を起動します。step 名や指示文の文字列は効果として扱いません。

GitHub の PR head と開始時のクローン HEAD が不一致なら、効果は実行前に2秒間隔で PR 情報を再取得し、取得時間を含めて最大60秒待ちます。PR 情報の取得中に異なる head を観測した場合も同じ期限内で再取得します。期待 SHA と一致した場合だけ続行し、期限まで不一致なら期待 SHA と最後に観測した SHA を含む `error` を返します。最後の観測が不整合だった場合は食い違った両方の SHA も示します。認証失敗など他の取得例外、PR の識別情報変更、中断は直ちに失敗とします。実行文脈と push 記録先がある場合はスキップ記録前にも適用するため、無効・未設定でもこの照合を待つことがあります。この待機は固定値で、レビュー待機の `wait_timeout_ms` では変更されません。

`wait_timeout_ms` は初回と各 Push 後のレビュー待機期限で、再依頼もこの期限に含みます。レビュー制限通知の再試行時刻が期限より前なら到来時に一度だけレビューを依頼し、期限以降なら直ちにスキップします。制限通知を受けた後、レビューが期限までに完了しなければスキップします。制限通知を受けずに期限に達した場合は初回待機をスキップし、Push 後の待機をエラーとします。単独コマンドはいずれも非ゼロで終了し、system 効果は失敗を `success: false` と `error` で返し、workflow のルールで分岐します。

## プロジェクト設定

`.takt/config.yaml` でプロジェクト固有の設定を行います。このファイルはプロジェクトディレクトリで初めて TAKT を使用した際に作成されます。

```yaml
# .takt/config.yaml
provider: claude-sdk              # このプロジェクトの provider 上書き
model: sonnet                 # このプロジェクトのモデル上書き
auto_pr: true                 # worktree 実行後に PR を自動作成
concurrency: 2                # このプロジェクトでの takt run / takt watch 並列タスク数（1-10）
auto_requeue_max_attempts: 1  # takt run / takt watch 中の失敗 workflow task 自動 requeue 上限（非負整数）
ignore_exceed: false          # takt run / takt watch で --ignore-exceed 相当を適用
# base_branch: main           # クローン作成のベースブランチ（グローバルを上書き、デフォルト: リモートのデフォルトブランチ）

# プロジェクト固有の assistant 設定
# assistant:
#   formal_spec:
#     mode: 'Y/n'               # global の Alloy／Quint モードだけを上書き
#     comments: false           # 形式仕様は維持し、意味コメントの強制指示だけを外す
#   init_files:
#     # project config 専用。インタラクティブ assistant モードの初期コンテキストファイル
#     - docs/assistant-context.md
#     - .takt/assistant-notes.md

# provider 固有オプション（legacy のプロジェクト既定値。runtime モードでは runtime.yaml の profile が所有）
# codex / claude / claude_terminal / cursor / copilot / kiro / devin / pi も
#   guards.call_timeout_ms（未指定時 60 分）を利用できます。
# provider_options:
#   codex:
#     network_access: true
#   opencode:
#     variant: high
#     skills:
#       enabled: false
#     allowed_tools: [read, glob, grep, bash, websearch, webfetch]
#     guards:
#       profile: standard
#       model_profiles:
#         "opencode/big-pickle": minimal
#         "lmstudio/*": standard
#       call_timeout_ms: 3600000
#       event_limit: 500000
#       text_byte_limit: 1048576
#       reasoning_byte_limit: 4194304
#   kiro:
#     agent: my-default-agent
#     effort: medium
#     mode: spec          # Kiro CLI V3 エージェントモード: default または spec（この例のように agent を指定すると無視される）
#   pi:
#     extensions: [npm:pi-fff]
#     no_skills: true
#   deepseek_harness:
#     base_url: http://127.0.0.1:8787/v1
#     max_tokens: 4096
#     request_timeout_ms: 3600000
#     shutdown_timeout_ms: 1000
# #   claude_terminal:
#     backend: tmux
#     timeout_ms: 900000
#     keep_session: false
#     transcript_poll_interval_ms: 500

# provider 固有パーミッションプロファイル（プロジェクトレベルの上書き）
# provider_profiles:
#   codex:
#     default_permission_mode: full
#     step_permission_overrides:
#       ai_review: readonly

```

### Pi provider の設定とツール権限

Pi は TAKT のプロセス内で動作します。Pi CLI のグローバル `settings.json` は読み込まれないため、使用する model と thinking level は TAKT の設定で指定してください。

Pi の `codemode` 拡張は既定で読み込まれます。明示的な `allowedTools` を使う場合は、`codemode` を含めると利用できます。空の一覧はすべてのツールを拒否します。`codemode` から呼ぶツールにも同じ permission mode と許可一覧が適用されます。これらの権限設定は OS サンドボックスの代わりにはなりません。

legacy `config.yaml` では model と thinking level を別々に指定します。

```yaml
# ~/.takt/config.yaml または .takt/config.yaml
provider: pi
model: provider/model
provider_options:
  pi:
    thinking_level: high
```

runtime モードでは Pi profile の `provider.profiles.<name>.options` に `thinking_level` を指定します。workflow YAML には provider、model、provider option を定義できません。

thinking level は `provider_options.pi.thinking_level` または `TAKT_PROVIDER_OPTIONS_PI_THINKING_LEVEL` で指定します。値は `off`、`minimal`、`low`、`medium`、`high`、`xhigh`、`max` から選び、省略時は `medium` です。`model: provider/model:high` と書いた場合、`:high` は thinking level ではなく model ID の一部として扱われます。

以前 `model: pi/...:high` を thinking level の指定に使っていた場合は、model reference から `:high` を削除し、代わりに次の option を設定してください。

```yaml
provider_options:
  pi:
    thinking_level: high
```

Pi の認証には Pi SDK の credential store または provider 固有の環境変数を使います。拡張機能の指定と読み込み制御については[Pi のリソース読み込み](#pi-のリソース読み込み-extensions-no_)を参照してください。

### provider の無応答時間と OpenCode の実行上限

`guards.call_timeout_ms` は provider から応答や tool event が届かない時間の上限です。値は 60,000〜86,400,000 ms、既定は 3,600,000 ms（60分）です。event が届くたびに待機時間を数え直すため、実行全体を60分で打ち切る設定ではありません。`codex`、`opencode`、Claude 系、`cursor`、`copilot`、`kiro`、`devin`、`pi` に適用されます。旧 `claude_terminal.timeout_ms` はこの設定がない場合に使われます。

OpenCode の `provider_options.opencode.guards.profile` は既定で `standard` です。`minimal` はヒューリスティックなループ検出を無効にしますが、時間と出力量の上限は維持します。model ごとに変更する場合は `model_profiles` を記述順に評価し、`*` をワイルドカードとして使えます。global と project で個々の guard 設定は統合されますが、`model_profiles` は優先度が高い map 全体に置き換わります。

OpenCode の `event_limit` は既定で 500,000、`text_byte_limit` は 1 MiB、`reasoning_byte_limit` は 4 MiB です。`event_limit` は `TAKT_OPENCODE_STREAM_EVENT_LIMIT` でも上書きできます。tool の実行中は通常の無応答判定を一時停止し、終了通知が届かない場合は `call_timeout_ms` の6倍で `PART_TIMEOUT` になります。

`guards.*` と `TAKT_PROVIDER_OPTIONS_*` に指定する上限には正の整数を使ってください。`TAKT_OPENCODE_*` の一時上書きに不正な値を指定した場合は既定値が使われます。旧 `TAKT_OPENCODE_TOOL_ERROR_BUDGET`、`TAKT_OPENCODE_TOOL_SIGNATURE_ABSOLUTE`、`TAKT_OPENCODE_TOOL_SIGNATURE_REPEATS`、`TAKT_OPENCODE_TOOL_SUCCESS_REPEATS`、`TAKT_OPENCODE_TOOL_RESULT_STAGNATION_REPEATS` は設定から削除し、`guards` に移行してください。

### プロジェクト設定フィールドリファレンス

プロジェクトの `.takt/config.yaml` では、`language`、`provider_routing`、`runtime` など多くのグローバル設定を上書きできます。共通キーの意味は[グローバル設定フィールドリファレンス](#グローバル設定フィールドリファレンス)を参照してください。`logging`、通知設定、API キー、CLI パスなどのグローバル専用キーはプロジェクト設定に書けません。次の表にプロジェクト専用キーと主な上書きキーを示します。

| フィールド | 型 | デフォルト | 説明 |
|-----------|------|---------|------|
| `provider` | `"claude"` \| `"claude-sdk"` \| `"claude-headless"` \| `"claude-terminal"` \| `"codex"` \| `"opencode"` \| `"deepseek-harness"` \| `"pi"` \| `"cursor"` \| `"copilot"` \| `"kiro"` \| `"devin"` \| `"mock"` | - | 具体 provider の上書き |
| `model` | string | - | モデル名の上書き（provider にそのまま渡される） |
| `submodules` | `"all"` \| string[] | - | プロジェクト専用。共有クローンで初期化する submodule。`"all"` または明示パスリスト（ワイルドカード不可） |
| `with_submodules` | boolean | - | プロジェクト専用。`submodules: "all"` 相当の旧 boolean 設定。`submodules` を推奨 |
| `allow_git_hooks` | boolean | `false` | TAKT 管理の auto-commit 時に git hooks を許可 |
| `allow_git_filters` | boolean | `false` | TAKT 管理の auto-commit 時に git filter を許可 |
| `auto_pr` | boolean | - | worktree 実行後に PR を自動作成 |
| `caccia` | object | 無効 | CodeRabbit レビューループ設定（上記参照） |
| `draft_pr` | boolean | `false`（global 設定由来） | 自動作成する PR を draft として作成 |
| `concurrency` | number (1-10) | `1`（global 設定由来） | `takt run` / `takt watch` の並列タスク数。daemon のゴールタスクではこのプロジェクトの上限 |
| `auto_requeue_max_attempts` | 非負整数 | `0`（global 設定またはデフォルト由来） | `takt run` / `takt watch` 中に失敗した workflow task を自動 requeue する上限回数。`0` で無効 |
| `ignore_exceed` | boolean | `false`（global 設定またはデフォルト由来） | `takt run` / `takt watch` の iteration 上限無視を設定します。CLI で `--ignore-exceed` を指定した場合は CLI 指定が優先されます |
| `base_branch` | string | - | クローン作成のベースブランチ（グローバルを上書き、デフォルト: リモートのデフォルトブランチ） |
| `assistant.init_files` | string[] | - | project config 専用のインタラクティブ assistant 初期コンテキストファイル。パスは project root 相対で指定します。絶対パス、project root 外へ解決されるパス、`.env*` / `.npmrc` / `.pypirc` / `.netrc` / `*.pem` / `*.key` / `.git/**` などの機密ファイルパターンは拒否されます。存在しないパス、ディレクトリ、読めないファイルは分かるエラーになります。最大16ファイルまで指定でき、1ファイルは256KiB、合計本文は1MiBまでです。未設定または空の場合、`CLAUDE.md`、`AGENT.md`、`AGENTS.md`、`TAKT.md` などは自動探索されません。assistant の provider/model だけを制御する `takt_providers.assistant` とは別設定です。 |
| `assistant.formal_spec` | boolean \| `"Y/n"` \| `"y/N"` \| object | mode `"y/N"`、comments `true`（global 設定またはデフォルト由来） | 要件を Alloy／Quint の両方の記法でも表現するガイダンスを追加するプロジェクト上書きです。object 形式では `mode`、`comments`、`model_check_timeout_seconds` を独立して指定でき、未指定フィールドは global またはデフォルトへフォールバックします。`comments: false` は自然言語の意味コメント指示だけを外し、形式仕様の量・要件網羅・構文と正確性の指示は維持します。`"Y/n"`／`"y/N"` への回答はセッション内だけで保持し、会話の再開時には改めて解決します。ACP と非 TTY では質問せず設定の既定回答を採用します。Gherkin のガイダンスは開発・実装タスクにだけ適用されます。廃止済みの `assistant.gherkin` は警告後に無視され、変換・永続化・ファイル更新は行いません。 Manager は対話の `/verify` で、質問せずこのモードの既定回答を使います。Manager と Director の登録案を検査するときは「Quint で検証」を選びます。 |
| `provider_options` | object | - | provider 固有オプション |
| `provider_profiles` | object | - | provider 固有のパーミッションプロファイル |
| `vcs_provider` | `"github"` \| `"gitlab"` | 自動検出 | VCS プロバイダー（グローバル設定と自動検出を上書き） |
| `takt_providers` | object | - | TAKT 内部プロバイダー上書き。project の `takt_providers.assistant` は global assistant provider/model を上書きし、assistant 会話（インタラクティブモードの計画会話、既存タスクへの追加指示 (instruct)、リトライ対話）と、OpenCode の report retry 失敗後の Report phase fallback に使われます。project と global の assistant がどちらも未設定の場合、Report phase fallback は無効で、top-level `provider` / `model` は暗黙 fallback として使われません。 |
| `workflow_mcp_servers` | object | - | MCP サーバートランスポートポリシー（グローバルを上書き） |
| `workflow_arpeggio` | object | - | Arpeggio カスタムコードポリシー（グローバルを上書き） |
| `workflow_runtime_prepare` | object | - | ランタイム prepare ポリシー（グローバルを上書き） |
| `workflow_command_gates` | object | - | legacy workflow YAML command quality gate ポリシー（グローバルを上書き） |
| `workflow_machine_checks` | object | - | global/project custom command 機械検査ポリシー（project の明示値が global を上書き） |
| `workflow_system_commands` | object | - | workflow の system command input を許可するポリシー |
| `sync_conflict_resolver` | object | - | sync conflict resolver ポリシー（グローバルを上書き） |
| `observability` | object | - | プロジェクトレベルの OpenTelemetry opt-in 上書き。`enabled` で SDK を初期化し、`monitor` は workflow metric を `.takt/runs/<run>/monitor.json` に出力し、`session_log_exporter` は span 由来の shadow session log を出力します。`usage_events_phase` は phase 粒度の usage events を `.takt/runs/<run>/logs/<session>-usage-events.phase.jsonl` に出力します。`enabled: true` と `OTEL_EXPORTER_OTLP_ENDPOINT` が揃うと、TAKT は標準の `OTEL_EXPORTER_OTLP_*` 環境変数で span と metric も OTLP 送信します。TAKT 独自の OTLP config キーはありません。 |

プロジェクト設定の値は両方が設定されている場合にグローバル設定を上書きします。

### task 実行設定の環境変数上書き

`auto_requeue_max_attempts` と `ignore_exceed` は
`TAKT_AUTO_REQUEUE_MAX_ATTEMPTS` / `TAKT_IGNORE_EXCEED` でも設定できます。
これらの値は env 対応の他の task 実行設定と同じ優先順位で解決されます。

1. 環境変数
2. プロジェクト `.takt/config.yaml`
3. グローバル `~/.takt/config.yaml`
4. デフォルト

`TAKT_AUTO_REQUEUE_MAX_ATTEMPTS` は数値に変換した後、非負整数である必要があります。
数値でない値、負数、整数でない値は設定の検証でエラーになります。
`TAKT_IGNORE_EXCEED` は `true` または `false` のみ受け付け、それ以外の値は設定の検証で
エラーになります。

## Alloyの並列実行とJVM設定

次の環境変数を検証開始時に読み取ります。YAMLの設定キーではありません。Quintだけの検証には適用しません。

| 環境変数 | 既定値 | 入力形式 |
|----------|--------|----------|
| `TAKT_ALLOY_CONCURRENCY` | `2` | 正の安全な整数。`1`で順次実行 |
| `TAKT_ALLOY_HEAP` | `4g` | 正の整数と小文字の単位`k`・`m`・`g` |
| `TAKT_ALLOY_STACK` | `64m` | 正の整数と小文字の単位`k`・`m`・`g` |

未指定時だけ既定値を使い、空文字列や不正値は変数名を含むエラーになります。設定値は検証1回の間で固定されます。Alloyのコマンド列挙と各コマンドのJVMには、既定で`-Xmx4g -Xss64m`を渡します。上書きすると指定値だけを渡します。

```bash
TAKT_ALLOY_CONCURRENCY=1 TAKT_ALLOY_HEAP=2g TAKT_ALLOY_STACK=128m takt
```

メモリが不足する場合はヒープ上限を下げるか、同時実行数を1にしてください。上記のTAKT専用設定でJVM引数を変更できます。`JAVA_TOOL_OPTIONS`だけでこれらの値を上書きしないでください。

`assistant.formal_spec.model_check_timeout_seconds`はAlloyの各コマンドに個別に適用されます（既定900秒）。全体の上限時間は設けず、時間切れや失敗があっても残りを実行します。空いた枠には次のコマンドをすぐに投入します。各コマンド結果の`timedOut: true`が時間切れを示します。

検証の失敗・エラー・時間切れでは`.takt/runs/verify-*/`の仕様とログを保持し、保存先を結果メッセージに表示します。保持したディレクトリは自動掃除の対象外です。不要になったら手動で削除してください。成功時は結果の解釈が終わってから削除します。

保持マーカーの書き込みに失敗した場合は所有権マーカーを保持マーカーへ移動し、保存先と書き込みエラーを通知します。移動にも失敗した場合は所有権マーカーを残し、保持を確定できない旨と保存先、両方のエラーを通知します。残った所有権マーカーは所有するNodeプロセスの終了後もディレクトリを自動掃除から保護します。必要な成果物を手動で退避してください。

## 機械検査のポリシーと override

global `~/.takt/checks/` または project `.takt/checks/` で定義した custom command executor は既定で無効です。legacy command gate とは独立に、global または project config で許可します。

```yaml
workflow_machine_checks:
  custom_scripts: true
```

project の明示値（`false` を含む）は global より優先されます。`TAKT_WORKFLOW_MACHINE_CHECKS_CUSTOM_SCRIPTS=true|false` はファイル値より優先され、root object は `TAKT_WORKFLOW_MACHINE_CHECKS={"custom_scripts":true}` でも指定できます。許可なしの global / project custom command 参照は、step fragment や config override 由来でも workflow 読み込み時に失敗します。builtin check にはこの許可は不要です。相対指定の実行ファイルパスと `cwd` は実行時の ProjectRoot を基準に解決するため、global 定義でも各 project の `./scripts/...` を利用できます。実行ファイルと `cwd` は ProjectRoot 外も指定できます。

`~/.takt/config.yaml` と project `.takt/config.yaml` の両方で、共通および step 固有の検査を指定できます。この例では `.takt/checks/project/` に `project/lint` と `project/existing-script` を定義し、カスタムスクリプトを有効にしておきます。

```yaml
workflow_overrides:
  machine_checks:
    - uses: project/lint
      enforcement: required
      max_attempts: 3
      on_exhausted: abort
  machine_checks_edit_only: true
  steps:
    implement:
      machine_checks:
        - uses: project/existing-script
          enforcement: advisory
```

merge は additive で、global 共通 → global step → project 共通 → project step → step fragment → workflow step の順です。同じ `uses` ID を複数層で使うと、黙った重複排除ではなく読み込み時の重複エラーになります。共通一覧は parallel の子を含む対応する agent step だけが継承し、parallel 親と arpeggio 親は継承しません。これらの非対応の親に workflow で直接宣言する場合と step 固有で明示する場合は、従来どおりエラーです。system と workflow_call step でも global / project の step 固有指定を拒否し、共通一覧は継承しません。`machine_checks_edit_only` は、その層の共通一覧だけを `edit: true` step に限定し、step 固有の指定は除外しません。legacy の `quality_gates_edit_only` とは独立です。binding の `enforcement`、`max_attempts`、`on_exhausted` は外部定義の default を上書きします。`on_exhausted` の既定は `abort` で、`continue` は未解消の FAIL 証跡を保持したまま上限到達後に継続します。advisory binding に `max_attempts` と `on_exhausted` は指定できません。persona 単位の `machine_checks` はありません。実行・証跡・外部定義 schema は[ワークフロー](workflows.ja.md#外部定義の機械検査machine_checks)を参照してください。

TAKT は明示指定を解決した後で、対応する編集ステップに同梱の `ai-antipattern/empty-catch` を追加します。`edit` を省略して `required_permission_mode: edit` を指定するステップと、パートで編集モードを宣言する Team Leader も対象です。プロジェクトやグローバルの設定がなくても `advisory` で動作します。同じ ID の明示指定がそのステップに適用される場合、既定分は追加されません。明示指定が `required` の場合、`FAIL` 後の再試行と上限到達後の扱いは `max_attempts` と `on_exhausted` に従います。明示指定同士の重複は引き続き読み込みエラーになります。Team Leader の継承、対象言語、結果の見方は[ワークフロー](workflows.ja.md#外部定義の機械検査machine_checks)を参照してください。

legacy `quality_gates` の文字列は AI への完了指示のままです。`type: command` と `workflow_command_gates.custom_scripts` は後方互換のために維持しますが、新しい機械検査には `machine_checks` を使ってください。

## workflow の system command input を許可するポリシー

既定は無効です。projectの明示値（`false`を含む）はglobalより優先されます。projectで未指定の場合はglobalの値を使います。未許可のcommand inputを含むworkflowは読み込み時にエラーになります。`workflow_command_gates.custom_scripts`とは独立しています。

```yaml
workflow_system_commands:
  custom_scripts: true
```

`TAKT_WORKFLOW_SYSTEM_COMMANDS_CUSTOM_SCRIPTS=true`

この環境変数はprojectとglobalの設定より優先され、`false`の場合はprojectが`true`でも許可されません。

別cloneでの実行にも元のproject設定を使います。各実行で許可を解決し、rootと子workflowへ同じ値を渡します。`wait`中は再解決しません。

pipeline または対話モードが現在のディレクトリに PR をチェックアウトする場合は、切り替え前の設定から許可を決めます。対話セッションでは Issue に切り替えた後も同じディレクトリでこの許可を使います。PR が追加した project 設定だけでは許可されません。

## clone でのリポジトリの指定

`worktree: true` のタスクは `origin` リモートのない clone で動くため、そこでは `gh` や `glab` が git リモートからリポジトリを特定できません。[`repository_identity: true`](workflows.ja.md#repository_identity) を宣言した workflow では、TAKT がプロジェクトルートの `origin` を読み、その workflow のエージェントのステップ、コマンドの品質ゲート、system の `command` 入力にリポジトリを渡します。宣言がなければ何も渡さないので、リポジトリを操作しない workflow はそのままです。

- GitHub: `GH_REPO=HOST/OWNER/REPO`。gh の既定のホストが `github.com` とは限らないため、`github.com` でもホストを必ず付けます。`GH_ENTERPRISE_TOKEN` または `GITHUB_ENTERPRISE_TOKEN` が設定されているときは、`GH_HOST` が同じホストを指す場合に限って GitHub Enterprise Server のホストを付けます。呼び出し側がそのトークンのために設定していないホストへ、トークンを向けないためです。
- GitLab: `GITLAB_REPO=SCHEME://HOST/GROUP/.../PROJECT`。スキームは origin のものです（`http` は `http` のまま、ssh の origin は `https`）。`GITLAB_TOKEN`、`GITLAB_ACCESS_TOKEN`、`OAUTH_TOKEN`、`JOB_TOKEN` のいずれかが設定されているときは、`GITLAB_HOST`（または `GITLAB_URI` / `GL_HOST`）が同じスキーム、ホスト、実効ポート（`http` は 80、`https` は 443。スキームのない値は `https` とみなします）を指す場合に限って付けます。トークンを設定したホストとは別のホストを TAKT が指定しないようにするためです。比較するのは環境変数だけで、glab はプロトコルと API のホストを、これらの変数のスキームではなく自身の設定（`api_protocol`、`api_host`）から決めます。TAKT はその設定を見られません。
- リポジトリは常にプロジェクトルートの `origin` で、ホストは通常の DNS 名（または角括弧付きの IPv6 アドレス）でなければなりません。それ以外は無視します。`origin` が fork で、`gh repo set-default` で upstream を選んでいる場合、TAKT はその選択（`remote.<name>.gh-resolved`）を読まず、fork を指定してしまいます。その場合は `GH_REPO` を自分で設定してください。設定した値はそのまま渡されます。

利用者がすでに設定している変数は上書きしません。リモートや認証情報は追加せず、URL に含まれるユーザー名やトークンも使いません。`repository_identity` のない workflow、プロジェクトルートで動くタスク、`origin` がないか URL として認識できない場合、プロバイダーが分からない場合は何も追加しません。system の `command` 入力は `HOME` なしで動くため、そこでの `gh` / `glab` には別途認証が必要です。

プロバイダーは `vcs_provider` が設定されていればそれ（プロジェクトがグローバルを上書き）を使い、なければ `origin` のホスト名から検出します。`github.com` は GitHub、`gitlab.com` は GitLab です。`*.ghe.com` の GitHub Enterprise Cloud、GitHub Enterprise Server、セルフホストの GitLab など、それ以外のホストは検出しないので、`vcs_provider` を設定してください。`origin` のホストが ssh 専用のホスト（`ssh.github.com`、`altssh.gitlab.com` など）や `~/.ssh/config` の別名（`github.com-work` など）で、Web や API を提供していない場合は、`vcs_provider` を設定しても正しい値になりません。`GH_REPO` / `GITLAB_REPO` を自分で設定してください。設定した値はそのまま渡されます（上記のとおり）。

## 環境変数上書き

ほとんどの設定キーは `TAKT_` に設定キーパスをアンダースコア区切り・大文字化して続けた環境変数で上書きできます。`logging.debug` は `TAKT_LOGGING_DEBUG`、`telemetry.routing_decisions` は `TAKT_TELEMETRY_ROUTING_DECISIONS` になります。よく使う例: `TAKT_PROVIDER`、`TAKT_MODEL`、`TAKT_CONCURRENCY`、`TAKT_LOGGING_DEBUG`、`TAKT_TELEMETRY_ROUTING_DECISIONS`、`TAKT_OBSERVABILITY_ENABLED`。環境変数の値は対応するファイルの値を上書きし、キーを持つ層で適用されます。グローバル専用キー（例: `logging`、`disabled_builtins`）はグローバル `~/.takt/config.yaml` 層で、プロジェクト上書き可能キー（例: `concurrency`、`telemetry.routing_decisions`）はプロジェクト `.takt/config.yaml` 層でも解決されます。

設定キー上書きとは別に、`TAKT_NOTIFY_WEBHOOK` には Slack Incoming Webhook URL を設定できます。設定すると、pipeline 完了時と `takt run` のタスクバッチ完了時（run summary）に Slack へ通知が送信されます。manager の有効なゴール通知にも同じ Webhook を使用します。

## ゴールの完成方式

`manager.main_merge` は、プロジェクトの `.takt/config.yaml` またはグローバルの `~/.takt/config.yaml` で指定します。
プロジェクトの値がグローバルの値より優先されます。
どちらにも指定がなければ `approve` です。

```yaml
manager:
  main_merge: approve
```

- `approve`（既定）: 完成申請で PR を作成します。manager が `takt_merge_goal_pr` の `until: prepare` で仕上げて、人のマージを待ちます。
- `auto`: 完成申請で PR を作成します。manager が `until: merge` でマージまで進めます。
- `branch`: PR は作りません。`origin` があればゴールブランチだけを push し、無ければ push しません。取り込み先は変えず、`completion.targetSha` は確認済みの SHA です。
- `local`: PR は作らず、push もしません。確認済みの SHA を手元の取り込み先へマージし、`completion.targetSha` はマージ後の取り込み先の SHA です。取り込み先がいずれかの作業コピーでチェックアウトされているか、マージが衝突すると、取り込み先を変えずに止まります。

`approve` と `auto` では、人の明示的なマージ指示も `until: merge` を使います。
この2方式は手元への直接マージを行わず、PR 作成に失敗しても時間・回数による自動再試行をしません。

`branch` と `local` は、完成申請の成功でゴールが完成します。
設定を変更する前のゴール PR マージタスクが待機中または実行中の場合は、そのタスクが終了するか取り除かれたあとに完成申請をやり直してください。
`humanChecks` は省略でき、渡すと完成の記録に残り、完成の通知に載ります。
`branch` で push に失敗すると、ゴールは完成せず、理由を作業記録と `blocked` 通知に残します。
blocked の応答にも、同じサニタイズ済みの理由を `reason` として返し、blocked 通知を無効にしていても返します。

`until: prepare` は `merge.prepare_workflow`（未設定なら `merge-prepare`）を使います。`until: merge` は `merge.workflow`（未設定なら `merge-review-fix-simple`）を使い、manager はワークフロー名を指定しません。`merge.prepare_workflow` はこの manager の操作だけに適用され、`takt merge` の workflow 選択は変わりません。`merge.auto_start` は通常タスクの PR 公開後の起動を制御し、ゴール PR は manager が明示的にタスクを積みます。

## 成果のまとめ

`~/.takt/config.yaml` またはプロジェクトの `.takt/config.yaml` に `pr_summary` を設定します。プロジェクトにこのブロックがあれば、プロジェクト側が優先されます。省略した項目には以下の既定値を使います。

```yaml
pr_summary:
  enabled: true
  publish: text
```

TAKT が作成した PR と、PR を作成せず成功した `takt run` のまとめを `.takt/summaries/` に HTML で保存します。Web UI または保存先から開けます。ゴールの PR のまとめはゴール詳細からも開けます。生成を止めるには `enabled: false` を指定します。

| `publish` | PR 本文に載せる内容 |
|-----------|------------------|
| `text` | 受け入れ条件ごとの結果と手元のまとめの開き方 |
| `text_and_diagram` | 文と Mermaid の図 |
| `text_diagram_and_images` | 文と Mermaid 図に加え、添付機能が使える場合は撮影したスクリーンショットを公開します。 |
| `none` | 手元だけに保存します。すでに公開した要点は次回のまとめ更新時に取り除きます。 |

エビデンスを収集するには元プロジェクトの `.takt/config.yaml` を設定します。`screenshot` と `recording` は任意です。指定したコマンドを実行するには、そのプロジェクトで `custom_scripts: true` を設定します。コマンドは照合済みコミットの作業コピー、または成功したローカル run の作業コピーで動きます。

```yaml
pr_summary:
  custom_scripts: true
  publish: text_diagram_and_images
  screenshot:
    command: { executable: sh, args: [scripts/preview-for-summary.sh] }
    ready_url: http://127.0.0.1:4173/
    pages:
      - url: http://127.0.0.1:4173/
        mask: ["[data-private]"]
  recording:
    cli: { executable: node, args: [examples/cli-demo.mjs] }
    tui: { executable: node, args: [examples/tui-demo.mjs] }
```

PR の撮影時は、照合済みコミットから新しい detached worktree を作成します。元の作業コピーにある Git 管理外の依存関係やビルド成果物は引き継がれません。依存関係を準備してプレビューを起動するスクリプトをコミットし、上の設定から指定してください。次の例は npm の `build` と `preview` スクリプトを使います。

```sh
set -e
npm ci
npm run build
exec npm run preview
```

依存関係の準備とビルドも20秒の起動待ち時間に含まれます。

撮影には Playwright と Chromium が必要です。TAKT はシステムの `ps` と `lsof` を使って、準備確認 URL と撮影ページの接続先が起動したアプリであることを照合します。照合できない場合は理由を記録して撮影を省略します。`ready_url` の応答を待ち、`mask` で指定した要素を覆って PNG に保存し、アプリを停止します。録画には asciinema 3 と自動で終了するデモコマンドが必要です。手元の `.cast` ファイルは `asciinema play` で再生できます。ツール不足や収集の失敗は保存したまとめに表示されます。起動コマンドには環境を限定し、一時ホームディレクトリを渡します。

閲覧者に見せてよいページとデモ出力を選んでください。録画は手元のまとめに保存します。画像付き公開ではマスク済み画像を対象 PR や MR の閲覧者に共有します。GitHub では PR 添付に対応した `gh` が必要です。GitLab の非公開・内部プロジェクトではアップロードファイルの認可確認が必要です。

## Manager による各 step の確認

ゴールタスクでは既定で各 step の完了時に専任の判定エージェントが結果を確認します。並列実行では合流前に各子の結果も確認対象に含めます。ゴールの目的、対象外の事項、受け入れ条件、制約と担当タスクを基準にします。必要な調査や関連不具合の修正は許容し、レビュー指摘の採否は再裁定しません。裁定の採否が入力から確認できなければ、採否に依存する介入は保留します。ゴールのないタスクは対象外です。

リモート実行では worker が完了結果を送り、daemon 側のプロジェクトで割当を検証して判定します。是正には既存の追加指示の配送経路を使います。接続には従来どおり同じバージョンの TAKT が必要です。実行開始時に完了通知が有効でなかったタスクでは判定しません。

明白な逸脱が続く場合だけ根拠と是正指示をゴールの作業記録に残し、実行中の run に追加指示を送ります。最終 step などで run が終了していれば記録だけを残します。判定中に別の step が完了した場合は次の判定でその結果も踏まえます。

判定には Manager と同じ assistant のモデル設定を使います。隔離された構造化出力に対応するプロバイダーが必要です。通常は step ごとに追加のモデル利用料が発生します。判定中に届いた結果は次の呼び出しでまとめて確認します。各結果の本文は先頭 8 KiB までです。次の step や人との会話は判定を待ちません。判定の呼び出しに失敗した場合は、同じ結果を使って 1 回だけ再試行します。再試行を含む判定の制限時間は 60 秒です。ワークフロー終了時は最大 15 秒待ちます。最後の 1 秒は記録用に確保し、判定を取得できなかった場合は介入せずに対象のステップ名と警告をゴールの作業記録に残します。実行がキャンセルされた場合や保存が期限に間に合わない場合は記録されません。

確認用の指示だけを差し替えるには `.takt/runtime.yaml` または `~/.takt/runtime.yaml` に本文を書きます。空白だけの値は設定エラーです。プロジェクトの設定がグローバルの設定に優先します。どちらにも本文がなければ、プロジェクト、グローバルの順に `facets/instructions/manager-step-review.md` を探します。ファイルが見つからなければ TAKT の既定の指示を使います。通常の Manager 会話の指示は変わりません。

```yaml
version: 1
manager:
  prompt:
    event:
      step-end: |
        合意した対象外の作業に踏み込んだ事実がある場合だけ correct を選び、
        evidence に根拠、correction に短い是正指示を書いてください。
        前回の指示（lastCorrection）に対応して逸脱が解消したと確認できたら resolved を選び、
        evidence に解消の根拠を書いて correction を空にしてください。
        判断保留を含むその他の場合は continue を選び、両欄を空にしてください。
```

## ゴール PR の最終レビュー

`manager.final_review` をプロジェクトの `.takt/config.yaml` またはグローバルの `~/.takt/config.yaml` に指定します。既定では無効です。プロジェクトに指定するとブロック全体がグローバルの設定に優先します。

```yaml
manager:
  final_review:
    enabled: true
    # persona: coding-reviewer
    # instruction: review-merge-quality
    # policy: [review]
    # knowledge: [architecture]
```

`enabled: true` にすると、読み取り専用のサブエージェントが新しいセッションでゴールの要求と PR の累積差分を照合します。CI の合否は従来どおりワークフローが確認します。承認が得られるまで準備完了の通知と `merge_pr` を止めます。否決、判断保留、実行失敗の場合は理由を Manager に返し、結果を `unresolved` とします。同じ PR の同じ head では承認を再利用します。head、差分の起点、要求、レビュー指示、モデル設定のいずれかが変わると再判定します。

独自の `merge.prepare_workflow` でも、最終レビューを有効にすると準備完了コメントの投稿前に PR の状態と CI を確認します。ワークフロー自体に待機処理がなくても、CI が未完了または失敗していれば投稿を止めます。CI 対象なしと判定した場合や `merge.ci: skip` を明示した場合は CI 通過を求めません。

準備完了コメントの投稿前に最終レビューを行うのは `until: prepare` のみです。`until: merge` では `merge_pr` の実行前に最終レビューを行います。マージ成功の報告など `comment_pr` の投稿自体は対象外です。

`until: prepare` で準備完了コメントとみなすのは `comment_pr` が成功したときに `next: COMPLETE` に進むものと、子ワークフローが `return: prepared` を返すものです。単独の `comment_pr` で `when` 規則が否決時に `ABORT` を選ぶ場合は否決理由をそのまま投稿します。複数の効果を持つステップや `when` 以外の条件、対話時専用の規則があるステップでは、準備完了の規則があればすべての `comment_pr` が最終レビューの対象です。否決理由を必ず投稿したい場合は準備完了の規則を持たない別のステップに分けてください。

PR の状態を再確認するときは、実行中のワークフローで `rerun_from` または `recheck_caccia_from` を指定して取得した最後の `pr_status` を再開時も含めて使います。独自の準備ワークフローでは投稿時点の判定を使い、同じ head の CI が投稿後に再実行されても、それだけで準備タスクの成功を取り消しません。準備済み head の保存と Slack への準備完了通知は組み込みの `merge-prepare` に限ります。

投稿後に PR の対象変更などで準備完了を確認できなくなった場合は、同じ PR に訂正の投稿を試みます。処理の中断や投稿失敗で訂正が届かないことがあります。再起動後の自動再送はありません。

既定の指示は `review-merge-quality` です。省略時と `instruction: review-merge-quality` の指定時は、プロジェクト、グローバルの順で同名の指示を探し、見つからなければ TAKT の既定の指示を使います。その他のファセット名は、プロジェクト、グローバル、組み込みの順で探します。`persona` と `instruction` は各1件、`policy` と `knowledge` はリストで指定します。モデルは `runtime.yaml` の `provider.targets.internal_agents.manager-final-review` にプロファイルを割り当てて選択します。省略時は通常の既定モデルを使います。隔離された構造化出力に対応するプロバイダーが必要です。

## ゴール PR の push 認証

`manager.goal_pr_push_auth` はプロジェクトの `.takt/config.yaml` で指定します。既定の `manager` では割り当て済みの Manager アカウントに対応する `gh` の資格情報を使用します。Manager アカウントの割り当てがなければ通常の Git 認証を使用します。

GitHub Actions のワークフローを含む変更などを、リポジトリで設定済みの SSH 鍵で push するには次のように指定します。

```yaml
manager:
  goal_pr_push_auth: repository
```

`repository` は完成申請のブランチ push（`branch` 方式で `origin` がある場合を含む）と、`takt_merge_goal_pr` で開始した同じ PR の仕上げ中の push に適用されます。仕上げ中に Caccia がレビュー修正を push する場合もこの設定を使います。仕上げを再試行するときはプロジェクトの現在の設定を使い、保存された PR の宛先とブランチを照合します。GitHub 上での PR の作成・参照・更新・マージには引き続き `gh` を使い、Manager にアカウントが割り当てられていればそのアカウントで行います。

Manager アカウントの割り当てがある場合は `origin` の push URL に GitHub.com の SSH URL を一つ指定してください。取得 URL と同じリポジトリを指す必要があります。Unix 系環境の OpenSSH を使い、`github.com:22` または `ssh.github.com:443` への接続で GitHub のログイン名が一致した場合に同じ接続で push します。ホスト別名は `~/.ssh/config` に設定でき、鍵は `IdentityFile` や `ssh-agent` で指定できます。Git のカスタム SSH コマンドやリモートヘルパー、HTTPS の push URL はこの組み合わせでは使用できません。SSH 接続やログイン名を確認できない場合は push を中止します。

SSH のホスト別名を使う場合は、`origin` の取得 URL を `https://github.com/OWNER/REPO.git` にして push URL に対応する SSH の別名を指定できます。取得 URL にも同じ別名を使う場合は `vcs_provider: github` を指定してください。TAKT は確認したリポジトリを `gh` に明示します。`GH_REPO` で別のリポジトリを指定している場合は push を中止します。

## ゴールタスクの worktree 保持

プロジェクトの `.takt/config.yaml` またはグローバルの `~/.takt/config.yaml` で `manager.preserve_goal_worktree: true` を指定すると、manager が `takt_merge_goal_task` でゴールタスクの成果を正常に取り込んだ後も worktree を保持します。project の値が global より優先されます。確認済みの成果が既に取り込み済みだった場合と、その操作で新たにマージした場合の両方に適用されます。

```yaml
manager:
  preserve_goal_worktree: true
```

worktree、clone metadata、worktree 内の `.takt/runs` の reports・logs はそのまま残ります。completed タスク記録も従来どおり残し、タスク履歴の自動削除は行いません。既定の `false` では、従来の worktree・clone metadata の cleanup と `cleanupWarning` の挙動を維持します。この設定は、通常の `completeTask`、List Tasks からの手動 merge・delete、PR merge タスク、未取り込みタスクには影響しません。

## manager がタスクに使う workflow

グローバルの `~/.takt/config.yaml` またはプロジェクトの `.takt/config.yaml` の `manager.workflows` で、新しい開発タスクに使える workflow を指定します。project の値は global の一覧全体を置き換えます。各要素は名前の文字列か、`{ 名前: 使い分けの説明 }` の1対だけを持つオブジェクトです。`workflow_categories.workflows` と同じ記法です。

```yaml
manager:
  workflows:
    - default: 複数の責務や利用経路にまたがり、複数の観点からのレビューや裁定が必要な開発。
    - simple: 影響範囲が限られ、対象を絞ったテストと一人のレビュアーで確認できる機能追加や修正。
    - takt-default
```

`manager.workflows` が project と global のどちらにも設定されていない場合、候補は `default` と `simple` です。manager は `language` に合わせた上記の使い分けの説明を受け取り、タスクに合う workflow を選択します。名前だけを明示した要素には説明を補いません。`workflows: all` なら従来どおり制限しません。見つからない名前は manager の会話の plan を作るときに警告して無視します。空の名前や複数キーのオブジェクトなど、不正な形は設定読み込み時にエラーになります。

manager の `takt_list_workflows` は選べる候補だけを返し、workflow 自身の `description` に加えて、設定した使い分けの説明を `usageDescription` で返します。`takt_enqueue_goal_task` で候補にない workflow を新規登録しようとすると、候補一覧と設定ファイルの場所を示すエラーになります。既存タスクの再開・積み直し・やり直しは、保存済みの workflow のまま可能です。`takt_merge_goal_pr` による PR の仕上げ（`merge.prepare_workflow` / `merge.workflow`）、子の `workflow_call`、manager 以外の MCP、人が手で使う CLI にはこの制限を適用しません。workspace manager は、一覧取得・タスク投入の対象リポジトリごとの設定を使います。

## manager がタスクに使う runtime assignment

グローバルの `~/.takt/config.yaml` またはプロジェクトの `.takt/config.yaml` の `manager.runtime_assignments` で、manager がタスクごとに選べる runtime assignment の候補を指定します。project の値は global の一覧全体を置き換えます。各要素は名前の文字列か、`{ 名前: 使い分けの説明 }` の1対だけを持つオブジェクトです。`all` は使えません。

```yaml
manager:
  runtime_assignments:
    - slow: 急がないゴールで、完了までに時間がかかってもよいタスク
    - fast
```

`manager.runtime_assignments` が project と global のどちらにも設定されていない場合、候補は空で、manager は runtime assignment を指定できません。名前は `runtime.yaml` の `provider.assignments` に定義した名前です。定義されていない名前は、manager の会話の plan を作るときに警告して無視します。

manager は `takt_list_runtime_assignments` で候補と使い分けの説明を読み、合う名前を `takt_enqueue_goal_task` の `runtimeAssignment` に渡します。候補に無い名前を指定するとエラーになります。指定した名前はタスクに `runtime_assignment` として保存され、requeue と retry では、変更を指定しなければ保存値を使います。`--runtime-assignment` を指定して起動すると、コマンドラインの指定がタスクの保存値より優先されます。

既存タスクを `takt_enqueue_goal_task` に再送した場合は、別の有効な候補名を指定しても保存値は変わりません。名前を検証したうえで、新しいタスクを作らず既存タスクを返します。

### 保存した assignment 名が削除された場合

`runtime.yaml` の `provider.assignments` から名前を消すと、その名前を保存したタスクは保存値のままでは実行できません。

ゴールに属するタスクは、実行前の provider 確認では飛ばされ、実行対象として取得（claim）された時点で `failed` になります。ほかのタスクは影響を受けません。ゴールに属さないタスクでは、そのタスクが `pending` に残っている間、`takt run` の実行前の provider 確認が、どのタスクも始める前に止まります。そのため、プロジェクトのほかの `pending` タスクも実行されません。

復旧には次の方法があります。

1. `runtime.yaml` に名前を戻します。
2. `--runtime-assignment` で、`runtime.yaml` に定義済みの有効な assignment 名を指定して起動します。この指定はその起動にだけ適用され、保存済みの `runtime_assignment` は修復しません。
3. ゴールのタスクに限り、`takt_remove_goal_task` でタスクを取り除いてから、manager が `takt_enqueue_goal_task` の `runtimeAssignment` に有効な名前を指定して積み直します。

すでに `failed` になったゴールのタスクは、名前を戻したり `--runtime-assignment` を指定したりしても自動では再実行されません。`takt_retry_goal_task` で `pending` に戻してから、run を開始してください。

### CLI の指定で復旧するときの自動実行

`manager.auto_run` が有効な場合（既定は有効です）、retry は自動 run も起動します。この run は `--runtime-assignment` を指定せずにタスクを claim するため、CLI の指定で復旧する場合は、先に `manager.auto_run` を無効にしてから retry してください。

`manager.auto_run` を無効にしても実行中の run は止まらず、引き続き CLI の指定なしに `pending` のタスクを claim します。実行中の run を止めるか、終わるまで待ってから retry してください。

### タスクを取り除いて積み直すときの注意

上記3の方法でゴールが一時停止中（`executionStatus` が `paused`）の場合は、積み直す前にゴールを再開してください。`takt_enqueue_goal_task` と retry・requeue は、一時停止中のゴールを拒否します。`takt_resume_goal` を使うか、TUI で Ctrl+G を押してゴールを選ぶと再開できます。

`takt_remove_goal_task` は、merge タスクと未取り込みの完了成果の経路を除き、worktree の未保存の変更を確認せずに worktree を削除します。取り除く前に worktree を確認し、必要な変更を退避してください。積み直しても削除した変更は戻りません。

`pending` タスクを取り除けるのは goal の状態が `created` のときだけです。PR の merge タスクは `awaiting_merge` のときにも取り除けます。`running` のタスクは取り除けません。

### 保存値を変更する

ゴールのタスクが `pending` に戻るとき、`takt_retry_goal_task` または `takt_requeue_goal_task` に `runtimeAssignment` を渡すと、別の名前を保存できます。タスクを取り除いてから積み直す方法でも変更できます。

`runtimeAssignment` を省略した requeue と retry は保存値を変えません。`failed` になったゴールのタスクを同じ保存値のまま `pending` に戻しても、その名前が無い間は claim の時点で再び `failed` になります。追加指示の `takt_tell_run` は `running` のタスクにだけ使え、保存値は変えません。現在有効な候補は `takt_list_runtime_assignments` で確認できます。

### defaults と directories の参照も確認する

`runtime.yaml` の `provider.defaults.assignment` または `provider.directories` に、`provider.assignments` に無い名前が残っていると、その参照の解決で失敗します。`--runtime-assignment` を指定しても、タスクを取り除いて積み直しても回避できません。復旧を試す前に、これらの参照も有効な名前に修正してください。

## manager のツール権限

プロジェクトの `.takt/config.yaml` またはグローバルの `~/.takt/config.yaml` に設定します。

```yaml
manager:
  permission: full
  provider_permissions:
    claude: auto
```

`manager.permission` は `auto`（既定）または `full` を指定します。
`manager.provider_permissions` はプロバイダ名から同じ値への対応表で、既定は空です。
この例では Claude だけ AI による権限審査を使い、他は全権限で実行します。

解決順は project の該当プロバイダ設定 → global の該当プロバイダ設定 → project の
`permission` → global の `permission` → `auto` です。manager のターンで実際に解決された
プロバイダ名を使います。`claude` と `claude-sdk` は同一視し、同じ階層に両方あれば実際の
プロバイダ名と一致するキーを優先します。リポジトリ担当はそのリポジトリの設定を使います。
workspace 担当は登録済みリポジトリの先頭、未登録なら workspace 専用ディレクトリの設定を
使い、`auto_run` など既存の manager 設定と同じ規則で解決します。

- **Claude（`claude` / `claude-sdk`）**: `auto` は SDK の `permissionMode: auto` を使い、
  権限チェックを迂回しません。分類器がツール呼び出しを許可・拒否します。
  `full` は従来どおり `bypassPermissions` です。
- **Codex**: `auto` は `workspace-write`、`approvalPolicy: on-request`、
  `approvals_reviewer = "auto_review"` を使います。`gh` などのためネットワークを有効にし、
  権限拡張の要求を AI が審査します。人がいない実行でも承認できます。
  `full` は従来どおり `danger-full-access` と `approvalPolicy: never` です。
- **その他のプロバイダ**: この AI 審査の仕組みがないため、`auto` も `full` と同じ動作です。

manager の MCP ツールは既存の承認許可リストを維持し、どちらのモードでも確認なしで使えます。
AI 審査が拒否した操作は、ツール結果として manager に返ります。TAKT が拒否から人への質問を
機械的に作ることはありません。対象は manager のターンだけで、workflow の step や run の
権限は変更しません。

## Slack で manager と会話する

会話スレッドに `/make-goal` を送ると登録案が表示されます。「登録する」または「登録せずに会話に戻る」で操作でき、更新前の登録案のボタンは使えません。

Slack の Socket Mode を使うと、公開 URL を用意せずに manager と会話できます。会話の返事と問い合わせへの回答には、以下の Slack App を使います。「完成しました」などの通知は、引き続き `TAKT_NOTIFY_WEBHOOK` に設定した Incoming Webhook で届きます。会話と通知は併用できます。

### Slack App を作る

1. Slack の App 作成画面で **From an app manifest** を選び、ワークスペースを指定して次の YAML を貼り付けます。

   ```yaml
   display_information:
     name: TAKT manager
   features:
     bot_user:
       display_name: TAKT manager
       always_online: true
   oauth_config:
     scopes:
       bot:
         - chat:write
         - channels:history
         - groups:history
   settings:
     event_subscriptions:
       bot_events:
         - message.channels
         - message.groups
     interactivity:
       is_enabled: true
     socket_mode_enabled: true
   ```

2. App をワークスペースにインストールし、**OAuth & Permissions** でボット用トークン（`xoxb-…`）をコピーします。
3. **Basic Information → App-Level Tokens** で、スコープ `connections:write` を付けた App-Level Token を作り、コピーします（`xapp-…`）。
4. 会話するチャンネルで `/invite @TAKT manager` を実行し、ボットを招待します。
5. Slack のチャンネル詳細でチャンネル ID を確認します。許可する各ユーザーのプロフィールから「メンバー ID をコピー」を選び、ユーザー ID を取得します。

### 設定して起動する

リポジトリの `.takt/config.yaml` に会話と通知に使う1つのチャンネルを指定します。

```yaml
manager:
  slack:
    channel_id: C0123ABCD
```

発言・ボタン操作を受け付ける Slack ユーザーは手元のグローバル設定 `~/.takt/config.yaml` に指定します。

```yaml
# ~/.takt/config.yaml
manager:
  slack:
    allowed_user_ids: [U0AAAAAA]
```

この許可リストは全 manager 共通です。チャンネルの発言、スレッドの返信、`thread_broadcast`、問い合わせボタンのすべてに適用されます。未指定または空配列の場合は誰の発言やボタン操作も受け付けません。`director.slack.allowed_user_ids` とは独立しており、リポジトリ設定から許可ユーザーを増やすことはできません。

旧設定から移行する場合はリポジトリの `manager.slack.allowed_user_ids` を削除し、同じ値をグローバルの `~/.takt/config.yaml` の `manager.slack.allowed_user_ids` へ移してください。リポジトリに旧キーが残っていると、空配列でも設定エラーになります。`manager.slack.channel_id` はリポジトリ設定に残します。グローバルの `manager.slack` に指定できるのは `allowed_user_ids` だけです。トークンを設定に書くと検証で拒否されます。

Slack 設定と登録済みリポジトリの一覧は daemon の起動時に読み込まれます。許可ユーザーの削除を含む変更を反映するには、`takt daemon stop` を実行してから daemon を起動し直してください。

daemon を起動するシェルで2つのトークンを環境変数に設定し、`takt manager` または `takt daemon` で起動します。たとえば次のように実行します。

```bash
export TAKT_SLACK_APP_TOKEN='xapp-...'
export TAKT_SLACK_BOT_TOKEN='xoxb-...'
takt manager
```

`TAKT_SLACK_APP_TOKEN` は `connections:write` を持つ App-Level Token、`TAKT_SLACK_BOT_TOKEN` はボット用トークンです。daemon は読み取った後に両変数を自身の環境から削除し、provider やツールの子プロセスに渡らないようにします。`takt manager`・`takt director` は必要に応じて専用の daemon を起動します。トークンや Slack 設定を変更した場合は、`takt daemon stop` で停止してから起動し直してください。

Slack の受信が動いている間と `takt daemon --resident` で起動した場合は daemon が自動終了しません。`takt daemon stop` または SIGTERM などのシグナルで停止します。Slack の設定やトークンがあるだけでは常駐せず、受信が実際に動いている必要があります。

通常起動では Slack の受信が動いておらず、次のものがすべてなくなると自動終了します。

- TUI の接続と会話接続の初期化処理
- リモート worker の接続と worker pool で実行中のタスク
- 処理待ち・実行中のイベント、未完了の待機要求とその結果の配送
- 対象プロジェクトの未完了のゴール（`status` が `completed` ではなく、`executionStatus` が `aborted` でもないもの）
- inbox の JSON イベント、`pending`・`running` のタスク、未配送の問い合わせ回答

プロジェクトの確認処理が終わってから条件を再確認します。ゴールを読み取れず終了を確認できない場合も動き続けます。Slack の設定やトークンがなくても、daemon の起動中は TUI と監視を利用できます。常駐起動の使い方は [CLI リファレンス](./cli-reference.ja.md#manager)を参照してください。

同じチャンネルを2つのリポジトリが設定すると、両方の Slack を無効にします。起動・停止・診断は `~/.takt/daemon-logs/*.json` に非同期で保存します。

### 会話と問い合わせへの回答

待機中の入力は再起動後も残ります。daemon の停止・再起動で中断した人以外のイベントは、元の受付順で届け直します。人が明示的に中断したターンは届け直さず、人の発言の中断は従来どおり次の発言へ引き継ぎます。現在の Slack 連携では、再起動後の返信先を復元できるとは限りません。

Slack への ACK は通信上の受信確認です。daemon は入力を永続化してから、受付が済んだことを示す accepted を返します。結果はあとから元のスレッドへ届きます。

- 設定したチャンネルに投稿すると、その投稿のスレッドに返事が届きます。以後はそのスレッドで会話を続けてください。どの会話スレッドも、そのリポジトリの manager の同じ会話につながり、TUI とも共有します。返事は発言したスレッドにだけ届き、TUI での発言への返事は Slack に出ません。
- 別のチャンネル、ボットへの DM、`allowed_user_ids` にない人の発言やボタン操作には反応しません。
- daemon はイベントで動きます。キューは人の入力と、それ以外のイベントの2本です。次のターンでは人の入力を先に処理し、各キューでは受け付けた順を守ります。会話は1本で、イベントで知った内容も次の人との会話に引き継ぎます。処理中でも発言・承認・問い合わせ回答を保存して受け付け、画面の読み出しと現在のターンの中断を行えます。accepted は永続化済みの受付で、処理の完了ではありません。中断しても待機中の入力は消えません。失敗や中断のあとは、manager が現在の状態と副作用を確かめ、再開・修正してのやり直し・新しい作業を判断します。
- 問い合わせ（質問・操作依頼）は設定チャンネルへ届きます。選択肢や実施結果はボタン、自由記述はスレッドの返信で回答し、出所 `slack` を保存します。許可範囲の選択・許可文の保存は廃止しました。
- 自由記述の回答は、その問い合わせの投稿のスレッドに返信します。投稿と問い合わせの対応が有効な場合、返信は会話ではなく回答として扱われます。回答は出どころ `slack` として保存されます。
- 問い合わせの変更は監視処理のイベントで届きます。Slack 側は全件を定期走査しません。接続前の問い合わせは TUI の `Ctrl+R` で回答できます。投稿と問い合わせの対応を読み取れない場合は返信を受け付けず、通常の会話へ送り直すこともしません。
- 「完成しました」などの知らせは、会話の接続からは投稿しません。引き続き `TAKT_NOTIFY_WEBHOOK` で届きます。

## Slack で director と会話する

director のチャンネルと許可するユーザーは、グローバルの `~/.takt/config.yaml` 専用の設定です。

```yaml
# ~/.takt/config.yaml
director:
  slack:
    channel_id: C0DIR
    allowed_user_ids: [U0AAA]
```

manager と同じ Slack App と環境変数 `TAKT_SLACK_APP_TOKEN` / `TAKT_SLACK_BOT_TOKEN` を使います。[Slack App を作る](#slack-app-を作る)に従ってボットを director のチャンネルへ招待し、`takt daemon` を起動するシェルで両変数を設定してください。トークンは設定ファイルに書かず、環境変数で渡します。Slack 設定を変更したら daemon を起動し直してください。

director のチャンネルに許可された人が書いた発言は、manager ではなく director の会話に渡ります。元の投稿のスレッドには受付を知らせ、返事の本文は設定したチャンネルへ新しく投稿します。元の発言へのリンクやメンションは付けません。既存のスレッド内で話しかけた場合も同じです。人宛ての問い合わせは引き続きそのスレッドでやり取りします。`director.slack.allowed_user_ids` にない人の発言は無視します。manager と同じチャンネルを使う場合も、通常の発言は director に渡り、manager の問い合わせボタンの操作には `manager.slack.allowed_user_ids` が適用されます。

director の登録・問い合わせボタンにも `director.slack.allowed_user_ids` が適用されます。リストにない人が「登録する」を押しても登録されません。登録の手順、質問の宛先、Slack の対応範囲は[director の使い方](./director.ja.md)を参照してください。

director は1回のターンで出た新しい知らせを、このチャンネルへの1件の投稿にまとめます。終わった仕事と、マージ承認や未回答の問い合わせなど人に決めてほしいことを知らせます。既存の重複抑止で除かれた知らせは再投稿しません。`director.slack` がなければ、director は Slack に投稿せず、発言も受け付けません。接続には両方のトークン環境変数が必要です。既存の `TAKT_NOTIFY_WEBHOOK` による通知経路は変わりません。

## manager の秘密ファイル設定

`manager.sensitive_paths` と `provider.targets.internal_agents.manager-permission-judge` は非推奨で、読み飛ばします。既存の設定ファイルでも起動できますが、ファイル保護や道具の実行可否への効果はありません。人の指示と秘密値の扱いは manager のファセットに従い、許可 Markdown は読みません。

## manager の通知設定

プロジェクト `.takt/config.yaml` とグローバル `~/.takt/config.yaml` の
`manager.notifications` で、ゴール通知の種類ごとに有効・無効を指定できます。

| 設定キー | 通知する出来事 | 既定値 |
|----------|----------------|--------|
| `question` | 質問の保存 | `true` |
| `awaiting_merge` | 人の取り込み待ち | `true` |
| `completed` | ゴールの完成 | `true` |
| `progress` | 作業単位の取り込み | `true` |
| `blocked` | manager が通知ツールで伝える行き詰まり、manager のイベント処理・TUI の会話の失敗 | `true` |
| `custom` | manager が通知ツールで伝える任意の出来事 | `true` |

```yaml
manager:
  notifications:
    question: true
    awaiting_merge: true
    completed: true
    progress: false
    blocked: true
    custom: true
```

各種類を独立して、プロジェクト設定 → グローバル設定 → `true` の順に解決します。
明示した `false` も優先されます。たとえばグローバルの `question: false` は
プロジェクトの `question: true` で上書きでき、プロジェクトでそのキーを省略すると
グローバルの値を使います。他の種類の指定には影響しません。

`false` は、その種類の通知の保存、TUI での通知表示、Slack 送信を無効にします。質問への回答、成果の取り込み、ゴールの状態更新は続き、回答待ちの質問も表示されます。

`TAKT_NOTIFY_WEBHOOK` を指定すると Slack に送信します。有効な保存通知は、TUI を開いている間も更新して表示します。manager のイベント処理や TUI の会話が失敗すると `blocked` を通知し、同じ失敗でも通知します。失敗状態のファイルは作りません。Slack の送信失敗はログに出し、manager の作業は続けます。通常の run・pipeline の通知はこの設定の対象外です。

## API キー設定

TAKT は Claude、Codex、OpenCode、Pi、公式 DeepSeek Harness SDK、Cursor、Copilot、Kiro、Devin provider をサポートしています。Claude/Codex/OpenCode は各 SDK の認証情報、Pi は Pi SDK の credential store または provider 環境変数、DeepSeek Harness は公式store（`$DSH_HOME/.credentials.yaml`、既定 `~/.dsh/.credentials.yaml`）または `DEEPSEEK_API_KEY` 環境変数、Kiro は API キーを使い、Cursor は API キーまたは `cursor-agent login` セッションで認証でき、Copilot は GitHub トークンを使います。

グローバル設定 schema には現在トップレベル provider として選択できない一部の legacy または provider integration 用 API key フィールドも残っています。これらのフィールドだけでは provider は有効になりません。選択した provider について、以下に記載した認証用の環境変数または設定キーを使用してください。

### 環境変数（推奨）

```bash
# Claude（Anthropic）用
export TAKT_ANTHROPIC_API_KEY=sk-ant-...

# Codex（OpenAI）用
export TAKT_OPENAI_API_KEY=sk-...

# OpenCode 用
export TAKT_OPENCODE_API_KEY=...

# Pi 用
# Pi SDK の credential store または provider-native 環境変数を使用

# 公式 DeepSeek Harness TypeScript SDK 用
export DEEPSEEK_API_KEY=...
# 任意: export DEEPSEEK_BASE_URL=https://...

# Cursor Agent 用（cursor-agent login 済みなら省略可）
export TAKT_CURSOR_API_KEY=...

# GitHub Copilot CLI 用
export TAKT_COPILOT_GITHUB_TOKEN=ghp_...

# Kiro CLI 用（Kiro の優先順位は下記を参照）
export TAKT_KIRO_API_KEY=...
```

### 秘密ファイル

認証情報はプロジェクトの `.takt/credentials.yaml` またはグローバルの `~/.takt/credentials.yaml` に置きます。空のひな形には `.takt/credentials.sample.yaml` を使います。値を入れたファイルは Git に含めないでください。

```yaml
# ~/.takt/credentials.yaml
anthropic_api_key: sk-ant-...  # Claude 用
openai_api_key: sk-...         # Codex 用
opencode_api_key: ...          # OpenCode 用
cursor_api_key: ...            # Cursor Agent 用（省略可）
copilot_github_token: ghp_...  # GitHub Copilot CLI 用
kiro_api_key: ...              # Kiro CLI 用
```

### 優先順位

環境変数、プロジェクトの秘密ファイル、グローバルの秘密ファイルの順に読み込みます。この版は `config.yaml` と `runtime.yaml` にある従来の値も読み込み、警告で移行先を示します。次の版では両ファイルの平文の秘密をエラーとして扱います。

| Provider | 環境変数 | 設定キー |
|----------|---------|---------|
| Claude (Anthropic) | `TAKT_ANTHROPIC_API_KEY` | `anthropic_api_key` |
| Codex (OpenAI) | `TAKT_OPENAI_API_KEY` | `openai_api_key` |
| OpenCode | `TAKT_OPENCODE_API_KEY` | `opencode_api_key` |
| Pi | Pi SDK credential store または provider-native 環境変数 | - |
| DeepSeek Harness | 公式store `$DSH_HOME/.credentials.yaml`（既定 `~/.dsh/.credentials.yaml`）または `DEEPSEEK_API_KEY`（任意で `DEEPSEEK_BASE_URL`） | - |
| Cursor Agent | `TAKT_CURSOR_API_KEY` | `cursor_api_key` |
| GitHub Copilot CLI | `TAKT_COPILOT_GITHUB_TOKEN` | `copilot_github_token` |
| Kiro CLI | `TAKT_KIRO_API_KEY`、`KIRO_API_KEY`（下記参照） | `kiro_api_key` |
| Devin CLI | `devin auth login` のクレデンシャルストア | - |

いずれかの `credentials.yaml` に Kiro のキーがある場合は `TAKT_KIRO_API_KEY`、`KIRO_API_KEY`、プロジェクトの秘密ファイル、グローバルの秘密ファイルの順で選びます。どちらの秘密ファイルにも Kiro のキーがない場合は `TAKT_KIRO_API_KEY`、`config.yaml` の従来の `kiro_api_key`、`KIRO_API_KEY` の順です。

### セキュリティ

- Cursor provider は `cursor-agent login` が済んでいれば API キーなしでも動作できます。
- 認証情報を設定すれば、対応する CLI ツール（Claude SDK、Codex、Pi）のインストールは不要です。TAKT が対応する API を直接呼び出します。DeepSeek Harness は固定済み TypeScript SDK/runtime を使い、glibc `>= 2.28` の Linux x64/arm64、macOS arm64 `>= 14.0`、Windows x64 に対応します。
- DeepSeek credential は公式 runtime に渡します。TAKT は保存済み credential 値を読みません。
- Copilot provider は `copilot` CLI のインストールが必要です。GitHub トークンは認証に使用されます。
- Kiro provider には `kiro-cli` のインストールが必要です。TAKT は選択したキーを子プロセスの `KIRO_API_KEY` として渡します。
- Devin provider は `devin` CLI のインストールと `devin auth login` による認証が必要です。TAKT は子プロセスにクレデンシャルを渡しませんが、例外として `WINDSURF_API_KEY` が設定されている場合はその値を子プロセスの環境へ引き継ぎます。

### CLI パス上書き

provider の CLI バイナリパスは環境変数または設定ファイルで上書きできます。

```bash
export TAKT_CLAUDE_CLI_PATH=/usr/local/bin/claude
export TAKT_CODEX_CLI_PATH=/usr/local/bin/codex
export TAKT_CURSOR_CLI_PATH=/usr/local/bin/cursor-agent
export TAKT_COPILOT_CLI_PATH=/usr/local/bin/github-copilot-cli
export TAKT_KIRO_CLI_PATH=/usr/local/bin/kiro-cli
export TAKT_DEVIN_CLI_PATH=/usr/local/bin/devin
```

```yaml
# ~/.takt/config.yaml
claude_cli_path: /usr/local/bin/claude
codex_cli_path: /usr/local/bin/codex
cursor_cli_path: /usr/local/bin/cursor-agent
copilot_cli_path: /usr/local/bin/github-copilot-cli
kiro_cli_path: /usr/local/bin/kiro-cli
devin_cli_path: /usr/local/bin/devin
```

| Provider | 環境変数 | 設定キー |
|----------|---------|---------|
| Claude | `TAKT_CLAUDE_CLI_PATH` | `claude_cli_path` |
| Codex | `TAKT_CODEX_CLI_PATH` | `codex_cli_path` |
| Cursor Agent | `TAKT_CURSOR_CLI_PATH` | `cursor_cli_path` |
| Copilot | `TAKT_COPILOT_CLI_PATH` | `copilot_cli_path` |
| Kiro CLI | `TAKT_KIRO_CLI_PATH` | `kiro_cli_path` |
| Devin CLI | `TAKT_DEVIN_CLI_PATH` | `devin_cli_path` |

パスは実行可能ファイルの絶対パスである必要があります。環境変数は設定ファイルの値よりも優先されます。CLI パス上書きはグローバル専用の設定値です。`~/.takt/config.yaml` または対応する環境変数で設定してください。

## モデル解決

runtime モードでは `runtime.yaml` で provider と model を選択し、CLI と環境変数でも引き続き上書きできます。legacy モードでは以下に記載する `config.yaml` の provider、model、routing 設定を引き続き使用できます。workflow YAML で provider や model は選択できません。`provider`、`model`、inline provider options を書くと、読み込み時に移行先を示すエラーになります。

workflow の `promotion` entry は `runtime.yaml` で選択された target ladder だけを進めます。provider、model、provider options、condition は指定できません。workflow で provider を選ばず、tool、network、sandbox、skill の能力だけを要求するには `capabilities` を使用します。

### Provider 固有のモデルに関する注意

**Claude Code** はエイリアス（`opus`、`sonnet`、`haiku`、`opusplan`、`default`）と完全なモデル名（例: `claude-sonnet-4-5-20250929`）をサポートしています。`claude-sdk` と別名 `claude` では、`model` を Agent SDK の model option に渡します。`claude-headless` と `claude-terminal` では CLI の `--model` 引数に渡します。利用可能なモデルについては [Claude Code ドキュメント](https://docs.anthropic.com/en/docs/claude-code) を参照してください。

**Codex** は Codex SDK を通じてモデル文字列をそのまま使用します。未指定の場合、デフォルトは `codex` です。利用可能なモデルについては Codex のドキュメントを参照してください。

**OpenCode** に明示するモデルは `provider/model` 形式（例: `opencode/big-pickle`）で指定します。workflow では通常、明示モデルが必要です。ただし、選択された OpenCode provider と所有元が異なる model 指定を解決時に破棄した場合に限り、model 未指定のまま検証を通過し、OpenCode runtime に既定モデルの選択を委ねます。workflow 外の設定では引き続き明示モデルが必要です。

**Pi** は `provider/model` 形式と、設定済みの Pi model に一意に一致する model ID を受け付けます。reference は `/` だけで分割されるため、`provider/model:high` の `model:high` はリテラルの model ID です。thinking level は `provider_options.pi.thinking_level` または `TAKT_PROVIDER_OPTIONS_PI_THINKING_LEVEL` で設定し、省略時は Pi SDK の既定値 `medium` を使います。明示した level はすべての Pi turn に適用されます。model を省略した場合は Pi session の現在の model を維持します。

**Cursor Agent** は `model` を `cursor-agent --model <model>` にそのまま渡します。省略時は Cursor CLI のデフォルトが使用されます。

**GitHub Copilot CLI** は `model` を `copilot --model <model>` にそのまま渡します。省略時は Copilot CLI のデフォルトが使用されます。

**Kiro CLI** は `model` を `kiro-cli chat --model <model>` にそのまま渡します。省略時は Kiro CLI のデフォルトが使用されます。Kiro provider には Kiro CLI 3.5.0 以降が必要です。TAKT は常に V3 エンジンで起動します（`kiro-cli chat --no-interactive --agent-engine v3`）。セッション ID は `sess_<uuid>` 形式です。`provider_options.kiro.mode` で V3 のモード（`default` または `spec`）を選択できます。`provider_options.kiro.agent` の明示指定が優先され、新規セッションでは Kiro 側の `chat.defaultAgent` 設定も `--mode` より優先されます。

**Kiro のワークスペース承認。** 作業ディレクトリを承認する前に、そこにある `.kiro` の hook、agent、MCP サーバーの設定を確認してください。Kiro は非対話実行の起動時に `readonly` でも hook や MCP サーバーのコマンドを実行することがあります。TAKT は起動元の環境変数 `TAKT_KIRO_TRUSTED_WORKSPACES` に登録したディレクトリでだけ Kiro を起動します。絶対パスを JSON 配列で指定します。シンボリックリンクを解決した実パスが必要です。会話とセッションの照会の両方に適用されます。再開できるのは、Kiro が現在の作業ディレクトリの V3 セッションとして返した会話だけです。デーモン経由で使う場合はデーモンを起動する前に設定してください。クローンや worktree は作業先ごとに登録してください。次のコマンドは承認するディレクトリで実行します。[Kiro のワークスペース信頼設定](https://kiro.dev/docs/cli/chat/permissions/#workspace-trust)

```bash
export TAKT_KIRO_TRUSTED_WORKSPACES="$(node -p "JSON.stringify([require('node:fs').realpathSync.native(process.cwd())])")"
```

**Kiro CLI の権限。** TAKT は、解決した権限モードを `--trust-tools` に対応させます。`readonly` では読み取りと検索のツールだけを信頼します。`edit` ではファイルの書き込みとシェルのツールも信頼し、`full` では `--trust-all-tools` を渡します。プロバイダーのプロファイルの既定は、すべてのステップで `edit` です。`plan` のように `edit: false` のステップも `edit` で動きます。これらを読み取り専用で動かすには、`provider_profiles.kiro.step_permission_overrides` を設定します(例: `plan: readonly`)。動的な並列、`dynamic_facets`、Companion のプールの選択(selector)の呼び出しには、ステップや persona の `provider_options` が引き継がれません。そのため `provider_options.kiro.agent` は使われず、Kiro の既定の agent とモデルが `readonly` で動きます。指定した agent で動かすには、`takt_providers.selector.provider_options.kiro.agent` を設定します。TAKT は Kiro をヘッドレスで動かすので、ワークスペースの hook が `ask` を返しても承認する人がいません。`readonly` と `edit` ではそのツールの呼び出しは実行されず、モデルには確認に応答がなかったと伝わります。`full` では `--trust-all-tools` によって自動で承認されます。TAKT で使う hook は、最終的な `allow` か `deny` を返すようにしてください。

**Devin CLI** は `model` を `devin acp --model <model>` に渡します（例: `swe-2-max`、`swe-2-high`、`swe-2-medium`）。ACP session はその名前を `model` と `thought_level` の config option に解決し、解決・適用できない名前はデフォルトへフォールバックせずエラーになります。この検証は新規 session のみに適用され、再開 session は作成時のモデルを維持するため、指定された名前の再解決は行いません。省略時はユーザーの Devin config に設定されたデフォルトモデルが使用されます。

### 設定例

```yaml
# ~/.takt/config.yaml
provider: claude-sdk
model: opus     # すべての step のデフォルトモデル（上書きされない限り）
```

### OpenCode v2 CLI

OpenCode プロバイダーは `opencode serve` で専用サーバーを起動し、SDK で接続します。OpenCode v2 CLI を導入し、`takt install opencode` で SDK を入れてください。CLI 2.7.0 と client/plugin 2.7.0 の組み合わせでサーバーの起動、プロンプトの送信、基本的なツール呼び出しを確認しています。サーバーの起動前に CLI のメジャーバージョンを検査します。実行ファイルは `TAKT_OPENCODE_PATH` で指定できます。既定は `PATH` 上の `opencode` です。実行ファイルを切り替えたら TAKT を起動し直してください。

`runtime.prepare` を使うときも、OpenCode は利用者の元の設定を読みます。
OpenCode の設定の場所は、`OPENCODE_CONFIG_DIR`、`$XDG_CONFIG_HOME/opencode`、`~/.config/opencode` の順に決まり、空文字は未指定として扱われます。
`runtime.prepare` は `XDG_CONFIG_HOME` を作業ツリーの `.takt/.runtime/config` に向けますが、TAKT はこの決まりで解決した場所を `OPENCODE_CONFIG_DIR` として OpenCode に渡します。
準備スクリプトで OpenCode の設定の場所を変えるときは `OPENCODE_CONFIG_DIR` を出力してください。
`XDG_CONFIG_HOME` だけを出力しても、OpenCode が読む場所は変わりません。

v2 のツール権限は同梱 plugin で適用します。plugin を利用できない場合は実行前にエラーになります。TAKT が指定したツール一覧と MCP の許可設定が実行に使われます。構造化出力は応答を schema で検証します。

#### manager の担当クローン

OpenCode の manager は担当リポジトリの `.takt/tasks.yaml` に保存された `goal_id`・`branch`・`worktree_path` を、同じリポジトリの保存済みゴールと `.takt/clone-meta/` の branch・clonePath に照合して隔離クローンを読み取り専用で参照します。クローン内の `.takt/runs/<run>` のログやレポートも対象です。完了・失敗したタスクも参照でき、会話中のクローン追加や対応削除は権限判定のたびに反映します。担当を確認できない外部クローンや関係のない外部ディレクトリは許可しません。パスの名前や会話中の手動許可だけでは対象にならず、追加設定も不要です。

ファイルツールによる担当クローンへの編集・新規ファイル作成は拒否します。workspace 内のクローンにもこの制限が優先されます。task 記録を削除した後に残るクローンも対象です。通常の manager 呼び出しでは bash を利用できます。readonly directory を設定した呼び出しでは従来どおり shell ツールを無効にします。通常の workspace ファイルの編集と `/verify` の読み取り専用動作は維持します。`.takt/clone-meta/` の inventory が不明な clone path (`hasUnknownPath`) を報告した場合は fail-closed となり、workspace 直下以外のファイル編集も拒否します。この場合も workspace 直下の通常ファイルは編集できます。クローンで動く run から外部 context を参照する既存の権限も維持します。

この担当判定は OpenCode のファイル・検索ツールと `external_directory` 要求に適用されます。Bash が利用可能な呼び出しでは、shell コマンドによる未担当クローンなどへのアクセスを OS レベルで制限していません。

#### 読み取り専用の外部ディレクトリ

`~/.takt/config.yaml` または project の `.takt/config.yaml` の `provider_options.opencode.readonly_directories` に読み取りを許可する外部ディレクトリを指定すると、manager と workflow の OpenCode 呼び出しで参照できます。値には存在するディレクトリの絶対パスを指定します。それ以外の外部ディレクトリは引き続き拒否され、指定先への書き込みも許可しません。編集可能な workspace と同じパスを指定した場合も、この設定の読み取り専用制限が優先されます。この設定を使う呼び出しでは、許可された外部パスへ shell コマンドで書き込めないよう OpenCode の shell ツールを無効にし、workspace 内のファイル編集は維持します。

```yaml
provider_options:
  opencode:
    readonly_directories:
      - /path/to/reference
```

#### OpenCode の Skill

v2 では環境由来の Skill を既定で無効にします。legacy の global/project 設定、routing の設定、workflow/step の capability ファイルで boolean の `provider_options.opencode.skills.enabled: true` を指定すると、Phase 1 で標準の Skill 探索と permission を使えます。`Read` の許可だけでは有効になりません。native の `allow`・`deny`・`ask` を強制的に `allow` に変更せず、OpenCode の設定や Skill ファイルも変更しません。

```yaml
# legacy の ~/.takt/config.yaml または .takt/config.yaml
provider_options:
  opencode:
    skills:
      enabled: true
```

legacy の `provider_routing` でも persona・tag・step ごとに指定できます。次の3種類は選択肢なので、必要なものを残してください。

```yaml
provider_routing:
  personas:
    coder: { provider: opencode, provider_options: { opencode: { skills: { enabled: true } } } }
  tags:
    coding: { provider: opencode, provider_options: { opencode: { skills: { enabled: true } } } }
  steps:
    implement: { provider: opencode, provider_options: { opencode: { skills: { enabled: true } } } }
```

runtime モードでは OpenCode profile の `options` に `skills.enabled` を指定し、対象の persona・tag・step にその profile を割り当てます。次の targets は選択肢なので、必要なものを残してください。

```yaml
version: 1
provider:
  profiles:
    default: { provider: opencode, model: opencode/big-pickle, options: { skills: { enabled: false } } }
    coder: { provider: opencode, model: opencode/big-pickle, options: { skills: { enabled: true } } }
  defaults: { profile: default }
  targets:
    personas:
      coder: { profile: coder }
    tags:
      coding: { profile: coder }
    steps:
      development-implement/implement: { profile: coder }
```

`TAKT_PROVIDER_OPTIONS_OPENCODE_SKILLS_ENABLED=true` と `TAKT_PROVIDER_OPTIONS` JSON でも設定できます。Skill tool を使えるのは有効化した Phase 1 だけです。report phase、status phase、読み取り専用の呼び出しでは無効になり、retry と resume では元の設定が使われます。v1 にはこの設定を適用しません。

OpenCode CLI 2.0.18 では、Phase 1 で Skill を有効にしたセッションを後続 phase でも使うと、Skill tool を無効にしても保存済みの `<available_skills>` 一覧がモデル入力に残ることがあります。Skill は必要な step でだけ有効にしてください。

v2 で MCP server を使う場合、TAKT は許可した tool の登録を最大30秒待ちます。ツール制限を指定しない server には、少なくとも1つの tool が必要です。


## Runtime Provider 設定（runtime.yaml）

`runtime.yaml` は provider/model/options を workflow の外へ切り出し、同じ workflow を編集せずに異なる実行環境で再利用できるようにします。次の 2 つの固定パスから読み込み、project 側の設定を global より優先します。

1. `~/.takt/runtime.yaml`
2. `<project>/.takt/runtime.yaml`

`manager.prompt.event.step-end` で各ステップ完了時の判定指示を差し替えられます。設定例は [Manager による各 step の確認](#manager-による各-step-の確認)を参照してください。

companion reviewer は既定で無効です。有効化する場合はトップレベルの
`companion.enabled` を設定します。

```yaml
version: 1
companion:
  enabled: true
  review_mode: completion # completion | live
  fix_policy: single      # single | loop
```

`companion` ポリシーには `enabled`、`review_mode`、`fix_policy` のいずれか1つ以上を
指定します。`companion: { review_mode: live }` や
`companion: { fix_policy: loop }` のような mode または fix policy 単独指定は受理され、
`enabled: false` として解決されます。空の `companion: {}` は拒否されます。

global と project の両方にポリシーがある場合、`enabled` の値は論理積で合成されるため、
global 側で無効化した companion を project 側の `true` で再有効化することはできません。
レイヤー合成時に未指定のポリシーは中立として扱い、両方とも未指定なら companion は
無効のままです。

`companion.review_mode` の既定値は `completion` です。project に指定した値は global
を上書きし、project で省略した場合は global の値を継承します。`completion` は実装
エージェントの成功応答後に累積差分をレビューし、`live` は応答中の quiet、forced、
commit 発火を維持します。指定できる値は `completion` と `live` だけで、無効な値は
`runtime.yaml` の読み込み時にエラーになります。`companion.enabled` が `false` でも
mode と fix policy の構造は検証されますが、Companion provider の解決と実行は行われません。

`companion.fix_policy` の既定値は `single` です。project に指定した値は global を
上書きし、project で省略した場合は global の値を継承します。`single` は初回レビュー後に
advisory な修正 follow-up を最大 1 回だけ実行し、その follow-up の再レビューは行いません。
`loop` は従来のレビューと修正の反復動作を維持します。指定できる値は `single` と `loop`
だけで、無効な値は `runtime.yaml` の読み込み時にエラーになります。

companion の provider target（`targets.companions`）とプロバイダ能力要件が適用されるのは
companion が有効な間だけです。無効時も companion 宣言と `targets.companions` の構造検証は
維持されますが、companion の provider 解決と実行は行われません。companion を宣言した
ワークフローは companion 用の provider 設定なしで実行できます。

### run 完了後のループ分析

ループ分析は opt-in 機能です。run の終端成果物が確定した後に分析するにはトップレベルの
`loop_analysis` を追加します。

```yaml
version: 1
loop_analysis:
  enabled: true
  output: file # file | pr-comment。既定値は file
```

有効にすると、成功・失敗・中断した run の終了後に分析を開始します。元の run は分析の完了を待ちません。分析に失敗しても元の結果は変わりません。プロセスが終了直後に強制停止した場合など、分析が始まらないことがあります。

分析はログ、トレース、レポートとワークフロー定義を読み、繰り返しの原因と改善案をまとめます。結果は分析 run の `reports/loop-analysis.md` で確認できます。完全版は `TAKT_CONFIG_DIR`（未設定時は `~/.takt`）の `loop-analysis/` に保存され、公開するレポートからは認識できた秘密情報やローカルパスなどを除去します。

`output: pr-comment` は元の run で自動 PR が有効で、対象の PR が存在する場合にレポートをコメントします。PR がない場合はファイルに結果を残します。分析用のプロバイダは通常の `runtime.yaml` の target で指定してください。global と project の両方に `loop_analysis` があれば project の設定を使います。

runtime モードは、有効な `provider` セクションがある場合に有効になります。`version: 1` だけのファイルでは無効のままで、従来の `config.yaml` による provider 解決をそのまま使います。

### 設定例

```yaml
version: 1

provider:
  defaults:
    profile: sol-medium

  profiles:
    sol-high:
      provider: codex
      model: gpt-5.6-sol
      options:
        reasoning_effort: high
    sol-medium:
      provider: codex
      model: gpt-5.6-sol
      options:
        reasoning_effort: medium
    sol-low:
      provider: codex
      model: gpt-5.6-sol
      options:
        reasoning_effort: low
    router:
      provider: codex
      model: gpt-5.6-luna
      capabilities: readonly
      permission_mode: readonly
      options:
        reasoning_effort: high

  targets:
    personas:
      coder:
        profile: sol-medium
    tags:
      high-stakes:
        profile: sol-high
    steps:
      default/supervise:
        profile: sol-high
      default/implement:
        pool: sol-pool
    internal_agents:
      selector:
        profile: router
      review-completion-judge:
        profile: router
      manager-final-review:
        profile: router

  auto_routing:
    strategy: balanced
    router_profile: router
    pools:
      sol-pool:
        candidates:
          - profile: sol-high
            tier: high
          - profile: sol-medium
            tier: medium
          - profile: sol-low
            tier: low
        fallback_profile: sol-high
```

### 名前付き assignment

`provider.assignments` には起動ディレクトリや `--runtime-assignment <name>` で選択する名前付きの provider 設定セットを定義できます。
各 entry は `defaults` または `targets` の少なくとも一方を持つ必要があり、空の assignment は指定できません。
assignment 内の `defaults` は `profile` または `ladder` の一方を指定し、別の assignment は参照できません。
`targets` はトップレベルの `provider.targets` と同じ形で、`personas`、`tags`、`steps` は
`profile`、`pool`、`ladder` のいずれか、`internal_agents` は `profile` または `ladder`、
`companions` は固定 `profile` を指定できます。

`provider.defaults: { assignment: project-sol }` で既定の assignment を選択できます。
トップレベルの `defaults` は `profile`、`ladder`、`assignment` のいずれか一つを指定します。
選択の優先順位は CLI、タスクに保存された `runtime_assignment`（タスク実行時）、ディレクトリの一致、既定 assignment の順です。project の `defaults` は global の値を丸ごと置き換えます。
未知の assignment や profile、空または複数指定の defaults は agent 起動前にエラーになります。
トップレベルが assignment を指定し、選択先に具体的な defaults がない場合もエラーになります。
トップレベルが profile または ladder の場合は、assignment の defaults を省略するとその値を引き継ぎます。

`provider.directories` はディレクトリパスから assignment 名への map です。照合対象は起動時の project
ディレクトリで、キーは `~` を展開して絶対パス化した後、存在するパスについて realpath 相当に正規化して
完全一致で照合します。前方一致や glob は使いません。値の assignment 名が未定義の場合は読み込み時に
fail-fast します。ディレクトリが一致すると assignment の `defaults` を使用し、省略時はトップレベルの
profile または ladder を使用します。assignment に `targets` がある場合はトップレベルの `provider.targets` 全体を
置き換えます。`personas` だけを残すような map 単位のマージは行いません。`targets` を省略した assignment
はトップレベルの `provider.targets` をそのまま引き継ぎます。`profiles` と `auto_routing` は共有されたままです。

```yaml
provider:
  assignments:
    project-sol:
      defaults:
        profile: sol-medium
      targets:
        personas:
          coder:
            profile: sol-medium
        steps:
          default/implement:
            pool: sol-pool

  directories:
    ~/work/example: project-sol
```

global と project のレイヤーで `assignments` が定義されている場合、同名 entry は project が全体を置き換え、
異なる名前は両方残ります。`directories` は正規化後の同じパスキーについて project が優先し、異なるパスは
両方残ります。これらのマージは assignment の選択前に行われます。assignment 内の profile、pool、ladder
参照も通常の runtime provider 参照と同じく、未定義なら agent 実行前に fail-fast します。

#### 起動時にプリセットを選ぶ

`--runtime-assignment <name>` は global と project の runtime.yaml を合成した後の
`provider.assignments` から名前を選びます。`provider.directories` の一致より CLI 指定が優先します。
assignment は合成直後のトップレベルへ1回だけ適用します。`defaults` を省略するとトップレベルの profile または ladder を継承し、
`targets` を省略するとトップレベルの値を継承します。`targets` を指定すると map 全体を置き換えます。
`profiles`、`auto_routing`、`mcp`、`companion`、`loop_analysis`、`manager` は共通のままです。
既存の `--provider`、`--model`、`--auto-strategy` override は選択後の設定より優先します。

共有する `.takt/runtime.yaml` に profile とコスト重視・品質重視のプリセットを定義します。

```yaml
version: 1
provider:
  profiles:
    sol-high: { provider: codex, model: gpt-5.6-sol, options: { reasoning_effort: high } }
    sol-medium: { provider: codex, model: gpt-5.6-sol, options: { reasoning_effort: medium } }
    sol-low: { provider: codex, model: gpt-5.6-sol, options: { reasoning_effort: low } }
  defaults: { profile: sol-medium }
  targets:
    personas:
      reviewer: { profile: sol-high }
  assignments:
    cost:
      defaults: { profile: sol-low }
      targets:
        personas:
          reviewer: { profile: sol-medium }
    quality:
      defaults: { profile: sol-high }
```

```sh
takt --runtime-assignment cost "#123"
takt run --runtime-assignment quality
takt --pipeline --runtime-assignment cost "#123"
```

この例の `cost` は既定で low、reviewer に medium の推論設定を使います。
`quality` は既定で high を使い、トップレベルの reviewer target を継承します。

このオプションはインタラクティブ起動、直接実行、pipeline、`run`、`watch`、その他のサブコマンドで使えます。
同じ `run` の全タスク、同じ `watch` に後から追加したタスク、内部エージェント、loop-analysis に同じ選択を適用します。
`--runtime-assignment` の選択は設定ファイルにもタスクレコードにも保存しません。
manager が新規タスクの `takt_enqueue_goal_task`、またはタスクを `pending` に戻す `takt_retry_goal_task`・`takt_requeue_goal_task` に `runtimeAssignment` を渡すと、その名前がタスクに `runtime_assignment` として保存されます。
`--runtime-assignment` を指定した起動では、その指定がタスクに保存された `runtime_assignment` より優先されます。
通常のタスク実行による状態更新は従来どおり行います。`--runtime-assignment` 未指定時は、タスクに `runtime_assignment` が保存されていれば、その値を使います。保存値もない場合は、従来どおり directories の一致とトップレベルの設定で解決します。

未定義名、assignments 未定義、有効な runtime provider section がない場合は、どの agent も起動する前に停止します。
エラーには指定名と定義済みの名前一覧、または定義がない旨を表示します。directories や legacy 設定へ戻りません。

個人の `~/.takt/runtime.yaml` に別名の assignment を追加し、共有プリセットと並べて選べます。

```yaml
version: 1
provider:
  profiles:
    personal-model: { provider: codex, model: gpt-5.6-sol, options: { reasoning_effort: medium } }
  defaults: { profile: personal-model }
  assignments:
    personal:
      defaults: { profile: personal-model }
```

```sh
takt run --runtime-assignment personal
```

両層の異なる名前の profile と assignment は合成後も残り、同名の場合は project の entry が全体を置き換えます。

`provider.profiles` に provider、model、options を名前付きで定義します。`capabilities` には provider-options preset 名を指定でき、project → global → builtin の順に探します。profile の `options` は preset より優先されます。必要なら `permission_mode` や別の profile を継承する `extends` も指定できます。global と project に同名の profile がある場合は project の定義が全体を置き換えます。

profile の `provider`、`model` と同じ階層に `context_window: auto`、正の整数、または `{ initial: 正の整数, auto_expand: 真偽値 }` を指定できます。`auto_expand` の省略時は `false` です。省略した `context_window` は `auto` です。`extends` で継承され、選ばれた profile から defaults、persona/tag/step target、ladder、auto routing、内部エージェントへ伝わります。workflow や `config.yaml` に指定するキーではありません。設定能力のないプロバイダーでは無視します。この設定でモデルは変更しません。

```yaml
provider:
  profiles:
    reviewer: { provider: codex, model: gpt-6-luna, context_window: auto }
    reviewer-fixed: { extends: reviewer, context_window: 500000 }
    reviewer-expand: { extends: reviewer, context_window: { initial: 500000, auto_expand: true } }
  defaults: { profile: reviewer }
```

`auto` は組み立て済みのsystem/user指示、構造化出力schema、指示で全文を読む必要があるpolicy/knowledgeを固定量として概算します。本文に含まれるreportは本文として数え、重ねて加算しません。初期の必要量は `ceil((固定量 * 2 + 150000) * 1.2)` です。これはtokenizerによる実測や後続のツール使用量の予測ではありません。ASCIIは4文字で1 token、CJKは1文字で0.75 token、その他の非ASCIIは1文字で0.5 tokenとして概算します。係数は日本語中心のPhase 1観測を参考にした粗い値で、実際のtoken数はモデルと内容で変わります。各段階の実効容量を比較し、収まるならモデルの既定値を維持し、必要に応じて500000と確認済み上限を検討します。同じ容量以下の段階は飛ばします。圧縮を検知すると同じセッションの次回呼び出し・復帰で次の段階へ上げ、完了済み応答はやり直しません。整数指定は固定値として渡し、自動選定や圧縮時昇格を適用しません。

Codexは実効`CODEX_HOME`の`models_cache.json`から、選択モデルの`context_window`、`max_context_window`、`effective_context_window_percent`を読みます。Codexのbase設定と選択された`config_profile`に`model_context_window`があれば、設定の優先順位に従った値を既定容量として扱います。作業ディレクトリ側の設定に同じキーがある場合は、Codexの信頼判定をTAKT側で確定できないため`auto`による上書きを見送ります。この場合も明示的な`initial`を持つobjectは初期値をそのまま渡し、全設定レイヤーの検査後にcacheの上限が確認できればcompaction時に昇格します。設定を読めない場合、custom catalogを指定した場合、モデル情報が欠けている場合は上限も使いません。OpenCode v2 のモデルカタログにある`limit.context`は、拡張可能な上限を示しません。現在は確認済みの上限を登録していないため、`auto`は既定値を維持し、モデル情報を調べるための追加サーバーを起動しません。整数指定とobjectの`initial`は両プロバイダーのnative設定へそのまま渡します。objectの`auto_expand: true`は初回の見積による変更をせず、同じセッションのcompaction時だけ確認済みの次段階へ昇格します。上限が不明な場合や`initial`が確認済み上限以上の場合は昇格しません。`auto_expand: false`と省略時は整数指定と同様に固定します。選択値と概算理由は本文を含めずログへ記録します。

`provider` は継承解決後も必須です。codex、claude、claude-sdk、claude-headless、claude-terminal、copilot、cursor、kiro、pi、deepseek-harness、mock では `model` を省略できます。`extends` で親に model があれば継承し、継承後も model がなければプロバイダーの既定モデルに委ねます。選択されなかった defaults や低優先度の別 profile から model を補完しません。明示的な CLI `--model` または環境変数 `TAKT_MODEL` は優先されます。opencode は例外で、`provider/model` 形式の `model` が必要です。

```yaml
provider:
  profiles:
    provider-default: { provider: codex }
  defaults: { profile: provider-default }
```

内部 agent の権限を制限する場合は、`capabilities` または `permission_mode` を指定した profile を割り当ててください。未指定なら provider の通常設定が使われます。

有効な provider section では `provider.defaults` の指定が必須で、固定の `profile`、順序付きの `ladder`、名前付きの `assignment` のいずれか一つを指定します。`pool` は指定できません。`provider.targets.personas`、`provider.targets.tags`、`provider.targets.steps` のエントリは、固定の `profile`、順序付きの `ladder`、または auto routing 用の `pool` のいずれか一方を指定できます。`pool` はこれらの明示的な workflow target に限り指定できます。`internal_agents` のエントリは固定の `profile` または順序付きの `ladder` を指定できますが、`pool` は指定できません。`companions` のエントリは固定の `profile` のみ指定でき、`pool` と `ladder` は指定できません。step は `<leaf-workflow-name>/<step-name>` 形式で指定し、agent を起動しない制御ノード（`workflow_call` など）は解決対象になりません。

自動ルーティングを使う target には `pool` を指定してください。指定しない target と workflow 外の処理には `provider.defaults` が使われます。`fallback_profile` は選択した pool の中で使われます。

### 解決の優先順位

workflow agent の provider は次の順序で解決し、後のエントリが前のエントリを上書きします。

```text
defaults
  < personas
  < tags
  < steps
```

内部 agent（`selector`、`assistant`、`loop-judge`、`review-completion-judge`、`manager-final-review`）は独立した解決順序を使います。`selector` は動的な作業選択、`assistant` は対話セッション、`loop-judge` は loop monitor の判定、`review-completion-judge` は opt-in した reviewer に再確認が必要かの判定を担当します。各 agent の設定は省略でき、未指定なら通常の既定解決を使います。廃止した `manager-permission-judge` は読み飛ばします。

```text
defaults
  < internal_agents.<agent>
```

同じ優先度の target（例えば複数の一致する tag）が異なる provider を割り当てた場合は暗黙に一方を選ばず fail-fast します。コマンドラインの `--provider` / `--model` は実行時 override であり、legacy と runtime のどちらのモードでも許可されます。

auto routing の candidate は provider/model/options を重複記述せず `provider.profiles` を参照し、router 自身も `router_profile` で profile を参照します。pool・tier などの routing metadata は `provider.auto_routing` で定義します。router 出力の構文や schema に不整合がある場合、または未知の profile を参照した場合は、fallback せず agent 実行前にエラーにします。

### legacy config.yaml からの移行

runtime と legacy の provider 設定は混在させられません。各 legacy 設定を次の移行先へ移してください。

| 既存設定 | 移行先 |
|---|---|
| `provider` / `model` | `provider.defaults` から参照する profile |
| `provider_options` | `provider.profiles.*.options` |
| `provider_routing.personas` | `provider.targets.personas` |
| `provider_routing.tags` | `provider.targets.tags` |
| `provider_routing.steps` | `provider.targets.steps` |
| `persona_providers` | `provider.targets.personas` |
| `takt_providers.selector` / `takt_providers.assistant` | `provider.targets.internal_agents` |
| `auto_routing` | `provider.auto_routing` |
| auto routing candidates | `provider.profiles` を参照する pool candidates |
| workflow 内の provider 指定 | `provider.targets.steps` |

### 混在エラー

有効な `runtime.yaml` provider セクションが legacy provider 設定と共存している場合、TAKT は agent を実行する前に停止し、各箇所とその移行先を示します。

```text
Mixed provider configuration detected: an active runtime.yaml provider section cannot
coexist with legacy provider settings. Remove the runtime.yaml provider section or migrate
the following legacy settings:
  - provider at config.yaml:provider (global) → migrate to provider.defaults + provider.profiles
  - provider_routing at config.yaml:provider_routing → migrate to provider.targets
```

### 初回生成

初回起動時、TAKT は `~/.takt/runtime.yaml` を atomic に生成し、既存ファイルは上書きしません。project 側の `.takt/runtime.yaml` は自動生成されません。新規環境では選択された provider/model を `provider.profiles.default` と `provider.defaults.profile: default` として書き込みます。legacy provider 設定が既に存在する環境には inactive な `version: 1` ファイルだけを生成し、移行するまで動作は変わりません。

## `runtime.yaml` の Runtime MCP 設定

`runtime.yaml` の認証欄には `Bearer ${MCP_TOKEN}` のような参照を書きます。値は環境変数 `MCP_TOKEN` または秘密ファイルの `mcp.servers.<server>.MCP_TOKEN` に置きます。`<server>` は `runtime.yaml` のサーバー名です。

OpenCode のリモート MCP 認証ヘッダーのうち1つでも `credentials.yaml` に解決される場合、同じサーバーの全ヘッダーが中継を通ります。たとえば `Authorization` が認証ファイル由来で `X-Provider-Key` が環境変数由来なら、両方を中継します。TAKT は認証値を保持し、許可された MCP リクエストをループバック中継で設定済みの宛先へ送ります。宛先がループバックの場合は HTTP も使用できます。それ以外は HTTPS が必須です。中継専用の認可情報は起動時にプラグインへ渡し、ファイルの値は OpenCode の起動設定やツールのシェル環境に入りません。シェルだけを許可した呼び出しには中継を割り当てません。Streamable HTTP の SSE 応答を中継できます。リダイレクトと自動 OAuth は無効です。

保護付き起動の制限は、呼び出しで認可された中継先がある場合に適用します。環境変数だけで認証するサーバーは、同じ割り当てに未許可のファイル認証サーバーがあっても直接接続できます。

この中継は OpenCode 2.0.18、2.2.5、2.7.0 に対応します。TAKT は `OPENCODE_CONFIG_DIR` の `opencode.json` と `opencode.jsonc` を検査してから OpenCode に渡します。プロバイダー設定や既存の MCP 定義も利用できます。ディレクトリの相対パスは OpenCode の起動時の作業ディレクトリを基準に解決し、設定内の相対ファイル参照は元の設定ディレクトリを基準に解決します。`model` は `provider/model` 形式の文字列か、`providerID` と `model` を持つオブジェクトで指定できます。TAKT にモデルの明示指定がある場合はそちらを優先します。`runtime.yaml` と設定ディレクトリのどちらで定義したローカル MCP にも、OpenCode サーバーのパスワードと中継の起動フラグは空の値で渡します。

設定ディレクトリ内の MCP が認可済みの中継対象と同名の場合、`runtime.yaml` の定義が優先されます。中継はファイル由来の認証ヘッダーを `runtime.yaml` で設定した HTTP(S) 宛先だけに送ります。

OpenCode と同じプロセスで動くプラグイン、ツール拡張、外部プロバイダーパッケージがある場合は起動前に拒否します。保護付き起動ではプロジェクトの OpenCode 設定を読み飛ばします。`OPENCODE_CONFIG`、`OPENCODE_CLI_CONFIG_CONTENT`、グローバルの OpenCode 設定や拡張、保存済みの外部連携がある場合も起動前に拒否します。保存データを検査できない場合や旧認証ファイルからの移行が未確認の場合も拒否します。中継は明示的な `type: sse`、ユーザー情報やフラグメントを含む URL、不正または重複するヘッダー、`Content-Length` や `Accept` など要求側が設定する予約ヘッダーを拒否します。

`runtime.yaml` の `mcp` セクションは MCP server の定義と agent への割り当てを管理します。`provider` と同じトップレベルに置き、`provider` セクションなしでも単独で有効化できます。その場合は従来の `config.yaml` で provider/model を解決し、MCP server を注入します。

### 設定例

```yaml
version: 1

mcp:
  servers:
    common-tools:
      type: stdio
      command: common-mcp-server
      args: []
      env:
        API_TOKEN: "${COMMON_MCP_API_TOKEN}"
    github:
      type: http
      url: https://api.githubcopilot.com/mcp/
      headers:
        Authorization: "Bearer ${GITHUB_TOKEN}"

  defaults:
    servers:
      - common-tools

  targets:
    personas:
      release-manager:
        servers:
          - github
    tags:
      github:
        servers:
          - github
    steps:
      release/create-pr:
        servers:
          - github
    internal_agents:
      selector:
        exclude:
          - common-tools
```

### スキーマ

通常モードと grill-me モードの両方のアシスタント会話には `mcp.targets.personas.assistant` を使います。
MCP に対応する provider では、アシスタントに内蔵の読み取り専用 `takt` server も付きます。
`takt` という名前で利用者が定義した server はアシスタントに渡されず、内蔵の `takt` server が使われます。
この場合、通知は出ません。
MCP に対応しない provider では、MCP を使わずに会話を続け、その旨を通知します。
例えば、設定済みの Backlog MCP server は次のように割り当てます。

```yaml
version: 1
mcp:
  servers:
    backlog:
      type: stdio
      command: backlog-mcp-server
  targets:
    personas:
      assistant:
        servers: [backlog]
```

| フィールド | 型 | 説明 |
|---|---|---|
| `mcp.servers` | `{ <名前>: ServerEntry }` | 名前付き MCP server 定義（`stdio` / `sse` / `http`）。ここで定義しただけでは有効化せず、`defaults` または `targets` で割り当てる必要があります。 |
| `mcp.defaults.servers` | `string[]` | すべての agent 実行（通常 step、parallel agent、fan-in、内部 agent、サブワークフロー内の leaf step）へ適用される server。 |
| `mcp.targets.personas` | `{ <persona>: { servers?, exclude? } }` | persona 単位の追加/除外。 |
| `mcp.targets.tags` | `{ <tag>: { servers?, exclude? } }` | tag 単位の追加/除外。 |
| `mcp.targets.steps` | `{ <leaf-workflow>/<step>: { servers?, exclude? } }` | step 単位の追加/除外。制御ノード（`workflow_call` など）は解決対象外です。 |
| `mcp.targets.internal_agents` | `{ selector: { exclude? } }` | 内部 agent（`selector`、`assistant`、`manager`）へ適用する除外。`selector.exclude` のみ受け付けます。manager は `mcp.targets.personas.manager` にも一致し、自身の TAKT MCP は常に追加されます。 |

server エントリのフィールドは次のとおりです。

| transport | 必須フィールド | 任意フィールド |
|---|---|---|
| `stdio` | `command` | `args`, `env` |
| `sse` | `url` | `headers` |
| `http` | `url` | `headers` |

### 実効 server 解決

```text
effective servers
  = defaults.servers
  + matched targets.servers
  - matched targets.exclude
```

- server 名は重複を除去します。
- `exclude` は追加より優先します。
- `targets` に未知の server 名が含まれる場合、agent 実行前に fail-fast します。
- `mcp.servers` に定義しただけでは有効化せず、`defaults` または `targets` で割り当てる必要があります。

### global/project のマージ

global と project 両方の `runtime.yaml` が `mcp` セクションを持つ場合、project 側のセクションが global 側を全体置換します。同名 server を field 単位で暗黙に混ぜることはなく、`defaults`/`targets` は project 側の値が優先します。これは `provider` セクションのマージ規則と同じです。

### 環境変数補間

`command`、`args`、`env`、`url`、`headers` 内の `${NAME}` 参照は agent 起動前に `process.env` で解決します。必須の環境変数が未定義なら直ちにエラーにし、空文字列では代用しません。解決済みの秘密値（env, headers）はログやエラーメッセージへ出力しません。

runtime の HTTP/SSE の **headers だけ**で使える `${env:NAME}` は、provider が自身の環境変数を読む指定です。TAKT は定義の有無を確認して変数名を渡し、値を起動引数・一時ファイル・環境変数内の設定 JSON・ログへ転記しません。provider プロセスの環境には変数を残します。`${NAME}` は従来どおり起動前に展開するため、それらの起動素材に値が載る場合があります。固定ヘッダの内容は変わりません。新しい設定キーや `provider_options` の設定は不要です。

```yaml
mcp:
  servers:
    datadog:
      type: http
      url: https://mcp.datadoghq.com/api/unstable/mcp-server/mcp
      headers:
        Authorization: "Bearer ${env:DD_ACCESS_TOKEN}"
        X-Tenant: "${TENANT}"
  defaults:
    servers: [datadog]
```

| Provider / 実行経路 | runtime ヘッダ参照への対応 |
|---|---|
| Codex（MCP 専用実行を含む。CLI 0.162.1 で確認） | 対応。`Authorization: "Bearer ${env:X}"` は `bearer_token_env_var`、値全体が `${env:X}` のヘッダは `env_http_headers` へ変換 |
| OpenCode v2 | 認証ヘッダーが環境変数だけから解決されるサーバーは `OPENCODE_CONFIG_CONTENT` 内で `{env:X}` に変換し、直接接続。認可されたサーバーにファイル由来の認証ヘッダーが1つでもあれば、そのサーバーの全ヘッダーを中継し、保護付き起動の制限を適用 |
| Claude SDK / Headless / Terminal | TAKT のインライン・ファイル・terminal 経路は未確認のため対象サーバを除外 |
| Cursor / Copilot / その他の provider | 未確認のため対象サーバを除外 |

Codex では `Token ${env:X}` のような別の前置文字列や、1 つのヘッダ内の複数参照を表現できません。TAKT は provider 名・サーバ名・理由を含む警告を出し、その実行ではサーバ全体を除外します。未確認の provider にも同じ規則を適用します。他のサーバと後続の workflow step は継続します。平文へのフォールバックは行いません。従来の展開が必要な場合は利用者が `${NAME}` を明示してください。未定義変数は非対応 provider でも除外警告や provider 起動より前にエラーになります。空文字列でも定義済みなら受理します。URL と stdio のフィールドに `${env:NAME}` の意味は追加しません。`${NAME}` の展開結果も provider 参照として再解釈しません。

Codex では参照変数を AI のツールシェルから `shell_environment_policy.filters` で自動除外し、通常の PATH 設定と合成します。PATH 自身が参照対象ならシェル設定へ値を転記しません。通常実行と MCP 専用実行の両方に適用します。他の provider には TAKT が提供する同等のシェル除外がなく、環境変数だけで直接接続する OpenCode では、シェルツールに参照変数が継承される場合があります。

`${NAME}` を使う場合の起動素材への露出先は、Codex と Claude SDK では argv、Claude Headless/Terminal・Cursor・Copilot では一時ファイル、環境変数だけで直接接続する OpenCode では `OPENCODE_CONFIG_CONTENT` の JSON です。`${env:NAME}` は上表の対応経路でこれらへの転記を防ぎますが、provider 自身のプロセス環境から値を削除する機能ではありません。

### provider 別 transport 対応

各 provider は対応する transport を宣言します。解決した server が未対応 transport を使う場合、TAKT は agent 起動前に fail-fast し、provider 名、server 名、transport、対応 transport、runtime.yaml のソースパスを報告します。

| Provider | 対応 transport |
|---|---|
| `claude-sdk` / `claude` / `claude-headless` / `claude-terminal` | `stdio`, `sse`, `http` |
| `codex` | `stdio`, `http` |
| `opencode` | `stdio`, `http` |
| `cursor` | `stdio`, `http` |
| `copilot` | `stdio`, `http` |
| `kiro` | `stdio`, `http` |
| `mock` | `stdio` |

互換性のない transport を別 transport へ推測で変換したり、通知せずに server を除外したりすることはありません。

### legacy workflow MCP モードと移行

MCP 設定も legacy と runtime の混在を許しません。

- `runtime.yaml` に有効な `mcp` セクションがない場合: workflow の `mcp_servers` と `workflow_mcp_servers` ポリシーを使用します。
- `runtime.yaml` に有効な `mcp` セクションがある場合: runtime MCP assignment だけを使用します。
- runtime MCP と workflow `mcp_servers` が同時に存在する場合: 該当 workflow/step と移行先を示して fail-fast します。

runtime MCP モードでは、workflow から MCP server の command、URL、header、env を指定できません。これらは `runtime.yaml` の `mcp` セクションで定義します。

| 既存設定 | 移行先 |
|---|---|
| config の `workflow_mcp_servers` ポリシー | transport の許可設定であり、runtime の割り当てへ値を直接コピーできません。移行時に旧ポリシーを取り除きます。 |
| step の `mcp_servers` マップ | server 定義を `mcp.servers` へ移し、server 名を `mcp.targets.steps` へ手動で割り当てます。 |

## Provider プロファイル

Provider プロファイルを使用すると、各 provider にデフォルトのパーミッションモードと step ごとのパーミッション上書きを設定できます。異なる provider を異なるセキュリティポリシーで運用する場合に便利です。

### パーミッションモード

TAKT は provider 非依存の3つのパーミッションモードを使用します。

| モード | 説明 | Claude | Codex | OpenCode | Pi | DeepSeek Harness | Cursor Agent | Copilot | Kiro CLI | Devin CLI |
|--------|------|--------|-------|----------|----|-----------------|--------------|---------|----------|-----------|
| `readonly` | シェルを含むツールの利用可否と、シェル経由の書き込みを防ぐ仕組みは provider ごとに異なります。各 provider の列を参照してください | `default` | `read-only` | `read-only` | `read`, `grep`, `find`, `ls`, `bash`, `codemode` | この SDK では公開されません | デフォルトフラグ（`--force` なし） | フラグなし | `--trust-tools=read,grep` | `ask` ACP session mode + 生成 `--config` の deny ルール（`exec`、`edit`、`Write(**)`、`mcp__*`） |
| `edit` | 確認付きでファイル編集を許可 | `acceptEdits` | `workspace-write` | `workspace-write` | `read`, `grep`, `find`, `ls`, `edit`, `write`, `bash`, `codemode` | この SDK では公開されません | デフォルトフラグ（`--force` なし） | `--allow-all-tools --no-ask-user` | `--trust-tools=read,grep,write,shell` | `accept-edits` ACP session mode + 生成 `--config` の allow ルール（`exec`、`edit`、`Write(**)`） |
| `full` | すべてのパーミッションチェックをバイパス | `bypassPermissions` | `danger-full-access` | `danger-full-access` | 登録済み Pi tool すべて | この SDK では公開されません | `--force` | `--yolo` | `--trust-all-tools` | `bypass` ACP session mode。permission 要求には `allow_once` で応答 |

Claude SDK（`claude-sdk` とその別名 `claude`）で `full` を要求しても、組織の管理ポリシーなどにより `bypassPermissions` が採用されない場合があります。TAKT は新規・再開セッションの `system/init` が報告した実際のモードを確認し、`bypassPermissions` でなければ `auto` への切り替え完了までツール実行を待たせます。ツールの許可・拒否は Claude CLI が判断します。要求したモード・実際のモード・切り替え先を警告ログに記録します。`auto` への切り替えも拒否された場合は失敗を警告ログに記録し、待機を解除して init が報告したモードで続行します。この警告は manager の会話本文に関する診断ログ抑制とは別に、通常のログ設定に従って出力します。この切り替えは `claude-headless` と `claude-terminal` には適用しません。

manager の自前 MCP ツールは SDK の `allowedTools` に登録して事前承認します。他の通常ツールや利用者の MCP ツールは引き続き利用可能で、それぞれの権限設定に従います。director も既存の専用ツール制限を通じて自前 MCP ツールを事前承認します。

Devin は print モードではなく `devin acp`（stdio 上の Agent Client Protocol）経由で実行されるため、permission mode は3つの層で強制されます。`session/set_mode` で設定する ACP session mode（`readonly` は `ask`、`edit` と未設定は `accept-edits`、`full` は `bypass`）、ユーザーの Devin config（`$XDG_CONFIG_HOME/devin/config.json`、既定 `~/.config/devin/config.json`。Windows は `%APPDATA%\devin\config.json`）を元に生成した `--config` へ追加する permission ルール、そして `session/request_permission` への応答です。TAKT に届いた要求に対しては `allow_once` が `full` モードでのみ選択され、`allow_always` は Devin config に決定を永続化するため選択されません。`strict-readonly` の internal-agent 隔離では `Fetch(**)` も追加で拒否します。

生成する `--config` が置き換えるのは Devin のユーザーレベル config のみです。リポジトリ内のプロジェクトレベル `.devin/config.json`（および `.devin/config.local.json`）は Devin でより優先され、その `permissions.allow` ルールは Devin が TAKT に permission を要求する前に tool call を事前承認します。実測では、`edit` モードまたは permission mode 未設定時に、リポジトリの `.devin/config.json` に `allow: ["exec", ...]` があると TAKT が拒否するはずの shell コマンドが実行されました。`readonly` と `strict-readonly` は影響を受けません（ACP `ask` モードは write/exec tool を公開しないため）。また、TAKT が発行するルールについては TAKT の `deny` ルールがプロジェクトの `allow` ルールに優先します。信頼できないリポジトリで `edit` モードの Devin step を実行する前に、そのリポジトリの `.devin/config.json` を確認してください。

Pi の permission mode は SDK の active-tool allowlist であり、OS sandbox ではありません。また、TAKT は Pi に tool ごとの確認 prompt を追加しません。Pi の `readonly` と `edit` はどちらも `bash` を有効化し、file tool は絶対 path も受け取れます。信頼できる workflow input と extension だけで実行してください。internal agent の role に狭い権限が必要なら、Pi の profile に capabilities と permission mode を明示してください。

### 設定方法

Provider プロファイルはグローバル設定とプロジェクト設定の両方で定義できます。

```yaml
# ~/.takt/config.yaml（グローバル）または .takt/config.yaml（プロジェクト）
provider_profiles:
  codex:
    default_permission_mode: full
    step_permission_overrides:
      ai_review: readonly
  claude-sdk:
    default_permission_mode: edit
    step_permission_overrides:
      implement: full
```

### パーミッション解決の優先順位

まず、provider プロファイルから次の順序でモードを選びます。最初に見つかった設定を使います。

1. **プロジェクト** `provider_profiles.<provider>.step_permission_overrides.<step>`
2. **グローバル** `provider_profiles.<provider>.step_permission_overrides.<step>`
3. **プロジェクト** `provider_profiles.<provider>.default_permission_mode`
4. **グローバル** `provider_profiles.<provider>.default_permission_mode`

選んだモードには step の `required_permission_mode` を必ず下限として適用します。プロファイルのモードが要求モードより低い場合は、要求モードに引き上げます。たとえば、step が `edit` を要求し、プロファイルが `readonly` に解決される場合、実効モードは `edit` になります。

プロファイルからモードを選べない場合は、step の `required_permission_mode` を使います。その指定もなければ `readonly` です。

すべての provider で、組み込みの `default_permission_mode: edit` が常に解決対象になります。project と global のどちらの `provider_profiles` も未設定の場合、実効モードは `edit` です。step の `required_permission_mode` がより高いモードを要求する場合は引き上げられます。

権限プロファイルのキーは選択されたprovider名と一致する必要があり、キー同士はエイリアスとして扱いません。新しい既定値または明示した `claude-sdk` を使う場合は、旧 `provider_profiles.claude` の設定を `provider_profiles.claude-sdk` に移してください。明示した `claude` は `claude` キー、`claude-headless` は `claude-headless` キーを使います。provider未指定で旧 `claude` プロファイルに `readonly` を設定していた場合、移行しないと設定が適用されず、SDKの組み込み既定値 `edit` に戻る可能性があります。

### Legacy `config.yaml` Provider Routing

runtime モードが無効な場合、`provider_routing` を使うと workflow を複製せずに step を別の provider、model、provider 固有オプションへルーティングできます。`~/.takt/config.yaml` と `.takt/config.yaml` のどちらでも定義できます。runtime モードでは [Runtime Provider 設定](#runtime-provider-設定runtimeyaml) の `provider.targets` を使用し、legacy routing との混在は拒否されます。

```yaml
# ~/.takt/config.yaml
provider_routing:
  personas:
    coder:
      provider: codex
      model: gpt-5
      provider_options:
        codex:
          reasoning_effort: high
  tags:
    implementation:
      provider: codex
      model: gpt-5
    review:
      provider: opencode
      model: opencode/qwen3-coder-next
    final-gate:
      provider: codex
      model: gpt-5
      provider_options:
        codex:
          reasoning_effort: high
    edit:
      provider_options:
        codex:
          network_access: true
  steps:
    ai-antipattern-review-2nd:
      provider: opencode
      model: opencode/qwen3-coder-next
```

```yaml
# workflow.yaml
steps:
  - name: implement
    persona: coder
    persona_name: implementation-coder
    tags: [implementation, edit]
```

`provider_routing.personas` は workflow step の raw `persona` キーを使います。`persona_name` は表示専用で、routing には影響しません。`provider_routing.tags` は step の `tags` に一致する entry を適用します。複数 tag が一致した場合は step に書かれた順に適用され、後ろの tag が同じ provider / model / provider_options leaf を上書きします。`provider_routing.steps` は workflow step の `name` を使います。有効な runtime 設定ではこれらの legacy 設定は混在エラーになり、`provider.targets` へ移行します。

各 routing entry では `provider`、`model`、`provider_options` を指定できます。これらは個別に省略できますが、各 entry には少なくとも 1 つ必要です。空の `provider_options` オブジェクトは受理されません。

legacy モードの workflow step では provider / model の優先順位は次のとおりです。

```text
CLI / 環境変数の明示 override
> provider_routing.steps.<step.name>
> provider_routing.tags.<tag>
> provider_routing.personas.<raw persona key>
> persona_providers.<persona display name>  # deprecated legacy
> effective auto_routing（auto.rules / auto.dynamic / auto.fallback）
> project .takt/config.yaml
> global ~/.takt/config.yaml
> provider default
```

provider は上記の優先順位で選択されます。model は model が指定された最初のレイヤーで決まります。同じ指定に provider もある場合、その provider が選択済み provider と一致するときだけ model を使います。不一致なら model は未指定となり、下位レイヤーの model は探しません。provider を伴わない model 指定はそのまま渡します。

workflow YAML には provider/model のレイヤーがありません。`internal_agents` seat は合成された engine step を runtime 側で解決し、workflow の promotion は runtime target ladder だけを進めます。

### Auto Routing

legacy モードで TAKT に provider と model の両方を candidate list から選ばせる場合は project `.takt/config.yaml` または global `~/.takt/config.yaml` に `auto_routing` を定義します。runtime モードでは `runtime.yaml` の `provider.auto_routing` と profile target を使用し、workflow YAML から auto routing を有効化・上書きすることはできません。workflow step 外の処理には legacy config の具体 provider/model、または runtime の default を使用します。

```yaml
provider: codex
model: gpt-5.6-luna

auto_routing:
  strategy: balanced # cost | balanced | performance
  router:
    provider: codex
    model: gpt-5.6-luna
  candidates:
    - name: advanced
      description: Planning, final decisions, requirement-fulfillment judgment, and other advanced reasoning
      provider: codex
      model: gpt-5.6-sol
      routing_tier: high
    - name: coding
      description: Implementation, tests, debugging, and refactoring
      provider: codex
      model: gpt-5.6-terra
      routing_tier: medium
    - name: lightweight
      description: Formatting and small mechanical edits
      provider: codex
      model: gpt-5.6-luna
      routing_tier: low
  rules:
    steps:
      security-audit: advanced
  default_pool: general
  candidate_pools:
    general:
      candidates: [lightweight, coding, advanced]
      fallback: advanced
    implementation:
      candidates: [coding, advanced]
      fallback: advanced
  pool_rules:
    tags:
      implementation: implementation
```

legacy モードでは最上位の `provider` と `model` が既定値です。`auto_routing.candidates` には候補ごとの provider と model を指定します。自動選択は workflow step に適用され、step 外の処理には最上位の設定が使われます。

assistant 会話（インタラクティブモードの計画会話、既存タスクへの追加指示 (instruct)、リトライ対話）は auto routing を通りません。設定済みなら `takt_providers.assistant`、未設定なら top-level provider/model を解決し、この assistant 設定はその他の内部処理の default にはなりません。CLI の `--provider` / `--model` override が適用されるのはインタラクティブモードの計画会話だけで、instruct / retry には適用されません。解決可能な assistant または top-level provider がない場合、assistant は起動時に `Provider is not configured.` で失敗します。

runtime モードの `provider.defaults` には profile、ladder、または既定の名前付き assignment を指定します。assignment を指定した場合は、選択した assignment の `defaults` にある profile または ladder を使います。自動ルーティングを使う target には pool を指定してください。pool の candidate は `provider.profiles` を参照します。pool 選択の hard rule は `tags`、`steps`、`personas` の順に評価します。provider target 自体の優先順位は `defaults < personas < tags < steps` です。hard rule が一致しない場合は `pool_rules` と router の tier に従って候補を選びます。

candidate の `routing_tier` は `high`、`medium`、`low` のいずれかです。runtime profile が provider/model/options を保持するため、candidate はこれらを重複記述せず profile を参照します。CLI は `--auto-strategy cost|balanced|performance` で strategy を上書きでき、runtime の auto-routing target に到達するまで伝播します。

Routing decision は local-only telemetry で、デフォルトでは記録されません。`telemetry.routing_decisions` を有効化した場合（`takt telemetry enable` または `routing_decisions: true`）、TAKT は project `.takt/events/` ディレクトリ配下に NDJSON として書き込みます。TAKT は routing decision をアップロードしません。この local recording 設定の確認・変更には `takt telemetry status`、`takt telemetry enable`、`takt telemetry disable` を使います。

provider options は runtime profile、capability preset、config、環境変数から解決します。workflow YAML には provider options を直接書けません。preview、doctor、validation、summary、report でも同じ設定が使われます。

`provider_options` は leaf ごとに解決します。runtime モードでは profile の options を使い、workflow YAML の `provider_options` は受け付けません。従来の `config.yaml` モードでは通常、環境変数または CLI 由来の設定が優先されます。`base_url` だけは `provider_routing.steps` → `provider_routing.tags` → `provider_routing.personas` → 非推奨の `persona_providers` → project `.takt/config.yaml` → global `~/.takt/config.yaml` → TAKT 環境変数の順に解決します。preview、doctor、validation、summary、report も workflow 実行と同じ解決を使います。

project `.takt/config.yaml` で指定できる `base_url` は `127.0.0.1`、`127.x.x.x`、`localhost`、`*.localhost`、`::1` などの loopback host に限られます。外部の provider base URL はユーザー管理の global config または `TAKT_PROVIDER_OPTIONS_CODEX_BASE_URL` / `TAKT_PROVIDER_OPTIONS_CLAUDE_BASE_URL` / `TAKT_PROVIDER_OPTIONS_DEEPSEEK_HARNESS_BASE_URL` に設定してください。

`persona_providers` は既存 config のため引き続き使用できますが、新規設定では deprecated です。これは step の persona display name を使うため、raw `persona` キーではなく `persona_name` 由来の名前に一致することがあります。

```yaml
persona_providers:
  implementation-coder:
    provider: codex
    model: gpt-5
    provider_options:
      codex:
        reasoning_effort: high
```

capability から、共有 YAML の provider-options preset を名前で参照できます。名前は `.takt/provider-options`、`~/.takt/provider-options`、`builtins/{lang}/provider-options` の順に first-match で解決されます。repertoire package からインストールされた workflow ではそれらより先に package-local の `provider-options/` が参照されます。`@owner/repo/name` 形式の scoped ref は別の repertoire package の `provider-options/` から `name` を解決します。workflow YAML で参照できるのは capability preset だけで、provider/model/options の定義は runtime profile（または既存の legacy config layer）に置きます。

capability preset の解決は、preset または path を解決できない場合、scoped ref が利用可能な repertoire package を指していない場合、参照先 YAML が不正または provider-options object でない場合、extends チェーンが循環している場合、削除済みの `$ref` キーが使われた場合に、設定エラーとして fail fast します。

相対 path は、その参照を書いたファイルのディレクトリを基準に解決します。workflow から path 形式の参照だけをたどる場合、相対 path は workflow directory 内に制限されます。名前付き preset または scoped preset を読み込むと、その先の相対 path は読み込んだ preset のディレクトリ内に制限されます。symlink 解決後の実体も、この範囲内に留まる必要があります。絶対 path と、実体がこの範囲外へ出る path は拒否されます。

provider option は対応する `TAKT_PROVIDER_OPTIONS_*` 環境変数でも指定できます。主な例を示します。

| 対象 | 環境変数の例 |
|---|---|
| OpenCode の model variant | `TAKT_PROVIDER_OPTIONS_OPENCODE_VARIANT=high` |
| Codex・Claude・DeepSeek の base URL | `TAKT_PROVIDER_OPTIONS_CODEX_BASE_URL=http://127.0.0.1:8787/v1`、`TAKT_PROVIDER_OPTIONS_CLAUDE_BASE_URL=http://127.0.0.1:8787`、`TAKT_PROVIDER_OPTIONS_DEEPSEEK_HARNESS_BASE_URL=http://127.0.0.1:8787/v1` |
| Codex の権限と Skill | `TAKT_PROVIDER_OPTIONS_CODEX_PERMISSION_CONTROL=codex`、`TAKT_PROVIDER_OPTIONS_CODEX_SKILLS_REPO=true`、`TAKT_PROVIDER_OPTIONS_CODEX_SKILLS_USER=true` |
| Claude の Skill | `TAKT_PROVIDER_OPTIONS_CLAUDE_SKILLS_ENABLED=true` |
| Claude terminal | `TAKT_PROVIDER_OPTIONS_CLAUDE_TERMINAL_BACKEND=tmux`、`TAKT_PROVIDER_OPTIONS_CLAUDE_TERMINAL_TIMEOUT_MS=900000`、`TAKT_PROVIDER_OPTIONS_CLAUDE_TERMINAL_KEEP_SESSION=false`、`TAKT_PROVIDER_OPTIONS_CLAUDE_TERMINAL_TRANSCRIPT_POLL_INTERVAL_MS=500` |
| Kiro の agent・effort・mode | `TAKT_PROVIDER_OPTIONS_KIRO_AGENT=planner-agent`、`TAKT_PROVIDER_OPTIONS_KIRO_EFFORT=medium`、`TAKT_PROVIDER_OPTIONS_KIRO_MODE=spec` |
| Pi の推論・リソース | `TAKT_PROVIDER_OPTIONS_PI_THINKING_LEVEL=high`、`TAKT_PROVIDER_OPTIONS_PI_EXTENSIONS='["npm:pi-fff"]'`、`TAKT_PROVIDER_OPTIONS_PI_NO_EXTENSIONS=true`、`TAKT_PROVIDER_OPTIONS_PI_NO_SKILLS=true`、`TAKT_PROVIDER_OPTIONS_PI_NO_PROMPT_TEMPLATES=true`、`TAKT_PROVIDER_OPTIONS_PI_NO_THEMES=true`、`TAKT_PROVIDER_OPTIONS_PI_NO_CONTEXT_FILES=true` |
| Pi の system prompt | `TAKT_PROVIDER_OPTIONS_PI_SYSTEM_PROMPT_MODE=append` または `replace` |

legacy `config.yaml` モードの `base_url` では、`provider_routing` の設定が環境変数より優先されます。

runtime target を使うと、同じ workflow の step ごとに provider と model を選べます。

以下の provider 固有オプション例は互換性のために残る legacy `config.yaml` の option bag を示します。runtime モードでは `runtime.yaml` の `provider.profiles.<name>.options` に置き、workflow では対応する capability leaf だけを指定してください。

### プロバイダー固有オプションの実用例

#### Provider base URL (`base_url`)

OpenAI 互換または Anthropic 互換の proxy へ対応 provider を向けるには `base_url` を使います。

```yaml
provider_options:
  claude:
    base_url: http://127.0.0.1:8787
  codex:
    base_url: http://127.0.0.1:8787/v1
```

`base_url` は Claude SDK 系（`claude-sdk`、`claude`、`claude-headless`）、Codex、DeepSeek Harness で使えます。TAKT の `provider_options.*.base_url` は各 provider の `ANTHROPIC_BASE_URL`、`OPENAI_BASE_URL`、`DEEPSEEK_BASE_URL` より優先されます。

project config ではローカルの loopback アドレスだけを指定できます。外部の proxy や gateway を使う場合は global config または対応する `TAKT_PROVIDER_OPTIONS_*_BASE_URL` 環境変数で設定してください。

#### DeepSeek Harness (`deepseek-harness`)

DeepSeek Harness は公式 TypeScript SDK と runtime を使います。利用前に `takt install deepseek-harness` を実行してください。SDK は TAKT の管理ディレクトリ（既定 `~/.takt/deepseek-harness/sdk`）へ導入されます。対応環境は glibc `>= 2.28` の Linux x64/arm64、macOS arm64 `>= 14.0`、Windows x64 です。導入済みの状態に問題がある場合は `takt install deepseek-harness --force` で入れ直せます。

```yaml
provider: deepseek-harness
model: deepseek-v4-flash
provider_options:
  deepseek_harness:
    base_url: http://127.0.0.1:8787/v1
    max_tokens: 4096
    request_timeout_ms: 3600000
    shutdown_timeout_ms: 1000
    plugins:
      - npm:@example/cordis-plugin@1.2.3
      - source: npm:another-cordis-plugin@2.0.0
        id: another-plugin
        config:
          enabled: true
      - id: example-plugin
        source: git:https://github.com/example/plugin.git
        ref: v1.2.3
        config:
          enabled: true
```

`plugins` は global config（`~/.takt/config.yaml`）または信頼された global runtime profile に設定してください。project/workflow config からの plugin 指定は拒否します。利用者が管理する `TAKT_PROVIDER_OPTIONS_DEEPSEEK_HARNESS_PLUGINS` の JSON 配列でも指定できます。空の配列で plugin を無効化することは許可します。plugin は runtime と同じ権限で実行され、認証情報にもアクセスできるため、信頼するコードだけを読み込んでください。plugin の `config` 値は preview・session log・telemetry では秘匿され、runtime に渡す値は変更しません。

DeepSeek Harness plugin は npm package または Git の HTTPS / SSH repository から読み込めます。npm は文字列の `npm:<package-spec>`、または `source` を持つ object で指定できます。object の `id` と `config` は省略可能です。TAKT は npm package を一時 directory に導入し、package の `exports` または `main` から entrypoint を解決します。runtime 終了時に一時ファイルを削除し、lifecycle script は実行しません。npm plugin は runtime と同じ権限で動作し、認証情報にもアクセスできるため、信頼できる package だけを指定してください。package version を固定するとトップレベルの package tarball を固定できますが、それだけでは依存関係の解決の再現性は保証されません。TAKT は `--package-lock=false` で導入するため、公開 package に適切な `npm-shrinkwrap.json` が含まれていない場合、範囲指定された間接依存のバージョンは実行ごとに変わることがあります。認証情報や機密の query parameter を含む URL は npm の起動前に拒否します。認証には保護された npm 設定を使用してください。

公式 runtime が設定された npm plugin の未ロードを報告した場合、TAKT はその provider 呼び出しを停止し、raw plugin 診断を転送せずに entrypoint/configuration の確認を促します。

Git source の動作も引き続き利用できます。平文の `http://` と `git://` source は拒否します。必要に応じて Git URL の前に `git:` を付け、`ref` に tag、branch、commit を指定してください。Git source revision の指定には tag または commit の固定を推奨します。ただし、固定 ref だけでは依存関係の解決の再現性は保証されません。repository に `package.json` がある場合、TAKT は `npm install --package-lock=false` で依存関係を導入するため、実行ごとに解決される依存バージョンが変わることがあります。`ref` を省略すると repository の既定 revision を使い、warning を表示します。private repository は既存の SSH 鍵または Git credential helper で認証してください。SSH source では標準の `git` username を使用できますが、password、token、secret は埋め込まないでください。それ以外の credential を含む URL は Git 実行前に拒否されます。Git と askpass の prompt は無効化し、既定の SSH は batch mode で実行します。TAKT 実行前に認証情報と信頼する host key を設定してください。既存の custom SSH command/executable は保持します。

`base_url` は省略できます。project config では loopback アドレスだけを指定でき、外部 endpoint は global config または `TAKT_PROVIDER_OPTIONS_DEEPSEEK_HARNESS_BASE_URL` で指定します。provider 固有の環境変数 `DEEPSEEK_BASE_URL` より TAKT の `base_url` 設定が優先されます。

認証には公式 store `$DSH_HOME/.credentials.yaml`（既定 `~/.dsh/.credentials.yaml`）または環境変数を使います。環境変数名は `$DSH_HOME/settings.yaml` の `llm-deepseek.apiKeyEnv` で指定でき、既定は `DEEPSEEK_API_KEY` です。選択された環境変数が保存済み credential より優先されます。store に `llm-deepseek.baseURL` がある場合は、使用する endpoint と一致させてください。既存の store を使う場合は保持し、導入後に新しい TAKT session または run を開始してください。

同じ runtime が動作し、model・認証・runtime 設定が変わらない間は session を継続できます。runtime の終了や設定変更後に SDK は会話履歴を復元できません。対話では次の利用者ターンから新しい session を開始し、workflow では新しい TAKT session または run を開始してください。認証元や endpoint を切り替える場合も新しい session または run が必要です。

DeepSeek SDK はファイル操作、検索、shell、subagent などのツールを使います。SDK の workspace-write は書き込みを制限しますが、secret file の読み取りを隔離しません。信頼する workspace で実行してください。TAKT は SDK の session ファイルへの永続化と session log の API 送信を無効にしています。

DeepSeek SDK 自体には permission mode/callback はありません。TAKT は `readonly`/`edit`/`full` の permission mode（および `bypassPermissions`）を SDK の permission preset `read-only`/`workspace-write`/`danger-full-access` に step ごとに割り当てます。異なる権限レベルは process/session を共有しません。`danger-full-access` は `full` または `bypassPermissions` が明示されたときだけ使います。non-interactive な実行は approval を待たず、sandbox の外の操作は拒否されます。`allowedTools` と読み取り専用のファイル参照は SDK が強制できないため、黙って無視せず解決方法を示すエラーになります。`maxTurns` は SDK に turn 上限がないため引き継ぎません。前の step と system prompt が異なる step は古い runtime を再利用せず、新しいセッションで実行します。report phase と status phase は、process 作成時に phase の prompt が設定されるため、新しい読み取り専用セッションで実行します。structured output と image attachment は引き続き未対応です。

以前の Python/uv 版から移行する場合は、`runtime_mode` と Python/uv 専用 option、および `TAKT_PROVIDER_OPTIONS_DEEPSEEK_HARNESS_RUNTIME_MODE` と `TAKT_PROVIDER_OPTIONS_DEEPSEEK_HARNESS_PYTHON_PATH` を設定から除いてください。現在の導入コマンドは `takt install deepseek-harness` です。旧 `venv/`、`pyproject.toml`、`uv.lock` を手動で整理する場合は、すべての TAKT/DeepSeek process を停止し、必要なデータをバックアップしてから旧環境のファイルであることを確認してください。`$DSH_HOME` の credential store と現在の `deepseek-harness/sdk`、`state/`、`dsh-home/`、`install.lock` は保持します。

別の TAKT process が同じ管理ディレクトリの runtime を使用中なら、その終了を待つか別の `TAKT_CONFIG_DIR` を使います。持ち主の process が終了した `.runtime-state-lock` は自動で回収されます。cleanup barrier は、記録されたすべての runtime の終了が確認できた時点で自動的に解除されます。記録された runtime が生きている可能性がある間や、状態を判定できない間は fail-closed のまま残ります。retained lock、旧形式の 1 行ロック、回収用 claim は fail-closed のまま残ります。異常終了後に起動が拒否される場合は、旧 runtime・supervisor・tool process と、同じ state directory を使う他のすべての TAKT process が終了したことを確認し、手動整理が終わるまで再起動しないでください。その後に限り `deepseek-harness/state/` の `.runtime-state-lock`、`.runtime-state-lock.reclaim`（存在する場合）、`cleanup-blocked` を手動で整理できます。

#### ネットワークアクセス (`network_access`)

実装系の step で `npm install` / `pip install` / `gradle` / `mvn` などネットワークを使うコマンドを実行する場合、provider のサンドボックスでネットワークがブロックされて失敗することがあります。プロバイダーごとに次のように設定してください。

Codex はデフォルトでネットワーク遮断されています。許可するには次のとおりです。

```yaml
provider_options:
  codex:
    network_access: true
```

TAKT が権限を管理する Phase 1 では、書き込みを禁止したまま通信を許可できます。`edit: false` の step と `permission_mode: readonly` に解決された呼び出しが対象です。`permission_control: codex` では Codex 側で通信を設定してください。Phase 2 と `strict-readonly` で動く TAKT の内部呼び出し（隔離された構造化呼び出しなど）は、`network_access: true` でも書き込みと通信を禁止します。`permission_control: codex` で `readonly_permission_base` を指定すると、その継承元を読み取り専用・通信なしにした権限プロファイルを使うため、利用者の `deny` も効きます。

OpenCode はネイティブのサンドボックスを持ちません。TAKT は `webfetch` / `websearch` ツールの権限を抽象化レイヤーで制御し、同じキーで設定できます。

```yaml
provider_options:
  opencode:
    network_access: true
```

OpenCode のツール許可リストでは lowercase の OpenCode tool 名を使います。

```yaml
provider_options:
  opencode:
    allowed_tools: [read, glob, grep, bash, websearch, webfetch]
```

runtime profile または capability preset で設定できます。legacy モードでは `provider_routing`、deprecated の `persona_providers`、project、global config からも設定できます。環境変数 `TAKT_PROVIDER_OPTIONS_CODEX_NETWORK_ACCESS=true` でも上書きできます。

#### Codex の context compaction からの復帰

Codex の developer instructions には、TAKT が各 turn に渡す現在の担当指示を優先する固定ルールを設定します。担当、persona、フェーズなどの現在の指示は turn の `taktCurrentInstructions` に、作業依頼は `userInstruction` に分けて渡します。現在の担当指示は過去の担当や progress notes より優先されます。利用者の既存の `developer_instructions` 設定はこのルールで上書きしますが、設定ファイルは変更しません。ルールの変更前に作られた workflow session は新しい session key では再開せず、現在の指示から開始します。報告フェーズでは保存済みの作業結果を新しい依頼に含めます。

macOS と Linux では、管理されている Codex が Phase 1 の圧縮済み履歴を rollout に保存すると、TAKT は進行中の turn を中断できます。プロセスの終了を待ち、同じ rollout で中断を確認してから、元の指示と保存済みの progress notes を使ってその thread を再開します。中断との競合で turn が完了した場合や、Windows・カスタム Codex 実行ファイルなどで turn の終了後にしか圧縮を確認できない場合は、応答を判定してから再開の要否を決めます。

完了判定には MCP ツールを持たない独立した読み取り専用の Codex session を使います。具体的な指摘を伴う REJECT もレビューの完了として扱い、元の応答を返します。担当ステップが未完了なら、作業中の thread に元の Phase 1 指示の全文と現在の権限を渡して再開します。判定に失敗した場合や結果が不正な場合は provider call を失敗にします。

復帰 turn でツールによる進展がなく、再び compaction が起きて復帰が必要になる状態が3回連続すると失敗を返します。成功したツールの新しい出力や適用済みのファイル変更があれば回数をリセットするため、復帰の累計回数には上限を設けません。progress notes の利用や保存の成否は回数に影響しません。assistant の応答文から compaction を推測することはありません。この event を発行しない provider や復帰に対応しない provider の動作は変わりません。この自動復帰は workflow の `session: compact` とは別の処理です。

#### Codex の fast mode (`fast_mode`)

`provider_options.codex.fast_mode` で Codex の fast mode を明示的に設定できます。

```yaml
provider_options:
  codex:
    fast_mode: true
```

`true` と `false` はどちらも明示値として扱われます。省略した場合、TAKT は
`features.fast_mode` を Codex に渡さず、Codex 自身の既定値を維持します。環境変数では
`TAKT_PROVIDER_OPTIONS_CODEX_FAST_MODE=true` または
`TAKT_PROVIDER_OPTIONS_CODEX_FAST_MODE=false` を使用できます。

runtime profile、legacy の `provider_routing`、project・global の `provider_options`、環境変数から指定できます。`takt exec` では選択した runtime default の設定が使われます。

#### Codex の permission control (`permission_control`)

Codex の権限はデフォルトで TAKT が管理します。これは `permission_control: takt` と同じです。書き込み可否と `network_access` を別々に解決します。Phase 1 では `edit: false` または解決済みの `permission_mode: readonly` により書き込みを禁止します。`permission_mode: full` でも `edit: false` が優先されます。

| 書き込み | `network_access` | Codex に渡す設定 |
|---|---|---|
| 許可 | `true` | `workspace-write` sandbox（`full` なら `danger-full-access`）と `networkAccessEnabled: true` |
| 許可 | `false` / 未指定 | 従来の sandbox マッピング。明示した `false` は渡し、未指定なら Codex の既定値を維持 |
| 禁止 | `true` | sandbox フラグを渡さず、`:read-only` を継承して `network.enabled=true` にした `takt-readonly-network` 権限プロファイルを `--config` で渡す |
| 禁止 | `false` / 未指定 | `read-only` sandbox |

TAKT が権限を管理する場合は、書き込み可能な step を含むすべての `codex exec` に `--ignore-rules` を付けます。新規セッションと `exec ... resume <id>` の両方が対象です。これにより、サンドボックス外でのコマンド実行を許可する利用者・プロジェクトの execpolicy `.rules` ファイルを読み込ませません。`permission_control: codex` ではルールを利用者の設定に委ねます。ただし Phase 2、`strict-readonly` で動く TAKT の内部呼び出し（隔離された構造化呼び出しなど）、MCP のみに副作用を許可するモードは常に `--ignore-rules` を付け、書き込みと通信を禁止します。Phase 2 またはこれらの内部呼び出しで `config_profile` を指定した場合は `--ignore-rules` と `--profile <name>` の両方を渡します。`permission_control: codex` で `readonly_permission_base` を指定した場合も、Phase 2 と `strict-readonly` の呼び出しには `--ignore-rules` を付け、`--sandbox` は渡しません。補助コマンドの `mcp list` / `mcp get` には exec 用のフラグを付けません。

Codex 側へ権限制御を委譲する場合だけ、明示的に opt-in します。

```yaml
provider_options:
  codex:
    permission_control: codex
    network_access: true
    reasoning_effort: high
    fast_mode: true
    skills:
      repo: true
```

`permission_control: codex` ではサンドボックスとネットワークの権限を Codex の設定に委ねます。この場合、TAKT の `network_access` は Codex の実効権限に反映されません。非対話実行の `approvalPolicy: never` は引き続き適用されるため、使用する Codex の設定を確認してください。`reasoning_effort`、`fast_mode`、`skills` は通常どおり適用されます。

Phase 1 の `permission_control: codex` では `edit: false` や `permission_mode: readonly` でも TAKT の sandbox・ネットワーク指定を省略し、実効権限を Codex の設定に委ねます。`strict-readonly` を指定しない構造化呼び出しにも同じ規則を適用します。Phase 2 と `strict-readonly` で動く TAKT の内部呼び出し（隔離された構造化呼び出しなど）は例外で、権限の委譲時も TAKT が管理します。`readonly_permission_base` の指定が無いときは `read-only` sandbox と `networkAccessEnabled: false` を渡します。指定があるときは、継承元を `extends` して作業フォルダ・`/tmp`・`$TMPDIR` を `read`、通信を無効にした権限プロファイルを `--config` で渡し、`--sandbox` は渡しません。MCP のみに副作用を許可するモードも `read-only` sandbox を維持し、通信と Web 検索を明示的に禁止します。このモードと `permission_control: codex` は併用できません。

Codex の設定プロファイルを名前で選択するには、`permission_control: codex` と一緒に `config_profile` を指定します。

```yaml
provider_options:
  codex:
    permission_control: codex
    config_profile: automation-review
```

環境変数 `TAKT_PROVIDER_OPTIONS_CODEX_CONFIG_PROFILE=automation-review` でも設定できます。

`config_profile` に使えるのは ASCII の英字・数字・ハイフン・アンダースコアからなる名前です。`permission_control: codex` と組み合わせ、runtime profile または従来の project・global 設定で指定します。TAKT は `codex exec --profile <name>` を渡し、Codex が `$CODEX_HOME/<name>.config.toml` を読み込みます。権限を含む profile の内容を確認してから使用してください。

##### Phase 2 と strict-readonly の継承元 (`readonly_permission_base`)

`permission_control: codex` の Phase 2 と `strict-readonly` の呼び出し（隔離された構造化呼び出しなど）でも、利用者の permission profile の `deny` を効かせたい場合は、継承元の profile 名を `readonly_permission_base` に指定します。

```yaml
provider_options:
  codex:
    permission_control: codex
    readonly_permission_base: review-base
```

環境変数 `TAKT_PROVIDER_OPTIONS_CODEX_READONLY_PERMISSION_BASE=review-base` でも指定できます。`config_profile` と同じく、ASCII の英字・数字・ハイフン・アンダースコアからなる名前を使い、runtime profile または従来の project・global 設定で指定します。`permission_control: codex` 以外（未指定を含む）との併用は設定エラーになります。

指定すると、Phase 2 と `strict-readonly` の新しいセッション・既存スレッドの再開の両方で、TAKT は次の権限プロファイルを `--config` で渡します。

- 継承元を `extends` する。
- 作業フォルダ、`/tmp`、`$TMPDIR` を `read` にする。
- `network.enabled` を `false` にする。

TAKT はこのとき `--sandbox` と `sandbox_mode` / `sandbox_workspace_write` の上書きを渡さず、`--ignore-rules`、`--profile`、`approval_policy: never` はそのまま維持します。継承元を指定しない場合や Phase 1・Phase 3 の動きは変わりません。

継承元の profile がパスを個別に `write` にしている場合、そのパスは継承先でも `write` のまま残ります。Codex はより具体的なパスの指定を優先するためで、TAKT はこれを防ぎません。Phase 2 で書かせたくないパスは、継承元の profile 側で `read` か `deny` にしてください。

```toml
# 継承元 profile `review-base` の定義例
#（`config_profile` で選ぶ $CODEX_HOME/<name>.config.toml などに置く）
[permissions.review-base]
[permissions.review-base.filesystem]
":minimal" = "read"
"~/.ssh" = "deny"
"~/.aws" = "deny"
[permissions.review-base.network]
enabled = false
```

上の例は機密ファイルを `deny` し、個別の `write` を持たない継承元です。TAKT は利用者の Codex 設定を読み書きせず、この定義を変更しません。

#### Codex Skill の継承 (`skills`)

TAKT workflow は repository scope と user scope の Codex Skill をデフォルトでは継承しません。workflow が環境依存の指示を利用すべき場合は runtime profile または `enable-skills` capability で対象 scope を明示的に有効化します。`takt exec` は解決した capability を生成 workflow に保持しますが、provider/model/options は runtime 設定に残ります。後の実行で指定した `TAKT_PROVIDER_OPTIONS_CODEX_SKILLS_*` 環境変数は引き続き最優先です。

```yaml
provider_options:
  codex:
    skills:
      repo: true
      user: false
```

- `repo` は Codex の実行 CWD から repository root までの各 `.agents/skills` を対象にします。
- `user` は `$HOME/.agents/skills` と互換パス `$CODEX_HOME/skills` を対象にします。互換パス配下の `.system` は除外します。
- `false` は対象 scope の各 `SKILL.md` を探索し、symlink を絶対実体パスへ解決して重複を除去したうえで、Codex process に exact path の `enabled: false` override を渡します。
- `true` は対象 scope に enable override を渡さず、Codex の標準動作と既存の user config を尊重します。

探索にはCodexと同じ深度・directory数・entry数の上限を適用します。上限を超えた場合、部分的なdeny listを適用せずprovider callを失敗させます。この設定は user の Codex config を変更しません。ADMIN、SYSTEM、Plugin Skill は探索rootの対象外で、Codex の標準動作を維持します。通常の provider option leaf 優先順位で解決され、retry と session resume にも同じ値が適用されます。

#### Claude Skill の継承 (`skills`)

TAKT は `claude-sdk`、`claude`、`claude-headless`、`claude-terminal` の filesystem Skill 探索をデフォルトで無効にします。repository または user Skill に意図的に依存する workflow だけで有効化してください。

```yaml
provider_options:
  claude:
    skills:
      enabled: true
```

`enabled: false` の場合、`claude-sdk` と別名 `claude` には `skills: []` を渡し、`claude-headless` と `claude-terminal` には `--disable-slash-commands` を渡します。この CLI flag は custom Claude slash command も無効にします。`enabled: true` の場合、TAKT は Skill 用の option/flag を追加せず、Claude の標準探索を維持します。この値は通常の provider option leaf 優先順位と `TAKT_PROVIDER_OPTIONS_CLAUDE_SKILLS_ENABLED` に従い、retry と resume でも維持されます。

これは context filter であり sandbox ではありません。Skill file が Read/Bash から到達可能な場合は引き続き読めます。TAKT は `settingSources`、Claude settings、user/repository の Skill file を変更しません。管理導入する Agent SDK の固定版は `0.3.300` です。CLI session では `--disable-slash-commands` 対応が必要で、headless (`claude-headless`) と terminal (`claude-terminal`) の各 CLI session の開始前に確認し、非対応なら更新を促すエラーを返します。検証済みの Claude Code 最低 version は `2.1.220` です。

#### Claude Code の sandbox 制御 (`allow_unsandboxed_commands`)

Claude SDK は `permission_mode: edit` のとき Bash コマンドを macOS Seatbelt サンドボックス内で実行するため、`~/.gradle` への書き込みや JVM ベースのビルドツールが `Operation not permitted` で失敗することがあります。Bash コマンドだけサンドボックス外で実行したい場合は次のとおりです。

```yaml
provider_options:
  claude:
    sandbox:
      allow_unsandboxed_commands: true
```

ファイル編集の権限は引き続き `permission_mode` で制御されます。

<a id="claude-read-deny-rules"></a>

#### Claude Code の Read 拒否ルール (`permissions`)

TAKT から起動した Claude に `permissions.deny` のルール（例: `Read(./.env)`）を適用させるには、`provider_options.claude.permissions` でルールを Claude に渡します。

```yaml
provider_options:
  claude:
    permissions:
      deny:
        - "Read(./.env)"
        - "Read(~/.ssh/**)"
      import_user_read_deny: true
```

| キー | 型 | 既定値 | 意味 |
|------|----|--------|------|
| `deny` | 空でない文字列のリスト | なし | TAKT の設定に書くルールです。書いたとおりに Claude へ渡すので、`Read(` で始まるルールには限定しません。 |
| `import_user_read_deny` | boolean | `false` | `true` のとき、`~/.claude/settings.json` の `permissions.deny` から、`Read(` で始まる（大文字と小文字を区別する）ルールも取り込みます。Bash 系、MCP 系、その他のルールは取り込みません。 |

- `Read(` ルールで遮断する範囲は Claude Code が決めます。
  [Claude Code の権限に関するドキュメント](https://code.claude.com/docs/en/permissions)によると、対象は Claude の組み込みのファイルツールと、Claude Code が Bash の中で認識するファイル用コマンド（`cat`、`head`、`tail`、`sed`、`tee` など）です。Grep や Glob などには、`Read` ルールをベストエフォートで適用します。
  ファイル名を書かずにファイルを読むコマンド（`grep -r pattern .` など）や、Python や Node のスクリプトのように自分でファイルを開くものは、止まりません。
  Claude が sandbox 内で実行するシェルのコマンドと、そこから起動したプロセスによるパスへのアクセスを OS のレベルで止めるには、そのパスの `Read(` 拒否ルールを追加し、[Claude Code の sandbox](https://code.claude.com/docs/en/sandboxing.md) をファイルシステム隔離付きで有効にしてください。`sandbox.filesystem.disabled: true` は隔離を無効にし、sandbox 内のコマンドがホスト上のファイルを読めるため設定しないでください。`excludedCommands` に一致するコマンドや `allow_unsandboxed_commands` により sandbox 外で実行されるコマンドは、この遮断の対象外です。
  拒否ルールのないパスは sandbox の中のプロセスでも読めます。
  hooks や MCP サーバーなど、sandbox の外で動くプロセスは止まりません。
- Claude に渡すルールは、`deny` と取り込んだルールの和集合で、重複は 1 つにまとめます。TAKT は Claude の flag settings の `permissions.deny` として渡します（`claude-sdk` は SDK の `settings` オプション、`claude-headless` は `--settings`）。そのため、ステータス判定のような隔離された内部の呼び出しにも適用されます。
- 対象は `claude-sdk`（別名 `claude` を含む）と `claude-headless` で、workflow の step、内部の呼び出し、対話モードのアシスタントのすべてに適用します。`claude-terminal` には渡さず、後述の警告も出しません。
- ユーザー設定のファイルは、現在のユーザーのホームディレクトリにある `~/.claude/settings.json` に固定です。`CLAUDE_CONFIG_DIR` は参照しません。ファイルを読むのは `import_user_read_deny` が `true` のときだけで、Claude を起動するたびに読みます。2 つのキーを指定しない場合は、ファイルを読まず、Claude の起動引数も従来どおりです。
- ファイルが存在しない、読めない、JSON として不正、または `permissions` や `permissions.deny` の型が違う場合は、TAKT が警告を出し、`deny` のルールだけで Claude を起動します。ファイルを読めて `Read(` のルールが 1 件もないときは、何も取り込まず、警告も出しません。`permissions.deny` の要素のうち文字列でないものは無視します。
- 2 つのキーは、ほかの `provider_options` の leaf と同じ層と上書きの規則に従います。上位の層は `deny` のリスト全体を置き換え、リストどうしは連結しません。環境変数は `TAKT_PROVIDER_OPTIONS_CLAUDE_PERMISSIONS_DENY`（JSON 配列）と `TAKT_PROVIDER_OPTIONS_CLAUDE_PERMISSIONS_IMPORT_USER_READ_DENY` です。

<a id="pi-resource-loading"></a>

#### Pi のリソース読み込み (`extensions`, `no_*`)

TAKT 実行時に Pi package / extension を読み込む、または探索する Pi リソース種別を制限するには `provider_options.pi` を使います。

```yaml
provider_options:
  pi:
    extensions:
      - npm:pi-fff
      # - git:https://github.com/example/pi-extension
      # - /absolute/path/to/local-extension
    no_extensions: true        # 探索を無効化。上記の明示した extension は読み込む
    no_skills: true            # Pi Skill の探索を無効化
    no_prompt_templates: true  # Pi prompt template の探索を無効化
    no_themes: true            # Pi theme の探索を無効化
    no_context_files: true     # Pi context file の探索を無効化
```

- `extensions` には信頼できる npm package、Git source、local path を明示します。version を指定しない npm source は既存の project・user install を順に利用し、見つからなければ一時的に取得します。version 指定付き npm source とその他の source も一時的に取得します。
- `no_extensions` は自動探索を止め、`extensions` に列挙したものは読み込みます。他の `no_*` 設定も対応するリソースの自動探索を止めます。
- `readonly` と `edit` で extension のツールを使うには、読み込み元を `extensions` に明示してください。`allowedTools` を設定した場合は列挙したツールだけを使え、空の一覧はすべて拒否します。同名の組み込みツールを extension が置き換える場合も、この権限が適用されます。
- `full` で `allowedTools` を省略すると登録済みツールを利用できます。ツールの登録元を検証できない場合は Pi の実行を停止します。
- Pi の permission mode はツール選択の制限であり、OS サンドボックスではありません。明示した extension は TAKT プロセス内で動くため、信頼できる source だけを指定してください。認証情報を含む extension URL は拒否されます。

これらの設定は通常の provider option leaf 優先順位に従い、`TAKT_PROVIDER_OPTIONS_PI_*` でも上書きできます。

<a id="pi-system-prompt"></a>

#### Pi の system prompt (`system_prompt_mode`)

`provider_options.pi.system_prompt_mode` は、TAKT の runtime prompt（ペルソナ、workflow context、step 指示）を Pi SDK に渡す方法を制御します。

```yaml
provider_options:
  pi:
    system_prompt_mode: append  # デフォルト
```

- `append`（デフォルト）: TAKT の runtime prompt を Pi 自身の system prompt の後に追加します。Pi 組み込みの指示（ドキュメント案内、tool の作法、skill catalog）は保持されます
- `replace`: TAKT の runtime prompt で Pi の system prompt を置き換えます。従来の挙動を維持したい場合や、Pi の system prompt を自分で制御したい場合に使います

Pi の組み込み指示を残したい場合は `append`、TAKT の指示だけを使いたい場合は `replace` を選んでください。

<a id="workflow-categories"></a>

## Workflow カテゴリ

`takt` の選択画面に表示する workflow を、カテゴリに整理できます。

カテゴリファイルではトップレベルの `workflow_categories` の下にカテゴリ名を置き、各カテゴリの `workflows` にワークフロー名（例: `default`）を列挙します。未分類の表示は `show_others_category` と `others_category_name` で調整できます。

### 設定方法

カテゴリは次の場所で設定できます。
- `builtins/{lang}/workflow-categories.yaml`: TAKT 同梱のデフォルト
- `~/.takt/preferences/workflow-categories.yaml`: ユーザー上書きファイル。`~/.takt/config.yaml` の `workflow_categories_file` で別パスも指定可能

カテゴリの内容は専用ファイルに書きます。`~/.takt/config.yaml` には必要に応じて `workflow_categories_file` でそのパスを指定してください。

```yaml
# ~/.takt/preferences/workflow-categories.yaml（または workflow_categories_file で指定したファイル）
workflow_categories:
  Development:
    workflows:
      - default: "標準の開発をする"   # 名前: 説明 で選択ラベルに説明を併記
      - simple
    Backend:
      workflows: [dual-cqrs]
    Frontend:
      workflows: [dual]
  Research:
    workflows: [research, magi]

show_others_category: true         # 未分類の workflow を表示（デフォルト: true）
others_category_name: "Other Workflows"  # 未分類カテゴリの名前
```

### カテゴリ機能

- カテゴリ名の下にさらにカテゴリを置けます。
- `workflows:` に `- 名前: 説明` と書くと選択画面に workflow の説明を表示できます。同じワークフローを複数カテゴリに置く場合は説明を揃えてください。
- いずれのカテゴリにも列挙されていない workflow は「その他」カテゴリに自動収集されます。`show_others_category: false` で無効化できます。
- `enable_builtin_workflows: false` ですべてのビルトイン workflow を無効化できます。`disabled_builtins: [name1, name2]` では名前を指定して無効化できます。`workflow_call` にも効くため、外したビルトインを呼ぶ（例: `call: development-core`）と失敗します。`takt workflow doctor` と実行時のエラーは、呼び出し名・探したパス・ビルトインを外した理由を示します。対象 workflow（`enable_builtin_workflows: false` の場合は、それが呼び出す依存ビルトイン workflow も依存関係に沿って再帰的に）を `.takt/workflows/` へコピーするか、ビルトインを有効に戻してください。

### カテゴリのリセット

workflow カテゴリをビルトインのデフォルトにリセットできます。

```bash
takt reset categories
```

## Pipeline テンプレート

Pipeline モード（`--pipeline`）では、ブランチ名、コミットメッセージ、PR 本文をカスタマイズするテンプレートをサポートしています。

### 設定方法

```yaml
# ~/.takt/config.yaml
pipeline:
  default_branch_prefix: "takt/"
  commit_message_template: "feat: {title} (#{issue})"
  pr_body_template: |
    ## Summary
    {issue_body}
    Closes #{issue}
```

### テンプレート変数

| 変数 | 使用可能な場所 | 説明 |
|------|--------------|------|
| `{title}` | コミットメッセージ | Issue タイトル |
| `{issue}` | コミットメッセージ、PR 本文 | Issue 番号 |
| `{issue_body}` | PR 本文 | Issue 本文 |
| `{report}` | PR 本文 | Workflow 実行レポート |

### Pipeline CLI オプション

| オプション | 説明 |
|-----------|------|
| `--pipeline` | pipeline（非インタラクティブ）モードを有効化 |
| `--auto-pr` | 実行後に PR を作成 |
| `--draft` | 自動作成する PR を draft として作成（`--auto-pr` または `auto_pr` 設定が必要） |
| `--skip-git` | ブランチ作成、コミット、プッシュをスキップ（workflow のみ実行） |
| `--repo <owner/repo>` | PR 作成用のリポジトリを指定 |
| `--auto-strategy <strategy>` | auto routing の strategy を上書き（`cost` \| `balanced` \| `performance`） |
| `-q, --quiet` | 最小出力モード（AI 出力を抑制） |

## デバッグ

### デバッグログ

`~/.takt/config.yaml` で `logging.debug: true` を設定してデバッグログを有効化できます（`logging` キーはグローバル専用です）。

```yaml
logging:
  debug: true
```

一般デバッグログはプロセス単位で `.takt/runs/debug-{timestamp}/logs/debug-{timestamp}.log` に NDJSON 形式で出力されます。プロンプト/レスポンスログは workflow run 単位で `.takt/runs/<run>/logs/<sessionId>-prompts.jsonl` に出力されます。

### 詳細コンソール出力

`logging.level: debug` を設定すると、詳細なコンソール出力が有効になります。

```yaml
# ~/.takt/config.yaml
logging:
  level: debug
```

これは CLI 内部の verbose console mode も有効にします。さらに `logging.level: debug` だけで、上記のプロセス単位の一般デバッグログと workflow run 単位のプロンプト/レスポンスログが、`logging.debug` を別途設定しなくても出力されます。`logging.debug: true`、`logging.trace: true`、`logging.level: debug` のいずれかで有効になります。

## Companion の provider target

Companion を使うには `runtime.yaml` に provider を設定します。`provider.targets.companions` で名前ごとに固定 profile を割り当て、指定しない companion には `provider.defaults` を使います。Companion target には pool や ladder を指定できません。legacy `config.yaml` の provider 設定を使っている場合は runtime 設定へ移行してください。

```yaml
version: 1
provider:
  profiles:
    review:
      provider: codex
      model: gpt-5
  defaults:
    profile: review
  targets:
    companions:
      security-reviewer:
        profile: review
```

Companion reviewer、moderator、selector は `readonly` permission mode で実行します。profile に別の permission mode を設定しても、この権限が使われます。

| Provider | 実装エージェントの tool event |
|---|---:|
| `claude-sdk` / `claude` | ライブ |
| `codex` | ライブ |
| `claude-headless` | ライブ |
| `claude-terminal` | ターン後に再生 |
| `mock` | scenario に依存 |
| `opencode` | ライブ |
| `pi` | ライブ |
| `devin` | ライブ |
| `cursor`、`copilot`、`kiro` | 利用不可 |

ライブの tool event がない場合も完了レビューとターン境界での指摘配達は動作します。

## 管理SDKの導入と更新

Claude SDK、Codex、OpenCode、Pi、DeepSeek HarnessのSDKは通常のTAKTインストールには含まれません。TAKTリリースごとに固定したmanifestとlockを配布し、`npm ci --omit=dev --ignore-scripts`で管理ディレクトリへ導入します。npmとレジストリへの接続が必要です。

```sh
takt install claude-sdk
takt install codex
takt install opencode
takt install pi
takt install deepseek-harness
takt update           # 導入済みで固定版と異なる対象だけを更新
takt update codex     # 指定対象だけを更新
```

端末では実行前に必要なプロバイダと容量の目安を示して確認します。未導入の SDK のインストールを拒否すると、実行は開始しません。会話ではインストール方法を案内して入力へ戻ります。正常に導入済みの古いバージョンの更新を拒否した場合は、警告してそのまま続行し、そのバージョンで失敗した場合に更新方法を案内します。実行中は導入・更新・確認を行いません。CI、pipeline、watcherでは実行前に必要な対象を明示的に導入してください。

容量の目安はClaude SDKが約250 MB、Codexが約340 MB、OpenCodeが約60 MB、Piが約52 MB、DeepSeek Harnessが約510 MBです。DeepSeekはmacOS arm64で依存込みの導入先を測定しました。OSとアーキテクチャによって変わります。ClaudeとCodexはCLIバイナリも管理します。`TAKT_CLAUDE_CLI_PATH`と`TAKT_CODEX_CLI_PATH`の明示上書きは保持し、PATH上の同名CLIは自動で流用しません。OpenCodeの外部CLIは別途導入してください。`takt install <provider> --force`で再導入できます。更新失敗時は以前の正常な世代を保持します。

ただし、Pi の例外エラーには更新案内を追加しません。古い SDK を使用中なら `takt update pi` で更新してください。

## PR マージ workflow の設定

`pr_status` は確認済みのCI対象なしを `ci.none`、明示skipを `ci.skipped` で表します。カスタムworkflowの待機条件には `ciWaitFinished`、CIを理由に次へ進めるかの判定には `ciAccepted` を使えます。従来の `ci.finished` と `ci.passed` は実際のチェック結果を表します。

`merge.ci` はCI待機の方針です。`auto`（既定）、`wait`、`skip` を指定できます。

```yaml
merge:
  ci: auto
```

`auto` ではGitHubのheadのチェックが0件で、同じheadのActions実行もなく、`mergeStateStatus: CLEAN` のときに3分経過後のCI対象なし判定を行います。`BLOCKED` と `UNKNOWN` では待機を続けます。GitLabではheadのpipelineがなく、MRがマージ可能な状態を3分間継続して観測するとCI対象なしにします。

3分の起点はTAKTが検証済みのheadを初めて観測した時刻です。元プロジェクトの `.takt/pr-ci-observations/` に保存し、head変更時に取り直します。GitLabではマージ不能を観測した場合も継続期間を取り直します。実際のpushより後に観測を始めるため、待機が3分より長くなることがあります。観測の間に同じSHAへ再pushされ、head変更も観測できなかった場合は起点を正確に復元できません。

GitHubではチェックにジョブが表示される前にActionsの実行が始まることがあります。TAKTは同じheadとブランチの `pull_request`、`push`、`workflow_dispatch` の実行も `gh` で確認します。実行中のものがあれば引き続き待ち、失敗したものがあればCI失敗として扱います。スキップ済みのチェックしか見えない場合は初回観測から3分間、ほかのCIの登録を待ちます。

Actionsの実行を確認できない場合はCI対象なしと判定しません。通信障害や不正な応答が続くと待機上限に達することがあります。外部CIの結果だけが見えていてActionsの読み取り権限がない場合は外部CIの結果を使います。

daemonの組み込みworkerはゴールのPRを仕上げるとき、CIのポーリング中にworkerとプロジェクトの実行枠をほかのタスクへ譲ります。枠を取り直すと同じタスクでPRの最新状態を確認して処理を続けます。待機中もタスクは実行中のままで停止できます。プロセスが異常終了した場合は明示的に再試行してください。

`wait` では0件でもCI完了を待ちます。明示的な `skip` では実行中・失敗済みのチェックがあっても待機とCI修復を省きます。head一致、レビュー、競合、準備済みPRの制約は維持します。コメントと仕上げ完了通知ではCI通過、CI対象なし、明示skipを区別し、実際の `ci.finished` と `ci.passed` を書き換えません。待機間隔15秒と上限120回は変わりません。

project と global に `merge` を保存できます。project のブロックが global 全体に優先し、省略項目は既定値になります。

```yaml
merge:
  workflow: merge-review-fix-simple
  method: squash
  concurrency: 2
  auto_start: false
  include_draft: false
  include_forks: false
  threat_check_max_diff_bytes: 200000
  where:
    author: alice
    labels: [ready, automation]
    base_branch: main
    head_branch: "takt/*"
    managed_by_takt: true
    same_repository: true
```

既定では `merge-review-fix-simple` がベースブランチを同期します。競合のない同期ではフルレビューを呼ばず、AIによる競合解消時は1体のレビュアーによるレビューと別ステップの裁定・修正・検証を行います。CacciaとCI通過後に `squash` でマージします。並列レビューを使う場合は `workflow: merge-review-fix` を指定します。一括処理は既定で2件を同時実行し、draft と fork は除外します。`merge.concurrency` は正の安全な整数を受け付け、`takt run` / `takt watch` の `concurrency` とは独立しています。CLI の `--concurrency` が優先します。`method` は `squash`、`merge`、`rebase` から選べます。自動起動は既定で無効です。

GitLab は MR 詳細・CI 状態の取得と一括選定に対応します。Caccia が有効な場合、`takt merge` と `from_pr` タスクの Caccia 効果は `github_unavailable` の `skipped` を返し、その head の CI 待ちへ進みます。統合結果 pipeline は merge commit の第2親と source head の一致を確認します。pipeline がない場合や古い head に対応する場合は成功扱いにしません。マージ方式の指定と head 一致制約には未対応のため、これらを使う `merge_pr` は失敗します。CI 待機の完了はマージ成功を意味しません。

`where` は既存 `pr_list` と同じ条件（`author`、`labels`、`base_branch`、`head_branch`、`managed_by_takt`、`same_repository`、`draft`）です。CLI 条件を指定すると `where`、`include_draft`、`include_forks` の設定全体を置き換えます。

draft の除外は `where` より先に適用します。`where.draft: true` で draft だけを選ぶ場合も、`include_draft: true` が必要です。
fork の除外も `where` より先に適用します。fork を対象にするには `include_forks: true` または CLI の `--include-forks` が必要です。PR 番号指定は選定条件を無視しますが、fork の脅威検査は行います。

番号を省略した一括処理では open PR の番号一覧を全ページ取得した後に詳細と条件を確認します。一覧取得に失敗した場合は PR の処理を開始しません。

`threat_check_max_diff_bytes` は fork の AI 評価へ渡す累積差分の上限で、正の整数（UTF-8 バイト数）です。既定は200,000です。上限超過では差分を切り詰めて判定せず、人間による確認を求める PR コメントを残して停止します。機械的検査で指示ファイル・CI 定義や危険な Git 設定を検出した場合、AI 評価と本体 workflow は実行しません。

`auto_start: true` は workflow が PR を作成・更新した後、その PR を対象にマージ処理を起動します。マージ用 workflow に明示の Caccia 効果があれば後処理の Caccia を抑止します。実行した workflow とマージ用 workflow のどちらにも効果がなければ、有効設定時の後処理の Caccia が完了してからマージ処理を起動します。手動で作成した PR は自動起動の対象外です。

## manager のゴールと形式仕様

Manager と Director の `/make-goal` は、実装ゴールの登録案を Gherkin を中心に作ります。TUI または Slack の登録案で **Quint で検証** を選ぶと、既存の Quint 本文を検査します。Quint がない場合はその案から生成し、検査に成功した同じ本文を新しい版に反映します。登録案を確認し、**登録する** を選ぶと検査した本文が保存され、実行に渡ります。

開発・実装のゴールには、観測可能な振る舞いのうち、解釈を誤ると結果が変わる重要なものを Gherkin で記述します。同じ期待結果を受け入れ条件にも重ねて書きません。Gherkin のキーワードは英語で、説明は日本語にできます。調査・文書・運用など、実装を成果物としないゴールには Gherkin を付けません。

Manager の対話で `/verify` を実行すると、`assistant.formal_spec.mode` の既定回答に従って現在の合意から形式仕様を生成し検査します。登録案は変わりません。`comments` と `model_check_timeout_seconds` は対象リポジトリの設定を使用します。
