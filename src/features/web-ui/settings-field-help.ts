interface LocalizedText {
  readonly ja: string;
  readonly en: string;
}

interface FieldHelp {
  readonly description: LocalizedText;
  readonly example: unknown;
  readonly englishExample?: unknown;
  readonly defaultValue?: unknown;
  readonly defaultNote?: LocalizedText;
}

const key = 'YOUR_API_KEY';
const disabled = { custom_scripts: false };
function autoRoutingExample(description: string) {
  const candidate = { name: 'coding', description, provider: 'codex', model: 'gpt-5.6-sol', routing_tier: 'medium' };
  return {
    strategy: 'balanced', router: { provider: 'codex', model: 'gpt-5.6-luna' },
    candidates: [candidate], default_pool: 'general',
    candidate_pools: { general: { candidates: [candidate.name], fallback: candidate.name } },
  };
}

function managerExample(instruction: string) {
  return { prompt: { event: { 'step-end': instruction } } };
}

export const configFieldHelp: Readonly<Record<string, FieldHelp>> = {
  manager: {
    description: {
      ja: 'Manager の権限、自動実行、ゴールの運用を設定します。',
      en: 'Configure Manager permissions, automatic execution, and goal handling.',
    },
    example: { preserve_goal_worktree: true },
  },
  language: {
    description: {
      ja: 'TAKT の画面と組み込みプロンプトで使う言語です。',
      en: 'The language used in the TAKT interface and built-in prompts.',
    },
    example: 'ja',
  },
  provider: {
    description: {
      ja: 'ワークフローで使う標準の AI プロバイダーです。',
      en: 'The default AI provider for workflows.',
    },
    example: 'codex',
  },
  model: {
    description: {
      ja: 'AI プロバイダーへ渡すモデル名です。',
      en: 'The model name passed to the AI provider.',
    },
    example: 'gpt-5.6-sol',
    defaultNote: { ja: 'プロバイダーと実行設定に従う', en: 'Determined by the provider and execution settings' },
  },
  auto_routing: {
    description: {
      ja: '候補の AI をコストや性能に応じてステップごとに選びます。',
      en: 'Select an AI candidate for each step based on cost and performance.',
    },
    example: autoRoutingExample('実装とテスト'),
    englishExample: autoRoutingExample('Implementation and testing'),
  },
  analytics: {
    description: {
      ja: '利用状況のイベント収集場所や保持期間をローカルで設定します。',
      en: 'Configure where usage events are stored locally and how long they are retained.',
    },
    example: { enabled: true, retention_days: 30 }, defaultValue: { enabled: false },
  },
  telemetry: {
    description: {
      ja: 'AI の自動選択結果をローカルに記録します。',
      en: 'Record automatic AI routing decisions locally.',
    },
    example: { routing_decisions: true }, defaultValue: { routing_decisions: false },
  },
  observability: {
    description: {
      ja: 'OpenTelemetry によるトレースと実行メトリクスを設定します。',
      en: 'Configure OpenTelemetry traces and execution metrics.',
    },
    example: { enabled: true }, defaultValue: { enabled: false },
  },
  allow_git_hooks: {
    description: {
      ja: 'TAKT が自動コミットするときに Git フックを実行できるようにします。',
      en: 'Allow Git hooks to run when TAKT commits automatically.',
    },
    example: false, defaultValue: false,
  },
  allow_git_filters: {
    description: {
      ja: 'TAKT の自動コミットで Git フィルターの実行を許可します。',
      en: 'Allow Git filters to run when TAKT commits automatically.',
    },
    example: false, defaultValue: false,
  },
  auto_pr: {
    description: {
      ja: 'ワークツリーで作業が完了したときに PR を自動作成するかを指定します。',
      en: 'Choose whether to create a pull request automatically when work in a worktree finishes.',
    },
    example: true,
  },
  draft_pr: {
    description: {
      ja: '自動作成する PR をドラフトにします。',
      en: 'Create automatic pull requests as drafts.',
    },
    example: true, defaultValue: false,
  },
  pipeline: {
    description: {
      ja: 'ブランチ名やコミット、PR 本文のテンプレートを指定します。',
      en: 'Set branch names and templates for commits and pull request descriptions.',
    },
    example: { default_branch_prefix: 'takt/' },
  },
  pr_summary: {
    description: {
      ja: '成果のまとめの生成と PR 本文に公開する範囲を設定します。撮影・録画コマンドには元プロジェクトの custom_scripts による許可が必要です。',
      en: 'Configure result summary generation and what to publish in the PR body. Screenshot and recording commands require custom_scripts to be enabled in the original project.',
    },
    example: { enabled: true, publish: 'text_and_diagram' },
    defaultValue: { enabled: true, publish: 'text' },
  },
  caccia: {
    description: {
      ja: 'CodeRabbit のレビューを待ち、指摘に対応するループを設定します。',
      en: 'Configure the loop that waits for CodeRabbit reviews and addresses findings.',
    },
    example: { enabled: true, max_iterations: 2 }, defaultValue: { enabled: false, wait_timeout_ms: 1800000, max_iterations: 3, workflow: 'caccia' },
  },
  merge: {
    description: {
      ja: 'PR の取り込み前の仕上げ、マージ方式、並列数を設定します。',
      en: 'Configure final checks, the merge method, and concurrency for merging pull requests.',
    },
    example: { concurrency: 1 },
  },
  takt_providers: {
    description: {
      ja: 'TAKT の会話や選別などに使う AI を個別に指定します。',
      en: 'Select AI providers separately for TAKT operations such as chat and selection.',
    },
    example: { assistant: { provider: 'codex', model: 'gpt-5.6-sol' } },
  },
  persona_providers: {
    description: {
      ja: 'ペルソナの表示名ごとに使用する AI を上書きする旧設定です。',
      en: 'Legacy settings for overriding the AI provider by persona display name.',
    },
    example: { Reviewer: { provider: 'codex' } },
  },
  provider_routing: {
    description: {
      ja: 'ペルソナ、タグ、ステップ名に応じて AI を切り替えます。',
      en: 'Route AI requests by persona, tag, or step name.',
    },
    example: { steps: { review: { provider: 'codex' } } },
  },
  branch_name_strategy: {
    description: {
      ja: 'ブランチ名をローマ字変換で作るか、AI に作らせるかを選びます。',
      en: 'Choose whether branch names use romanized text or are generated by AI.',
    },
    example: 'romaji', defaultValue: 'romaji',
  },
  minimal_output: {
    description: {
      ja: 'CI などで AI の出力を抑えます。',
      en: 'Reduce AI output in environments such as CI.',
    },
    example: true, defaultValue: false,
  },
  provider_options: {
    description: {
      ja: '推論量など、AI プロバイダー固有のオプションを指定します。',
      en: 'Set AI provider options such as reasoning effort.',
    },
    example: { codex: { reasoning_effort: 'medium' } },
  },
  rate_limit_fallback: {
    description: {
      ja: '利用上限に達した際に順番に切り替える AI を指定します。',
      en: 'Set the sequence of AI providers to switch to when a usage limit is reached.',
    },
    example: { switch_chain: [{ provider: 'codex', model: 'gpt-5.6-sol' }] },
  },
  provider_profiles: {
    description: {
      ja: 'プロバイダーやステップごとの実行権限を指定します。',
      en: 'Set execution permissions by provider or step.',
    },
    example: { codex: { default_permission_mode: 'readonly' } },
  },
  runtime: {
    description: {
      ja: 'ワークフローを実行する環境の準備に使うプリセットを指定します。',
      en: 'Select presets that prepare the workflow execution environment.',
    },
    example: { prepare: ['node'] },
  },
  workflow_runtime_prepare: {
    description: {
      ja: 'ワークフローの環境準備で独自スクリプトを許可します。',
      en: 'Allow custom scripts when preparing the workflow environment.',
    },
    example: disabled, defaultValue: disabled,
  },
  workflow_command_gates: {
    description: {
      ja: '旧形式の品質ゲートで独自コマンドを許可します。',
      en: 'Allow custom commands in legacy quality gates.',
    },
    example: disabled, defaultValue: disabled,
  },
  workflow_machine_checks: {
    description: {
      ja: '独自の機械検証で定義されたコマンドの実行を許可します。',
      en: 'Allow commands defined by custom machine checks.',
    },
    example: disabled, defaultValue: disabled,
  },
  workflow_system_commands: {
    description: {
      ja: 'ワークフローのシステムコマンドで独自スクリプトを許可します。',
      en: 'Allow custom scripts in workflow system commands.',
    },
    example: disabled, defaultValue: disabled,
  },
  workflow_arpeggio: {
    description: {
      ja: 'Arpeggio で独自の入力モジュールや合成処理を許可します。',
      en: 'Allow custom input modules and merge operations in Arpeggio.',
    },
    example: { custom_merge_files: false },
    defaultNote: { ja: 'すべて無効', en: 'All disabled' },
  },
  sync_conflict_resolver: {
    description: {
      ja: '同期時の競合解決でツール操作を自動承認するかを設定します。',
      en: 'Choose whether to approve tool actions automatically when resolving synchronization conflicts.',
    },
    example: { auto_approve_tools: false }, defaultValue: { auto_approve_tools: false },
  },
  workflow_mcp_servers: {
    description: {
      ja: 'ワークフローが使える MCP の接続方式を選びます。',
      en: 'Choose which MCP connection methods workflows may use.',
    },
    example: { stdio: false, http: true }, defaultValue: { stdio: false, sse: false, http: false },
  },
  concurrency: {
    description: {
      ja: '同時に実行できるタスクの上限です。Manager のゴールタスクではプロジェクトごとに適用します。',
      en: 'The maximum number of tasks that can run concurrently. For Manager goal tasks, this limit applies per project.',
    },
    example: 2,
  },
  task_poll_interval_ms: {
    description: {
      ja: '実行待ちのタスクを確認する間隔をミリ秒で指定します。',
      en: 'The interval in milliseconds between checks for queued tasks.',
    },
    example: 500,
  },
  interactive_preview_steps: {
    description: {
      ja: '対話画面で表示するワークフローのステップ数です。',
      en: 'The number of workflow steps shown in the interactive preview.',
    },
    example: 3,
  },
  sync_project_local_takt_on_retry: {
    description: {
      ja: '再試行前にプロジェクトの .takt 設定をワークツリーへ同期します。',
      en: 'Sync the project’s .takt settings to the worktree before retrying.',
    },
    example: false,
  },
  auto_requeue_max_attempts: {
    description: {
      ja: '失敗タスクを自動再投入する上限回数です。0 で無効になります。',
      en: 'The maximum number of times to requeue a failed task automatically. Set to 0 to disable.',
    },
    example: 1,
  },
  ignore_exceed: {
    description: {
      ja: 'CLI のタスク実行でワークフローの反復上限を無視します。',
      en: 'Ignore the workflow iteration limit when running a task from the CLI.',
    },
    example: false,
  },
  base_branch: {
    description: {
      ja: 'ワークツリーを作成する起点のブランチ名です。',
      en: 'The branch used as the starting point for new worktrees.',
    },
    example: 'main',
    defaultNote: { ja: 'リモートの既定ブランチ', en: 'The remote default branch' },
  },
  workflow_overrides: {
    description: {
      ja: '実行時にステップやペルソナ単位の設定、機械検証などを上書きします。',
      en: 'Override settings for individual steps and personas, including machine checks, at runtime.',
    },
    example: { machine_checks_edit_only: true },
  },
  vcs_provider: {
    description: {
      ja: 'PR や Issue の作成に使うホスティングサービスを指定します。',
      en: 'Select the hosting service used to create pull requests and issues.',
    },
    example: 'github',
    defaultNote: { ja: 'github.com と gitlab.com はリモート URL から判定', en: 'Detected from the remote URL for github.com and gitlab.com' },
  },
  daemon: {
    description: {
      ja: 'バックグラウンドのワーカーと Manager の GitHub アカウントを設定します。',
      en: 'Configure background workers and the GitHub account used by Manager.',
    },
    example: { builtin_worker: { concurrency: 2 } },
  },
  director: {
    description: {
      ja: 'Director の Slack 連携や見回り間隔を設定します。',
      en: 'Configure Director’s Slack integration and patrol interval.',
    },
    example: { patrol_interval: '30m' },
  },
  logging: {
    description: {
      ja: 'ログの詳細度とプロバイダーイベントの記録を設定します。',
      en: 'Configure log verbosity and provider event logging.',
    },
    example: { level: 'debug' }, defaultValue: { level: 'info', trace: false, debug: false, provider_events: false, usage_events: false },
  },
  worktree_dir: {
    description: {
      ja: '作業用クローンを置くディレクトリです。',
      en: 'The directory where work clones are stored.',
    },
    example: '../takt-worktrees',
    defaultNote: { ja: 'リポジトリに応じた兄弟ディレクトリ', en: 'A sibling directory based on the repository' },
  },
  disabled_builtins: {
    description: {
      ja: '無効にする組み込みワークフローを YAML の name で列挙します。',
      en: 'List built-in workflows to disable by their YAML name.',
    },
    example: ['coding'],
  },
  enable_builtin_workflows: {
    description: {
      ja: '同梱のワークフローを選べるようにします。',
      en: 'Make bundled workflows available for selection.',
    },
    example: true, defaultValue: true,
  },
  anthropic_api_key: {
    description: {
      ja: 'Anthropic への接続に使う秘密キーです。',
      en: 'The secret API key used to connect to Anthropic.',
    },
    example: key,
  },
  openai_api_key: {
    description: {
      ja: 'OpenAI への接続に使う秘密キーです。',
      en: 'The secret API key used to connect to OpenAI.',
    },
    example: key,
  },
  gemini_api_key: {
    description: {
      ja: 'Gemini への接続に使う秘密キーです。',
      en: 'The secret API key used to connect to Gemini.',
    },
    example: key,
  },
  google_api_key: {
    description: {
      ja: 'Google API への接続に使う秘密キーです。',
      en: 'The secret API key used to connect to Google APIs.',
    },
    example: key,
  },
  groq_api_key: {
    description: {
      ja: 'Groq への接続に使う秘密キーです。',
      en: 'The secret API key used to connect to Groq.',
    },
    example: key,
  },
  openrouter_api_key: {
    description: {
      ja: 'OpenRouter への接続に使う秘密キーです。',
      en: 'The secret API key used to connect to OpenRouter.',
    },
    example: key,
  },
  codex_cli_path: {
    description: {
      ja: 'Codex CLI の実行ファイルの絶対パスです。',
      en: 'The absolute path to the Codex CLI executable.',
    },
    example: '/usr/local/bin/codex',
    defaultNote: { ja: '自動検出', en: 'Automatically detected' },
  },
  claude_cli_path: {
    description: {
      ja: 'Claude Code CLI の実行ファイルの絶対パスです。',
      en: 'The absolute path to the Claude Code CLI executable.',
    },
    example: '/usr/local/bin/claude',
    defaultNote: { ja: '自動検出', en: 'Automatically detected' },
  },
  cursor_cli_path: {
    description: {
      ja: 'Cursor Agent CLI の実行ファイルの絶対パスです。',
      en: 'The absolute path to the Cursor Agent CLI executable.',
    },
    example: '/usr/local/bin/cursor-agent',
    defaultNote: { ja: '自動検出', en: 'Automatically detected' },
  },
  copilot_cli_path: {
    description: {
      ja: 'Copilot CLI の実行ファイルの絶対パスです。',
      en: 'The absolute path to the Copilot CLI executable.',
    },
    example: '/usr/local/bin/copilot',
    defaultNote: { ja: '自動検出', en: 'Automatically detected' },
  },
  kiro_cli_path: {
    description: {
      ja: 'Kiro CLI の実行ファイルの絶対パスです。',
      en: 'The absolute path to the Kiro CLI executable.',
    },
    example: '/usr/local/bin/kiro-cli',
    defaultNote: { ja: '自動検出', en: 'Automatically detected' },
  },
  devin_cli_path: {
    description: {
      ja: 'Devin CLI の実行ファイルの絶対パスです。',
      en: 'The absolute path to the Devin CLI executable.',
    },
    example: '/usr/local/bin/devin',
    defaultNote: { ja: '自動検出', en: 'Automatically detected' },
  },
  copilot_github_token: {
    description: {
      ja: 'Copilot CLI の認証に使う GitHub トークンです。',
      en: 'The GitHub token used to authenticate Copilot CLI.',
    },
    example: 'YOUR_GITHUB_TOKEN',
  },
  kiro_api_key: {
    description: {
      ja: 'Kiro への接続に使う秘密キーです。',
      en: 'The secret API key used to connect to Kiro.',
    },
    example: key,
  },
  opencode_api_key: {
    description: {
      ja: 'OpenCode への接続に使う秘密キーです。',
      en: 'The secret API key used to connect to OpenCode.',
    },
    example: key,
  },
  cursor_api_key: {
    description: {
      ja: 'Cursor への接続に使う秘密キーです。',
      en: 'The secret API key used to connect to Cursor.',
    },
    example: key,
    defaultNote: { ja: 'Cursor のログインセッション', en: 'The Cursor login session' },
  },
  bookmarks_file: {
    description: {
      ja: '登録したリポジトリのブックマークファイルを指定します。',
      en: 'The bookmarks file for registered repositories.',
    },
    example: '/path/to/bookmarks.yaml',
  },
  workflow_categories_file: {
    description: {
      ja: 'Workflow の分類を上書きする YAML ファイルを指定します。',
      en: 'The YAML file that overrides workflow categories.',
    },
    example: '/path/to/workflow-categories.yaml',
    defaultNote: { ja: 'workflow-categories.yaml', en: 'workflow-categories.yaml' },
  },
  prevent_sleep: {
    description: {
      ja: 'macOS でタスク実行中のアイドルスリープを抑止します。',
      en: 'Prevent idle sleep on macOS while tasks are running.',
    },
    example: true, defaultValue: false,
  },
  notification_sound: {
    description: {
      ja: 'TAKT の通知音を鳴らすかを設定します。',
      en: 'Choose whether TAKT plays notification sounds.',
    },
    example: false, defaultValue: true,
  },
  notification_sound_events: {
    description: {
      ja: '完了や中止など、通知音を鳴らすイベントを選びます。',
      en: 'Choose which events play a notification sound, such as completion or cancellation.',
    },
    example: { run_complete: true, run_abort: false },
  },
  auto_fetch: {
    description: {
      ja: 'クローンを作成する前にリモートの変更を取得します。',
      en: 'Fetch remote changes before creating a clone.',
    },
    example: true,
  },
  assistant: {
    description: {
      ja: 'アシスタントの形式仕様やプロジェクトで読む初期ファイルを設定します。',
      en: 'Configure the assistant’s formal specification settings and the initial files it reads in a project.',
    },
    example: { formal_spec: false },
  },
  submodules: {
    description: {
      ja: 'ワークツリーに展開する Git サブモジュールを指定します。',
      en: 'Select the Git submodules to initialize in worktrees.',
    },
    example: ['vendor/dependency'],
  },
  with_submodules: {
    description: {
      ja: 'ワークツリーで全サブモジュールを展開する旧設定です。',
      en: 'Legacy setting for initializing all Git submodules in worktrees.',
    },
    example: true,
  },
};

