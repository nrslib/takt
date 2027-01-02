# 配置

[English](./configuration.md) | [日本語](./configuration.ja.md) | [简体中文](./configuration.zh-CN.md)

本文参考 TAKT 的配置选项。快速开始请参阅主 [README](../README.md)。阶段级 usage event 与分析请参阅 [Observability Guide](./observability.md)。

## 全局配置

在 `~/.takt/config.yaml` 中配置 TAKT 默认值。首次运行时会自动创建该文件，所有字段均可省略。

daemon 支持全局 `config.yaml` 和项目 `.takt/config.yaml` 指向普通文件的符号链接，包括由 home-manager 或 GNU Stow 管理的配置。目标必须是大小不超过 256 KiB 的普通文件。断开的链接和无效目标会导致错误；配置文件本身不存在时使用默认值。此支持仅限配置文件，不适用于 daemon 的其他私有文件。

```yaml
# ~/.takt/config.yaml
language: en                  # UI 语言：'en' 或 'ja'
director:
  slack:
    channel_id: C0DIR
    allowed_user_ids: [U0AAA]
logging:
  level: info                 # 日志级别：debug、info、warn、error
provider: claude-sdk              # 默认 provider：claude-sdk、claude、claude-headless、claude-terminal、codex、opencode、deepseek-harness、cursor、copilot、kiro、devin、pi 或 mock
model: sonnet                 # 默认 model（可省略，原样传给 provider）
branch_name_strategy: romaji  # 分支名生成策略：'romaji'（快）或 'ai'（慢）
prevent_sleep: false          # 执行期间阻止 macOS 空闲睡眠（caffeinate）
notification_sound: true      # 启用/禁用通知音
notification_sound_events:    # 可选的事件级开关（默认所有事件启用）
  iteration_limit: false      # 示例：将此事件设为 false 即可只禁用它
  workflow_complete: true
  workflow_abort: true
  run_complete: true
  run_abort: true
concurrency: 1                # takt run / takt watch 的并行任务数（1-10，默认 1 = 顺序执行）
task_poll_interval_ms: 500    # takt run / takt watch 检查新任务的间隔（100-5000，默认 500）
interactive_preview_steps: 3  # 交互模式中的 step 预览数（0-10，默认 3）
auto_requeue_max_attempts: 0  # takt run / takt watch 期间失败 workflow task 的自动 requeue 次数（非负整数，默认 0 = 禁用）
ignore_exceed: false          # 对 takt run 和 takt watch 应用 --ignore-exceed（默认 false）
assistant:
  formal_spec:
    mode: 'y/N'                # Alloy/Quint 模式：true、false、Y/n 或 y/N（默认 y/N）
    comments: true             # 为每个形式结构添加自然语言含义注释（默认 true）
    model_check_timeout_seconds: 900  # /verify 中 quint verify 与 Alloy 模型检查的上限秒数，1～86400 的整数（默认 900）
# auto_fetch: false           # 创建 clone 前 fetch remote（默认 false）
# base_branch: main           # 创建 clone 的基分支（默认使用 remote 默认分支）

# 运行环境默认值（除非 workflow_config.runtime 覆盖，否则应用于所有 workflow）
# runtime:
#   prepare:
#     - gradle    # 在 .runtime/ 中准备 Gradle 缓存/配置
#     - node      # 在 .runtime/ 中准备 npm 缓存/配置

# workflow step 的 provider routing（推荐）
# 按原始 persona key、step tag 或 step 名称路由，无需复制 workflow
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

# 旧版按显示名称覆盖（已弃用；新配置请使用 provider_routing）
# persona_providers:
#   coder:
#     provider: codex
#     model: gpt-5

# provider 专属权限 profile（可选）
# 优先级：项目覆盖 > 全局覆盖 > 项目默认 > 全局默认 > required_permission_mode（下限）
# provider_profiles:
#   codex:
#     default_permission_mode: full
#     step_permission_overrides:
#       ai_review: readonly
#   claude-sdk:
#     default_permission_mode: edit

# 请将 TAKT 凭据存放在项目的 `.takt/credentials.yaml` 或全局的 `~/.takt/credentials.yaml`。可以使用 `.takt/credentials.sample.yaml` 作为模板。请勿将填入实际值的凭据文件提交到 Git。

# CLI 路径覆盖（可选）
# 覆盖 provider CLI 二进制文件（必须是可执行文件的绝对路径）
# 可由 TAKT_CLAUDE_CLI_PATH / TAKT_CODEX_CLI_PATH / TAKT_CURSOR_CLI_PATH / TAKT_COPILOT_CLI_PATH / TAKT_KIRO_CLI_PATH 覆盖
# claude_cli_path: /usr/local/bin/claude
# codex_cli_path: /usr/local/bin/codex
# cursor_cli_path: /usr/local/bin/cursor-agent
# copilot_cli_path: /usr/local/bin/github-copilot-cli
# kiro_cli_path: /usr/local/bin/kiro-cli
# devin_cli_path: /usr/local/bin/devin

# VCS provider（可选）
# 根据 git remote URL 自动检测（github.com → github，gitlab.com → gitlab）
# 自托管实例可显式指定
# vcs_provider: github                   # 'github' 或 'gitlab'

# Assistant provider（可选）
# 路由 assistant 对话（交互规划、已有任务的 instruct、retry 对话）和 Report 阶段 fallback provider。
# Report fallback 只在 OpenCode report retry 失败后使用。
# 项目 assistant 覆盖全局 assistant；未设置 assistant 时，Report fallback 不会回退到顶层 provider/model。
# takt_providers:
#   assistant:
#     provider: claude-sdk
#     model: opus
#   selector:              # dynamic parallel、dynamic_facets 和 companion pool 的可选 selector 覆盖
#     provider: codex
#     model: gpt-5
#     provider_options:
#       codex:
#         reasoning_effort: medium
```

`takt_providers.selector` 是可选项。provider/model 的优先级为显式 CLI 或环境变量覆盖、项目 selector、全局 selector、项目顶层、全局顶层。model 只有在其 candidate 属于解析出的 provider 时才有效。只有 selector 条目提供 `provider_options`，并按 option leaf 从全局到项目合并；顶层、persona 和 pool sub-step 的 options 不会传给 selector。provider option 的环境变量覆盖只应用于已解析的 selector provider。Codex selector 使用 `config_profile` 或 `readonly_permission_base` 时，selector 自身的有效 options（selector 条目或匹配的环境变量覆盖）必须包含 `permission_control: codex`；顶层 `provider_options` 不会继承。空 selector 条目或空 `provider_options` 条目会在加载配置时被拒绝。dynamic parallel 和 `dynamic_facets` selector 使用 provider-neutral 的新 session，并传入固定的只读工具 allowlist `Read`、`Glob`、`Grep` 以及 `permission_mode: readonly`。Companion selector 不接收固定的 `allowedTools` 列表，因此可以使用 selector profile 中的 `allowed_tools`。工具 allowlist 只对遵守它的 provider 生效。没有 dynamic parallel、dynamic facets 或启用的 companion pool 时，selector 设置不会使用，也不会影响 workflow。

```yaml
# ~/.takt/config.yaml（续）

# Workflow 安全策略（默认全部拒绝）
# 控制不受信任的 workflow YAML 可以执行什么。
# workflow_mcp_servers:                  # MCP server transport 策略
#   stdio: true                          # 允许 stdio transport（默认 false）
#   sse: false                           # 允许 SSE transport（默认 false）
#   http: false                          # 允许 HTTP transport（默认 false）
# workflow_arpeggio:                     # Arpeggio 自定义代码策略
#   custom_data_source_modules: false    # 允许自定义 data source module（默认 false）
#   custom_merge_inline_js: false        # 允许内联 JS merge 函数（默认 false）
#   custom_merge_files: false            # 允许外部 merge 文件（默认 false）
# workflow_runtime_prepare:              # Runtime prepare 策略
#   custom_scripts: false                # 允许自定义脚本（默认 false；builtin preset 始终允许）
# workflow_command_gates:                # Workflow YAML command quality gate 策略
#   custom_scripts: false                # 允许来自 workflow YAML 的 command gate（默认 false）
# workflow_system_commands:             # Workflow system command input 策略
#   custom_scripts: false
# sync_conflict_resolver:                # Sync conflict resolver 策略
#   auto_approve_tools: false            # 允许工具自动批准（默认 false）

# Builtin workflow 过滤（可选；配置 key 保持 workflow_* 名称）
# enable_builtin_workflows: true         # 设为 false 禁用所有 builtin workflow
# disabled_builtins: [magi]              # 按名称禁用指定 builtin workflow

# Pipeline 执行配置（可选）
# 自定义分支名、commit message 和 PR body。
# pipeline:
#   default_branch_prefix: "takt/"
#   commit_message_template: "feat: {title} (#{issue})"
#   pr_body_template: |
#     ## Summary
#     {issue_body}
#     Closes #{issue}

# 路由决策 telemetry 仅保存到本地。
# telemetry:
#   routing_decisions: true       # 写入 .takt/events/（默认 false；可用 takt telemetry enable 或此 key 启用）
```

`language` 目前只接受 `en` 和 `ja`。本页的 `.zh-CN.md` 是文档 locale，不会新增运行时 UI 或 prompt 的中文支持。

### 全局配置字段参考