export const runtimeFieldHelp: Readonly<Record<string, FieldHelp>> = {
  version: {
    description: {
      ja: 'runtime.yaml の形式バージョンです。',
      en: 'The runtime.yaml format version.',
    },
    example: 1,
  },
  companion: {
    description: {
      ja: 'コンパニオンレビューの有効化、実行タイミング、修正方針を設定します。',
      en: 'Configure whether companion reviews run, when they run, and how fixes are handled.',
    },
    example: { enabled: true, review_mode: 'completion', fix_policy: 'single' }, defaultValue: { enabled: false },
  },
  loop_analysis: {
    description: {
      ja: '反復ループの分析を有効化し、出力先を設定します。',
      en: 'Enable loop analysis and configure its output location.',
    },
    example: { enabled: true }, defaultValue: { enabled: false },
  },
  manager: {
    description: {
      ja: 'ゴールタスクの各ステップ完了時に Manager が使う判定指示だけを差し替えます。通常の会話には影響しません。',
      en: 'Replace only the judgment instruction Manager uses at the end of each goal task step. This does not affect ordinary conversations.',
    },
    example: managerExample('合意と担当タスクからの明白な逸脱だけを根拠付きで是正してください。レビュー指摘の採否は再裁定しないでください。'),
    englishExample: managerExample('Correct clear departures from the agreement or assigned task and cite the evidence. Do not reconsider which review findings were accepted.'),
    defaultNote: {
      ja: 'プロジェクトとグローバルのどちらの runtime.yaml にも指示本文がない場合は、プロジェクト、グローバルの順に facets/instructions/manager-step-review.md を探します。ファイルが見つからなければ TAKT の既定の指示を使います。',
      en: 'If neither runtime.yaml specifies the instruction, TAKT looks for facets/instructions/manager-step-review.md in the project configuration directory first, then in the global configuration directory. If neither provides the file, TAKT uses its built-in instruction.',
    },
  },
  provider: {
    description: {
      ja: 'AI のプロファイルと、ステップや内部エージェントへの割り当てを設定します。',
      en: 'Configure AI profiles and their assignments to steps and internal agents.',
    },
    example: { defaults: { profile: 'coding' }, profiles: { coding: { provider: 'codex', model: 'gpt-5.6-sol' } } },
  },
  mcp: {
    description: {
      ja: '利用可能な MCP サーバーと、エージェントへの割り当てを設定します。',
      en: 'Configure available MCP servers and their assignments to agents.',
    },
    example: { servers: {} },
  },
};