| 字段 | 类型 | 默认值 | 说明 |
|------|------|--------|------|
| `language` | `"en"` \| `"ja"` | `"en"` | UI 语言 |
| `director.slack.channel_id` | string | - | director 的 Slack 频道。仅限全局配置，参阅[通过 Slack 与 director 对话](#通过-slack-与-director-对话)。 |
| `director.slack.allowed_user_ids` | string[] | - | 允许从 Slack 向 director 发言及操作其注册、询问按钮的用户。配置 `director.slack` 时必填；空数组表示不接受任何用户的发言或操作。 |
| `manager.slack.allowed_user_ids` | string[] | - | 所有 manager 共用的全局 Slack 允许列表。未设置或为空时拒绝所有消息和按钮操作。`channel_id` 保留在仓库配置中。 |
| `logging.level` | `"debug"` \| `"info"` \| `"warn"` \| `"error"` | `"info"` | 日志级别 |
| `logging.trace` | boolean | `false` | 启用 trace 级日志 |
| `logging.debug` | boolean | `false` | 启用 debug 日志（`debug.log` + `prompts.jsonl`） |
| `logging.provider_events` | boolean | `false` | 持久化 provider stream event |
| `logging.usage_events` | boolean | `false` | 持久化 usage event 日志 |
| `provider` | `"claude"` \| `"claude-sdk"` \| `"claude-headless"` \| `"claude-terminal"` \| `"codex"` \| `"opencode"` \| `"deepseek-harness"` \| `"pi"` \| `"cursor"` \| `"copilot"` \| `"kiro"` \| `"devin"` \| `"mock"` | `"claude-sdk"` | 默认 AI provider（`claude` 是 `claude-sdk` 的别名，`claude-headless` 使用 headless CLI）；`deepseek-harness` 是官方 DeepSeek Harness TypeScript SDK/runtime `0.3.0-rc.4` |
| `model` | string | - | 默认 model 名称，原样传给 provider |
| `branch_name_strategy` | `"romaji"` \| `"ai"` | `"romaji"` | 分支名生成策略 |
| `prevent_sleep` | boolean | `false` | 阻止 macOS 空闲睡眠 |
| `notification_sound` | boolean | `true` | 启用通知音 |
| `notification_sound_events` | object | - | 各事件通知音开关 |
| `concurrency` | number (1-10) | `1` | `takt run` / `takt watch` 并行任务数；也是 daemon 目标任务的项目级上限 |
| `task_poll_interval_ms` | number (100-5000) | `500` | 新任务轮询间隔 (`takt run` / `takt watch`) |
| `interactive_preview_steps` | number (0-10) | `3` | 交互模式中的 step 预览数 |
| `assistant.formal_spec` | boolean \| `"Y/n"` \| `"y/N"` \| object | mode `"y/N"`，comments `true` | 添加 Alloy/Quint 指导，要求同时用两种记法表达。object 格式可独立设置 `mode`、`comments` 和 `model_check_timeout_seconds`；`comments: false` 仅移除自然语言含义注释指令，不减少形式规格数量、需求覆盖、语法或正确性指令。`model_check_timeout_seconds` 是 `/verify` 中 `quint verify` 与 Alloy Analyzer 的上限秒数（1～86,400 的整数，默认 900），`parse`/`typecheck`/`run` 的 60 秒不变。project 和 global 的 object 字段独立解析，project 优先。`true` 和 `false` 不提问；TTY 下 `"Y/n"`、`"y/N"` 每个会话提问一次并分别以 Yes、No 为默认值；非 TTY 不读取标准输入，直接采用默认答案。Gherkin 指导仅适用于开发和实现任务。 Manager 在 TUI 和 Slack 对话中执行 `/verify` 时，直接采用此设置的默认答案。要检查 Manager 或 Director 的注册提案，请选择 Verify with Quint。 |
| `auto_requeue_max_attempts` | 非负整数 | `0` | 失败 workflow task 的自动 requeue 上限；`0` 禁用 (`takt run` / `takt watch`) |
| `ignore_exceed` | boolean | `false` | 配置 `takt run` 和 `takt watch` 的迭代上限绕过 |
| `sync_project_local_takt_on_retry` | boolean | `true` | 在选择重试位置或检查 SDK 之前，将根项目的 `.takt` 同步到现有 worktree。即使拒绝安装 SDK 或取消选择，已同步的文件也会保留。设为 `false` 时保留 worktree 中的副本。 |
| `worktree_dir` | string | - | shared clone 目录，默认 `../{clone-name}` |
| `manager.preserve_goal_worktree` | boolean | `false` | manager 取入 goal 任务成果后保留 worktree 及 run 记录，参阅[Goal 任务 worktree 保留](#goal-任务-worktree-保留)。 |
| `allow_git_hooks` | boolean | `false` | 允许 TAKT 管理的自动 commit 运行 git hooks |
| `allow_git_filters` | boolean | `false` | 允许 TAKT 管理的自动 commit 运行 git filters |
| `auto_pr` | boolean | - | worktree 执行后自动创建 PR |
| `caccia` | object | `{ enabled: false, wait_timeout_ms: 1800000, max_iterations: 3, workflow: "caccia" }` | CodeRabbit 审查循环设置 |
| `draft_pr` | boolean | `false` | 将自动创建的 PR 设为 draft |
| `minimal_output` | boolean | `false` | 抑制 AI 输出（用于 CI） |
| `runtime` | object | - | 运行环境默认值，例如 `prepare: [gradle, node]` |
| `provider_routing` | object | - | 按 raw persona、step tag 和 step 名称设置 provider/model/options 路由 |
| `auto_routing` | object | - | 从 candidate pool 自动选择 provider/model |
| `persona_providers` | object | - | 已弃用的按显示名称覆盖；新配置请使用 `provider_routing` |
| `provider_options` | object | - | 全局 provider 专属选项 |
| `provider_profiles` | object | - | provider 专属权限 profile |
| `rate_limit_fallback` | object | - | 限流 fallback；`switch_chain` 按顺序列出切换到的 `{provider, model}` |
| `anthropic_api_key` | string | - | Claude 的 Anthropic API key |
| `openai_api_key` | string | - | Codex 的 OpenAI API key |
| `gemini_api_key` | string | - | Gemini API key |
| `google_api_key` | string | - | Google API key |
| `groq_api_key` | string | - | Groq API key |
| `openrouter_api_key` | string | - | OpenRouter API key |
| `opencode_api_key` | string | - | OpenCode API key |
| `cursor_api_key` | string | - | Cursor API key（可选；支持登录 session） |
| `copilot_github_token` | string | - | Copilot CLI 认证所需 GitHub token |
| `kiro_api_key` | string | - | Kiro API key |
| `codex_cli_path` | string | - | Codex CLI 绝对路径覆盖 |
| `claude_cli_path` | string | - | Claude Code CLI 绝对路径覆盖 |
| `cursor_cli_path` | string | - | Cursor Agent CLI 绝对路径覆盖 |
| `copilot_cli_path` | string | - | Copilot CLI 绝对路径覆盖 |
| `kiro_cli_path` | string | - | Kiro CLI 绝对路径覆盖 |
| `devin_cli_path` | string | - | Devin CLI 绝对路径覆盖 |
| `enable_builtin_workflows` | boolean | `true` | 是否启用 builtin workflow |
| `disabled_builtins` | string[] | `[]` | 按 workflow `name` 禁用 builtin workflow |
| `pipeline` | object | - | Pipeline 模板设置 |
| `bookmarks_file` | string | - | bookmarks 文件路径 |
| `auto_fetch` | boolean | `false` | 创建 clone 前 fetch remote |
| `base_branch` | string | - | 创建 clone 的基分支，默认 remote 默认分支 |
| `workflow_categories_file` | string | - | 分类文件路径，默认 overlay 使用 `workflow-categories.yaml` |
| `vcs_provider` | `"github"` \| `"gitlab"` | 自动检测 | VCS provider。仅自动检测 `github.com` 和 `gitlab.com` 的 remote；其他主机（包括 `*.ghe.com` 和自托管实例）请显式设置（见 [clone 中的仓库标识](#clone-中的仓库标识)） |
| `takt_providers` | object | - | TAKT 内部 provider 覆盖（`assistant` 也作为 Report fallback provider） |
| `telemetry` | object | `{ routing_decisions: false }` | 仅本地的路由决策记录，默认关闭 |
| `analytics` | object | disabled | 仅本地的 analytics 收集 |
| `workflow_mcp_servers` | object | 全部 `false` | MCP server transport 策略 |
| `workflow_arpeggio` | object | 全部 `false` | Arpeggio 自定义代码策略 |
| `workflow_runtime_prepare` | object | `{ custom_scripts: false }` | Runtime prepare 策略 |
| `workflow_command_gates` | object | `{ custom_scripts: false }` | Workflow YAML command quality gate 策略 |
| `workflow_system_commands` | object | `{ custom_scripts: false }` | Workflow system command input 策略 |
| `workflow_overrides` | object | - | workflow 级 `quality_gates` 与 `quality_gates_edit_only` 覆盖 |
| `sync_conflict_resolver` | object | `{ auto_approve_tools: false }` | sync conflict resolver 策略 |
| `observability` | object | disabled | opt-in OpenTelemetry 基础设施 |

Codex、Claude SDK、claude-headless 和 Copilot 对临时 HTTP 429 错误使用同一 provider 最多重试 8 次，等待时间依次为 1、2、4、8、16、30、30、30 秒。Codex、Claude SDK、claude-headless、Copilot 和 OpenCode 在观察到工具执行事件后收到 429 时不会自动重试，以免重复执行工作区操作。OpenCode 与其他临时错误共享尝试预算，最多重试 2 次（共尝试 3 次），等待时间为 250ms 和 500ms。重试成功则正常完成。明确匹配已知额度耗尽信号的通知会立即进入 `rate_limit_fallback.switch_chain`；持续的临时限流会在重试预算耗尽后进入该流程。同一错误同时包含限流和额度耗尽时，以额度耗尽为准。Copilot 的 `session.error` 表示月度配额耗尽（`statusCode` 402、`errorType: quota` 或 `errorCode: quota_exceeded` 之一）时同样视为额度耗尽，不重试，立即进入 `rate_limit_fallback.switch_chain`。未配置切换目标时仍会停止执行。没有与重试相关的配置项，其他错误的现有重试条件保持不变。

## daemon worker pool

### Manager 的 GitHub 账号

`daemon.manager_github_accounts` 将 Manager ID 映射到 gh 用户名。通过 `takt_list_managers` 可查看 ID 和当前的 `githubAccount`。

```yaml
daemon:
  manager_github_accounts:
    manager-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa: nrslib
```

请将键替换为实际的 Manager ID。

`takt_add_manager` 的 `githubAccount: "nrslib"`、直接编辑配置文件，以及 Director 的 `takt_set_manager_github_account` 工具（`managerId`、`githubAccount`）使用同一存储。工具传入 `githubAccount: null` 或从映射中删除 ID 即可解除。workspace Manager 的所有仓库共用一个账号。

修改和解除会作用于同一 daemon 后续执行的操作。未指定账号时，依次使用 daemon 的 `GH_TOKEN`、`GITHUB_TOKEN`；两者都未设置时，使用 gh keyring 当前选中的账号。指定后，TAKT 运行 `gh auth token --hostname github.com --user <name>`，只通过该操作的子进程环境传递令牌。获取失败会停止操作，不会切换到其他账号，并返回用户名及使用 `gh auth login --hostname github.com` 的处理方法。TAKT 不会代用户登录。

指定账号后，执行环境还会将 github.com 的 SSH URL 转为 HTTPS，并通过 gh 的 credential helper 认证。已保存的 remote URL 保持不变。

只保存用户名。令牌不会写入配置、仓库的 `.takt`、日志、通知或 `.takt/.runtime/env.sh`。此设置适用于 github.com 的本地执行；remote worker 的 `credentials.gh` 保持独立。

### Worker 配置

`daemon` 仅用于全局 `~/.takt/config.yaml`。指定 `TAKT_CONFIG_DIR` 时，使用该目录中的 `config.yaml`，不要放入项目配置。部署步骤见 [worker pool 指南](./worker-pool.zh-CN.md)。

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

| 字段 | 值与行为 |
|------|----------|
| `daemon.builtin_worker.concurrency` | 非负安全整数。所有项目共享的内置 worker 上限。省略时不设置共享上限，使用各项目的 `concurrency`。0表示不执行内置任务 |
| `daemon.remote_worker.host` | 监听地址；配置 `remote_worker` 时必填 |
| `daemon.remote_worker.port` | 必填的0至65535整数。0让操作系统选择空闲端口；固定的前置服务通常使用固定端口 |
| `daemon.remote_worker.credentials.git` | Git 令牌的环境变量引用，供任务子进程的 Git credential helper 使用 |
| `daemon.remote_worker.credentials.gh` | gh 令牌的环境变量引用，作为任务子进程的 `GH_TOKEN` 和 `GITHUB_TOKEN` 传入 |
| `daemon.remote_worker.credentials.providers` | 下表中 provider 认证的环境变量引用 |

省略 `remote_worker` 时不启动网络监听。即使明确指定内置上限，也不会超过项目的 `concurrency`。PR 合并任务和没有 origin 的任务仅由内置 worker 执行；内置上限为0时无法推进。在 daemon 机器上用 `takt worker list` 查看注册名称和上限，通过 [worker CLI](./cli-reference.zh-CN.md#worker) 管理注册。没有直接在 YAML 中编辑注册列表的设置。

使用 `port: 0` 时，可在 `~/.takt/daemon-logs/*.json` 的启动 info 记录的 `message` 中查看实际监听端口。设置 `TAKT_CONFIG_DIR` 后，保存位置为 `$TAKT_CONFIG_DIR/daemon-logs/*.json`。请将 `Daemon started (12345), worker port: 49152` 中的 PID 与当前 daemon 的 PID 核对。手动启动（`takt daemon --resident`）和自动启动都会写入此记录。使用监听主机和记录的端口组成 worker URL，例如主机 `127.0.0.1` 和端口 `49152` 对应 `http://127.0.0.1:49152`。连接 localhost 以外的地址必须使用 HTTPS。使用反向代理时，worker 应连接代理的公开 HTTPS URL，由代理转发到 daemon 内部的监听主机和端口；公开端口可能与日志记录的内部端口不同。

使用 `${ENV_NAME}` 引用指定 daemon 要分发的字段。TAKT 优先查找 daemon 环境变量，再查找分配项目和全局凭据文件中 `daemon.remote_worker.credentials` 下的对应字段。如果变量为空或未设置，TAKT 会先查找分配到的项目中的凭据文件，再查找 daemon 的全局凭据文件。缺少凭据或凭据超过 8192 字节时，分发失败。仅分发 daemon 配置中指定的字段。

| `providers` 键 | 任务子进程变量 |
|----------------|----------------|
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

分发值覆盖每个任务子进程的环境，并应用于对应的 TAKT provider 认证配置。明确分发的值优先于 worker 的既有认证，未分发的项目使用 worker 的既有认证。不修改 worker 本身或其他并发任务的环境。连接令牌与任务认证分离，不会传给任务子进程。Git 令牌不会嵌入 origin URL 或保存的 Git 配置；helper 仅用于与分配的 origin 的 protocol 和 host 匹配的请求。

远程任务使用的 MCP 服务器应通过 `${MCP_TOKEN}` 等环境变量引用指定认证值，并在 worker 上设置所引用的变量。HTTP 和 SSE 认证请求头也支持 `${env:MCP_TOKEN}`。如果直接填写 MCP 认证值，daemon 会在保存远程任务的输入前拒绝该配置。

daemon 配置在启动时读取。修改后通过 `takt daemon stop` 停止，再重新启动。修改引用的环境变量时，也要更新服务环境并重启。删除注册不会撤销已分发的 Git 令牌；必要时还需在 GitHub 上撤销。

## Caccia Review Loop

`caccia` 可以设置在 `~/.takt/config.yaml` 或 `.takt/config.yaml` 中：

```yaml
caccia:
  enabled: false          # 允许 caccia effect 等待 CodeRabbit
  wait_timeout_ms: 1800000 # 等待初次审查和每次推送提交审查的上限（毫秒）
  max_iterations: 3       # 修复和复审的最大轮数
  workflow: caccia        # 用于判断和修复每组线程的 workflow
```

`caccia` effect 只有在 `enabled: true` 时等待 CodeRabbit；关闭时跳过审查等待并返回 `skipped` 和 `skipReason: config_disabled`。无论该开关为何值，都可以手动运行 `takt caccia <PR-number>`。默认值为关闭、1,800,000 毫秒、3 轮和 workflow `caccia`。如果项目中存在 `caccia` 配置块，它整体优先于全局块；所选配置块中省略的字段使用上述默认值。将 `workflow` 设置为 workflow 标识符即可替换 builtin workflow。

如果 GitHub PR head 与 clone 开始时的 HEAD 不一致，effect 会在执行前每隔2秒重新获取 PR 信息，包含获取时间在内最多等待60秒。同一次 PR 信息获取中观测到不同 head 时，也在同一期限内重试。只有与预期 SHA 一致时才继续；到期仍不一致则返回包含预期 SHA 和最后观测到的 SHA 的 `error`。如果最后一次观测不一致，还会显示冲突的两个 SHA。认证失败等其他获取异常、PR 身份信息变化或取消都会立即导致失败。存在执行元数据和 push 记录器时，记录跳过结果前也会执行此检查，因此关闭或未配置时仍可能等待。此等待为固定值，独立于审查设置 `wait_timeout_ms`。

`wait_timeout_ms` 规定初次审查和每次推送后复审的等待期限，重新请求审查也包含在内。若审查限额通知给出的可重试时间早于期限，Caccia 会在该时间到达时请求一次审查；若可重试时间为期限或更晚，则立即跳过。收到限额通知后，审查到期限仍未完成时也会跳过。未收到限额通知时，初次等待超时会跳过，推送后的等待超时会记录为错误。单独命令在跳过或出错时以非零状态退出；system effect 在跳过时返回 `success: true` 与 `outcome: 'skipped'`，出错时返回 `success: false` 和 `error`，供 workflow 分支使用。

effect 的进度、workflow 输出、结果和失败信息继承父任务的显示模式和任务名前缀。silent 模式的父任务不会产生 Caccia 屏幕输出。

## 项目配置

在 `.takt/config.yaml` 中设置项目专属配置。第一次在项目目录使用 TAKT 时会创建该文件。

```yaml
# .takt/config.yaml
provider: claude-sdk              # 覆盖项目的 provider
model: sonnet                 # 覆盖项目的 model
auto_pr: true                 # worktree 执行后自动创建 PR
concurrency: 2                # 此项目 takt run / takt watch 的并行任务数（1-10）
auto_requeue_max_attempts: 1  # takt run / takt watch 期间失败 workflow task 的自动 requeue 次数
ignore_exceed: false          # 对 takt run 和 takt watch 应用 --ignore-exceed
# base_branch: main           # 创建 clone 的基分支（覆盖全局值，默认 remote 默认分支）

# 项目专属的 assistant 设置
# assistant:
#   formal_spec:
#     mode: 'Y/n'               # 仅覆盖全局 Alloy/Quint 模式
#     comments: false           # 保留形式规格，仅移除含义注释的强制指令
#   init_files:
#     # 仅项目配置支持；交互 assistant 的初始上下文文件
#     - docs/assistant-context.md
#     - .takt/assistant-notes.md

# provider 专属选项（旧版项目默认值；runtime.yaml 的 profile 现在拥有这些选项）
# codex / claude / claude_terminal / cursor / copilot / kiro / devin / pi 也支持
#   guards.call_timeout_ms（未设置时为 60 分钟）。
# provider_options:
#   codex:
#     network_access: true
#   opencode:
#     variant: high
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
#     mode: spec          # Kiro CLI V3 代理模式：default 或 spec（像本例这样设置 agent 时会被忽略）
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

# provider 专属权限 profile（项目级覆盖）
# provider_profiles:
#   codex:
#     default_permission_mode: full
#     step_permission_overrides:
#       ai_review: readonly
```

项目配置在同时设置时覆盖全局配置。项目 schema 是严格的：`logging`、`disabled_builtins`、`enable_builtin_workflows`、通知设置、API key 和 CLI 路径等全局专属 key 写入 `.takt/config.yaml` 会在启动时触发配置验证错误。Provider credential 应通过环境变量或全局 `~/.takt/config.yaml` 配置。

### Pi provider session 边界

TAKT 的 Pi provider 在当前 TAKT 进程中使用嵌入式、内存中的 Pi SDK session。它不会写 Pi session JSONL，也不会读写 Pi CLI 全局 `settings.json`。因此 Pi 全局的默认 model、thinking level、shell 和 retry 选项不会自动继承到 TAKT。

在同一进程和工作目录中复用已缓存的 session 时，改变显式 extension 或资源加载设置仍会保留逻辑 session ID 和对话历史。SessionManager 是历史的权威来源；TAKT 等待前一个 turn 结束和旧 runtime 的 shutdown 完成后，才替换 SDK runtime。每个 turn 都会应用 model、thinking level 和工具权限。

如果 shutdown 成功后新 runtime 初始化失败，对话历史仍会保留，供后续重建使用；已释放的 runtime 不会被复用。如果 shutdown 本身失败，则阻止替换以及该逻辑 session 的后续调用。

TAKT 在普通和嵌套工具执行之前检查 Pi 工具权限。空或仅含空白的 allowlist 拒绝所有工具。来源验证失败会禁用工具并中止执行；改变同一逻辑 session 的 extension 配置不能清除失败状态。标准 TAKT loader 默认加载 Pi SDK 的 `codemode` extension，并在 `readonly`、`edit`、`full` 模式中启用，但不会增加底层工具权限。JavaScript 可以调用多个工具，并只返回选定的结果：

```js
const [matches, files] = await Promise.all([
  tools.grep({ pattern: "createPiResourceLoader", path: "src" }),
  tools.find({ pattern: "*.test.ts", path: "src/__tests__" }),
]);
return matches;
```

每个嵌套调用仍由相同的 permission mode 和显式 `allowedTools` 列表检查；被拒绝的调用会在工具运行前失败。显式 allowlist 不含 `codemode` 时，codemode 仍保持 inactive。不会开放额外的 codemode `models` API；MCP 和 tool search 仍需显式启用。这些检查不提供操作系统 sandbox 或逐工具确认提示。

需要将 Pi 设为默认值时，请在 TAKT 配置中显式指定 model。model 选择和 thinking level 选择应分开配置。在旧版 `config.yaml` 模式下，推荐使用显式 option：

```yaml
# ~/.takt/config.yaml 或 .takt/config.yaml
provider: pi
model: provider/model
provider_options:
  pi:
    thinking_level: high
```

runtime 模式下，将 `thinking_level` 放在 Pi profile 的 `provider.profiles.<name>.options` 中。workflow YAML 不能定义 provider、model 或 provider options。

Pi 的 thinking level 只能通过 `provider_options.pi.thinking_level` 或 `TAKT_PROVIDER_OPTIONS_PI_THINKING_LEVEL` 设置。可接受的值为 `off`、`minimal`、`low`、`medium`、`high`、`xhigh` 和 `max`；无效值会直接失败。省略该选项时使用 Pi SDK 默认值 `medium`。model reference 只按 `/` 分割，因此 model ID 中的 `:` 会原样保留；例如 `provider/model:high` 的 model ID 是 `model:high`。显式设置的 level 会在每个 Pi turn 之前应用，包括复用 session 的 turn。

如果旧配置曾使用 `model: pi/...:high` 末尾形式来指定 thinking level，请从 model reference 中删除 `:high`，改为设置以下 option：

```yaml
provider_options:
  pi:
    thinking_level: high
```

`provider` 和 `model` 声明选择 TAKT run 的 provider 和 model；显式 Pi option 选择 thinking level。它们不会导入 Pi CLI 设置。Pi 认证由 Pi SDK credential store 或 provider 原生环境变量单独处理。这样可以避免意外写入全局设置，并使项目本地配置保持可信且可预测。

`provider_options.pi` 同时包含独立的 `thinking_level` option，以及用于加载 Pi 资源的 `extensions` 和 `no_*` discovery 控制。它不负责 authentication 或 model 选择。没有版本限定的显式 npm source 会依次复用已有的 project scope、user scope，只有两者都无法成功加载时才使用 temporary resolution；带版本的 npm source 和非 npm source 始终使用 temporary resolution。显式资源不会写入 Pi 设置。

### Provider inactivity deadline 与 OpenCode execution guard

所有 provider 都使用 `guards.call_timeout_ms` 作为没有可观察 provider event 时允许的最长时间。每个 stream/tool event、阶段完成和新的 provider attempt 都会重置计时器；累计执行时间没有上限。它适用于 `codex`、`opencode`、`claude`（由 `claude-sdk`、别名 `claude` 和 `claude-headless` 共享）、`claude_terminal`、`cursor`、`copilot`、`kiro`、`devin` 和 `pi`。取值是 60,000 到 86,400,000 之间的整数毫秒，默认 3,600,000 ms（60 分钟）。通常的 `provider_options` profile 解析路径会将该值应用到 engine 的 parent-step deadline，并向所有 provider 传递同一个 `AbortSignal`。`claude_terminal.timeout_ms` 为兼容性保留，仅在未设置 `guards.call_timeout_ms` 时使用。

`provider_options.opencode.guards.profile` 默认是 `standard`。`minimal` 只关闭启发式循环检测；时间、资源上限、完整性和严格修正 guard 仍然强制启用。`model_profiles` 按解析出的 model 字符串以声明顺序选择 profile，唯一通配符是 `*`。guard leaf 在 provider-option 层之间独立合并；较高优先级的 `model_profiles` 值会替换较低优先级的完整 map。

每次 OpenCode 调用都有 3,600,000 ms 的 provider-event 不活跃上限。只要持续收到 event，健康调用可以超过该时间。`event_limit` 默认 500,000，可由 `TAKT_OPENCODE_STREAM_EVENT_LIMIT` 覆盖；`text_byte_limit` 默认 1 MiB，`reasoning_byte_limit` 默认 4 MiB。

TAKT 观察实际收到的 provider event，不会合成 keepalive。OpenCode 从 tool-start event 到终止 event 的期间视为 in-flight，并暂停普通不活跃检查；若终止 event 缺失或完全挂起，in-flight 状态在 `call_timeout_ms` 的六倍后过期并以 `PART_TIMEOUT` 结束。`guards.*` 下的无效数值（包括通过 `TAKT_PROVIDER_OPTIONS_*` 设置的值）属于声明式配置，如果不是有效的正整数则会快速失败并报错；实验性 `TAKT_OPENCODE_*` 覆盖中的无效值会被忽略并使用默认值。旧的 `TAKT_OPENCODE_TOOL_ERROR_BUDGET`、`TAKT_OPENCODE_TOOL_SIGNATURE_ABSOLUTE`、`TAKT_OPENCODE_TOOL_SIGNATURE_REPEATS`、`TAKT_OPENCODE_TOOL_SUCCESS_REPEATS` 和 `TAKT_OPENCODE_TOOL_RESULT_STAGNATION_REPEATS` 不再控制 guard，会被忽略并发出一次性警告。

### 项目配置字段参考

项目配置接受大多数全局 key 并覆盖全局值，例如 `language`、`branch_name_strategy`、`minimal_output`、`task_poll_interval_ms`、`interactive_preview_steps`、`provider_routing`、`persona_providers`、`runtime`、`analytics`、`telemetry`、`rate_limit_fallback` 和 `workflow_overrides`。

| 字段 | 类型 | 默认值 | 说明 |
|------|------|--------|------|
| `provider` | provider 名称联合 | - | 覆盖具体 provider |
| `model` | string | - | 覆盖 model 名称 |
| `submodules` | `"all"` \| string[] | - | shared clone 中要初始化的 submodule |
| `with_submodules` | boolean | - | `submodules: "all"` 的旧版布尔形式 |
| `allow_git_hooks` | boolean | `false` | 自动 commit 时允许 git hooks |
| `allow_git_filters` | boolean | `false` | 自动 commit 时允许 git filters |
| `auto_pr` | boolean | - | worktree 执行后自动创建 PR |
| `caccia` | object | disabled | CodeRabbit 审查循环设置（见上文） |
| `draft_pr` | boolean | `false`（来自全局） | 将自动创建的 PR 设为 draft |
| `concurrency` | number (1-10) | `1`（来自全局） | `takt run` / `takt watch` 并行任务数；也是 daemon 目标任务在本项目的上限 |
| `auto_requeue_max_attempts` | 非负整数 | `0` | 失败 workflow task 的自动 requeue 上限 (`takt run` / `takt watch`) |
| `ignore_exceed` | boolean | `false` | `takt run` / `takt watch` 的迭代限制绕过 |
| `base_branch` | string | - | 创建 clone 的基分支 |
| `assistant.init_files` | string[] | - | 仅项目级的 assistant 初始上下文文件。路径必须相对于项目根；绝对路径、解析到项目根之外的路径，以及 `.env*`、`.npmrc`、`.pypirc`、`.netrc`、`*.pem`、`*.key` 和 `.git/**` 等敏感文件模式会被拒绝。路径不存在、指向目录或文件不可读时会明确报错。最多 16 个文件，每个最多 256 KiB，合计最多 1 MiB。未设置或为空时，TAKT 不会自动发现 `CLAUDE.md`、`AGENT.md`、`AGENTS.md`、`TAKT.md` 或其他文件。 |
| `assistant.formal_spec` | boolean \| `"Y/n"` \| `"y/N"` \| object | mode `"y/N"`，comments `true`（来自全局/默认值） | 项目级覆盖，添加 Alloy/Quint 指导并要求同时用两种记法表达。object 格式可独立设置 `mode`、`comments` 和 `model_check_timeout_seconds`，未设置的字段回退到全局或默认值。`comments: false` 仅移除自然语言含义注释指令，不减少形式规格数量、需求覆盖、语法或正确性指令。项目值优先于全局值。提示回答仅在当前会话中生效，恢复会话时重新解析。ACP 和非 TTY 不提问，使用配置的默认答案。Gherkin 指导仅适用于开发和实现任务。已弃用的 `assistant.gherkin` 会警告后忽略，不转换、不持久化，也不修改配置文件。 Manager 在 TUI 和 Slack 对话中执行 `/verify` 时，直接采用此设置的默认答案。要检查 Manager 或 Director 的注册提案，请选择 Verify with Quint。 |
| `provider_options` | object | - | provider 专属选项 |
| `provider_profiles` | object | - | provider 专属权限 profile |
| `vcs_provider` | `"github"` \| `"gitlab"` | 自动检测 | 覆盖全局 VCS provider 和自动检测 |
| `takt_providers` | object | - | TAKT 内部 provider 覆盖 |
| `workflow_mcp_servers` | object | - | MCP transport 策略覆盖 |
| `workflow_arpeggio` | object | - | Arpeggio 自定义代码策略覆盖 |
| `workflow_runtime_prepare` | object | - | Runtime prepare 策略覆盖 |
| `workflow_command_gates` | object | - | Workflow YAML command quality gate 策略覆盖 |
| `workflow_system_commands` | object | - | Workflow system command input 策略 |
| `sync_conflict_resolver` | object | - | Sync conflict resolver 策略覆盖 |
| `observability` | object | - | 项目级 OpenTelemetry opt-in 覆盖 |

### 任务执行配置的环境变量覆盖

`auto_requeue_max_attempts` 和 `ignore_exceed` 也可以使用 `TAKT_AUTO_REQUEUE_MAX_ATTEMPTS` 和 `TAKT_IGNORE_EXCEED` 设置。解析顺序为：

1. 环境变量
2. 项目 `.takt/config.yaml`
3. 全局 `~/.takt/config.yaml`
4. 默认值

`TAKT_AUTO_REQUEUE_MAX_ATTEMPTS` 必须解析为非负整数；非数字、负数和非整数会使配置验证失败。`TAKT_IGNORE_EXCEED` 只接受 `true` 或 `false`。

## Alloy 并发与 JVM 设置

以下环境变量在验证开始时读取一次，不是 YAML 配置键，也不适用于仅含 Quint 的验证。

| 环境变量 | 默认值 | 格式 |
|----------|--------|------|
| `TAKT_ALLOY_CONCURRENCY` | `2` | 正安全整数；`1` 为顺序执行 |
| `TAKT_ALLOY_HEAP` | `4g` | 正整数和小写单位 `k`、`m` 或 `g` |
| `TAKT_ALLOY_STACK` | `64m` | 正整数和小写单位 `k`、`m` 或 `g` |

仅未设置时使用默认值；空字符串或无效值会产生包含变量名的错误。一次验证期间设置保持不变。包括命令枚举在内的所有 Alloy JVM 默认接收 `-Xmx4g -Xss64m`。覆盖时只传入指定值，不重复传入默认参数。

```bash
TAKT_ALLOY_CONCURRENCY=1 TAKT_ALLOY_HEAP=2g TAKT_ALLOY_STACK=128m takt
```

内存不足时，请降低堆上限或将并发数设为 1。请使用这些 TAKT 专用设置修改 JVM 参数，不要仅依赖 `JAVA_TOOL_OPTIONS`。

`assistant.formal_spec.model_check_timeout_seconds` 分别适用于每条 Alloy 命令（默认 900 秒），不设置整体超时。失败或超时不会阻止其余命令执行，有空闲位置时立即启动下一条命令。各命令结果通过 `timedOut: true` 标识超时。

验证失败、错误或超时时，`.takt/runs/verify-*/` 中的规范与日志会保留，结果消息会显示目录路径。保留目录不参与自动清理，请在不再需要时手动删除。成功验证的产物在结果解读结束后删除。

如果写入保留标记失败，TAKT 会将所有权标记移动为保留标记，并报告目录路径和写入错误。如果移动也失败，TAKT 会保留所有权标记，提示无法确认保留状态，并报告目录路径和两个错误。即使所属 Node 进程退出，剩余的所有权标记仍会保护目录，使其不被自动清理。请手动复制所需的产物。

## Workflow system command input 策略

默认为禁用。project的显式值（包括`false`）优先于global；project未指定时使用global值。未授权的command input在workflow加载时失败。此权限独立于`workflow_command_gates.custom_scripts`。

```yaml
workflow_system_commands:
  custom_scripts: true
```

`TAKT_WORKFLOW_SYSTEM_COMMANDS_CUSTOM_SCRIPTS=true`

此环境变量优先于project和global设置；即使project设置为`true`，`false`也会拒绝授权。

独立clone使用原project配置。每次运行解析权限并传给root和子workflow，`wait`期间不重新加载。

当 pipeline 或交互模式在当前目录检出 PR 时，会在切换分支前解析权限。交互会话在同一目录中保留该权限，切换到 Issue 后也使用该权限。仅由 PR 添加的 project 设置不会授予权限。

## clone 中的仓库标识

`worktree: true` 的任务在没有 `origin` remote 的 clone 中运行，因此 `gh` 和 `glab` 无法从 git remote 确定仓库。声明了 [`repository_identity: true`](workflows.zh-CN.md#repository_identity) 的 workflow，TAKT 会读取项目根目录的 `origin`，并为该 workflow 的 agent 步骤、命令质量门禁和 system `command` 输入提供仓库。没有该声明则不提供，因此不操作仓库的 workflow 保持原样：

- GitHub：`GH_REPO=HOST/OWNER/REPO`。由于 gh 的默认主机不一定是 `github.com`，主机（包括 `github.com`）总是会写明。设置了 `GH_ENTERPRISE_TOKEN` 或 `GITHUB_ENTERPRISE_TOKEN` 时，仅当 `GH_HOST` 指向同一主机才写明 GitHub Enterprise Server 的主机，以免该 token 被指向调用方未为其配置的主机。
- GitLab：`GITLAB_REPO=SCHEME://HOST/GROUP/.../PROJECT`，其中 scheme 取自 origin（`http` 保持 `http`，ssh 的 origin 为 `https`）。设置了 `GITLAB_TOKEN`、`GITLAB_ACCESS_TOKEN`、`OAUTH_TOKEN` 或 `JOB_TOKEN` 时，仅当 `GITLAB_HOST`（或 `GITLAB_URI` / `GL_HOST`）指向相同的 scheme、主机和实际端口（`http` 为 80，`https` 为 443；不带 scheme 的值按 `https` 处理）才添加，以免 TAKT 指定与 token 所配置的主机不同的主机。这只比较环境变量：glab 的协议和 API 主机由它自身的配置（`api_protocol`、`api_host`）决定，而不是这些变量中的 scheme，TAKT 无法看到该配置。
- 仓库始终是项目根目录的 `origin`，主机必须是普通的 DNS 名称（或带方括号的 IPv6 地址），其他情况会被忽略。如果 `origin` 是 fork，并且用 `gh repo set-default` 把 `gh` 指向了上游仓库，TAKT 不会读取该选择（`remote.<name>.gh-resolved`），而会指定 fork：请自行设置 `GH_REPO`，该值会原样传递。

已经设置的变量不会被覆盖。不会添加 remote 或凭据，也不会使用 URL 中的用户名或 token。未声明 `repository_identity` 的 workflow、在项目根目录运行的任务、`origin` 不存在或无法识别、provider 未知时，不添加任何变量。system `command` 输入在没有 `HOME` 的环境中运行，其中的 `gh` / `glab` 仍需自行认证。

provider 优先使用 `vcs_provider`（项目覆盖全局），否则根据 `origin` 主机名检测：`github.com` 为 GitHub，`gitlab.com` 为 GitLab。其他主机（例如 `*.ghe.com` 上的 GitHub Enterprise Cloud、GitHub Enterprise Server、自托管的 GitLab）不会被检测，请设置 `vcs_provider`。如果 `origin` 的主机不提供 Web 或 API，例如仅用于 ssh 的主机（`ssh.github.com`、`altssh.gitlab.com` 等）或 `~/.ssh/config` 中的别名（`github.com-work` 等），即使设置 `vcs_provider` 也得不到正确的值：请自行设置 `GH_REPO` / `GITLAB_REPO`，该值会原样传递（见上文）。

## 环境变量覆盖

大多数配置 key 都可以通过 `TAKT_` 加上大写、下划线连接的 key 路径覆盖：`logging.debug` 变成 `TAKT_LOGGING_DEBUG`，`telemetry.routing_decisions` 变成 `TAKT_TELEMETRY_ROUTING_DECISIONS`。常见例子包括 `TAKT_PROVIDER`、`TAKT_MODEL`、`TAKT_CONCURRENCY`、`TAKT_LOGGING_DEBUG`、`TAKT_TELEMETRY_ROUTING_DECISIONS` 和 `TAKT_OBSERVABILITY_ENABLED`。环境变量优先于对应文件值，并在拥有该 key 的配置层解析。

除了配置 key 覆盖外，`TAKT_NOTIFY_WEBHOOK` 设置 Slack Incoming Webhook URL。设置后，TAKT 会在 pipeline 完成和 `takt run` 任务批次结束时发送 Slack 通知。

## 结果摘要

可在 `~/.takt/config.yaml` 或项目的 `.takt/config.yaml` 中设置 `pr_summary`。如果项目定义了这一配置块，则优先使用项目配置。省略的字段采用以下默认值。

```yaml
pr_summary:
  enabled: true
  publish: text
```

TAKT 会为创建的 PR 和成功完成且未创建 PR 的 `takt run` 运行生成 HTML 摘要，保存在 `.takt/summaries/` 中。可通过 Web UI 或直接从该目录打开。目标 PR 的摘要也可从目标详情打开。设置 `enabled: false` 可停止生成。

| `publish` | PR 正文 |
|-----------|---------|
| `text` | 验收条件的结果和本地摘要的打开方式 |
| `text_and_diagram` | 文本和 Mermaid 图 |
| `text_diagram_and_images` | 发布文本和 Mermaid 图。支持附件时，也会发布截取的屏幕截图。 |
| `none` | 仅保存在本地。下次更新摘要时会删除 PR 正文中已有的 TAKT 摘要。 |

要采集证据，请在原项目的 `.takt/config.yaml` 中配置。`screenshot` 和 `recording` 均为可选项。必须在该项目中设置 `custom_scripts: true` 才能执行指定命令。命令在已验证提交的工作副本或成功运行的本地工作副本中执行。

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

采集 PR 截图时，TAKT 会从已验证的提交创建新的分离 worktree。原工作副本中未纳入 Git 的依赖和构建产物不会被继承。请提交一个负责准备依赖并启动预览的脚本，并在上面的配置中指定它。下例使用 npm 的 `build` 和 `preview` 脚本。

```sh
set -e
npm ci
npm run build
exec npm run preview
```

准备依赖和构建所需的时间也计入 20 秒的就绪等待期限。

截图需要 Playwright 和 Chromium。TAKT 使用系统工具 `ps` 和 `lsof` 确认就绪检查和页面的连接来自本次启动的应用。无法确认时会跳过截图并记录原因。TAKT 等待 `ready_url` 响应，遮盖 `mask` 指定的元素后保存 PNG，并停止应用。录制需要 asciinema 3 和能够自动结束的演示命令。下载本地 `.cast` 文件后，可以用 `asciinema play` 播放。工具缺失和采集失败会显示在保存的摘要中。采集命令使用受限环境和临时主目录。

请选择适合读者查看的页面和演示输出。录制文件保存在本地摘要中。图片发布模式将遮盖后的截图共享给目标 PR 或 MR 的读者。GitHub 需要支持 PR 附件的 `gh`。GitLab 私有或内部项目需要启用上传文件的授权检查。

## Goal PR 推送认证

在项目的 `.takt/config.yaml` 中设置 `manager.goal_pr_push_auth`。默认值 `manager` 使用已分配的 Manager 账号对应的 `gh` 凭据。未分配账号时，Git 使用原有的认证方式。

使用以下设置即可通过仓库现有的 SSH 密钥推送包含 GitHub Actions 工作流等改动的分支。

```yaml
manager:
  goal_pr_push_auth: repository
```

`repository` 适用于提交 Goal 完成申请时的分支推送，以及通过 `takt_merge_goal_pr` 收尾同一 PR 时的推送，包括 Caccia 推送的审查修复。重试收尾任务时会读取当前项目设置，并核对已保存的 PR 推送目标和分支。创建、查询、更新和合并 PR 仍通过 `gh` 使用分配给 Manager 的账号。

已分配 Manager 账号时，`origin` 的有效推送地址必须是与获取地址指向同一仓库的单个 GitHub.com SSH URL。TAKT 使用类 Unix 系统上的 OpenSSH 连接 `github.com:22` 或 `ssh.github.com:443`，确认 GitHub 登录名与 Manager 账号一致后通过同一连接推送。可以在 `~/.ssh/config` 中配置 SSH 主机别名，并通过 `IdentityFile` 或 `ssh-agent` 选择密钥。在此模式下，自定义 Git SSH 命令、远程助手和 HTTPS 推送地址无法用于已分配 Manager 账号的情况。如果无法验证 SSH 连接或登录名，TAKT 会停止推送。

使用 SSH 主机别名时，可以保留 `https://github.com/OWNER/REPO.git` 作为获取地址，在推送地址中使用别名。如果获取地址也使用同一个别名，请设置 `vcs_provider: github`。TAKT 会向 `gh` 明确指定经过验证的仓库。如果 `GH_REPO` 指向另一个仓库，TAKT 会在推送前停止。

## Goal 任务 worktree 保留

在项目 `.takt/config.yaml` 或全局 `~/.takt/config.yaml` 中设置 `manager.preserve_goal_worktree: true`，即可在 manager 通过 `takt_merge_goal_task` 成功取入 goal 任务成果后保留 worktree。项目值优先于全局值。无论审查过的成果此前已经取入，还是本次操作执行新的 merge，都适用此设置。

```yaml
manager:
  preserve_goal_worktree: true
```

worktree、clone metadata，以及 worktree 内 `.takt/runs` 下的 reports 和 logs 都会保留。completed 任务记录也照常保留，不会自动删除任务历史。默认 `false` 维持原有 worktree 和 clone metadata cleanup 以及 `cleanupWarning` 行为。此设置不改变普通 `completeTask`、List Tasks 中的手动 merge 或 delete、PR merge 任务及未取入任务的行为。

## manager 的任务 workflow

在全局 `~/.takt/config.yaml` 或项目 `.takt/config.yaml` 中设置 `manager.workflows`，指定 manager 创建开发任务时可选的 workflow。项目值替换整个全局列表。元素可以是名称字符串，或仅含一对 `{ 名称: 使用说明 }` 的对象，与 `workflow_categories.workflows` 的写法一致。

```yaml
manager:
  workflows:
    - default: 涉及多个职责或使用路径，需要多角度审查或裁定的开发工作。
    - simple: 影响范围有限，可通过针对性测试和一位审查者验证的功能或修复。
    - takt-default
```

在项目与全局两层都未设置 `manager.workflows` 时，候选项为 `default` 和 `simple`。manager 根据 `language` 获取上述日文或英文的使用说明，并选择适合任务的 workflow。显式的纯名称元素不补充说明。`workflows: all` 恢复不受限制的选择。创建 manager 会话计划时会警告并忽略找不到的名称；空名称、多键对象等无效格式会在加载配置时被拒绝。

manager 的 `takt_list_workflows` 只返回允许的候选项，以及 workflow 自身的 `description` 和配置中的可选 `usageDescription`。`takt_enqueue_goal_task` 会拒绝范围外的新任务，并在错误中列出允许项和配置路径。已有任务仍可使用原 workflow 恢复、重新入队或重试。PR 收尾 `takt_merge_goal_pr`（`merge.prepare_workflow` / `merge.workflow`）、子 `workflow_call`、非 manager MCP 和手动 CLI 不受限制。workspace manager 按目标仓库应用配置。

## manager 的任务 runtime assignment

在全局 `~/.takt/config.yaml` 或项目 `.takt/config.yaml` 中设置 `manager.runtime_assignments`，指定 manager 为各任务选择 runtime assignment 时可用的候选项。项目值替换整个全局列表。每项可以是名称字符串，或只含一个 `{ 名称: 用途说明 }` 的对象；不支持 `all`。

```yaml
manager:
  runtime_assignments:
    - slow: 不紧急、允许较长完成时间的目标任务
    - fast
```

项目和全局都未设置 `manager.runtime_assignments` 时，候选项为空，manager 无法指定 runtime assignment。名称必须已定义在 `runtime.yaml` 的 `provider.assignments` 中。创建 manager 会话计划时，会警告并忽略未定义的名称。

manager 通过 `takt_list_runtime_assignments` 读取候选项及用途说明，再将合适的名称作为 `runtimeAssignment` 传给 `takt_enqueue_goal_task`。指定候选项之外的名称会报错。名称以 `runtime_assignment` 保存到任务中；requeue 和 retry 未指定替换值时使用保存值。通过 `--runtime-assignment` 启动时，命令行指定优先于任务的保存值。

将已有任务重新提交给 `takt_enqueue_goal_task` 时，即使指定另一个有效候选名称，也不会改变保存值。工具验证名称后返回已有任务，不会创建新任务。

### 保存的 assignment 名称被删除时

从 `runtime.yaml` 的 `provider.assignments` 删除名称后，保存该名称的任务无法继续按保存值执行。

属于目标的任务会被执行前的 provider 检查跳过，在被领取（claim）执行时变为 `failed`，其他任务不受影响。不属于目标的任务只要仍为 `pending`，`takt run` 的 provider 预检查就会在任何任务开始前停止，因此项目中的其他 pending 任务也不会执行。

可以采用以下恢复方法：

1. 在 `runtime.yaml` 中恢复该名称。
2. 启动时通过 `--runtime-assignment` 指定 `runtime.yaml` 中已定义的有效名称。此指定只对本次启动有效，不会修复任务中保存的 `runtime_assignment`。
3. 仅对于目标任务，先通过 `takt_remove_goal_task` 移除任务，再由 manager 在 `takt_enqueue_goal_task` 的 `runtimeAssignment` 中指定有效名称，重新加入队列。

已经变为 `failed` 的目标任务，不会因为名称恢复或指定了 CLI 覆盖而自动重跑。请先通过 `takt_retry_goal_task` 将其恢复为 `pending`，再启动 run。

### 使用 CLI 覆盖恢复时的自动执行

`manager.auto_run` 启用时（默认启用），retry 也会自动启动 run。该 run 不带 `--runtime-assignment` 领取任务，因此计划通过 CLI 覆盖恢复时，请先禁用 `manager.auto_run`，再 retry。

禁用 `manager.auto_run` 不会停止已经运行的 run，它仍会在没有 CLI 覆盖的情况下继续领取 pending 任务。请先停止正在运行的 run，或等其结束后再 retry。

### 移除任务并重新加入队列时

采用上述第3种方法时，如果目标已暂停（`executionStatus` 为 `paused`），请先恢复目标，再重新加入队列。`takt_enqueue_goal_task`、retry 和 requeue 都会拒绝已暂停的目标。可以使用 `takt_resume_goal`，或在 TUI 中按 Ctrl+G，选择目标并恢复。

除 merge 任务和未整合的已完成成果的处理路径外，`takt_remove_goal_task` 会直接删除 worktree，不检查未提交的修改。移除前请检查 worktree，并保存需要的修改。重新加入队列不会恢复已删除的修改。

只有目标状态为 `created` 时，才能移除 pending 任务。PR 的 merge 任务在目标为 `awaiting_merge` 时也可以移除。不能移除 running 任务。

### 修改保存值

目标任务恢复为 `pending` 时，可以向 `takt_retry_goal_task` 或 `takt_requeue_goal_task` 传入 `runtimeAssignment`，保存另一个名称。移除任务后重新加入队列也可以修改保存值。

省略 `runtimeAssignment` 时，requeue 和 retry 不改变保存值。Failed 目标任务使用同一个缺失名称恢复为 pending 后，在领取时仍会再次失败。追加指示 `takt_tell_run` 只用于 running 任务，不修改保存值。当前可用候选项可通过 `takt_list_runtime_assignments` 确认。

### 同时检查 defaults 和 directories 的引用

如果 `runtime.yaml` 的 `provider.defaults.assignment` 或 `provider.directories` 引用了 `provider.assignments` 中不存在的名称，解析该引用时会失败。CLI 覆盖、移除后重新加入队列都无法绕过。尝试恢复前，请先将这些引用也改为有效名称。

## manager 工具权限

在项目 `.takt/config.yaml` 或全局 `~/.takt/config.yaml` 中配置：

```yaml
manager:
  permission: full
  provider_permissions:
    claude: auto
```

`manager.permission` 接受 `auto`（默认）或 `full`。`manager.provider_permissions`
将 provider 名映射到相同的值，默认为空。此例仅对 Claude 启用 AI 权限审核，其他 provider 使用完整权限。

解析顺序：project 的 provider 覆盖 → global 的 provider 覆盖 → project 的 `permission` →
global 的 `permission` → `auto`。按 manager turn 实际解析的 provider 查找。
`claude` 和 `claude-sdk` 互为别名；同一层中同时配置时，精确匹配的键优先。
仓库 manager 使用该仓库的配置。workspace manager 使用第一个已注册仓库的配置，
尚无仓库时使用 workspace 专用目录，与 `auto_run` 等现有 manager 设置一致。

- **Claude（`claude` / `claude-sdk`）**：`auto` 使用 SDK `permissionMode: auto`，
  不绕过权限检查，分类器允许或拒绝工具调用。`full` 保持 `bypassPermissions`。
- **Codex**：`auto` 使用 `workspace-write`、`approvalPolicy: on-request` 和
  `approvals_reviewer = "auto_review"`。为 `gh` 等命令启用网络访问。
  AI 审核权限扩展请求，即使无人值守也可批准。`full` 保持 `danger-full-access` 和 `approvalPolicy: never`。
- **其他 provider**：没有此 AI 权限审核机制，`auto` 与 `full` 行为相同。

manager MCP 工具保留现有审批允许列表，两种模式下均可免确认使用。
AI 拒绝的操作作为工具结果返回 manager。TAKT 不会自动将拒绝转换为人工询问。
这些设置仅适用于 manager turn，不改变 workflow step 或 run 的权限。

## 通过 Slack 与 manager 对话

在对话消息列中发送 `/make-goal` 可创建注册提案。使用「Register goal（注册目标）」或「Return to conversation without registering（不注册并返回对话）」操作；旧版本提案的按钮无效。

通过 Slack 的 Socket Mode，可以与 manager 对话，无需提供公开 URL。对话回复和询问的回答使用下述 Slack App；“目标已完成”等通知仍通过 `TAKT_NOTIFY_WEBHOOK` 配置的 Incoming Webhook 发送。两者可以同时使用。

### 创建 Slack App

1. 在 Slack 的 App 创建页面选择 **From an app manifest**，选定工作区，然后粘贴以下 YAML：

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

2. 将 App 安装到工作区，在 **OAuth & Permissions** 中复制机器人令牌（`xoxb-…`）。
3. 在 **Basic Information → App-Level Tokens** 中创建带有 `connections:write` 权限的 App-Level Token，并复制该令牌（`xapp-…`）。
4. 在用于对话的频道中执行 `/invite @TAKT manager`，邀请机器人加入。
5. 在 Slack 的频道详情中查看频道 ID。打开每位获准用户的个人资料，选择“复制成员 ID”以获取用户 ID。

### 配置和启动

在仓库的 `.takt/config.yaml` 中指定一个用于对话和通知的频道：

```yaml
manager:
  slack:
    channel_id: C0123ABCD
```

在本机的全局配置 `~/.takt/config.yaml` 中指定允许发送消息和操作按钮的 Slack 用户：

```yaml
# ~/.takt/config.yaml
manager:
  slack:
    allowed_user_ids: [U0AAAAAA]
```

所有 manager 共用一个允许列表，频道消息、线程回复、`thread_broadcast` 和询问按钮都使用该列表。未设置或为空数组时，拒绝所有用户的消息和按钮操作。该列表与 `director.slack.allowed_user_ids` 独立，仓库配置不能增加获准用户。

迁移旧配置时，请从仓库配置中删除 `manager.slack.allowed_user_ids`，并将相同的值移到全局 `~/.takt/config.yaml` 的 `manager.slack.allowed_user_ids`。仓库中保留旧键会导致配置错误，即使其值为空数组也一样。`manager.slack.channel_id` 仍保留在仓库配置中。全局 `manager.slack` 只接受 `allowed_user_ids`，配置验证会拒绝令牌字段。

Slack 配置和已注册的仓库列表在 daemon 启动时读取。更改后，请运行 `takt daemon stop` 并重新启动 daemon，以应用包括移除允许用户在内的更改。

在启动 daemon 的 shell 中设置两个令牌环境变量，然后使用 `takt manager` 或 `takt daemon` 启动。例如：

```bash
export TAKT_SLACK_APP_TOKEN='xapp-...'
export TAKT_SLACK_BOT_TOKEN='xoxb-...'
takt manager
```

`TAKT_SLACK_APP_TOKEN` 使用带有 `connections:write` 权限的 App-Level Token，`TAKT_SLACK_BOT_TOKEN` 使用机器人令牌。daemon 读取后会从自身环境中删除这两个变量，避免 provider 和工具子进程继承令牌。`takt manager` 和 `takt director` 会按需启动专用 daemon。

Slack 接收正在运行时，或使用 `takt daemon --resident` 启动时，daemon 不会自动退出。使用 `takt daemon stop` 或 SIGTERM 等信号停止。仅有 Slack 配置或令牌不足以保持运行，接收必须实际运行。

普通启动且 Slack 接收未运行时，只有以下项目全部消失后 daemon 才会自动退出。

- TUI 连接和正在初始化的会话连接
- 远程 worker 连接和 worker pool 中正在执行的任务
- 待处理或执行中的事件、未完成的等待请求及其结果投递
- 受监测项目中未完成的目标，即 `status` 不是 `completed` 且 `executionStatus` 不是 `aborted` 的目标
- inbox 中的 JSON 事件、`pending` 或 `running` 的任务、尚未投递的询问回答

daemon 会等待项目检查完成，再次确认上述条件。无法读取目标、不能确认其完成状态时，也会继续运行。即使没有 Slack 配置或令牌，daemon 运行期间仍可使用 TUI 和监测功能。常驻启动方法请参阅 [CLI 参考](./cli-reference.zh-CN.md#daemon-的常驻启动与自动退出)。

如果两个仓库配置了同一频道，两者的 Slack 都会被禁用。启动、停止和诊断信息会异步保存到 `~/.takt/daemon-logs/*.json`。

### 对话和回答询问

- 在配置的频道中发消息，manager 会在该消息的消息列中回复；之后请在同一消息列继续交流。该仓库的所有对话消息列都连接到同一个 manager 对话，并与 TUI 共享。回复只发送到发言所在的消息列；对 TUI 发言的回复不会发送到 Slack。
- 不响应其他频道中的消息、发给机器人的私信，以及不在 `allowed_user_ids` 中的用户发送的消息或按钮操作。
- 处理期间仍可持久化接受发言、批准和询问回答。人工输入优先于其他事件，每条队列按接受顺序执行。accepted 表示已保存，不表示处理完成。界面读取和中断不进入模型队列；中断只影响当前轮次，不删除等待输入。等待输入在 daemon 重启后保留，但目前不保证恢复 Slack 回复目标。失败或中断后，manager 检查当前状态和副作用，自行判断恢复、修正后重试或提交新工作。Slack ACK 只表示通信接收，不表示业务接受。
- 问题和操作请求会发送到配置的频道。使用按钮选择选项或报告结果，使用线程回复填写自由文本。不再提供权限范围选择或权限文本保存。
- 自由文本回答应回复到对应询问的消息列。当消息与询问的关联有效时，回复会作为回答处理，不会进入 manager 对话。回答会以 `slack` 为来源保存。
- 询问变化通过监测事件送达，Slack 不定期扫描所有询问。连接前的询问可在 TUI 中按 `Ctrl+R` 回答。如果询问关联无法读取，则拒绝该回复，不把它作为普通对话发送。
- “目标已完成”等通知不会通过对话连接发布，仍由 `TAKT_NOTIFY_WEBHOOK` 发送。

## 通过 Slack 与 director 对话

在全局 `~/.takt/config.yaml` 中配置 director 频道和允许的用户，不要写入项目的 `.takt/config.yaml`：

```yaml
# ~/.takt/config.yaml
director:
  slack:
    channel_id: C0DIR
    allowed_user_ids: [U0AAA]
```

使用与 manager 相同的 Slack App 和环境变量 `TAKT_SLACK_APP_TOKEN` / `TAKT_SLACK_BOT_TOKEN`。按照[创建 Slack App](#创建-slack-app)的说明，将机器人邀请到 director 频道，并在启动 `takt daemon` 的 shell 中设置这两个变量。令牌只通过环境变量传递，不写入配置文件。修改 Slack 配置后，请重新启动 daemon。

获准用户在 director 频道中的发言会进入 director 对话，不会进入 manager 对话。director 在原消息的线程中发送受理通知，将回复正文作为新消息发布到配置的频道，不附加原发言的链接或对发言者的提及。在已有线程中发言时也一样。面向人的询问仍在对应线程中交互。不在 `director.slack.allowed_user_ids` 中的用户发言会被忽略。即使 manager 使用同一频道，普通发言仍交给 director；manager 的询问按钮和对话框操作则使用 `manager.slack.allowed_user_ids`。

director 的注册和询问按钮也使用 `director.slack.allowed_user_ids`。不在列表中的人点击“Register goal”也不会注册。一次确认注册、问题接收方和本次不支持的 Slack 功能，参阅 [director 使用指南](./director.zh-CN.md)。

director 将一轮中新产生的通知汇总为该频道中的一条消息，包括已完成的工作，以及合并审批、未回答的询问等需要人工决定的事项。被现有去重机制抑制的通知不会重复发布。未配置 `director.slack` 时，director 不会向 Slack 发布消息，也不接受 Slack 发言。连接需要同时设置两个令牌环境变量。现有的 `TAKT_NOTIFY_WEBHOOK` 通知路径不变。

## manager 敏感文件设置

`manager.sensitive_paths` 和 `provider.targets.internal_agents.manager-permission-judge` 已弃用并被忽略。保留旧配置不会导致启动失败，但这些设置不再保护文件或决定工具执行权限。manager 按照 facets 处理人的指令和秘密值，不再读取权限 Markdown。

## manager 通知设置

在项目 `.takt/config.yaml` 或全局 `~/.takt/config.yaml` 中使用 `manager.notifications`，可以分别启用或禁用各类目标通知。

| 配置键 | 事件 | 默认值 |
|--------|------|--------|
| `question` | 保存问题 | `true` |
| `awaiting_merge` | 目标等待人工合并 | `true` |
| `completed` | 目标完成 | `true` |
| `progress` | 整合一个工作单元 | `true` |
| `blocked` | manager 通过通知工具报告阻碍，或事件处理、TUI 对话失败 | `true` |
| `custom` | manager 通过通知工具报告其他事件 | `true` |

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

各类通知独立按项目设置 → 全局设置 → `true` 的顺序解析。显式的 `false` 也按此优先级处理。例如，项目中的 `question: true` 会覆盖全局的 `question: false`；项目省略该键时使用全局值。其他通知类型不受影响。

将某类通知设为 `false` 后，不再保存、在 TUI 显示或向 Slack 发送该类通知。回答问题、整合结果和更新目标的处理会继续，待回答的问题仍然可见。

设置 `TAKT_NOTIFY_WEBHOOK` 可向 Slack 发送通知。TUI 打开期间会刷新已启用并保存的通知。manager 事件处理或 TUI 对话失败时发送 `blocked`，包括重复失败；不会创建失败状态文件。Slack 发送失败会写入日志，manager 继续工作。这些设置不影响普通 run 或 pipeline 通知。

## API Key 配置

TAKT 支持 Claude、Codex、OpenCode、Pi、官方 DeepSeek Harness SDK、Cursor、Copilot、Kiro 和 Devin provider。Claude/Codex/OpenCode 使用各自 SDK credential，Pi 使用 Pi SDK credential store 或 provider 原生环境变量，DeepSeek Harness 先通过 `takt install deepseek-harness` 安装 TypeScript SDK/runtime，再通过官方 credential store（`$DSH_HOME/.credentials.yaml`，默认 `~/.dsh/.credentials.yaml`）或 `DEEPSEEK_API_KEY` 认证，Cursor 支持 API key 或已有 `cursor-agent login` session，Copilot 使用 GitHub token，Kiro 使用 API key。

全局配置 schema 还保留了一些当前不能作为顶层 provider 选择的 legacy 或 provider integration API key 字段。这些字段本身不会启用 provider；请根据所选 provider，使用下文记录的认证环境变量或配置 key。

### 环境变量（推荐）

```bash
# Claude（Anthropic）
export TAKT_ANTHROPIC_API_KEY=sk-ant-...

# Codex（OpenAI）
export TAKT_OPENAI_API_KEY=sk-...

# OpenCode
export TAKT_OPENCODE_API_KEY=...

# Pi
# 使用 Pi SDK credential store 或 provider 原生环境变量

# 官方 DeepSeek Harness TypeScript SDK
export DEEPSEEK_API_KEY=...  # 使用保存的 credential 时可省略
# 可选：export DEEPSEEK_BASE_URL=https://...

# Cursor Agent（如果已有 cursor-agent login session，则可选）
export TAKT_CURSOR_API_KEY=...

# GitHub Copilot CLI
export TAKT_COPILOT_GITHUB_TOKEN=ghp_...

# Kiro CLI（优先级见下文）
export TAKT_KIRO_API_KEY=...
```

### 凭据文件

请将 TAKT 凭据存放在项目的 `.takt/credentials.yaml` 或全局的 `~/.takt/credentials.yaml`。可以使用 `.takt/credentials.sample.yaml` 作为模板。请勿将填入实际值的凭据文件提交到 Git。

```yaml
# ~/.takt/credentials.yaml
anthropic_api_key: sk-ant-...  # Claude
openai_api_key: sk-...         # Codex
opencode_api_key: ...          # OpenCode
cursor_api_key: ...            # Cursor Agent（可选）
copilot_github_token: ghp_...  # GitHub Copilot CLI
kiro_api_key: ...              # Kiro CLI
```

### 优先级

查找顺序为环境变量、项目凭据文件、全局凭据文件。当前版本仍会读取 `config.yaml` 和 `runtime.yaml` 中的旧凭据，并在警告中说明迁移位置。下一个版本会将这些文件中的明文凭据视为错误。

| Provider | 环境变量 | 配置 key |
|----------|----------|----------|
| Claude（Anthropic） | `TAKT_ANTHROPIC_API_KEY` | `anthropic_api_key` |
| Codex（OpenAI） | `TAKT_OPENAI_API_KEY` | `openai_api_key` |
| OpenCode | `TAKT_OPENCODE_API_KEY` | `opencode_api_key` |
| Pi | Pi SDK credential store 或 provider 原生环境变量 | - |
| DeepSeek Harness | 官方 store `$DSH_HOME/.credentials.yaml`（默认 `~/.dsh/.credentials.yaml`）或 `DEEPSEEK_API_KEY`（可选 `DEEPSEEK_BASE_URL`） | - |
| Cursor Agent | `TAKT_CURSOR_API_KEY` | `cursor_api_key` |
| GitHub Copilot CLI | `TAKT_COPILOT_GITHUB_TOKEN` | `copilot_github_token` |
| Kiro CLI | `TAKT_KIRO_API_KEY`、`KIRO_API_KEY`（见下文） | `kiro_api_key` |
| Devin CLI | `devin auth login` 凭据存储 | - |

如果任一 `credentials.yaml` 中有 Kiro 密钥，优先顺序为 `TAKT_KIRO_API_KEY`、`KIRO_API_KEY`、项目凭据文件、全局凭据文件。如果两个凭据文件都没有 Kiro 密钥，则按 `TAKT_KIRO_API_KEY`、`config.yaml` 中原有的 `kiro_api_key`、`KIRO_API_KEY` 的顺序查找。TAKT 将选定的密钥作为 `KIRO_API_KEY` 传递给子进程。

### 安全

TAKT 不读取、复制或改写保存的 DeepSeek credential 值。DeepSeek Harness TypeScript SDK/runtime 支持 glibc >= 2.28 的 Linux x64/arm64、macOS arm64 >= 14.0 和 Windows x64。Cursor 已有 `cursor-agent login` session 时可以不设置 API key；Copilot、Kiro 和 Devin 仍需各自的 CLI。Devin provider 需要安装 `devin` CLI 并通过 `devin auth login` 认证；TAKT 不向子进程传递凭据，但 `WINDSURF_API_KEY` 环境变量在已设置时会转发给子进程。

### CLI 路径覆盖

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

路径必须是可执行文件的绝对路径。CLI 路径覆盖只属于全局配置，不要写入项目 `.takt/config.yaml`。

## Model 解析

启用 runtime 模式时，provider 和 model 由 `runtime.yaml` 管理，同时仍可使用 CLI 和环境变量覆盖。旧版模式继续支持 `config.yaml` 中的 provider、model 和 routing 设置。workflow YAML 不能选择 provider 或 model；其中的 `provider`、`model` 和内联 provider options 会在加载边界失败并给出迁移提示。

### Provider 专属 model 说明

- **Claude Code** 支持 `opus`、`sonnet`、`haiku`、`opusplan`、`default` 等别名和完整 model 名称；`claude-sdk` 及其别名 `claude` 通过 Agent SDK 的 model option 传递 `model`；`claude-headless` 和 `claude-terminal` 通过 CLI 的 `--model` 参数传递。可用 model 参见 [Claude Code 文档](https://docs.anthropic.com/en/docs/claude-code)。
- **Codex** 通过 Codex SDK 原样使用 model 字符串；省略时默认 `codex`。
- **OpenCode** 显式指定的 model 必须使用 `provider/model` 格式，例如 `opencode/big-pickle`。workflow 通常要求显式指定 model。只有当解析过程丢弃了一个归属 provider 与所选 OpenCode provider 不同的 model 时，才允许 model 为空并由所选 OpenCode runtime 解析默认 model。workflow 之外的配置仍要求显式指定 model。
- **Pi** 接受 `provider/model` 引用或能唯一匹配 Pi model 的裸 ID。reference 只按 `/` 分割，因此 `provider/model:high` 中的 `model:high` 是字面 model ID。thinking level 通过 `provider_options.pi.thinking_level` 或 `TAKT_PROVIDER_OPTIONS_PI_THINKING_LEVEL` 设置；省略时使用 Pi SDK 默认值 `medium`。显式设置的 level 会应用于每个 Pi turn。省略 model 时，TAKT 保留 Pi session 当前的 model。
- **Cursor Agent** 将 model 原样传给 `cursor-agent --model <model>`。
- **GitHub Copilot CLI** 将 model 原样传给 `copilot --model <model>`。
- **Kiro CLI** 将 model 原样传给 `kiro-cli chat --model <model>`。Kiro provider 需要 Kiro CLI 3.5.0 或更高版本。TAKT 始终使用 V3 引擎运行（`kiro-cli chat --no-interactive --agent-engine v3`），会话 ID 使用 `sess_<uuid>` 格式。`provider_options.kiro.mode` 用于选择 V3 模式（`default` 或 `spec`）；显式指定 `provider_options.kiro.agent` 时优先于 mode，新会话中 Kiro 的 `chat.defaultAgent` 配置也优先于 `--mode`。
- **Kiro 工作区审批。** 批准工作目录前，请检查 `.kiro` 中的 hook、agent 和 MCP 配置。即使使用 `readonly`，无头模式下 Kiro 也可能在启动时运行 hook 和 MCP 服务器命令。TAKT 只在 `TAKT_KIRO_TRUSTED_WORKSPACES` 中列出的实际目录中启动 Kiro，包括发送对话和查询会话。只有 Kiro 将会话列为当前工作目录的 V3 会话时，TAKT 才会恢复它。请在启动 TAKT 的环境中将该变量设为绝对路径的 JSON 数组，使用解析符号链接后的路径。通过 daemon 运行时，请在启动 daemon 前设置。每个克隆和 worktree 都需要单独列出。请在已审核的目录中执行以下命令。[Kiro 工作区信任](https://kiro.dev/docs/cli/chat/permissions/#workspace-trust)

  ```bash
  export TAKT_KIRO_TRUSTED_WORKSPACES="$(node -p "JSON.stringify([require('node:fs').realpathSync.native(process.cwd())])")"
  ```

- **Kiro CLI 权限。** TAKT 将解析后的权限模式映射为 `--trust-tools`：`readonly` 只信任读取与搜索工具，`edit` 还信任文件写入与 shell 工具，`full` 传入 `--trust-all-tools`。provider profile 的默认权限对所有步骤均为 `edit`，包括 `plan` 等声明了 `edit: false` 的步骤。要以只读方式运行这些步骤，请设置 `provider_profiles.kiro.step_permission_overrides`（例如 `plan: readonly`）。动态并行、`dynamic_facets` 和 Companion 池的 selector 调用不会继承步骤或 persona 的 `provider_options`，因此 `provider_options.kiro.agent` 对其不生效，它们以 `readonly` 模式使用 Kiro 的默认 agent 和模型运行。要使用指定的 agent，请设置 `takt_providers.selector.provider_options.kiro.agent`。TAKT 以无头方式运行 Kiro，因此工作区 hook 返回 `ask` 时无人可以批准：在 `readonly` 和 `edit` 模式下该工具调用不会执行，模型会收到确认未获应答的通知；在 `full` 模式下 `--trust-all-tools` 会自动批准该请求。供 TAKT 使用的 hook 应返回最终的 `allow` 或 `deny`。
- **Devin CLI** 将 model 传给 `devin acp --model <model>`（例如 `swe-2-max`、`swe-2-high`、`swe-2-medium`）；ACP session 会把该名称解析为 `model` 与 `thought_level` 配置项，无法解析或应用的名称会立即报错，而不是静默回退到默认值。该校验仅适用于新建 session；恢复的 session 保留创建时使用的 model，不会重新解析所指定的名称。省略时使用用户 Devin config 中配置的默认 model。

### 示例

```yaml
# ~/.takt/config.yaml
provider: claude-sdk
model: opus     # 所有 step 的默认 model（除非被覆盖）
```

workflow 的 `promotion` 只能推进 `runtime.yaml` 选择的 target ladder，不能包含 provider、model、provider-options 或 condition 字段。workflow 中用 `capabilities` 请求工具、网络、sandbox 或 skill 能力，但不选择 runtime。

### OpenCode v2 CLI

OpenCode provider 通过 `opencode serve` 启动私有服务，并使用 SDK 连接。请安装 OpenCode v2 CLI，再运行 `takt install opencode` 安装 SDK。已使用 CLI 2.7.0 与 client/plugin 2.7.0 验证服务启动、提示词发送和基本工具调用。TAKT 会在服务启动前检查 CLI 主版本。`TAKT_OPENCODE_PATH` 可指定可执行文件，默认是 `PATH` 上的 `opencode`。更换可执行文件后请重启 TAKT。

`runtime.prepare` 启用时，OpenCode 仍读取用户原有的配置。OpenCode 的配置目录按 `OPENCODE_CONFIG_DIR`、`$XDG_CONFIG_HOME/opencode`、`~/.config/opencode` 的顺序确定，空字符串视为未设置。`runtime.prepare` 会将 `XDG_CONFIG_HOME` 指向工作树的 `.takt/.runtime/config`，但 TAKT 会把按上述规则解析的位置作为 `OPENCODE_CONFIG_DIR` 传给 OpenCode。准备脚本要更改 OpenCode 的配置位置时，必须输出 `OPENCODE_CONFIG_DIR`。只输出 `XDG_CONFIG_HOME` 不会更改 OpenCode 读取的位置。

在 v2 中，随包提供的 plugin 负责应用工具权限。plugin 不可用时，TAKT 会在执行前报错。执行时使用配置的工具列表和获准的 MCP 设置，响应返回后按 schema 校验结构化输出。

#### manager 负责的隔离克隆

OpenCode manager 会将负责的 repository 中 `.takt/tasks.yaml` 保存的 `goal_id`、`branch`、`worktree_path` 与同一 repository 的已保存 goal 和 `.takt/clone-meta/` 中的 branch、clonePath 对照，只读访问对应的隔离克隆。访问范围包括 `.takt/runs/<run>` 下的日志和报告，已完成和失败的 task 也可读取。每次权限判断都读取当前保存的对应关系，因此会话期间新增克隆或删除对应关系也会生效。无法确认归属的外部克隆和无关外部目录仍被拒绝。路径名称或会话中的手动许可不能证明归属，无需新增设置。

文件工具不能在负责的克隆中编辑或新建文件；即使克隆位于可写 workspace 内，也优先执行此限制。删除 task 记录后残留的克隆也包括在内。普通 manager 调用可以使用 bash；配置只读目录的调用仍会禁用 shell 工具。普通 workspace 文件编辑和只读 `/verify` 的权限保持不变。如果 `.takt/clone-meta/` inventory 报告未知 clone path（`hasUnknownPath`），fail-closed 检查也会拒绝编辑 workspace 根目录下子目录中的文件；workspace 根目录的直接子文件仍可编辑。克隆中的 run 也保留读取外部 TAKT context 的既有权限。

上述归属判断适用于 OpenCode 的文件、搜索工具和 `external_directory` 请求。Bash 可用时，shell 命令仍可访问未负责的克隆等路径；TAKT 不在 OS 层面限制此类访问。

#### OpenCode Skills

v2 默认禁用环境中的 Skill。在旧版全局/项目配置、routing 条目或 workflow/step capability 文件中，将布尔值 `provider_options.opencode.skills.enabled` 设为 `true`，可在 Phase 1 启用原生 Skill 发现和权限。仅有 `Read` 权限不会启用 Skill。TAKT 不会把原生的 `allow`、`deny`、`ask` 强制改为 `allow`，也不会修改 OpenCode 配置或 Skill 文件。

```yaml
# Legacy ~/.takt/config.yaml or .takt/config.yaml
provider_options:
  opencode:
    skills:
      enabled: true
```

旧版 `provider_routing` 也支持按 persona、tag 或 step 设置。以下是不同的选择方式，只保留需要的条目。

```yaml
provider_routing:
  personas:
    coder: { provider: opencode, provider_options: { opencode: { skills: { enabled: true } } } }
  tags:
    coding: { provider: opencode, provider_options: { opencode: { skills: { enabled: true } } } }
  steps:
    implement: { provider: opencode, provider_options: { opencode: { skills: { enabled: true } } } }
```

在 runtime 模式下，将 `skills.enabled` 放入 OpenCode profile 的 `options`，再为所需 persona、tag 或 step 选择该 profile。以下 target 同样是不同的选择方式，只保留需要的条目。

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

也可以设置 `TAKT_PROVIDER_OPTIONS_OPENCODE_SKILLS_ENABLED=true`，或使用 `TAKT_PROVIDER_OPTIONS` JSON。Skill 工具只在已启用的 Phase 1 调用中可用；报告、状态判定和只读调用会禁用它。retry 和 resume 保留配置值。此选项不适用于 v1。

OpenCode CLI 2.0.18 中，曾在 Phase 1 启用 Skill 的会话可能在禁用 Skill 工具后，仍将保存的 `<available_skills>` 列表保留在后续模型输入中。请只为需要 Skill 的 step 启用它。

对于 v2 MCP server，TAKT 最多等待 30 秒，让获准工具完成注册。未限制工具列表的 server 必须至少注册一个工具。

## Runtime Provider 配置（`runtime.yaml`）

`runtime.yaml` 将 provider/model/options 从 workflow 中移出，使同一 workflow 可以在不同执行环境中运行而无需修改。固定读取两个路径，项目文件优先：

1. `~/.takt/runtime.yaml`
2. `<project>/.takt/runtime.yaml`

Companion reviewer 默认禁用。使用顶层 `companion.enabled` 策略启用：

```yaml
version: 1
companion:
  enabled: true
  review_mode: completion # completion | live
  fix_policy: single      # single | loop
```

`companion` 策略至少要指定 `enabled`、`review_mode` 或 `fix_policy` 之一。像
`companion: { review_mode: live }` 或 `companion: { fix_policy: loop }` 这样只指定模式或修复策略的配置会被接受，并解析为
`enabled: false`；空的 `companion: {}` 会被拒绝。

全局与项目策略同时设置时使用逻辑 AND；项目的 `true` 不能重新启用全局禁用的 companion。省略的策略在层合并时是 neutral；两层都没有设置时 Companion 仍禁用。Companion target 和 provider capability 只在启用时解析/执行；禁用时仍会校验 companion 声明和 `targets.companions` 的结构，但不会解析或运行 companion provider。只有存在有效 `provider` section 时才启用 runtime 模式；只有 `version: 1` 的文件不会改变旧版 `config.yaml` provider 解析。

`companion.review_mode` 默认是 `completion`。project 值优先于 global 值；project 未指定时继承 global 值。`completion` 在 implementer 成功响应后审查累计 diff，`live` 保留响应期间的 quiet、forced 和 commit 触发。只接受 `completion` 和 `live`；无效值会在加载 `runtime.yaml` 时失败。即使 `companion.enabled` 为 `false`，仍会验证 mode 的结构，但不会解析或执行 Companion provider。

`companion.fix_policy` 默认是 `single`。project 值优先于 global 值；project 未指定时继承 global 值。`single` 在初次审查后最多进行一次修复跟进，不复审该次修复；`loop` 则继续审查与修复循环。只接受 `single` 和 `loop`；即使 Companion 未启用，也会验证此配置。

### 执行后的循环分析

循环分析需要显式启用。在顶层添加 `loop_analysis`，即可在 run 的最终产物保存完成后分析该次执行：

```yaml
version: 1
loop_analysis:
  enabled: true
  output: file # file | pr-comment; defaults to file
```

启用后，成功、失败或中断的 run 结束时都会启动分析。原 run 不等待分析，分析失败也不改变原结果。Run 结束后立即强制终止进程时，分析可能尚未启动。

分析会读取日志、trace、报告和 workflow 定义，识别重复问题并提出改进建议。结果位于分析 run 的 `reports/loop-analysis.md`。完整副本保存在 `TAKT_CONFIG_DIR`（默认为 `~/.takt`）下的 `loop-analysis/`。发布的报告会移除已识别的秘密信息、本地路径等内容。

使用 `output: pr-comment` 时，若原 run 启用了自动 PR，TAKT 会向已有 PR 发表评论。没有 PR 时，报告保留在文件中。分析使用的 provider 按通常方式通过 `runtime.yaml` target 分配。全局和项目都设置 `loop_analysis` 时，项目部分优先。

### 配置示例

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

### 命名 assignment

`provider.assignments` 用于定义通过项目目录、`--runtime-assignment <name>` 或默认设置选择的命名 provider 配置集合。每个 entry 必须至少包含
`defaults` 或 `targets`，不能使用空 assignment。assignment 内的 `defaults` 必须
在 `profile` 和 `ladder` 中选择一个，不能引用另一个 assignment。`targets` 与顶层 `provider.targets` 形状相同：`personas`、`tags`、
`steps` 可以使用 `profile`、`pool` 或 `ladder`，`internal_agents` 只能使用 `profile` 或 `ladder`，
而 `companions` 只能使用固定的 `profile`。

通过 `provider.defaults: { assignment: project-sol }` 可以选择默认 assignment。
顶层 `defaults` 必须在 `profile`、`ladder` 和 `assignment` 中选择一个。
选择优先级依次为 CLI、任务中保存的 `runtime_assignment`（执行任务时）、匹配的目录、默认 assignment。project 的 `defaults` 会整体替换 global 的值。
未知的 assignment 或 profile、空的 defaults，以及同时指定多个选项的 defaults，都会在 agent 启动前报错。
如果顶层 defaults 指定 assignment，而选中的 assignment 没有具体的 defaults，也会报错。
如果顶层 defaults 指定 profile 或 ladder，assignment 可以省略 defaults 并继承该值。

`provider.directories` 将目录路径映射到 assignment 名称。匹配对象是启动时的 project 目录。路径键会先展开
`~`、转换为绝对路径，并对存在的路径进行 realpath 等价的规范化，然后进行完全匹配；不支持前缀匹配和 glob。
如果目录值引用了未定义的 assignment，加载时会快速失败。目录匹配成功后使用 assignment 的 `defaults`；如果
省略，则使用顶层的 profile 或 ladder。如果 assignment 提供了 `targets`，它会整体替换顶层
`provider.targets`，不会按 `personas` 等子 map 合并。省略 `targets` 的 assignment 会继续使用顶层
`provider.targets`。`profiles` 和 `auto_routing` 继续共享。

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

global 与 project 层之间，`assignments` 遵循与 profile 相同的规则：同名 entry 由 project 整体替换，不同名称
的 entry 共存。`directories` 在规范化后的键相同时由 project 优先，不同路径则共存。上述合并发生在目录
assignment 选择之前。assignment 内的 profile、pool、ladder 引用与其他 runtime provider 引用一样会被校验，
并在 agent 运行前快速失败。

#### 启动时选择预设

`--runtime-assignment <name>` 从 global 和 project runtime.yaml 合并后的 `provider.assignments`
中选择名称，优先于匹配的 `provider.directories`。assignment 只应用一次，以合并后的顶层配置为基准：
省略 `defaults` 时继承顶层的 profile 或 ladder，省略 `targets` 时继承顶层的 targets；提供 `targets` 时整体替换 map。
`profiles`、`auto_routing`、`mcp`、`companion` 和 `loop_analysis` 保持共享。
现有 `--provider`、`--model` 和 `--auto-strategy` override 仍优先于选择后的配置。

在共享的项目 `.takt/runtime.yaml` 中定义 profile 和成本优先、质量优先的预设：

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

此例中，`cost` 默认使用 low 推理设置，reviewer 使用 medium；`quality` 默认使用 high，
并继承顶层 reviewer target。

此选项适用于交互式启动、直接执行、pipeline、`run`、`watch` 和其他子命令。
同一次 `run` 的所有任务、同一 `watch` 启动后新增的任务、内部 agent 和 loop-analysis 使用相同选择。
`--runtime-assignment` 的选择不会改写配置文件，也不会保存到任务记录。manager 通过 `takt_enqueue_goal_task` 创建新任务，或通过 `takt_retry_goal_task`、`takt_requeue_goal_task` 将任务恢复为 `pending` 时，传入的 `runtimeAssignment` 名称会以 `runtime_assignment` 保存到任务中。
启动时指定 `--runtime-assignment`，该值优先于任务保存的 `runtime_assignment`。
正常任务执行仍会更新任务状态。未指定 `--runtime-assignment` 时，如果任务保存了 `runtime_assignment`，就使用该值；也没有保存值时，沿用原有的目录匹配和顶层配置解析。

名称未定义、assignments 不存在或没有有效 runtime provider section 时，在任何 agent 启动前停止。
错误包含指定名称和可用 assignment 名称列表，或说明没有定义；不会回退到目录或 legacy 配置。

成员可在个人 `~/.takt/runtime.yaml` 中添加不同名称的 assignment，与项目预设一起选择：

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

两层中不同名称的 profile 和 assignment 在合并后保留；同名 entry 由 project 整体替换。

`provider.profiles` 保存命名的 provider/model/options 定义。每个有效 provider section 都必须指定 `provider.defaults`，并在固定的 `profile`、有序的 `ladder` 和命名的 `assignment` 中选择一个；不能指定 `pool`。`provider.targets.personas`、`provider.targets.tags` 和 `provider.targets.steps` 可以选择固定 profile、有序 ladder 或显式 auto-routing pool；`internal_agents` 只能使用固定 profile 或 ladder；`companions` 必须使用固定 profile。

继承解析后仍必须提供 `provider`。codex、claude、claude-sdk、claude-headless、claude-terminal、copilot、cursor、kiro、pi、deepseek-harness 和 mock 可以省略 `model`。子 profile 通过 `extends` 继承父 profile 的 model；继承后仍没有 model 时，TAKT 使用 provider 自身的默认模型，不从未选中的 defaults 或其他低优先级 profile 补全 model。显式 CLI `--model` 或环境变量 `TAKT_MODEL` 优先。opencode 是例外，必须提供 `provider/model` 格式的 `model`。

```yaml
provider:
  profiles:
    provider-default: { provider: codex }
  defaults: { profile: provider-default }
```

provider target 的覆盖优先级为：

```text
defaults
  < personas
  < tags
  < steps
```

同一优先级的两个目标如果指定了不同 provider，会快速失败而不是静默选择其一。显式 CLI `--provider` / `--model` 是 runtime override，在两种模式下都可用。`provider.auto_routing` 只对显式选择 `pool` 的 target 生效，不存在隐式 default pool。

### 解析优先级

workflow agent 的 provider 覆盖顺序为：

```text
defaults
  < personas
  < tags
  < steps
```

内部 `selector`、`assistant`、`loop-judge` 和 `review-completion-judge` 使用单独的解析顺序。`selector` 选择动态工作，`assistant` 支持交互会话，`loop-judge` 判断 loop monitor，`review-completion-judge` 判断已启用的 reviewer 是否需要再次审查。各 agent 的配置都可省略，未指定时使用普通默认解析。已废弃的 `manager-permission-judge` 会被忽略。

```text
defaults
  < internal_agents.<agent>
```

`provider.auto_routing` 的 candidate 引用 `provider.profiles`，不重复 provider/model/options。只对显式配置 `pool` 的 workflow target 自动路由；没有显式 pool 的 target、workflow 外操作和辅助处理使用 `provider.defaults`。

### 从旧版 `config.yaml` 迁移

runtime 与旧版 provider 设置不能混用：

| 旧版设置 | Runtime 目标 |
|----------|--------------|
| `provider` / `model` | `provider.profiles` 中的 profile，并由 `provider.defaults` 引用 |
| `provider_options` | `provider.profiles.*.options` |
| `provider_routing.personas` | `provider.targets.personas` |
| `provider_routing.tags` | `provider.targets.tags` |
| `provider_routing.steps` | `provider.targets.steps` |
| `persona_providers` | `provider.targets.personas` |
| `takt_providers.selector` / `takt_providers.assistant` | `provider.targets.internal_agents` |
| `auto_routing` | `provider.auto_routing` |
| workflow 级 provider 设置 | `provider.targets.steps` |

### 混合配置错误

如果启用的 `runtime.yaml` provider section 与任意旧版 provider 设置共存，TAKT 会在 agent 运行前停止，并报告每个位置及对应迁移目标：

```text
检测到混合 provider 配置：启用的 runtime.yaml provider section 不能与旧版 provider 设置共存。
请移除 runtime.yaml provider section，或迁移以下旧版设置：
  - config.yaml:provider（global）→ provider.defaults + provider.profiles
  - config.yaml:provider_routing → provider.targets
```

### 首次生成

首次启动时，TAKT 会原子写入 `~/.takt/runtime.yaml`，不会覆盖已有文件，也不会自动生成项目 `.takt/runtime.yaml`。新环境会把选定的 provider/model 写入 `provider.profiles.default`，并设置 `provider.defaults.profile: default`。已有旧版 provider 设置的环境只会收到一个 inactive 的 `version: 1` 文件，因此迁移前行为不会改变。

## `runtime.yaml` 中的 Runtime MCP 配置

在 `runtime.yaml` 的认证字段中保留 `Bearer ${MCP_TOKEN}` 等引用。将值存放在环境变量 `MCP_TOKEN` 或凭据文件的 `mcp.servers.<server>.MCP_TOKEN` 中。`<server>` 对应 `runtime.yaml` 中的服务器名。

OpenCode 的远程 MCP 服务器只要有一个认证请求头从 `credentials.yaml` 解析出值，该服务器的所有请求头都会经过中继。例如，若 `Authorization` 来自认证文件，而 `X-Provider-Key` 来自环境变量，两个请求头都会经过中继。TAKT 保留文件中的值，并通过回环中继将获准的 MCP 请求发送至配置的目标。回环目标也可以使用 HTTP，其他目标必须使用 HTTPS。OpenCode 的启动插件只接收中继所需的授权信息。文件中的值不会进入 OpenCode 的启动配置或工具的 Shell 环境。仅允许 Shell 的调用不会分配中继。中继支持 Streamable HTTP 的 SSE 响应，并禁用重定向和自动 OAuth。

调用至少授权一个中继目标时，才会应用受保护启动的限制。仅通过环境变量进行认证的服务器可以直接连接，即使同一分配中包含未获授权且使用文件凭据的服务器。

此中继支持 OpenCode 2.0.18、2.2.5 和 2.7.0。TAKT 检查 `OPENCODE_CONFIG_DIR` 中的 `opencode.json` 和 `opencode.jsonc` 后，将设置交给 OpenCode。提供商设置和已有的 MCP 定义仍然可用。目录的相对路径以启动 OpenCode 时的工作目录为基准，配置中的相对文件引用以原来的配置目录为基准。`model` 可以是 `provider/model` 格式的字符串，也可以是包含 `providerID` 和 `model` 的对象。TAKT 中显式指定的模型优先。`runtime.yaml` 和配置目录中定义的本地 MCP 服务器接收的 OpenCode 服务器密码和中继启动标记均为空值。

如果配置目录中的 MCP 与已获授权的中继目标同名，则优先使用 `runtime.yaml` 中的定义。中继仅向 `runtime.yaml` 中配置的 HTTP(S) 目标发送来自凭据文件的认证请求头。

如果配置目录中配置了在 OpenCode 进程内运行的插件、工具扩展或外部提供商软件包，TAKT 会拒绝启动。受保护启动时，OpenCode 会跳过项目配置。TAKT 也会在启动中继前拒绝 `OPENCODE_CONFIG`、`OPENCODE_CLI_CONFIG_CONTENT`、OpenCode 全局配置或扩展以及已保存的外部集成。无法检查保存的数据或确认旧版认证迁移完成时，TAKT 也会拒绝启动。中继拒绝显式的 `type: sse`、含用户信息或片段的 URL、无效或重复的请求头，以及 `Content-Length` 和 `Accept` 等保留请求头。

`runtime.yaml` 的顶层 `mcp` 部分定义 MCP server，并将其分配给 agent。它与 `provider` 并列，也可以在没有 `provider` 部分时单独启用。此时 provider/model 仍通过旧版 `config.yaml` 解析，同时向 agent 提供 MCP server。

### 配置示例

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

### 配置结构

普通 assistant 和 grill-me 对话均使用 `mcp.targets.personas.assistant`。provider 支持 MCP 时，assistant 还会获得内置的只读 `takt` server。用户以 `takt` 为名定义的 server 不会传给 assistant；TAKT 会使用内置 server，且不显示提示。provider 不支持 MCP 时，对话继续，但不使用 MCP，并显示提示。

例如，可按以下方式分配 Backlog MCP server：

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

| 字段 | 类型 | 说明 |
|------|------|------|
| `mcp.servers` | `{ <name>: ServerEntry }` | 命名的 MCP server 定义（`stdio` / `sse` / `http`）。仅定义不会启用，必须通过 `defaults` 或 `targets` 分配。 |
| `mcp.defaults.servers` | `string[]` | 应用于每次 agent 执行，包括普通 step、并行 agent、fan-in、内部 agent 和子 workflow 的叶子 step。 |
| `mcp.targets.personas` | `{ <persona>: { servers?, exclude? } }` | 按 persona 添加或排除。 |
| `mcp.targets.tags` | `{ <tag>: { servers?, exclude? } }` | 按 tag 添加或排除。 |
| `mcp.targets.steps` | `{ <leaf-workflow>/<step>: { servers?, exclude? } }` | 按 step 添加或排除。`workflow_call` 等控制节点不参与解析。 |
| `mcp.targets.internal_agents` | `{ selector: { exclude? } }` | 对内部 agent（`selector`、`assistant`、`manager`）应用排除设置。只接受 `selector.exclude`。manager 还匹配 `mcp.targets.personas.manager`，并始终添加自身的 TAKT MCP server。 |

Server 定义：

| Transport | 必需字段 | 可选字段 |
|-----------|----------|----------|
| `stdio` | `command` | `args`、`env` |
| `sse` | `url` | `headers` |
| `http` | `url` | `headers` |

### 实际使用的 server

```text
effective servers
  = defaults.servers
  + matched targets.servers
  - matched targets.exclude
```

- Server 名称会去重。
- `exclude` 优先于添加设置。
- `targets` 引用未知 server 名称时，会在任何 agent 执行前报错。
- `mcp.servers` 中的定义必须通过 `defaults` 或 `targets` 分配才会启用。

### 合并全局与项目配置

全局和项目的 `runtime.yaml` 都包含 `mcp` 时，项目部分会整体替换全局部分。同名 server 不逐字段合并；`defaults`、`targets` 存在时采用项目值。这与 `provider` 部分的合并规则一致。

### 环境变量插值

`command`、`args`、`env`、`url` 和 `headers` 中的 `${NAME}` 在 agent 启动前从 `process.env` 解析。必需的环境变量未定义时会报错，不会静默替换为空字符串。解析后的秘密值（env、headers）不会写入日志或错误消息。

仅在 runtime HTTP/SSE 的 **headers** 中，可以使用 `${env:NAME}` 让 provider 从自身环境读取值。TAKT 检查变量是否已定义，只传递变量名，不将值复制到参数、临时文件、环境变量中的配置 JSON 或日志。变量仍保留在 provider 进程环境中。`${NAME}` 仍立即插值，可能在这些启动材料中暴露值；固定 header 不变。不需要增加配置键或 `provider_options` 设置。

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

| Provider / 执行方式 | Runtime header 变量引用 |
|---------------------|-------------------------|
| Codex，包括仅使用 MCP 的执行（已验证 CLI 0.162.1） | 支持：`Authorization: "Bearer ${env:X}"` 使用 `bearer_token_env_var`；整个 header 值为 `${env:X}` 时使用 `env_http_headers`。 |
| OpenCode v2 | 认证请求头仅来自环境变量的服务器在 `OPENCODE_CONFIG_CONTENT` 中使用 `{env:X}` 并直接连接。若已授权的服务器至少有一个认证请求头来自文件，该服务器的所有请求头都经过中继，并应用受保护启动的限制。 |
| Claude SDK / Headless / Terminal | TAKT 的 inline/file/terminal 执行方式尚未验证，受影响的 server 会被排除。 |
| Cursor / Copilot / 其他 provider | 尚未验证，受影响的 server 会被排除。 |

Codex 无法表达 `Token ${env:X}` 等其他周围文本，也无法在一个 header 中使用多个引用。TAKT 会显示包含 provider、server 和原因的警告，并在本次执行中排除整个 server。未验证的 provider 也遵循此规则。其他 server 和后续 workflow step 继续执行。TAKT 不会回退到明文；需要立即插值时请显式使用 `${NAME}`。变量未定义时，会在排除警告或 provider 启动前失败，不支持该引用的 provider 也一样。已定义但为空的变量可以使用。`${env:NAME}` 在 URL 或 stdio 字段中没有新增含义；`${NAME}` 插值生成的文本也不会被再次解释为 provider 变量引用。

Codex 通过 `shell_environment_policy.filters` 自动从 AI 工具的 shell 中排除被引用的变量，同时保留通常的 PATH 设置。若引用的是 PATH，不会将其重新复制到 shell 配置中。普通执行和仅使用 MCP 的执行都适用。TAKT 不会为其他 provider 提供相同的 shell 排除控制；OpenCode 的 Shell 工具仍可能继承仅使用环境变量直接连接时引用的变量。

使用 `${NAME}` 时，当前会复制到的启动材料包括：Codex 和 Claude SDK 的 argv，Claude Headless/Terminal、Cursor、Copilot 的临时文件，以及 OpenCode 仅使用环境变量直接连接时的 `OPENCODE_CONFIG_CONTENT` JSON。`${env:NAME}` 在上述受支持方式中可避免这些复制，但不会从 provider 自身进程环境中移除值。

### Provider 支持的 transport

每个 provider 都声明其支持的 transport。解析后的 server 使用不支持的 transport 时，TAKT 会在 agent 启动前报错，并显示 provider、server、transport、支持列表和 runtime.yaml 的来源路径。

| Provider | 支持的 transport |
|----------|------------------|
| `claude-sdk` / `claude` / `claude-headless` / `claude-terminal` | `stdio`、`sse`、`http` |
| `codex` | `stdio`、`http` |
| `opencode` | `stdio`、`http` |
| `cursor` | `stdio`、`http` |
| `copilot` | `stdio`、`http` |
| `kiro` | `stdio`、`http` |
| `mock` | `stdio` |

不兼容的 transport 不会被静默转换，server 也不会被静默丢弃。

### 旧版 workflow MCP 模式与迁移

旧版和 runtime MCP 配置不能混用。

- `runtime.yaml` 中没有启用的 `mcp` 部分时，使用 workflow 的 `mcp_servers` 和 `workflow_mcp_servers` 策略。
- 启用了 `mcp` 部分时，只使用 runtime MCP 分配。
- Runtime MCP 与 workflow 的 `mcp_servers` 同时存在时，TAKT 会立即报错，并显示 workflow/step 和迁移目标。

在 runtime MCP 模式下，workflow 不能指定 MCP server 的 command、URL、header 或 env。这些值应定义在 `runtime.yaml` 的 `mcp` 部分。

| 旧版设置 | Runtime 迁移目标 |
|----------|------------------|
| Config 的 `workflow_mcp_servers` 策略 | 这是 transport 许可策略，不能直接复制到 runtime 分配。迁移时移除旧策略。 |
| Step 的 `mcp_servers` map | 将 server 定义移到 `mcp.servers`，再通过 `mcp.targets.steps` 手动分配名称。 |

## Provider Profile

Provider profile 可以为不同 provider 设置默认权限模式和按 step 的权限覆盖。

### 权限模式

| 模式 | 说明 | Claude | Codex | OpenCode | Pi | DeepSeek Harness | Cursor Agent | Copilot | Kiro CLI | Devin CLI |
|------|------|--------|-------|----------|----|------------------|--------------|---------|----------|-----------|
| `readonly` | 工具（包括 shell）的可用性以及对 shell 写入的防护因 provider 而异，请参阅各 provider 列 | `default` | `read-only` | `read-only` | `read`、`grep`、`find`、`ls`、`bash`、`codemode` | 此 SDK 不提供 | 默认 flags（无 `--force`） | 无权限 flags | `--trust-tools=read,grep` | `ask` ACP session mode + 生成的 `--config` deny 规则（`exec`、`edit`、`Write(**)`、`mcp__*`） |
| `edit` | 允许带确认的文件编辑 | `acceptEdits` | `workspace-write` | `workspace-write` | `read`、`grep`、`find`、`ls`、`edit`、`write`、`bash`、`codemode` | 此 SDK 不提供 | 默认 flags（无 `--force`） | `--allow-all-tools --no-ask-user` | `--trust-tools=read,grep,write,shell` | `accept-edits` ACP session mode + 生成的 `--config` allow 规则（`exec`、`edit`、`Write(**)`） |
| `full` | 绕过所有权限检查 | `bypassPermissions` | `danger-full-access` | `danger-full-access` | 所有注册 Pi 工具 | 此 SDK 不提供 | `--force` | `--yolo` | `--trust-all-tools` | `bypass` ACP session mode；permission 请求以 `allow_once` 应答 |

Devin 通过 `devin acp`（基于 stdio 的 Agent Client Protocol）而不是 print 模式运行，因此权限模式分三层实施：用 `session/set_mode` 设置的 ACP session mode（`readonly` 对应 `ask`，`edit` 和未设置对应 `accept-edits`，`full` 对应 `bypass`）、追加到以用户 Devin 配置（`$XDG_CONFIG_HOME/devin/config.json`，默认 `~/.config/devin/config.json`；Windows 为 `%APPDATA%\devin\config.json`）为基础生成的 `--config` 中的 permission 规则，以及对 `session/request_permission` 的应答——对送达 TAKT 的请求，只有 `full` 模式选择 `allow_once`，`allow_always` 因会把决定持久化到 Devin config 而从不被选择。`strict-readonly` 内部 agent 隔离还会额外 deny `Fetch(**)`。

生成的 `--config` 只替换 Devin 的用户级配置。仓库内项目级 `.devin/config.json`（以及 `.devin/config.local.json`）在 Devin 中优先级更高，其 `permissions.allow` 规则会在 Devin 向 TAKT 发起权限请求之前预先批准 tool 调用。实测：在 `edit` 模式或未设置权限模式时，仓库 `.devin/config.json` 中的 `allow: ["exec", ...]` 让一条本应被 TAKT 拒绝的 shell 命令得以执行。`readonly` 和 `strict-readonly` 不受影响（ACP `ask` 模式不暴露 write/exec 工具），且对于 TAKT 发出的规则，TAKT 的 `deny` 规则仍优先于项目的 `allow` 规则。在不受信任的仓库上运行 `edit` 模式的 Devin step 之前，请先检查该仓库的 `.devin/config.json`。

Pi 的权限模式是 SDK active-tool allowlist，而不是操作系统 sandbox；TAKT 不为 Pi 增加逐工具确认。使用 Pi 时请确保 workflow 输入和 extension 可信。

### 配置

```yaml
# ~/.takt/config.yaml（全局）或 .takt/config.yaml（项目）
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

### 权限解析优先级

先按以下顺序从 provider profile 中选择模式，使用首个匹配的设置：

1. 项目 `provider_profiles.<provider>.step_permission_overrides.<step>`
2. 全局 `provider_profiles.<provider>.step_permission_overrides.<step>`
3. 项目 `provider_profiles.<provider>.default_permission_mode`
4. 全局 `provider_profiles.<provider>.default_permission_mode`

然后始终将 step 的 `required_permission_mode` 作为下限。如果选中的 profile 模式低于所需模式，就提高到所需模式。例如，step 要求 `edit` 而 profile 解析为 `readonly` 时，实际使用 `edit`。

如果无法从 profile 中选出模式，就使用 step 的 `required_permission_mode`；如果也未指定该值，则使用 `readonly`。

每个 provider 都有 builtin `default_permission_mode: edit`；如果项目和全局 profile 都没有设置，最终模式就是 `edit`，再根据 step 的 `required_permission_mode` 提高。

权限 profile 键必须与所选 provider 名称一致，键本身不作为别名处理。使用新的 `claude-sdk` 默认值或显式指定 `claude-sdk` 时，请将旧的 `provider_profiles.claude` 设置移到 `provider_profiles.claude-sdk`。显式指定 `claude` 仍使用 `claude` 键，`claude-headless` 使用 `claude-headless` 键。如果未指定 provider，旧 `claude` profile 中的 `readonly` 设置将不再生效，不迁移该 profile 可能导致 SDK 回退到 builtin `edit`。

## 旧版 `config.yaml` Provider Routing

runtime 模式未启用时，可以通过 `provider_routing` 将 workflow step 路由到不同 provider、model 和 provider options，而不复制 workflow。runtime 模式应使用 `provider.targets`。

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

`provider_routing.personas` 使用 step 的原始 `persona` key；`persona_name` 只用于显示。`provider_routing.tags` 按 step 的 `tags` 匹配，多个 tag 按 step 中的书写顺序应用，后者覆盖相同 leaf。`provider_routing.steps` 使用 workflow step 的 `name`。每条 routing entry 至少包含 `provider`、`model` 或 `provider_options` 之一，空 `provider_options` 会被拒绝。

旧版 step 解析优先级：

```text
显式 CLI / 环境变量覆盖
> provider_routing.steps.<step.name>
> provider_routing.tags.<tag>
> provider_routing.personas.<raw persona key>
> persona_providers.<persona display name>  # 已弃用
> effective auto_routing
> project .takt/config.yaml
> global ~/.takt/config.yaml
> provider default
```

provider 按上述优先级选择。model 使用第一个指定了 model 的层。如果同一条配置也指定了 provider，只有该 provider 与最终选中的 provider 一致时才使用这个 model。不一致时，TAKT 不设置 model，也不会继续查找优先级更低的 model。没有指定 provider 的 model 会原样传递。workflow YAML 没有 provider/model 层；workflow promotion 只推进 runtime target ladder。

`persona_providers` 仍支持既有配置，但已弃用；它按 step 的 persona 显示名称匹配，该名称可能来自 `persona_name`，不一定是原始 `persona` key：

```yaml
persona_providers:
  implementation-coder:
    provider: codex
    model: gpt-5
    provider_options:
      codex:
        reasoning_effort: high
```

<a id="auto-routing"></a>

## 自动路由

旧版模式可以在项目或全局 `config.yaml` 中配置 `auto_routing`；runtime 模式使用 `runtime.yaml` 中的 `provider.auto_routing` 和 target profile。workflow YAML 不能启用或覆盖自动路由。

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

旧版模式中，顶层 `provider` 和 `model` 是默认值；candidate 只用于 workflow step 执行。没有 workflow-step 上下文的内部操作使用顶层默认值。Assistant 对话不走 auto routing，而解析 `takt_providers.assistant`，必要时回退到顶层 provider/model。runtime 模式下，只有显式选择 pool 的 persona、tag 或 step target 才自动路由。

在 runtime 模式下，`provider.defaults` 指定 profile、ladder 或默认的命名 assignment。指定 assignment 时，使用所选 assignment 的 `defaults` 中的 profile 或 ladder。

candidate 的 `routing_tier` 只能是 `high`、`medium` 或 `low`。CLI 可以用 `--auto-strategy cost|balanced|performance` 覆盖策略。路由决策默认不记录；启用 `telemetry.routing_decisions`（`takt telemetry enable` 或 `routing_decisions: true`）后，以 NDJSON 写入项目 `.takt/events/`，不会上传。

provider option 也可以通过环境变量覆盖。例如 OpenCode model variant 使用 `TAKT_PROVIDER_OPTIONS_OPENCODE_VARIANT=high`；provider base URL 可使用 `TAKT_PROVIDER_OPTIONS_CODEX_BASE_URL=http://127.0.0.1:8787/v1` 或 `TAKT_PROVIDER_OPTIONS_CLAUDE_BASE_URL=http://127.0.0.1:8787`。Pi thinking level 使用 `TAKT_PROVIDER_OPTIONS_PI_THINKING_LEVEL=high` 设置 `provider_options.pi.thinking_level`。DeepSeek Harness 可使用 `TAKT_PROVIDER_OPTIONS_DEEPSEEK_HARNESS_BASE_URL=http://127.0.0.1:8787/v1`；官方 SDK 读取 `DEEPSEEK_API_KEY` 和可选的 `DEEPSEEK_BASE_URL`，TAKT 将其传给官方 TypeScript SDK/runtime。其余 provider option 环境变量按同样的 key 路径规则解析。

### Provider 专属选项

runtime 模式中，执行选项放在 `provider.profiles.<name>.options`；workflow 中只使用 capability。旧版配置仍支持以下 provider-specific option。

#### Provider Base URL（`base_url`）

```yaml
provider_options:
  claude:
    base_url: http://127.0.0.1:8787
  codex:
    base_url: http://127.0.0.1:8787/v1
```

`provider_options.claude.base_url` 会作为 `ANTHROPIC_BASE_URL` 传给 `claude-sdk`、`claude` 和 `claude-headless`；`provider_options.codex.base_url` 作为 `baseUrl` 传给 Codex SDK；`provider_options.deepseek_harness.base_url` 通过 `DEEPSEEK_BASE_URL` 传给官方 TypeScript SDK。项目配置只允许 loopback URL；workflow YAML 不接受 `provider_options`；非 loopback endpoint 必须放在全局配置或 `TAKT_PROVIDER_OPTIONS_*_BASE_URL` 环境变量中。

#### DeepSeek Harness (`deepseek-harness`)

TAKT 使用官方 TypeScript SDK（`@deepseek-ai/dsh-sdk-client`）及对应 runtime（`@deepseek-ai/dsh`）。使用此 provider 前请运行 `takt install deepseek-harness`。安装需要连接 npm 注册表，并沿用现有的 npm 注册表和代理设置。优先使用运行 TAKT 的 Node 随附的 npm；如果没有，则使用 `PATH` 中的 npm。SDK 和 runtime 安装在 TAKT 配置目录中（默认 `~/.takt/deepseek-harness/sdk`，可通过 `TAKT_CONFIG_DIR` 更改），不属于 TAKT 本体的 npm 依赖。ready 检查覆盖主要入口、native 文件及必要的包条件，不检查管理目录中的每个文件。未安装或检测到损坏时，交互入口在执行前确认安装，无交互终端则提示安装命令。完整的旧版本在执行前确认更新；不更新时也可在警告后使用。执行过程中不会自动安装。如果检查通过但 provider 仍运行异常，请运行 `takt install deepseek-harness --force` 重新安装。无需 Python 或 uv。支持 glibc `>= 2.28` 的 Linux x64/arm64、macOS arm64 `>= 14.0` 和 Windows x64。

TAKT 随包提供独立的 DeepSeek `package.json` 和 `package-lock.json`。安装命令在临时目录运行 `npm ci --ignore-scripts`，验证 SDK、runtime、`fflate@0.8.3` 和所需 native module 后切换当前安装。支持的平台必须有预构建 native binary。重复运行时，正常安装保持不变。管理侧 manifest 的 `overrides` 将 `fflate` 固定为 `0.8.3`，用于处理 [GHSA-px8p-9vwx-vf98](https://github.com/advisories/GHSA-px8p-9vwx-vf98)，即使上游 `@deepseek-ai/libreoffice-kit@0.1.5` 声明的是 `0.8.2`。这不代表所有依赖 advisory 都已解决。

配置示例：

```yaml
provider: deepseek-harness
model: deepseek-v4-flash
provider_options:
  deepseek_harness:
    base_url: http://127.0.0.1:8787/v1  # 可选；project 配置只允许 loopback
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

请在 global config（`~/.takt/config.yaml`）或可信的 global runtime profile 中配置 `plugins`，不要在 project/workflow config 中指定。也可以通过用户管理的 `TAKT_PROVIDER_OPTIONS_DEEPSEEK_HARNESS_PLUGINS` JSON 数组配置。project 定义的 plugin 会被拒绝，但允许使用空数组禁用 plugin。plugin 以 runtime 的权限执行，可能访问认证信息，因此只应加载可信代码。plugin 的 `config` 值在 preview、session log 和 telemetry 中会被隐藏，传给 runtime 的值保持不变。

DeepSeek Harness plugin 可以从 npm package 或 Git HTTPS/SSH 仓库加载。npm plugin 可以使用字符串 `npm:<package-spec>`，也可以使用包含 `source` 的对象；对象中的 `id` 和 `config` 均可省略。TAKT 将 npm package 安装到临时目录，不执行 lifecycle script，通过 package 的 `exports` 或 `main` 解析入口，并在 runtime 结束时删除临时文件。npm plugin 以 runtime 的权限执行，可能访问认证信息，因此只应使用代码可信的 package。固定 package 版本可以固定顶层 package tarball，但仅凭这一点并不能保证依赖解析的可复现性。TAKT 使用 `--package-lock=false` 安装依赖，因此除非发布的 package 包含适当的 `npm-shrinkwrap.json`，否则范围指定的间接依赖版本仍可能在不同运行之间变化。包含认证信息或敏感 query parameter 的 URL 会在 npm 启动前被拒绝；请通过受保护的 npm 配置进行认证。

如果官方 runtime 报告配置的 npm plugin 未激活，TAKT 会停止该次 provider 调用，提示检查入口和配置，不会转发 plugin 的原始诊断信息。

Git source 的既有行为保持不变：明文 `http://` 和 `git://` source 会被拒绝。可按需在 Git URL 前添加 `git:`，并通过 `ref` 指定 tag、branch 或 commit。建议固定 tag 或 commit 来选择 Git source revision，但仅固定 ref 并不能保证依赖解析的可复现性：仓库包含 `package.json` 时，TAKT 使用 `npm install --package-lock=false` 安装依赖，因此每次运行解析出的依赖版本可能不同。省略 `ref` 时会使用仓库的默认 revision 并显示警告。不会执行 lifecycle script。私有仓库使用现有 SSH 密钥或 Git credential helper 认证；SSH source 可以使用惯例中的 `git` 用户名，但不得嵌入 password、token 或 secret。其他包含 credential 的 URL 会在运行 Git 前被拒绝。Git 和 askpass prompt 被禁用，默认 SSH 使用 batch mode。运行 TAKT 前请配置有效认证信息和可信 host key。已有的自定义 SSH command/executable 会保留。

`runtime_mode` 和 Python/uv 专用选项已删除，作为未知配置拒绝。`base_url` 的环境变量覆盖项是 `TAKT_PROVIDER_OPTIONS_DEEPSEEK_HARNESS_BASE_URL`；provider 原生 endpoint 设置为 `DEEPSEEK_BASE_URL`。非 loopback endpoint 只能在 global config 或用户管理的 TAKT 环境变量中设置，project 配置仅允许 loopback；workflow YAML 不接受 `provider_options`。

请取消设置 `TAKT_PROVIDER_OPTIONS_DEEPSEEK_HARNESS_RUNTIME_MODE` 和 `TAKT_PROVIDER_OPTIONS_DEEPSEEK_HARNESS_PYTHON_PATH`。即使值为空，只要存在就会导致 project/global config 验证失败；错误消息不会回显这些值。

认证从官方 store `$DSH_HOME/.credentials.yaml`（默认 `~/.dsh/.credentials.yaml`）或选定的环境变量（例如 `DEEPSEEK_API_KEY`）解析。参照名来自 `$DSH_HOME/settings.yaml` 中的 `llm-deepseek.apiKeyEnv`，未设置时使用 `DEEPSEEK_API_KEY`。若保存了 `llm-deepseek.baseURL`，它必须与有效 endpoint 一致。选定的环境变量优先于已保存的 credential。TAKT 将 store path 和参照名传给 runtime，不读取、复制或改写 secret 值。credential source home 与 TAKT 管理的 runtime home 分开。已有 session 中改变 credential binding 会被拒绝。

runtime 在运行且支持的配置未改变时，可在同一 session 中执行多个 turn，并按 FIFO 顺序串行处理。SDK 无法在 runtime 终止/重启后恢复已保存历史，也无法在配置变化要求替换 runtime 时保留历史。此类继续请求会收到固定诊断。要更改 reasoning effort、model、credential 或 runtime 设置，请使用新的 session identity。TAKT 不重放旧历史，也不通过更换 ID 重跑被拒绝的 turn。后续交互用户 turn 可按下述策略使用新 ID；workflow 仍需新的 TAKT session/run。这是有意的破坏性缩减；跨 runtime 的历史保留延期支持。

为避免 provider 错误正文回显 credential 后被保存或上传到 session 日志，TAKT 会禁用 runtime 的 JSONL session-persistence plugin 和 `dsh_session_log` API 上传。同一 runtime 内的 turn 仍保存在内存中并可继续执行。TAKT 不读取或删除已有的 DeepSeek session 文件。

官方 SDK 的文件操作、搜索、shell、subagent/fork 和 workflow 工具保持启用。与其他本地 coding provider 一样，只应在可信 workspace 中运行；这不保证模型工具无法读取 credential。SDK 的 workspace-write 边界控制写入，而不是 secret 文件读取隔离。认证配置仍只传递 store path/reference，并将 credential binding 与 runtime home 分开。TAKT 将 `readonly`/`edit`/`full` 权限模式（以及 `bypassPermissions`）按 step 映射到 SDK 的 permission preset `read-only`/`workspace-write`/`danger-full-access`，不同权限级别不会共享 process 或 session；只有显式指定 `full` 或 `bypassPermissions` 时才使用 `danger-full-access`。非交互运行不会等待 approval，sandbox 之外的操作会被拒绝。`allowedTools` 和只读文件引用因 SDK 无法强制执行而返回带解决方法的错误，`maxTurns` 因 SDK 没有 turn 上限而不会转发。与上一步 system prompt 不同的 step 会新建 session，不复用旧的 runtime。report phase 和 status phase 在只读的新 session 中运行：runtime 在创建 process 时安装 phase 的 prompt，因此不会复用 Phase 1 的 process。structured output 和 image attachment 仍不受支持。

初始化 timeout 固定为 30 秒，与 turn 的 `request_timeout_ms` 和 shutdown 的 `shutdown_timeout_ms` 相互独立。SDK runtime 在 supervisor 下启动，该 supervisor 丢弃 stderr 并跟踪 process group。若无法确认 cleanup，所有后续 runtime 启动（包括新 session）都会被阻止，直到旧 process group 确认退出。SDK error 转换为固定诊断；不显示或分类 raw exception message、cause、data 或 stderr。

持有者进程已退出的 `.runtime-state-lock` 会自动回收。cleanup barrier 在其记录的所有 runtime 都确认退出后会自动清除；只要记录的 runtime 可能仍存活或状态无法判定，就会保持 fail-closed。retained lock、旧格式的单行 lock 和回收用 claim 仍保持 fail-closed。手动清理 TAKT config directory 中 `deepseek-harness/state/` 下的 `.runtime-state-lock`、`.runtime-state-lock.reclaim`（如存在）和 `cleanup-blocked` 前，必须先确认旧 runtime、supervisor、工具进程以及使用同一 state directory 的其他 TAKT 进程全部退出，并在手动清理完成前不要重启它们。不得仅为绕过 cleanup 失败而删除它们。

**旧环境的手动清理：** 先停止所有 TAKT/DeepSeek runtime、supervisor 和工具。检查 TAKT config directory（默认 `~/.takt`）中的 `deepseek-harness/venv/`、`deepseek-harness/pyproject.toml` 和 `deepseek-harness/uv.lock`，备份需要的旧数据后，仅删除确认为 Python 安装产物的文件。当前安装程序仍使用 `deepseek-harness/install.lock` 和 `sdk`，provider 也使用 `dsh-home/` 和 `state/`，不要删除整个 `deepseek-harness/`。旧 profile、plugin 和 session 历史不会导入；需要时请单独归档。若不打算更改认证，保留 `$DSH_HOME/.credentials.yaml` 和 `settings.yaml`，运行安装命令后再启动新的 TAKT session/run。

**runtime 所有权与缓存：** 其他 TAKT 进程的正常 runtime 独占共享 managed home。等待其关闭，或使用单独的 `TAKT_CONFIG_DIR`。这是 home 占用诊断，不是 cleanup 失败，不能通过删除 state 绕过。每个进程最多保留八个 idle runtime，按最近使用顺序淘汰；执行中及排队中的 turn 受保护，可暂时超过八个。被淘汰的 ID 无法恢复历史，继续请求会被明确拒绝；交互恢复先发出通知，下一个用户 turn 才启动新 session。本实例的 supervisor 确认 process group 退出并写入凭证后，SDK close 错误不会创建永久 barrier。owner 列表为空本身不是退出证明；没有确认凭证、owner 损坏或 runtime 未登记时，仍阻止启动。

source maintainer 可运行 `node scripts/verify-deepseek-sdk-lock.mjs --pack`，检查管理侧 lock 和 npm pack 中的 manifest 与 lock。

SDK 自身没有 permission mode/callback；TAKT 将 `readonly`/`edit`/`full` permission mode（以及 `bypassPermissions`）映射为 SDK permission preset `read-only`/`workspace-write`/`danger-full-access`，按 step 应用，不同权限级别不会共享 process/session。非交互运行不会等待 approval，sandbox 外的操作会被拒绝。`allowedTools` 和只读文件引用因 SDK 无法强制而返回错误，`maxTurns` 因 SDK 没有 turn 上限而不会转发。report phase 与 status phase 在只读的新 session 中执行：runtime 在创建 process 时安装 phase 的 prompt，因此不会复用 Phase 1 的 process。structured output 与 image attachment 仍不支持。provider setup 时提供的 agent-level `systemPrompt` 会通过 SDK plugin 应用到 runtime。需要未支持的控制功能时，请使用兼容的 provider。SDK notification/result 会转换为既有的 text、thinking、tool、completion 和 error event。

旧版 Python/uv 管理文件和 `takt deepseek-harness install` 不再使用。TAKT 不会迁移或删除用户文件。如需删除旧 managed environment，请先检查再手动处理；`~/.dsh` credential store 仍由用户管理。

report phase 与 status phase 以只读方式执行；`allowedTools` 和只读文件引用会被拒绝而非静默忽略，`maxTurns` 因 SDK 没有 turn 上限而不会转发。

persona 的 first-step 信息将未声明工具保留为 `undefined`，与显式 `[]` 区分；空和非空的显式列表都会传到 DeepSeek guard。DeepSeek 交互失败不使用通用 stale-session retry。拒绝限制时可保留仍运行的 session；遇到 `session_continuation_unsupported` 时则清除保存 ID，并说明下一个用户 turn 将创建没有旧历史的新 SDK session。历史恢复仍等待 SDK 支持，因此允许 ID 改变。不会静默重跑被拒绝的 turn，也不会放宽限制；workflow 继续执行仍需新的 TAKT session/run。

TeamLeader 的 `inspect_tools` 也遵循此区别：规范化保留显式空列表的来源信息，仅 DeepSeek 将其解析为空限制，其他 provider 的原有默认行为不变，初始 step 和显示用 preview 都保留未声明值，显示为 provider 默认值而非无工具。指定 SDK ID 始终是继续请求；没有匹配的 live binding 时，即使没有使用记录 marker，也在 SDK 启动前拒绝。只有通知后的新用户 turn 不带 ID 时，SDK 才生成新 ID。cleanup barrier 仍不能被新 ID 绕过。credential source、reference 或 endpoint 改变属于不可重试的 `credential_binding_changed`，保留原 ID；后续 turn 使用改变后的 binding 仍被拒绝，不进入 fresh-session 恢复。请启动新的 TAKT session/run 使用新 binding，或恢复原 binding 以继续其运行中的 runtime。

#### 网络访问（`network_access`）

provider sandbox 默认阻止 `npm install`、`pip install`、`gradle` 和 `mvn` 等网络命令。Codex：

```yaml
provider_options:
  codex:
    network_access: true
```

在 TAKT 管理权限的 Phase 1 中，可以保持文件只读并允许网络访问，适用于 `edit: false` 或解析为 `permission_mode: readonly` 的调用。使用 `permission_control: codex` 时，应在 Codex 中配置网络。Phase 2 和以 `strict-readonly` 运行的 TAKT 内部调用（例如隔离的结构化调用）即使设置 `network_access: true` 也会禁止写入和网络访问。使用 `permission_control: codex` 并设置 `readonly_permission_base` 时，TAKT 会使用继承该基础 profile 并设为只读、禁用网络的权限 profile，因此用户的 `deny` 规则也会生效。

OpenCode 通过 `webfetch` / `websearch` 工具权限实现同一抽象：

```yaml
provider_options:
  opencode:
    network_access: true
    allowed_tools: [read, glob, grep, bash, websearch, webfetch]
```

`network_access` 可以设置在 runtime profile 或 capability preset 中；旧版模式也可设置在 routing、项目或全局配置中。`TAKT_PROVIDER_OPTIONS_CODEX_NETWORK_ACCESS=true` 可作为覆盖。

#### Codex 上下文压缩后的恢复

Codex 接收一条固定的 developer 规则，优先遵循 TAKT 当前回合的指示。TAKT 通过 `taktCurrentInstructions` 传递当前任务分配、persona 和 phase，通过 `userInstruction` 传递任务输入。当前分配优先于早先的分配和进度记录。该规则覆盖用户已有的 `developer_instructions`，但不修改配置文件。规则引入前创建的 workflow 会话使用不同的 session key，因此会启动包含当前指示的新会话。报告阶段会在新请求中带入已保存的工作结果。

Codex 在 Phase 1 记录 `compacted` 事件后，如果同一会话返回已完成的 turn，TAKT 会检查该响应是否完成了分配的 step。检查使用独立的只读结构化 Codex 会话，不提供 MCP 工具。已完成的 review，包括指出具体问题的 REJECT 结果，会作为原始响应返回。如果 agent 丢失了任务分配，TAKT 会用原始 Phase 1 指示、当前分配和权限恢复工作线程。检查失败或结果无效时，provider 调用失败，不会接受待检查的响应。

连续3个恢复回合都未使用工具、再次发生压缩且仍需恢复时，调用失败。恢复回合使用工具会重置此计数，因此恢复回合的总次数没有上限。恢复后的 step 仍可使用进度记录，但记录是否可用不影响计数。TAKT 不会从 assistant 文本推断发生了压缩。没有相应事件或恢复能力的 provider 保持原有行为。此自动恢复与 workflow 层的 `session: compact` 独立。

#### Codex fast mode（`fast_mode`）

通过 `provider_options.codex.fast_mode` 显式设置可选的 Codex fast mode：

```yaml
provider_options:
  codex:
    fast_mode: true
```

`true` 和 `false` 都是显式值。省略时，TAKT 不向 Codex 发送 `features.fast_mode`，保留 Codex 自身的默认值。环境变量覆盖为 `TAKT_PROVIDER_OPTIONS_CODEX_FAST_MODE=true` 或 `TAKT_PROVIDER_OPTIONS_CODEX_FAST_MODE=false`。

可在 runtime profile、旧版 `provider_routing`、项目或全局的 `provider_options`、环境变量中设置。`takt exec` 使用选定的 runtime 默认值。

#### Codex 权限控制（`permission_control`）

Codex 默认由 TAKT 管理权限，相当于 `permission_control: takt`。写入权限与 `network_access` 分开解析。Phase 1 中，`edit: false` 或解析出的 `permission_mode: readonly` 会禁止写入；即使 `permission_mode: full`，`edit: false` 仍然优先。

| 写入权限 | `network_access` | 传给 Codex 的设置 |
|---|---|---|
| 允许 | `true` | `workspace-write` sandbox（`full` 使用 `danger-full-access`）及 `networkAccessEnabled: true` |
| 允许 | `false` / 未指定 | 保持原有 sandbox 映射；显式传递 `false`，省略时保留 Codex 默认值 |
| 禁止 | `true` | 不传 sandbox 标志；通过 `--config` 传递继承 `:read-only` 且设置 `network.enabled=true` 的 `takt-readonly-network` 权限 profile |
| 禁止 | `false` / 未指定 | `read-only` sandbox |

TAKT 管理权限时，会为所有 `codex exec` 添加 `--ignore-rules`，包括可写 step、新 session 和 `exec ... resume <id>`。因此 Codex 不会加载用户或项目的 execpolicy `.rules` 文件，避免 allow 规则让匹配的命令在 sandbox 外执行。使用 `permission_control: codex` 时，规则由用户配置决定，但 Phase 2 和以 `strict-readonly` 运行的 TAKT 内部调用（例如隔离的结构化调用）例外。Phase 2、这些内部调用和仅允许 MCP 副作用的模式始终添加 `--ignore-rules`，并禁止写入和网络访问。Phase 2 或这些内部调用指定 `config_profile` 时，同时传递 `--ignore-rules` 和 `--profile <name>`。`permission_control: codex` 同时指定 `readonly_permission_base` 时，Phase 2 和这些内部调用也会添加 `--ignore-rules`，且不传 `--sandbox`。辅助命令 `mcp list` / `mcp get` 不会收到 exec 专用标志。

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

Phase 1 使用 `permission_control: codex` 时，TAKT 从未使用 `strict-readonly` 的 Codex 调用中省略 `sandboxMode` 和 `networkAccessEnabled`，由 Codex 的 `config.toml`、`default_permissions` 和 permission profile 决定实际权限。无论 `network_access` 来自 capability、runtime profile、routing、项目或全局配置，还是环境变量覆盖，解析后的值都会被接受且不会产生警告，但不会用于这些 Codex 权限字段。非交互执行仍会设置 `approvalPolicy: never`，`reasoning_effort`、`fast_mode`、`skills` 等非权限控制选项也会继续生效。

Phase 1 使用 `permission_control: codex` 时，即使设置 `edit: false` 或 `permission_mode: readonly`，TAKT 也不传 sandbox 和网络覆盖，由 Codex 配置决定实际权限，未使用 `strict-readonly` 的结构化调用同样适用。Phase 2 和以 `strict-readonly` 运行的 TAKT 内部调用（例如隔离的结构化调用）是例外：即使委托权限，TAKT 仍管理这些调用的权限。未设置 `readonly_permission_base` 时，TAKT 传递 `read-only` sandbox 和 `networkAccessEnabled: false`。设置后，TAKT 通过 `--config` 传递一个继承基础 profile、将工作目录、`/tmp` 和 `$TMPDIR` 设为只读并禁用网络的权限 profile，且不传 `--sandbox`。仅允许 MCP 副作用的模式也保持 `read-only` sandbox，并显式禁用网络和 Web 搜索；该模式不能与 `permission_control: codex` 同时使用。

要按名称选择 Codex 配置 profile，请在 `permission_control: codex` 下设置 `config_profile`：

```yaml
provider_options:
  codex:
    permission_control: codex
    config_profile: automation-review
```

环境变量 `TAKT_PROVIDER_OPTIONS_CODEX_CONFIG_PROFILE=automation-review` 也可以设置它。`config_profile` 只接受由 ASCII 字母、数字、连字符和下划线组成的名称；空值和路径会被拒绝，且只有与 `permission_control: codex` 一起使用时才有效。省略 permission control（默认的 `takt`）或明确设置为 `takt` 都会产生配置错误。TAKT 会将名称作为 `codex exec --profile <name>` 传给 CLI，Codex 从 `$CODEX_HOME/<name>.config.toml` 解析 profile，并按照 Codex 规范决定该文件、基础配置、trusted project 设置和运行时 override 的优先级。runtime profile 或旧版项目、全局配置中的 provider options 可选择 profile；Codex 会在运行中应用该 profile 的权限设置，因此只应指定可信的配置和 profile 文件。

##### Phase 2 和 strict-readonly 的继承基础（`readonly_permission_base`）

使用 `permission_control: codex` 时，Phase 2 和以 `strict-readonly` 运行的调用（例如隔离的结构化调用）由 TAKT 管理权限。若要让这些调用同时保留用户 permission profile 的 `deny`，请把基础 profile 的名称设置到 `readonly_permission_base`：

```yaml
provider_options:
  codex:
    permission_control: codex
    readonly_permission_base: review-base
```

也可以通过环境变量 `TAKT_PROVIDER_OPTIONS_CODEX_READONLY_PERMISSION_BASE=review-base` 设置。与 `config_profile` 一样，名称由 ASCII 字母、数字、连字符和下划线组成，可在 runtime profile 或旧版项目、全局配置中设置。与 `permission_control: codex` 以外（包括省略）组合会产生配置错误。

设置后，Phase 2 和 `strict-readonly` 的新 session 与已恢复线程都会通过 `--config` 接收以下权限 profile：

- 继承（`extends`）指定的基础 profile。
- 将工作目录、`/tmp`、`$TMPDIR` 设为 `read`。
- 将 `network.enabled` 设为 `false`。

此时 TAKT 不传 `--sandbox` 以及 `sandbox_mode` / `sandbox_workspace_write` 覆盖，同时保留 `--ignore-rules`、`--profile` 和 `approval_policy: never`。未指定基础 profile 时，以及 Phase 1 和 Phase 3，行为不变。

如果基础 profile 对某个路径单独设置了 `write`，该路径在继承后的 profile 中仍然可写。Codex 优先采用更具体的路径设置，TAKT 不会阻止这一点。Phase 2 不应写入的路径，请在基础 profile 中设为 `read` 或 `deny`。

```toml
# 基础 profile `review-base` 的示例
#（放在由 `config_profile` 选择的 $CODEX_HOME/<name>.config.toml 中）
[permissions.review-base]
[permissions.review-base.filesystem]
":minimal" = "read"
"~/.ssh" = "deny"
"~/.aws" = "deny"
[permissions.review-base.network]
enabled = false
```

上面的示例拒绝机密文件，且不包含单独的 `write`。TAKT 不会读取或改写用户的 Codex 配置。

#### Codex Skill 继承（`skills`）

TAKT workflow 默认不继承 repository 或 user Codex Skill。需要时显式启用：

```yaml
provider_options:
  codex:
    skills:
      repo: true
      user: false
```

`repo` 覆盖执行 CWD 到 repository root 之间的 `.agents/skills`；`user` 覆盖 `$HOME/.agents/skills` 和兼容路径 `$CODEX_HOME/skills`。这些设置不修改 Codex 配置，重试与恢复 session 也保持一致。

#### Claude Skill 继承（`skills`）

`claude-sdk`、`claude`、`claude-headless` 和 `claude-terminal` 默认关闭 filesystem Skill discovery。只有 workflow 有意依赖它们时才启用：

```yaml
provider_options:
  claude:
    skills:
      enabled: true
```

`enabled: false` 时 SDK 收到 `skills: []`，CLI 使用 `--disable-slash-commands`；`enabled: true` 时不添加 Skill 选项，保留 Claude 默认 discovery。

#### Claude Code Sandbox 控制（`allow_unsandboxed_commands`）

`permission_mode: edit` 时，Claude SDK 将 Bash 放在 macOS Seatbelt sandbox 中。若 JVM 构建工具因 `Operation not permitted` 失败，可在保留文件编辑权限控制的同时允许 Bash 脱离 sandbox：

```yaml
provider_options:
  claude:
    sandbox:
      allow_unsandboxed_commands: true
```

<a id="claude-read-deny-rules"></a>

#### Claude Code 读取拒绝规则（`permissions`）

要让由 TAKT 启动的 Claude 应用 `permissions.deny` 规则（例如 `Read(./.env)`），请通过 `provider_options.claude.permissions` 向 Claude 传递这些规则：

```yaml
provider_options:
  claude:
    permissions:
      deny:
        - "Read(./.env)"
        - "Read(~/.ssh/**)"
      import_user_read_deny: true
```

| 键 | 类型 | 默认值 | 含义 |
|----|------|--------|------|
| `deny` | 非空字符串列表 | 无 | 写在 TAKT 配置中的规则，按原样传给 Claude，因此不限于 `Read(` 规则。 |
| `import_user_read_deny` | boolean | `false` | 为 `true` 时，还会从 `~/.claude/settings.json` 的 `permissions.deny` 导入以 `Read(` 开头（区分大小写）的规则。Bash 规则、MCP 规则和其他规则不会导入。 |

- `Read(` 规则拦截的范围由 Claude Code 决定。
  根据 [Claude Code 权限文档](https://code.claude.com/docs/en/permissions)，这些规则适用于 Claude 的内置文件工具（Claude 会尽力将 `Read` 规则应用于 Grep、Glob 等工具），以及 Claude Code 在 Bash 中识别的文件命令，如 `cat`、`head`、`tail`、`sed` 和 `tee`。
  它们不适用于不指定文件名就读取文件的命令（如 `grep -r pattern .`），也不适用于自行打开文件的脚本（如 Python 或 Node 脚本）。
  要在操作系统层面阻止 Claude 在 sandbox 中运行的 shell 命令及其启动的进程访问某个路径，请先为该路径添加 `Read(` 拒绝规则，再启用带文件系统隔离的 [Claude Code sandbox](https://code.claude.com/docs/en/sandboxing.md)。不要将 `sandbox.filesystem.disabled` 设为 `true`，因为这会让 sandbox 中的命令能够读取主机文件。通过 `excludedCommands` 匹配或通过 `allow_unsandboxed_commands` 在 sandbox 外运行的命令不受此限制。
  没有拒绝规则的路径，sandbox 中的进程仍然可以读取。
  hooks、MCP server 等在 sandbox 之外运行的进程不会被阻止。
- Claude 收到的规则是 `deny` 与导入规则的并集，重复项只保留一条。TAKT 将其作为 Claude flag settings 的 `permissions.deny` 传递（`claude-sdk` 使用 SDK 的 `settings` 选项，`claude-headless` 使用 `--settings`），因此对状态判定等隔离的内部调用同样有效。
- 适用于 `claude-sdk`（包括别名 `claude`）和 `claude-headless`，覆盖 workflow step、内部调用和交互式 assistant。`claude-terminal` 不会收到这些规则，也不会触发下述警告。
- 用户设置文件固定为当前用户主目录下的 `~/.claude/settings.json`，不会参考 `CLAUDE_CONFIG_DIR`。仅当 `import_user_read_deny` 为 `true` 时才读取，每次启动 Claude 都会读取。两个键都未设置时不读取文件，Claude 的启动参数也与以前相同。
- 文件不存在、无法读取、不是有效 JSON，或 `permissions`、`permissions.deny` 的类型不对时，TAKT 会输出警告，并只用 `deny` 中的规则启动 Claude。文件可读但没有 `Read(` 规则时，不导入任何内容，也不输出警告。`permissions.deny` 中不是字符串的元素会被忽略。
- 两个键与其他 `provider_options` leaf 使用相同的层级和覆盖规则。上层会整体替换 `deny` 列表，不会拼接。环境变量为 `TAKT_PROVIDER_OPTIONS_CLAUDE_PERMISSIONS_DENY`（JSON 数组）和 `TAKT_PROVIDER_OPTIONS_CLAUDE_PERMISSIONS_IMPORT_USER_READ_DENY`。

#### Pi 资源加载（`extensions`、`no_*`）

```yaml
provider_options:
  pi:
    extensions:
      - npm:pi-fff
      # - git:https://github.com/example/pi-extension
      # - /absolute/path/to/local-extension
    no_extensions: true       # 禁用 discovery，但仍加载上面的显式 extension
    no_skills: true           # 禁用 Pi Skill discovery
    no_prompt_templates: true # 禁用 Pi prompt-template discovery
    no_themes: true           # 禁用 Pi theme discovery
    no_context_files: true    # 禁用 Pi context-file discovery
```

没有版本限定的显式 npm source 会依次复用已有的 project scope、user scope 安装；两者都无法解析为启用的资源时，才使用 temporary resolution，并且不会向持久 scope 安装。带版本限定的 npm source 始终使用 temporary resolution。显式资源不会写入 Pi 设置；隐式 project-local Pi 资源不会被信任或加载，只有为显式 npm source 检测到的绝对路径可以从 project package storage 复用。带有内嵌凭据或包含 secret 的 query 参数的 extension URL 会被拒绝。

在 `readonly` 和 `edit` 模式下，每个显式配置的 extension 注册的非 builtin 名称的 tool 会作为一个 trust unit 一起启用。自动 discovery 得到的 ambient extension tool 不会在这些 restrictive mode 中启用。非空的 `allowedTools` 过滤 builtin 名称，也适用于同名的 extension 版本；`allowedTools: []` 会拒绝所有 tool，包括显式 extension tool。仅包含空字符串或空白项的列表也按 deny-all 处理。Pi permission mode 是 active-tool allowlist，而不是操作系统 sandbox；即使 `permission_mode: readonly`，受信任的显式 extension 仍可能运行进程或修改文件。显式 extension 加载失败或 provenance 验证失败时，Pi call 会以错误停止。

未指定 permission mode 时，显式 `allowedTools` 列表也会经过 tool 来源验证。自动发现的 extension tool 即使列在 `allowedTools` 中也会被排除；要启用 extension tool，必须在 `extensions` 中明确配置其来源，并在 `allowedTools` 中列出 tool 名称。配置 extension 不会添加列表以外的 tool。仅包含 skills、prompts 或 themes 的 package 仍可正常加载，且不会因此授权 extension tool。

当显式配置的 extension 在 factory 初始化时注册与 builtin 同名的 tool，extension 版本会像普通 Pi 一样替换 builtin。在 `readonly` 和 `edit` 中，该名称必须符合 mode 的 builtin 权限；如果指定了 `allowedTools`，还必须包含在列表中。未指定 permission mode 且显式指定 `allowedTools`，或 `full` 且列表仅包含 readonly tool 时，该名称也必须在列表中。例如，`readonly` + `['grep']` 不会启用 extension 的 `read`，`edit` + `['read']` 不会启用其 `bash`。被排除的名称不会回退到原来的 builtin。这些分支仍然排除 ambient 覆盖。在包括 `full` 的所有模式中，无法验证 provenance 时会停止 Pi call，包括在 `session_start` 中才更改 builtin 注册来源的情况。

注册来源的完整性检查与权限授予分开处理。`full` 未指定 `allowedTools` 时仍允许所有已注册 tool，并保留 SDK 的有效 active-tool 选择。cached call、registry refresh、直接选择 tool，以及普通或 nested tool 执行前都会验证 provenance。合法动态注册仍受支持；来源被篡改时会禁用全部 tool、终止执行，并在同一 logical session 中保持失败状态。

<a id="pi-system-prompt"></a>

#### Pi 的 system prompt（`system_prompt_mode`）

`provider_options.pi.system_prompt_mode` 控制 TAKT 如何将其 runtime prompt（persona、workflow context、step 指令）传给 Pi SDK。

```yaml
provider_options:
  pi:
    system_prompt_mode: append  # 默认
```

- `append`（默认）：TAKT 的 runtime prompt 会追加在 Pi 自身的 system prompt 之后。Pi 内置的指令（文档指引、tool 使用规范、skill catalog）会被保留
- `replace`：用 TAKT 的 runtime prompt 替换 Pi 的 system prompt。用于保持旧行为，或希望自行控制 Pi system prompt 的场景

在 SDK 型 provider 中，Pi 是唯一内置 prompt 较大、丢弃后会改变行为的 provider。CLI 型 provider（Codex、Cursor、Copilot、Kiro）在收到 TAKT 的 prompt 时不会丢失自身指令，因此 `append` 使各 provider 行为一致。`replace` 可以缩短每次请求，也适合按 persona 或 step 区分使用。

<a id="workflow-categories"></a>

## Workflow 分类

在 `takt` workflow 选择提示中使用分类组织 workflow：

### 配置

```yaml
# ~/.takt/preferences/workflow-categories.yaml
workflow_categories:
  Development:
    workflows:
      - default: "标准编码工作流"   # 名称: 描述，在选择项标签中追加描述
      - simple
    Backend:
      workflows: [dual-cqrs]
    Frontend:
      workflows: [dual]
  Research:
    workflows: [research, magi]

show_others_category: true
others_category_name: "Other Workflows"
```

规范 key 是顶层 `workflow_categories`，以及每个分类下列出 workflow 名称（workflow YAML 的 `name` 字段）的 `workflows` 数组。分类文件可以是 builtin `builtins/{lang}/workflow-categories.yaml`、用户 overlay `~/.takt/preferences/workflow-categories.yaml`，或由 `workflow_categories_file` 指定的路径；不能把 `workflow_categories` 直接写入 `~/.takt/config.yaml`。

### 分类功能

- **嵌套分类**：支持任意深度；除 `workflows` 外的 key 都作为子分类名称，不使用 `children:`。
- **每类 workflow 列表**：`workflows:` 保存该分类显示的 workflow 名称。
- **Workflow 描述**：把 `workflows:` 条目写成 `- 名称: 描述` 即可在选择项标签中追加简短说明（纯字符串条目仍然可用）。同一 workflow 列入多个分类时，每处都写相同的描述；同一文件内为同名 workflow 写不同描述会报 validation error。用户 overlay 按 workflow 名称覆盖 builtin，也可以添加仅用户存在的名称。
- **Others 分类**：收集未列入任何分类的 workflow，可用 `show_others_category: false` 关闭。
- **Builtin 过滤**：用 `enable_builtin_workflows: false` 关闭全部 builtin，或用 `disabled_builtins: [name1, name2]` 关闭指定名称。这也作用于 `workflow_call`：调用被排除的 builtin（例如 `call: development-core`）会失败。`takt workflow doctor` 和运行时错误会给出调用名、查找过的路径以及排除 builtin 的原因；请把该 workflow（当 `enable_builtin_workflows: false` 时，还包括它调用的依赖 builtin workflow，按依赖关系递归配置）复制到 `.takt/workflows/`，或重新启用 builtin。

### 重置分类

重置为 builtin 默认分类：

```bash
takt reset categories
```

## Pipeline 模板

### 配置

Pipeline 模式（`--pipeline`）支持自定义分支名、commit message 和 PR body：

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

### 模板变量

| 变量 | 可用位置 | 说明 |
|------|----------|------|
| `{title}` | commit message | Issue 标题 |
| `{issue}` | commit message、PR body | Issue 编号 |
| `{issue_body}` | PR body | Issue 正文 |
| `{report}` | PR body | workflow 执行报告 |

### Pipeline CLI 选项

| 选项 | 说明 |
|------|------|
| `--pipeline` | 启用 pipeline（非交互）模式 |
| `--auto-pr` | 执行后创建 PR |
| `--draft` | 创建 draft PR（需要 `--auto-pr` 或 `auto_pr` 配置） |
| `--skip-git` | 跳过分支创建、commit 和 push（仅执行 workflow） |
| `--repo <owner/repo>` | 创建 PR 的仓库 |
| `--auto-strategy <strategy>` | 覆盖自动路由策略（`cost`、`balanced`、`performance`） |
| `-q, --quiet` | 最小输出模式（抑制 AI 输出） |

## 调试

### Debug 日志

在全局 `~/.takt/config.yaml` 中启用：

```yaml
logging:
  debug: true
```

常规 debug 日志按进程写入 `.takt/runs/debug-{timestamp}/logs/debug-{timestamp}.log`，格式为 NDJSON。prompt/response 日志按 workflow run 写入 `.takt/runs/<run>/logs/<sessionId>-prompts.jsonl`。

### 详细控制台输出

```yaml
# ~/.takt/config.yaml
logging:
  level: debug
```

`logging.level: debug` 会启用 CLI 的详细输出，以及上面按进程保存的常规 debug 日志和按 workflow run 保存的 prompt/response 日志；`logging.debug: true`、`logging.trace: true` 或 `logging.level: debug` 任一设置都可以生成这些产物。

## Companion Provider Target

Companion 需要有效的 `runtime.yaml` provider section。通过 `provider.targets.companions` 为每个引用的 companion 分配 profile；省略名称时使用 `provider.defaults`。Companion target 必须指定固定 profile，pool 和 ladder 会在解析 `runtime.yaml` 时被拒绝。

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

Companion 的 structured call 使用和其他 TAKT-owned structured agent 一样的 provider-neutral 新 session transport。具备原生 structured output 时直接使用，否则使用经过验证的 JSON fallback。Companion reviewer、moderator 和 selector 始终以 `readonly` 权限运行，不使用 resolved profile 上配置的权限模式。

| Provider | Implementer tool event |
|----------|------------------------|
| `claude-sdk` / `claude` | Live |
| `codex` | Live |
| `claude-headless` | Live |
| `claude-terminal` | turn 后 replay |
| `mock` | 取决于 scenario |
| `opencode` | Live |
| `pi` | Live |
| `devin` | Live |
| `cursor`、`copilot`、`kiro` | 不可用 |

当 live tool event 不可用时，完成审查和 turn 边界的 finding 传递仍会运行。

## 托管SDK的安装与更新

Claude SDK、Codex、OpenCode、Pi和DeepSeek Harness SDK不包含在TAKT的普通安装中。每个TAKT版本提供固定版本的manifest和lock，通过`npm ci --omit=dev --ignore-scripts`安装到托管目录，需要npm及注册表网络连接。

```sh
takt install claude-sdk
takt install codex
takt install opencode
takt install pi
takt install deepseek-harness
takt update           # 仅更新已安装且版本不匹配的提供者
takt update codex     # 仅更新指定提供者
```

交互入口在执行前确认所需安装并显示容量估算。拒绝安装缺失的 SDK 时不会开始执行；对话会说明安装方法，然后返回输入。拒绝更新时会警告并继续使用完整的旧版本；如果该版本运行失败，TAKT 会说明更新方法。执行过程中不确认、不安装、不更新。CI、pipeline及watcher必须预先安装所需提供者。

容量约为Claude SDK 250 MB、Codex 340 MB、OpenCode 60 MB、Pi 52 MB、DeepSeek Harness 510 MB（macOS arm64实测），因操作系统和架构而异。Claude和Codex也托管CLI二进制文件。保留`TAKT_CLAUDE_CLI_PATH`及`TAKT_CODEX_CLI_PATH`显式覆盖，不自动使用PATH上的同名CLI。OpenCode外部CLI需要单独安装。可使用`takt install <provider> --force`重新安装；更新失败时保留原有完整版本。

不过，Pi 的异常处理不会追加更新提示。如果使用的是旧 SDK，请运行 `takt update pi` 更新。

## PR 合并设置

GitLab 支持 MR 详情、CI 状态获取和批量选择。启用 Caccia 时，在 `takt merge` 和 `from_pr` 任务中，Caccia effect 返回原因是 `github_unavailable` 的 `skipped`，然后等待返回 head 的 CI。合并结果 pipeline 通过合并提交的第二个父提交与 source head 的一致性进行验证。没有 pipeline 或 pipeline 对应旧 head 时不会通过 CI。指定合并方式和限制 head 仍不受支持，传入这些参数的 `merge_pr` 会失败。CI 等待完成不代表合并成功。

默认的 `merge.workflow` 是 `merge-review-fix-simple`：先同步 PR 与 base 分支；无冲突时跳过完整审查，直接进入 push → Caccia → CI 等待；AI 解决冲突后则由一个只读审查代理审查，再由独立步骤裁定问题、规划和实施修复、验证并重新审查，然后进入同一 push、Caccia 和 CI 流程。初次同步和重新同步均遵循此条件。设置为 `merge-review-fix` 可使用并行审查；命令行 `--workflow` 优先于该设置。manager 调用 `takt_merge_goal_pr` 且指定 `until: prepare` 时使用 `merge.prepare_workflow`（默认 `merge-prepare`）；`until: merge` 和 `takt merge` 仍使用 `merge.workflow`，此设置不改变 CLI 的 workflow 选择。默认的 `merge-prepare` 使用相同的同步、条件审查、push、Caccia 和 CI 流程，随后正常结束，等待人工合并。

`takt merge` 批量处理默认同时运行 2 个 PR workflow。可以在项目或全局配置中设置正的安全整数；项目级 `merge` 配置块优先于全局配置块。命令行 `--concurrency` 优先于配置。根级 `concurrency` 只控制 `takt run` 和 `takt watch`。指定 PR 编号时只处理该 PR。

```yaml
merge:
  workflow: merge-review-fix-simple
  concurrency: 2
```

## manager 目标与形式规格

Manager 和 Director 的 `/make-goal` 会为实施目标准备以 Gherkin 为主的提案。在 TUI 或 Slack 的提案上选择 **Verify with Quint**，即可检查现有 Quint，或从提案生成 Quint。验证成功后，新增的正文会出现在新版提案中。审核提案后选择 **Register goal**，运行时会收到相同的正文。

开发和实现目标使用 Gherkin 描述误解后会改变实现结果的重要可观察行为，不在验收条件中重复相同的预期结果。Gherkin 关键字使用英语，描述可以使用对话语言。研究、文档、运维等不以实现为交付物的目标不使用 Gherkin。

在 Manager 对话中执行 `/verify`，会按照 `assistant.formal_spec.mode` 的默认回答，从当前共识生成并检查形式规格。注册提案保持不变。`comments` 和 `model_check_timeout_seconds` 使用目标仓库的设置。
