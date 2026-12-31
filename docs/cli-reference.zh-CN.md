# CLI 参考

[English](./cli-reference.md) | [日本語](./cli-reference.ja.md) | [简体中文](./cli-reference.zh-CN.md)

本文是 TAKT CLI 命令和选项的参考。

## 全局选项

| 选项 | 说明 |
|------|------|
| `--pipeline` | 启用 pipeline（非交互）模式；CI/自动化必需 |
| `-t, --task <text>` | 任务内容（GitHub Issue 的替代方式） |
| `-i, --issue <N>` | GitHub Issue 编号（等同于交互模式中的 `#N`） |
| `-w, --workflow <name or path>` | workflow 名称或 workflow YAML 文件路径 |
| `-b, --branch <name>` | 指定分支名（省略时自动生成） |
| `--pr <number>` | 获取审查评论并修复指定 PR |
| `--auto-pr` | 执行后创建 PR（仅 pipeline 模式） |
| `--draft` | 创建 draft PR（需要 `--auto-pr` 或 `auto_pr` 配置） |
| `--skip-git` | 跳过创建分支、commit 和 push（pipeline 模式，仅执行 workflow） |
| `--repo <owner/repo>` | 指定仓库（创建 PR 时使用） |
| `-q, --quiet` | 最小输出模式：抑制 AI 输出（用于 CI） |
| `--provider <name>` | 覆盖 agent provider（claude\|claude-sdk\|claude-headless\|claude-terminal\|codex\|opencode\|deepseek-harness\|cursor\|copilot\|kiro\|devin\|pi\|mock） |
| `--auto-strategy <strategy>` | 覆盖自动路由策略（`cost`\|`balanced`\|`performance`）。只有执行进入当前 workflow 或具有有效 `auto_routing` 的 workflow-call 子流程时才应用；否则 TAKT 会警告并忽略。 |
| `--model <name>` | 覆盖 agent model |
| `--runtime-assignment <name>` | 为本次启动选择合并后的 runtime `provider.assignments` entry，优先于 `provider.directories` |
| `-c, --continue` | 从当前项目目录和 provider 的上一次 assistant session 继续 |
| `--tui` | 明确要求使用任务对话 TUI。stdin 与 stdout 均为 TTY 时无需指定也会启用；没有 TTY 时以 `--tui requires an interactive terminal` 失败 |

stdin 与 stdout 均为 TTY 时，无论是否指定该选项，任务对话都由 Ink 绘制。管道输入使用原有读取器。指定 `--tui` 后，没有 TTY 时会报错，不会回退到读取器。工作流选择、模式选择和总结后的操作选择仍使用原有选择器，TUI 负责绘制对话。

Enter 发送，Shift+Enter / Option+Enter 换行，Ctrl+K 删除到行尾，Esc 中断正在生成的回答。回答期间提交的行会进入队列，在回答完成后发送；队列开始发送前可用 ↑ 取回最后一行并编辑。中断回答时，队列中的输入会作为下一轮发送。回答生成时可通过鼠标滚轮或终端的滚动操作查看较早的发言。
输入框中有文字时，按 `Ctrl+C` 只会清空草稿而不会退出画面；输入框为空时，按 `Ctrl+C` 会像以前一样退出。

中断的用户消息会按发送顺序引用，放在下一条普通消息之前，无论该消息来自队列还是之后手动输入。再次中断时也保留本次消息，直到回答完成。命令不会附加或消耗这些消息；`/go` 根据包含未送达消息的原始历史生成总结。界面和历史只保留每条原始发言一次，结束会话不会自动重发。任务执行后会话继续保持，直到 `/cancel`。

此前其他执行（例如另一终端中完成的 `takt run`）保存的结果，在 TUI 启动时会丢弃，不显示；原有读取器仍在启动时显示一次。TUI session 中启动的 workflow 完成时仍正常通知。

调整终端大小时，TUI 会短暂暂停实时绘制，待尺寸稳定后只重绘输入区和状态行。
既有滚动历史不会被清除，包括 shell 输出和此前的对话；仍可通过终端的常规滚动操作查看。
调整大小或从选择器、任务返回时，不会重复输出已确定的对话。
用户发言和 AI 回答的段落由终端自动折行，扩大宽度后已输出的段落也能重新展开；正文中明确的换行保留。
旧绘制方式已经输出的固定换行不会改变。已绘制背景带的空白区域不会在调整大小时重新填色。
草稿、排队输入和正在执行的请求仍然保留。
任务会话将输入光标行显示为输入框内的第一行；状态、通知和队列显示在输入框下方。
光标之前的显示行被折叠，`↑ N` 表示其行数。上下键仍可编辑这些行，折叠或调整大小不会改变提交内容。

`--workflow` 是规范选项。

全局配置目录默认为 `~/.takt/`，可通过 `TAKT_CONFIG_DIR` 环境变量修改。

`--runtime-assignment` 适用于交互式启动、直接执行、pipeline、`run`、`watch` 和其他子命令。
选择只改变 defaults/targets；共享 section 和现有 provider/model/auto-strategy override 优先级保持不变。
名称未定义或没有有效 runtime provider section 时，在 agent 启动前停止，并显示指定名称和候选列表（或没有定义）。
CLI 选择只应用于本次启动，不会保存到配置或任务记录。
manager 可在提交任务时，或通过 retry、requeue 将任务恢复为 pending 时指定 `runtimeAssignment`，并将名称保存到任务的 `runtime_assignment`。
启动时指定 `--runtime-assignment`，该值优先于任务的保存值。
未指定时使用任务的保存值；任务没有保存值时，沿用 directories 选择。
保存条件与更改方法参见[manager 的任务 runtime assignment](./configuration.zh-CN.md#manager-的任务-runtime-assignment)。

```sh
takt --runtime-assignment cost "#123"
takt run --runtime-assignment quality
takt --pipeline --runtime-assignment cost "#123"
```

共享成本/质量预设以及在个人 `~/.takt/runtime.yaml` 中添加不同名称的步骤，参见
[命名 assignment](./configuration.zh-CN.md#命名-assignment)。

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

## DeepSeek Harness

`takt install deepseek-harness` 将固定版本的官方 SDK/runtime 安装到 TAKT 管理目录。安装需要连接 npm 注册表，并沿用现有的 npm 注册表和代理设置。优先使用运行 TAKT 的 Node 随附的 npm；如果没有，则使用 `PATH` 中的 npm。通过完整性检查且与当前固定版本一致的安装在重复运行时保持不变；完整的旧版本会更新到固定版本，检测到的损坏可修复。如果检查通过但 provider 仍运行异常，可用 `takt install deepseek-harness --force` 重新安装。单独运行 `takt install` 仍将 `install` 作为任务处理。旧命令 `takt deepseek-harness install` 已移除。`provider: deepseek-harness` 和认证来源请参阅[配置指南](./configuration.zh-CN.md#deepseek-harness-deepseek-harness)。

## manager

在 manager TUI 中，`Ctrl+R` 打开询问，`Ctrl+G` 打开进行中的目标。manager 处理过程中也可使用这两个键。输入框能够接受输入时，若有文字，`Ctrl+C` 会清空输入；若输入为空，则只关闭 manager 画面，而 daemon 继续处理。保存回答等不接受输入时，即使还留有文字，`Ctrl+C` 也会只关闭 manager 画面，daemon 继续处理。输入 `/make-goal` 并按 `Enter`，可根据当前对话生成目标提案。已有提案时只会重新生成，不会注册目标。用 `↑↓` 选择注册目标或不注册并返回对话，再按 `Enter` 确定。默认返回对话并撤回提案；需要注册时请明确选择注册。信息不足时会提示，可继续对话。输入 `/` 可显示 `/make-goal` 补全候选，按 `Tab` 接受。

发送 `/clear` 可重新开始对话。manager 的 AI 使用新 session，不再显示此前的对话，目标和提案仍然保留。除 `/make-goal`、`/verify` 和 `/clear` 外，以 `/` 开头的输入作为普通消息发送给 manager。菜单操作参阅[目标管理指南](./goal-management.md)。

打开 manager 时会按需启动 daemon，并等待准备就绪。TUI 向 daemon 发送对话请求并显示结果。已接受的轮次在 TUI 关闭后仍继续执行。重新打开同一仓库或 workspace，或为同一负责对象打开第二个 TUI，都会连接到同一对话，重新显示待批准的摘要。会话日志也会按每轮的发言、已完成工具记录、回复的顺序恢复显示，不包括 Thinking 和工具调用之间的中间正文。消息接受与等待、保存内容及 daemon 重启后的中断处理参阅[目标管理指南](./goal-management.md)。

`takt manager` 在交互终端中打开目标咨询 TUI。自动投入和执行任务会产生 provider API 费用。

## daemon 的常驻启动与自动退出

Slack 接收正在运行时，或使用 `takt daemon --resident` 启动时，daemon 不会自动退出。不使用 Slack 时，可通过以下命令常驻运行：

```bash
takt daemon --resident
```

如果 daemon 已在运行，该命令会保留现有 daemon，说明无法常驻启动的原因和重启步骤，然后以非零状态退出。要常驻启动，请先运行 `takt daemon stop` 停止现有 daemon，再运行 `takt daemon --resident`。

该命令会在前台持续运行。可在另一终端运行 `takt daemon stop`，或发送 SIGTERM 等信号显式停止。普通 `takt daemon` 和 manager 自动启动的 daemon 保持原有行为：Slack 接收未运行时，只有以下项目全部消失后才会自动退出。

- TUI 连接和正在初始化的会话连接
- 远程 worker 连接和 worker pool 中正在执行的任务
- 待处理或执行中的事件、未完成的等待请求及其结果投递
- 受监测项目中未完成的目标，即 `status` 不是 `completed` 且 `executionStatus` 不是 `aborted` 的目标
- inbox 中的 JSON 事件、`pending` 或 `running` 的任务、尚未投递的询问回答

daemon 会等待项目检查完成，再次确认上述条件。无法读取目标、不能确认其完成状态时，也会继续运行。仅有 Slack 配置或令牌不足以保持运行，接收必须实际运行。仅保存待批准的摘要不会阻止自动退出。

如果 `takt manager` 的版本或 CLI 路径与常驻 daemon 不同，manager 不会替换 daemon，而是保留其运行，显示差异和重启步骤后退出。更新时，请先运行 `takt daemon stop`，再使用准备采用的新版本执行 `takt daemon --resident`，然后打开 manager。版本和 CLI 路径相同的 manager 会复用正在运行的 daemon。

## worker

`takt worker` 在其他机器上执行 daemon 的目标任务。原理和云端配置见 [worker pool 部署指南](./worker-pool.zh-CN.md)。

| 命令 | 行为 |
|------|------|
| `takt worker --url <url>` | 连接 daemon 并持续执行分配的任务；`--url` 必填，令牌用 `TAKT_WORKER_TOKEN`、`--token-file <path>`、`--token <token>`（已弃用：ps 可读，会打印警告）中的恰好一种方式传递 |
| `takt worker add <name> --concurrency <number>` | 注册 worker，并向标准输出显示一次连接令牌 |
| `takt worker list` | 以制表符分隔显示注册名称和 concurrency |
| `takt worker remove <name>` | 删除注册并断开连接 |

以 daemon 的用户、使用同一全局配置目录运行 add/list/remove。可通过 `TAKT_CONFIG_DIR` 选择目录。`add` 必须指定 `--concurrency`，接受非负安全整数。0表示不向该 worker 分配任务。`builtin` 是保留名称。列表不显示令牌或连接状态。修改 concurrency 时，先删除再重新注册，并将新令牌提供给 worker。

启动 URL 在 localhost 以外必须使用 HTTPS，不能包含认证信息、query 或 fragment。worker 和 daemon 应使用相同的 TAKT 版本。名称和上限由注册决定，启动时没有 `--name` 或 `--concurrency` 选项。可通过 SIGINT 或 SIGTERM 停止 worker。

删除注册会使连接令牌失效，但不会撤销已分发的 Git 令牌。必要时还需在 GitHub 上撤销。内置上限和分发的认证信息见 [daemon 配置](./configuration.zh-CN.md#daemon-worker-pool)。

## director

### 开始对话

在交互终端中运行：

```bash
takt director
takt director --help
```

`takt director` 打开与 director 对话的 TUI。对话由 daemon 持有并执行；关闭并重新打开 TUI 后，会继续同一个对话。从任何负责的仓库启动，都会连接到该 daemon 共享的同一个对话。重新打开时不会重新显示之前的发言和回复，对话历史由 provider 的会话管理。
在对话、回答和咨询输入框中，能够接受输入时，若有文字，`Ctrl+C` 会清空输入；若输入为空，则关闭画面，而 daemon 继续对话。
在保存回答等不接受输入时，即使还留有文字，`Ctrl+C` 也会关闭画面，daemon 继续对话。

对话会产生 provider 费用；事件处理也会调用 provider 并产生费用。

TUI 支持使用 `Ctrl+V` 或在兼容终端中直接粘贴图片，正文包含 `[Image #n]` 引用。图片默认保存在 `~/.takt/director` 下。director 可在 `takt_tell_manager` 的可选字段 `imageAttachmentIds` 中选择当前对话已经收到的图片，不能指定未发送的草稿或其他对话的图片。未知或不可用的图片会导致整条消息被拒绝，省略该字段时只发送文本。图片会复制到 manager 并交给其 AI，未处理消息引用的副本不会被清理。保存期限和 provider 限制参阅[粘贴图片进行讨论](./director.zh-CN.md#粘贴图片进行讨论)。Slack 图片输入仍不支持。

manager 选择与准备、一次确认注册、Slack 按钮、问题接收方、提升与交回、fire 和 Slack 限制，参阅 [director 使用指南](./director.zh-CN.md)。

### 与 manager 的分工和人工决定

manager 推进其负责的仓库或 workspace 的目标，提交任务、整合成果并申请完成。director 查看所有 manager 的目标和未回答的询问，对需要人工处理的事项保存通知，包括等待合并、已暂停的目标、已保存的 `blocked` 通知和未回答的询问。向 manager 提问或传达信息时，通过 manager 对话发送，并将 `director` 记录为发言者。同一对象的保存状态不变时，不会重复通知。

`takt_tell_manager` 向 daemon 提交 director_message，即使 manager 正在处理其他轮次也可接受。持久化后立即返回操作 ID 和 manager，无需等待回复。消息进入非人工事件队列，等待中的人工输入优先处理。消息使用 manager 的同一对话，回复、失败和中断结果稍后以同一操作 ID 通知。

回复、失败和中断结果会以同一操作 ID 保存，稍后在 director 界面中通知。如果消息保存失败，工具会返回失败，不会接受该消息。接受后即使连接中断，已保存的消息仍会保留，director 不会自动重发。

daemon 重启后，尚未开始的消息即使没有客户端连接也会执行。因 daemon 停止而中断的消息，以及启动时仍为 `running` 的消息，会按原始接收顺序重新投递。用户明确中断的消息不会重新投递。

director 不能执行 shell 命令、写入文件或修改配置。run 阶段、裁定、日志等任务内部信息由各 manager 检查。director 回答受托目标在约定范围内的普通问题；授予权限、不可逆操作、更改约定、只有人能完成的工作、只有人知道的事实以及 director 拿不准的问题都交给人。director 不代替人回答这些问题，合并决定也由人作出。

只有人明确指示“合并目标 G”时，director 才会请 G 的 manager 使用 `takt merge` 合并其 PR。转发前，director 会唯一确定仓库、目标和 manager，确认当前目标为 `awaiting_merge`，并读取已保存的 PR 编号和 URL。如果对象不明确、状态不同、没有保存 PR 或读取失败，会向人说明原因而不转发。director 自己不执行合并；manager 通过 `takt_merge_goal_pr` 调用 `takt merge`。转发或接受指令本身不代表合并成功；director 会根据稍后收到的同一操作 ID 的结果报告成败。执行时仍会通过现有检查：如果目标已暂停、已中止、不再是 `awaiting_merge`，或 PR 编号与保存的编号不符，则不会合并。

manager 列表（`takt_list_managers`）会列出无法读取的 project 及原因，并继续处理可读取的 manager。director 的 `takt_list_goals` 接受与 manager 相同的 `state` 筛选条件：`open`、`finished` 或 `all`，默认为 `all`。

### 事件与通知

监视进程消失、PR 状态变化等情况的代码只在发现变化或异常时发送事件。manager 按设置的间隔对每个仓库进行一次巡查，director 不会仅因时间到达而被调用。无法确认 PID 是否存活或启动时间时，不会认定进程已经结束。每个对话的常驻子进程负责轮次准备、AI、MCP 和业务操作；daemon 负责接受、保存、投递和监视。子进程异常退出会将当前轮次记录为失败，不会自动重试。

在全局 `~/.takt/config.yaml` 中设置 director，不要写入项目的 `.takt/config.yaml`：

| 配置项 | 含义 |
|--------|------|
| `director.slack.channel_id` | 用于 director 对话和汇总通知的 Slack 频道。 |
| `director.slack.allowed_user_ids` | 允许从 Slack 向 director 发言及操作其注册、询问按钮的用户。配置 `director.slack` 时必填；空数组表示不接受任何用户的发言或操作。 |

参阅[全局配置字段参考](./configuration.zh-CN.md#全局配置字段参考)。

### 连接 Slack

使用与 manager 相同的 Slack App 和环境变量 `TAKT_SLACK_APP_TOKEN` / `TAKT_SLACK_BOT_TOKEN`。将机器人邀请到 director 频道，在启动 `takt daemon` 的 shell 中设置这两个变量，并在修改 Slack 配置后重新启动 daemon。令牌通过环境变量传递，不写入配置文件。

获准用户的发言进入同一个 director 对话。受理通知发送到原消息的线程，普通对话的结果作为新消息发布到已配置的频道；对询问的回答和讨论保留在原线程。一次对话或状态确认中新产生的通知会汇总为频道中的一条消息。未配置 `director.slack` 时，director 不会通过 Slack 发送或接收消息。App 的创建和连接步骤参阅[通过 Slack 与 director 对话](./configuration.zh-CN.md#通过-slack-与-director-对话)。

## Web UI 启动与执行记录

`takt ui` 在 `http://127.0.0.1:20525` 启动实验性本地 Web UI，可用 `--port` 修改端口。启动时会提示规格可能随时变更。同一 `TAKT_CONFIG_DIR` 已有实例运行时，不启动第二个进程，而是显示实际 URL 和 PID。使用 `takt ui stop` 正常停止，或使用 `takt ui restart [--port <number>]` 停止后重新启动。

Web UI 服务器会在 `$TAKT_CONFIG_DIR/logs/web-ui-exit.jsonl`（默认位置为 `~/.takt/logs/web-ui-exit.jsonl`）中记录停止请求、收到的 `SIGINT`、`SIGTERM` 和 `SIGHUP`，以及未捕获异常和导致退出的未处理 Promise 拒绝。每行包含时间、PID 和原因，可识别的内置异常类型和已知的系统错误码也会记录。进程被 `SIGKILL` 等信号立即终止或文件无法写入时，可能没有记录。

Director 连接到同一 `TAKT_CONFIG_DIR` 下运行的 daemon。如果 daemon 尚未运行，首次连接时会启动常驻 daemon。daemon 独立于 Web UI 运行，可用 `takt daemon stop` 停止。

Web UI 的执行记录保存在 `TAKT_CONFIG_DIR` 下。不支持同时从 CLI 和 Web UI 操作同一项目；任务运行时请只使用其中一种界面。

Viewer 显示执行状态、实时日志和报告。通过创建任务开始对话，再用 Chat 的 `/setup` 配置 Worktree、工作分支、基分支、自动 PR 和 Draft PR。`/go` 生成的执行指令保留当时的设置。顶部可切换显示语言。启用自动 PR 时，workflow 成功后会 commit、push 并创建 PR。失败或达到执行上限的任务可从 run 详情的 `Requeue` 使用相同设置重新加入队列。Chat 可查看对话历史。

执行图中的 “observed participant” 和 “observed boundary” 来自已保存的生命周期记录；“pool” 表示调度器分类，不表示观测到的连接。`PREV` 和 `NEXT` 是 step 或边界的输入、输出端口。parallel 调用显示为从边界 `PREV` 分支，再汇入 `NEXT`；不会仅因事件记录顺序相邻就连接参与者。

Web UI 的 MCP 配置需要凭据时，请使用 `${ENV_VAR}` 形式的环境变量引用。设置和操作参阅 [Web UI 指南](../web-ui/README.md)。

## 交互模式

交互模式会先与 AI 对话来完善任务内容，然后再执行。当需求不明确，或希望在咨询 AI 的同时明确内容时，这种模式很有用。

```bash
# 不带参数启动交互模式
takt

# 指定初始消息（仅短单词）
takt hello
```

**注意：** `--task` 会跳过交互模式并直接执行任务。Issue 引用（`#6`、`--issue`）会作为交互模式的初始输入。

TUI 中已发送的用户消息会以输出时的全宽背景带显示，正文上下各留一行，并带有 `❯` 标记及其后的半角空格。终端能报告背景色时，背景带和文字颜色随终端调整，否则使用深灰背景和白字。调整大小时不重新填色已输出背景带的空白区域。尚未发送的草稿仍使用普通输入区，不采用此样式。生成回答时也能通过鼠标滚轮或终端滚动操作查看之前的发言。

普通 assistant 对话也可以通过只读 MCP 工具读取任务和 run 的摘要。请用任务名称或摘要指代任务；只有在明确某个 run 后，才读取所需的详细日志或 report。新任务准备好后使用 `/go`，向正在 worktree clone 中运行的任务发送追加指令时使用 `/tell`，重新排队失败任务时使用 `/requeue` 或 `/retry`。

### 流程

1. 选择 workflow
2. 选择交互模式（assistant / grill-me / persona）
3. 通过与 AI 对话完善任务内容
4. 使用 `/go` 完成任务指令（也可以使用 `/go additional instructions` 添加额外指令）
5. 执行 workflow，并按需要创建 PR

`/go` 只将最新的任务话题写入指令；只有明确表示要合并为同一任务时，才包含之前的话题。

加载 Issue 后，每次 `/go` 都判断最新任务是否属于当前 Issue。相关指令在任务标题后显示 `Issue: #N`，可在现有操作菜单之前的预览中确认。Execute、Save as Task 和 Create Issue 仅在该行与当前编号一致时使用 N；无关任务采用未加载 Issue 时的流程。选择 Continue editing 可修正绑定，不增加确认。`/issue` 替换上下文后重新判断，不继承旧指令的绑定。

### 交互模式变体

| 模式 | 说明 |
|------|------|
| `assistant` | 默认模式。AI 会提出澄清问题，然后生成任务指令。 |
| `grill-me` | 一次处理一个推荐问题，解决重要决策分支；需求准备好后建议使用 `/go`。 |
| `persona` | 与第一个 step 的 persona 对话（使用其 system prompt 和工具）。 |

### 会话设置命令

| 命令 | 效果 |
|------|------|
| `/workflow` | 选择另一个 workflow。 |
| `/interaction` | 选择另一个交互模式。 |
| `/provider` | 选择另一个 provider。 |
| `/model <value>` | 为当前会话指定任意 model 名称。 |
| `/effort <value>` | 为当前会话指定任意推理强度。 |
| `/tell [指令]` | 选择一个正在运行的 worktree clone 任务，确认追加指令后发送。省略指令时只根据与该任务相关的最新话题生成可独立理解的追加指令正文。需要交互式终端；无法确认时不会发送指令。 |
| `/requeue [补充说明]` | 在 assistant 或 grill-me 对话中重新排队 failed 或 exceeded 任务。独立 AI 调用使用对话要点和补充说明。格式错误或候选外响应会重新询问一次，仍无效时切换到手动选择。显示任务信息后请求 Y/n 确认。没有补充说明的 exceeded 任务保留已保存的停止位置。 |
| `/retry [补充说明]` | 在 assistant 或 grill-me 对话中，选择 failed 任务和起点；格式错误或候选外响应会重新询问一次，仍无效时切换到手动选择。生成完整的修订 order，并通过 Save task / Continue 确认。 |

`/requeue` 和 assistant 对话中的 `/retry` 仅在 CLI/TUI 的 `assistant` 与 `grill-me` 模式可用。`/requeue` 可处理 failed 和 exceeded；`/retry` 只处理 failed。两种命令都使用独立 AI 调用，传入最近达成的一致意见、补充说明、候选的完整路径和子 workflow 标题说明。每个选择阶段对格式错误或候选外响应重新询问一次，仍无效时切换到手动菜单，并区分 JSON 格式错误、未知任务名称和未知起点 ID。无法判断或 provider 失败时直接进入手动选择。对于 exceeded 任务，附加说明用于选择继续已保存的执行或从指定步骤（包括子 workflow 的步骤）重新执行；没有附加说明时保留已保存的停止位置。两种命令都在没有候选时返回提示。`/requeue` 显示任务名称、摘要、workflow 和起点，经 Y/n 批准后将任务置为 `pending`，不修改 `order.md`。取消选择或确认不会修改任务，结果会记录在对话中。`/retry` 显示同样的任务信息和完整修订 order；选择 **Save task** 会归档旧版并将任务置为 `pending`，选择 **Continue** 则不修改任务并返回对话。两种操作都不会立即启动 workflow，且需要交互式终端；没有 TTY 时不会显示选择或修改任务。在 persona 对话和 Web UI 中，这些命令文本作为普通消息处理。`takt resume` 专用 retry 对话中的现有 `/retry` 属于独立路径。在 Workflow Maker（`takt make`）中，这些字符串不会执行任务操作，而是作为普通对话消息发送给 provider。

这些选择只在当前会话中有效，不会持久化。workflow、mode、provider 或 model 的更改会在下一条普通消息或 `/go` 时创建新的 AI session，并只将之前的对话作为参考上下文传递一次。仅更改 effort 时，会应用到当前 session 的下一次调用。更改 provider 会清除临时 model 和 effort。在下一次输入前执行多个设置命令时，每项设置只应用最后一次选择的值。会话 override 不影响 workflow 执行。

`/go` 后保存、创建 Issue、立即执行，以及 `/tell`、`/retry`、`/requeue` 的操作结果，会以与屏幕通知相同的内容记入对话历史。后续发言和 `/go` 可引用已保存的任务名、Issue 编号，以及未保存、取消或失败的原因。保存或创建 Issue 失败时，显示原因后返回同一对话。取消保存设置时也会返回对话，不强制重新选择。创建 Issue 后保存失败时，会区分已创建的 Issue 与尚未保存的任务。`/issue` 和会话设置切换通知不在此操作结果记录范围内。

`/tell` 可用于普通 CLI/TUI 的 `assistant`、`grill-me` 和 `persona` 对话，切换模式后仍可使用。目标必须是在有效的 TAKT 管理 worktree clone 中运行的任务。Web UI 将 `/tell` 输入作为普通消息发送给 assistant，不执行本地追加指令操作。专用 Retry 和 Instruct 对话不提供 `/tell`，请使用各自的任务操作。

普通 CLI/TUI 的 `assistant`、`grill-me` 和 `persona` 对话可使用 `/issue <编号>` 或 `/issue <编号> <编号> ...`，从配置的 VCS provider 获取 Issue 并替换当前 Source Context。编号可为纯数字或带 `#`。会话历史和 AI session 保持不变，后续发言与 `/go` 使用替换后的内容。任一 Issue 获取失败时保留当前 context。`takt exec` 不提供此命令。

### TUI 中的技能展开

在普通对话 TUI、manager TUI 和 director TUI 中，可以在消息开头输入 `/skill:<工具>:<技能名称>`：

```text
/skill:claude:review-helper 请检查此差异
```

引用的工具与当前对话的 provider 无关。技能仅从以下固定位置读取：

| 工具 | SKILL.md 位置 |
|------|---------------|
| `claude` | `~/.claude/skills/<技能名称>/SKILL.md` |
| `codex` | 首先读取 `~/.agents/skills/<技能名称>/SKILL.md`，其次读取 `~/.codex/skills/<技能名称>/SKILL.md` |
| `opencode` | `~/.config/opencode/skills/<技能名称>/SKILL.md` |

Codex 两处存在同名技能时使用第一处。只有第一处不存在时才使用第二处，读取失败不会切换。环境变量（如 `CODEX_HOME`、`XDG_CONFIG_HOME`）和配置不会改变路径，也不会搜索项目内的技能。

发送给 AI 的消息包含 SKILL.md 正文、技能目录和后续指令。scripts、references 等辅助文件不会嵌入，技能文件也不会被修改。技能名称不能包含路径分隔符或 `..`。通过 symlink 指向固定位置外部的路径也会被拒绝。

按 TAB 可补全工具和技能名称，例如 `/skill:cl` 补全为 `/skill:claude:`。多个候选会显示出来，可用上下键选择后按 TAB 确定。Codex 的候选合并两处位置并去重。位置不存在时不显示候选，也不改变输入。

读取失败时显示错误和尝试读取的路径，不向 AI 发送消息。Codex 错误会显示两条路径。正文中的 `/skill:`、已有斜杠命令以及 exec、Slack 的输入不会应用此展开。

### 形式规范验证

在当前交互会话中启用形式规范模式后，运行 `/verify` 可以一次性验证当前达成共识的内容。TAKT 会要求 Assistant 将共识输出为 Quint 和 Alloy 规范，对提取出的代码块运行验证器，并把结果返回同一会话由 Assistant 解释。Quint 的基础阶段无需额外安装即可运行；使用 `quint verify` 和 Alloy Analyzer 进行模型检查需要 Java 17 或更高版本。

关于要求、首次运行时的下载、阶段与验证目标的选择方式以及结果解读，请参阅[形式规范验证](./formal-verification.zh-CN.md)。

### 执行示例

```text
$ takt

Select workflow:
  > default (current)
    Development/
    Research/
    Cancel

交互模式 - 请描述任务。准备好后，使用 /go 创建指令并运行。

> I want to add user authentication feature

[AI confirms and organizes requirements]

> /go

Proposed task instructions:
---
Implement user authentication feature.

Requirements:
- Login with email address and password
- JWT token-based authentication
- Password hashing (bcrypt)
- Login/logout API endpoints
---

Proceed with these task instructions? (Y/n) y

[Workflow execution starts...]
```

## 直接执行任务

使用 `--task` 跳过交互模式并直接执行：

```bash
# 使用 --task 指定任务内容
takt --task "Fix bug"

# 指定 workflow
takt --task "Add authentication" --workflow dual
```

**注意：** 直接传入字符串（例如 `takt "Add login feature"`）仍然会进入交互模式，只是将该字符串作为初始消息。

## Workflow Maker

`takt make` 启动仅限 TTY 的 Workflow Maker。对话前从 New workflow、project、global、builtin 或 repertoire 中选择 base workflow。现有 workflow 仅作参考，不修改所选源文件。

对话中用 `/workflow` 更换 base，用 `/go` 准备完整实现指令。批准画面显示 `.takt/make/YYYYMMDD-HHmmss-SSS/` 形式的预定路径，以及 Execute、Continue editing、Cancel 三个选项。选择 Execute 前不会写入 Maker 成果。

批准后，TAKT 将可静态确定的依赖复制到包含 `workflows/`、`steps/`、`facet-pools/`、`facets/` 的独立目录，并将引用改为复制后的路径。随后以该目录为工作目录，直接运行 builtin `workflow-maker`，不创建 task、worktree、commit、push 或 PR。动态或未解析的依赖会在执行前报错。无论成功或失败，已创建的成果及已生成的 doctor 报告都会保留在显示的路径下。

```bash
takt make
```

<a id="acp-agent"></a>

## ACP Agent

`takt-acp` 通过 stdio JSON-RPC 以 Agent Client Protocol agent 的形式启动 TAKT。请在支持 ACP 的客户端中将它作为 agent 命令启动：

```bash
takt-acp
```

ACP session 的 `cwd` 必须是绝对路径。TAKT 将该目录同时作为对话基目录和 workflow 项目根目录。默认情况下，`session/prompt` 优先通过对话保存任务：诸如“enqueue this task”或“make it a pending task”的 prompt 会将 `worktree: true` 的待处理任务写入 `.takt/tasks.yaml`，之后可以用 `takt run` 执行。只有明确要求“run it now”或“execute now”时才直接执行 workflow；含义不明确的 prompt 会留在对话中。

主 ACP UX 不依赖 `/go`：它遵循 session 的 `defaultAction`，默认加入队列。

如果 ACP prompt 创建或直接执行任务，TAKT 使用 `default` workflow，除非对话结果明确给出其他 workflow。

`session/new` 可以省略 `mcpServers`；省略或使用空数组 `mcpServers: []` 都表示没有 MCP server。stdio MCP server 会传给 workflow 执行，但如果某个 step 的有效 provider 不支持 MCP server，TAKT 会在运行前快速失败。非 stdio MCP transport、重复的 MCP server 名称和重复的去空格 MCP 环境变量名会在创建 session 时被拒绝。

TAKT 当前支持 `initialize`、`session/new`、`session/prompt`、`session/cancel` 和 `session/update` 通知。不公布 `additionalDirectories`；非空的 `additionalDirectories` 请求会被拒绝。

<a id="mcp-server"></a>

## MCP Server

`takt-mcp` 通过 stdio 启动 TAKT 的 Model Context Protocol server。若希望 MCP 客户端无需直接调用 TAKT shell 命令就能加入任务队列、读取 task/run 状态，或向正在运行的 worktree clone 任务发送追加指令，请在客户端中注册它。

```bash
takt-mcp
```

对于 Codex，可以将 stdio MCP server 添加到 `~/.codex/config.toml`，或添加到可信项目的 `.codex/config.toml`：

```toml
[mcp_servers.takt]
command = "takt-mcp"
```

也可以使用 Codex MCP CLI 添加：

```bash
codex mcp add takt -- takt-mcp
```

server 暴露以下工具：

| 工具 | 说明 |
|------|------|
| `takt_enqueue_task` | 将待处理任务保存到 `.takt/tasks.yaml`，可选关联或创建 Issue。 |
| `takt_list_tasks` | 不读取日志或 report 正文，返回任务和 run 的紧凑摘要。 |
| `takt_get_run` | 返回一个 run 的当前 step、phase、日志、report 和追加指令投递状态。 |
| `takt_tell_run` | 重新确认目标后，向一个正在运行的 worktree clone 任务发送追加指令。 |
| `takt_cleanup_tasks` | 预览筛选后的任务，仅在 `confirm: true` 时删除（仅限 `all`）。 |

`takt_cleanup_tasks` 用于先查看筛选后的任务，再执行删除。必需输入为绝对路径的 `cwd` 和 `reason`。可选输入为 `statuses`（可指定一个或多个 `pending`、`completed`、`failed`、`exceeded`、`pr_failed`，不能指定 `running`）、`goalId`、`branch` 和 `confirm`（默认 `false`）。必须至少指定 `statuses`、`goalId` 或 `branch` 中的一个。

省略 `confirm` 或设为 `false` 时，只返回匹配列表，不删除任何内容。只有 `confirm: true` 才会删除，删除范围与 `takt list` 相同。此工具仅在 `all` 工具集中提供，不包含在 `read-only` 或 `manager` 中；`manager` 另有 `takt_remove_goal_task` 工具。

`takt_stop_goal_task` 可在 `manager` 和 `all` 工具集中使用。传入绝对路径的 `cwd`。从 `takt_list_tasks` 返回的同一个任务条目中，将 `name` 的值作为 `taskName`，并使用该条目的 `goalId` 和 `executionId`。所属PID必须仍存活。已保存启动时间时，必须获取当前启动时间并确认一致。未保存启动时间时，只要 goalId、taskName、executionId 一致、任务仍在运行且所属PID存活，就接受请求。标识不匹配、任务未运行或所属进程已结束时，返回原因且不保存停止请求。已保存启动时间但无法获取当前值时，也会拒绝请求。工具只保存请求；worker 每500毫秒检查一次并自行中断，执行和清理结束前任务保持 `running`。结束后保存 `failed` 和任务停止原因，可与整个 goal 的中止区分。其他任务和 goal 继续运行。只有在评估重复请求时，同一执行仍为 `running` 且能够验证所属进程，才返回已保存的请求；重试使用新的执行ID。

daemon 在处理每个项目的事件前，将中断的任务恢复为 `failed` 并创建 goal 任务完成事件，即使没有 pending 任务也会执行恢复。仅当所属PID缺失、已死亡，或已知保存的启动时间与当前启动时间不一致时，才进行恢复。如果PID仍存活，仅凭保存的或当前的启动时间不可用，不会恢复任务，而是保留 `running` 状态。

每个工具的 `cwd` 都会通过 `realpath` 解析，且必须位于 MCP server 允许的项目根目录内。默认允许的根目录是启动 `takt-mcp` 的目录。

如果客户端只应读取 task 状态，请使用 `--tool-set read-only`。此模式只公开 `takt_list_tasks` 和 `takt_get_run`，不会公开 `takt_enqueue_task` 或 `takt_tell_run`。普通 assistant 对话会自动使用这个只读工具集。不支持 MCP 的 provider 仍会继续对话，并提示 task 状态查询不可用。

### `takt_enqueue_task`

必需输入：

| 字段 | 类型 | 说明 |
|------|------|------|
| `cwd` | 绝对路径字符串 | 写入 `.takt/tasks.yaml` 的项目根目录。 |
| `task` | 字符串 | 任务指令正文。 |
| `workflow` | 字符串 | workflow 名称或路径。MCP 调用方必须在加入队列前询问使用哪个 workflow。 |
| `autoPr` | 布尔值 | 是否以启用 auto-PR 的方式保存任务。MCP 调用方必须在加入队列前询问。 |

可选输入：

| 字段 | 类型 | 说明 |
|------|------|------|
| `worktree` | 布尔值 | `true` 创建自动隔离的 worktree，默认是 `true`。MCP 输入不接受自定义 worktree 路径。 |
| `draftPr` | 布尔值 | 将显式的 `true` / `false` 保存为 `draft_pr`，执行时优先于项目和全局设置。省略时不保存该值，继续继承配置。 |
| `issue.number` | 正的安全整数 | 关联已有 Issue，不调用 Issue provider。 |
| `issue.create` | `true` | 在加入队列前通过配置的 Issue provider 创建 Issue。 |
| `issue.title` | 字符串 | 新 Issue 的可选非空标题，最多 255 个字符。 |
| `issue.labels` | 字符串数组 | 新 Issue 的可选非空标签。 |
| `taskContext.branch` | 字符串 | 保存到任务中的本地分支名。 |
| `taskContext.baseBranch` | 字符串 | 保存到任务中的基分支名。 |
| `taskContext.prNumber` | 正的安全整数 | 保存到任务中的 PR 编号；大于 `Number.MAX_SAFE_INTEGER` 的值会被拒绝。 |

输入限制：`task` 最多 128 KiB，`workflow` 最多 128 个字符，Issue 标题最多 255 个字符，每个 Issue 标签最多 100 个字符，标签最多 20 个。

加入队列成功时，除现有的 `taskName`、`tasksFile`、`workflow` 和 Issue 相关字段外，还返回保存的 `worktree`、`autoPr` 和 `draftPr`。省略 `worktree` 时返回保存值 `true`；省略 `draftPr` 时返回 `null`，不会替换为配置的实际生效值。普通加入队列、关联已有 Issue 和创建新 Issue 都使用相同规则。`autoPr: false` 与 `draftPr: true` 的组合按原值保存；是否自动创建 PR 仍由 `autoPr` 决定。

`issue` 对象必须严格是 `{ "number": 123 }` 或 `{ "create": true, "title"?: "...", "labels"?: ["..."] }` 之一；混合 key、空标题、空标签和未知 key 都会被拒绝。Issue 关联的加入队列成功后会返回 `issueNumber`。如果创建 Issue 成功，但保存任务失败或在解析 Issue 编号后被取消，Issue 会保持打开状态；MCP 错误结果包含 `issueCreated`、`issueNumber`、可选的 `issueUrl`、`taskEnqueued`、`stage` 和已清理的 `error`。使用 `{ "issue": { "number": issueNumber } }` 重试可避免重复创建 Issue。如果 `stage` 是 `issue_number_parsing`，则无法得到 `issueNumber`；可以使用可选的 `issueUrl` 找到 Issue 并取得编号后再重试。

MCP 可以加入任务队列、读取 task/run 状态，并向正在运行的 clone 任务发送追加指令。请使用 `takt run` 执行待处理任务，使用 `takt watch` 持续监视并执行任务。

### `takt_list_tasks`、`takt_get_run` 和 `takt_tell_run`

这三个工具都要求绝对路径的项目 `cwd`，并限制在 server 允许的项目根目录内。`takt_list_tasks` 返回名称、摘要、状态、workflow、run slug 和可用的当前 step，但不返回日志或 report 正文。`takt_get_run` 接收列表中的 `runSlug`，返回该 run 的 step 日志、report 和追加指令投递状态。`currentStep` 是 run 记录中的当前 step，通常是顶层 step，但当顶层 parallel step 的分支开始其子 workflow 的 step 时，它变为该分支 step。`currentStepPath` 按顺序列出从顶层 workflow 到正在运行的末端 step 的每个 workflow 和 step，只有最后一个元素带有末端的 `startedAt` 和 `executionCount`。末端是顶层 step 本身、子 workflow 的 step、parallel step 本身，或 loop monitor 的判定 step（与触发它的 step 位于同一 workflow、以 `_loop_judge_` 开头的 step）。当 `currentStep` 指向顶层 parallel step 的分支，且该分支在该 parallel step 本次执行中最后开始的 step 正在运行时，路径依次为 parallel step、该分支 step、分支调用的子 workflow 的 step。该分支的这个 step 完成后，或分支的子 workflow 结束后，在分支的下一次开始被记录之前，末端是带有本次执行开始值的 parallel step 本身。`executionCount` 是最新日志中同一调用位置的末端 step 开始的次数；`0` 表示当前 step 的开始尚未记录（此时 `currentStepPath` 只包含 `currentStep`），`null` 表示未知。`takt_tell_run` 接收非空 `content`，在写入前重新确认指定 slug 仍对应正在运行的 worktree clone 任务；已完成、已删除、slug 不匹配或非 clone 的 run 会被拒绝且不会写入，并返回原因。

`takt_list_tasks` 在单个任务的 worktree 验证或 run 元数据读取失败时仍返回全部任务。仅有问题的条目会在已取得的基本信息旁增加已清理的 `error` 字符串，其他条目的内容保持不变。不会读取验证失败的 worktree 中的 run 信息。队列本身无法读取或 `cwd` 超出允许范围时，仍返回整个工具的错误，不返回任务数组。

`takt_tell_run` 和 CLI 的 `/tell` 会在投递成功后将追加指令写入任务的源 `order.md`，并更新正在运行的 run 的 `context/task/order.md`。保存成功时，每次追加都会保留指令 ID 和接收时间，供后续 agent 和恢复后的 run 读取。如果保存失败，会向标准错误输出警告；已投递的指令不受影响，tell 仍然成功。

## 即时 Exec 模式

`takt exec` 启动无需手写 workflow YAML 的交互式任务录入模式。Assistant agent 澄清需求，`/go` 将对话转换成生成的 workflow，Worker agent 实现任务，Review agent 审查结果，Replanning agent 在需要时询问用户方向，循环检测防止无效循环。
在 exec 对话和 `/setup` 的单问题输入框中，有文字时 `Ctrl+C` 会清空草稿。
对话的输入框为空时，会结束 `takt exec`。
`/setup` 问题的输入框为空时，只关闭该问题，`takt exec` 不会结束。
此时会放弃该项设置的更改，或沿用问题中显示的当前值继续。

```bash
takt exec          # 使用上一次配置；首次使用时采用默认配置
takt exec backend  # 从指定名称的 preset 开始
takt exec --list   # 列出可用 exec preset
```

preset 查找顺序为项目 `.takt/exec/presets/`、全局 `$TAKT_CONFIG_DIR/exec/presets/`（未设置时为 `~/.takt/exec/presets/`），最后是 builtin `builtins/exec/presets/`。builtin/default preset 只定义 agent 角色、facet 和循环阈值。exec 启动时从普通 TAKT 配置解析 provider 和 model，Assistant 对话与 `/setup` 显示使用同一解析结果。生成的 workflow 使用 capability 表达工具/skill 需求；provider/model/options 留在 `runtime.yaml` 或原有 legacy config 中。仅在明确配置时输出 `effort`。Codex 的 repository Skill 和 user Skill 按 scope 分别继承省略的设置，解析后的 capability 输出到生成的 workflow 中。`/setup` 的更改保存到 `$TAKT_CONFIG_DIR/exec.yaml`，未设置时使用 `~/.takt/exec.yaml`，供下次启动使用。

exec 模式中的命令：

| 命令 | 说明 |
|------|------|
| `/setup` | 编辑 agent、replan facet、循环检测阈值以及项目/全局 preset |
| `/go` | 将最新任务话题总结为可执行任务指令，并运行生成的 workflow |
| `/go <note>` | 运行时将额外备注追加到对话总结 |
| `/paste-image` | 编辑当前输入行时，将剪贴板图片替换为图片占位符 |
| `/cancel` | 不执行任务直接退出 |

`/setup` 可以保存或删除项目/全局 preset。instruction、knowledge 和 policy 字段引用普通 facet；新 facet 保存在 `.takt/facets/{instructions,knowledge,policies}/` 或 `$TAKT_CONFIG_DIR/facets/{instructions,knowledge,policies}/`（未设置时为 `~/.takt/facets/{instructions,knowledge,policies}/`）。

执行 `/go` 时，TAKT 写入 `.takt/exec/workflow.yaml`，并通过现有 workflow engine 执行。没有此前对话且没有内联任务文本时，`/go` 会在创建 workflow 前被拒绝。完成后读取 review result report，传回 exec assistant session，由其生成最终摘要。

exec 输入支持图片附件。使用 `/paste-image` 或 macOS 上的 `Ctrl+V` 附加剪贴板图片，也可在支持的终端中粘贴 OSC 1337 内联图片。TAKT 插入 `[Image #N]` 占位符。只有当前 Assistant 消息或 `/go <note>` 引用该占位符时，图片才随请求发送；本 session 中未附加过的占位符按普通文本处理。运行 `/go` 时，只将引用的已保存图片复制到生成的 task spec，并列在附件节中。支持 PNG、JPEG、GIF 和 WebP，内联及剪贴板图片限制为 10 MiB。不支持的格式、内联图片扩展名与实际数据不符、超过大小上限，以及已保存附件的临时路径消失、为 symlink 或不是普通文件，都会报错。没有原生图片输入的 provider 会在 prompt 中收到本地路径引用。

生成的 exec workflow 用 `session_key` 分离 Worker、Review 和 Replanning agent 的 session；loop detection judge 始终使用新 session。在自定义 workflow 中，只有普通 agent step 和 parallel sub-step 支持 `session_key`；system step、workflow_call step、loop-monitor judge 和 parallel parent step 不支持。实际 session key 会附加解析后的 provider。

## GitHub Issue 任务

可以直接将 GitHub Issue 作为任务执行。Issue 的标题、正文、标签和评论会自动加入任务内容。

```bash
# 指定 Issue 编号执行
takt '#6'
takt --issue 6

# 指定 Issue 和 workflow
takt '#6' --workflow dual
```

**要求：** [GitHub CLI](https://cli.github.com/)（`gh`）必须已安装并完成认证。

## 任务管理命令

任务管理使用 `.takt/tasks.yaml` 批量处理任务，并在 `.takt/tasks/{slug}/` 中保存任务目录。完整说明请参阅[任务管理](./task-management.zh-CN.md)。

### `takt add`

通过 AI 对话完善要求，然后将任务加入 `.takt/tasks.yaml`：

```bash
# 通过 AI 对话完善要求，然后加入任务
takt add

# 从 GitHub Issue 添加任务（Issue 编号会反映在分支名中）
takt add '#28'

# 指定排队任务使用的 workflow
takt add -w default

# 根据 PR 审查评论创建任务
takt add --pr 123
```

`-w, --workflow <name or path>` 设置任务保存的 workflow；`--pr <number>` 根据 PR 审查评论创建任务。

GitHub PR、Issue 正文和各类评论中的 Markdown 图片与 HTML `<img src>` 会自动成为任务附件。PR 正文包含 GitHub 附件图片时，即使没有审查评论也能注册。成功的图片引用保持原语法，并在其后追加 `[Image #N]`，路径列在 `order.md` 的 `## 添付画像` 节中。

```bash
takt add --pr 123 -w default
takt add --issue 28 -w default
takt --pipeline --pr 123 -w default
takt --pipeline --issue 28 -w default
```

只下载 GitHub 附件 URL。PNG、JPEG、GIF、WebP 必须通过 Content-Type 和 magic bytes 检查，每张图片上限为 10 MiB。获取、验证或临时保存失败时，警告并跳过该图片，继续注册或执行；复制到 task spec 失败不在此继续执行保证内。优先使用已认证的 `gh` 凭据，但某些环境仅靠令牌认证无法获取私有附件，不保证成功。保存和执行时的路径参阅[任务管理](./task-management.zh-CN.md#自动附加-github-pr-和-issue-图片)。

### `takt run`

执行 `.takt/tasks.yaml` 中所有待处理任务：

```bash
takt run

# 忽略 workflow max_steps，直到其他停止条件出现
takt run --ignore-exceed
```

不使用 `--ignore-exceed` 时，达到 workflow `max_steps` 的任务会以 `exceeded` 状态停止，并在 `.takt/tasks.yaml` 中保存重试元数据。使用该选项只忽略迭代限制，不写入 exceeded 重试元数据。

### `takt watch`

监视 `.takt/tasks.yaml`，作为常驻进程自动执行新任务：

```bash
takt watch

# 忽略 workflow max_steps，不将任务标记为 exceeded
takt watch --ignore-exceed
```

`takt watch --ignore-exceed` 与 `takt run --ignore-exceed` 相同：忽略 workflow 的 `max_steps` 迭代上限，不在 `.takt/tasks.yaml` 写入 exceeded 重试元数据。watch 持续运行到 Ctrl+C，并按配置的 `concurrency` 执行新任务；启动时将中断的 `running` 任务标记为 `failed`，退出时不输出任务汇总、run 通知音或 Slack run 汇总。

### `takt caccia`

等待 CodeRabbit 并处理现有 GitHub PR 中未解决的审查线程。每轮在临时 clone 中运行配置的 Caccia workflow，将判断报告写入 `.takt/runs/`，push 修复，只解决本轮判断过的 CodeRabbit 线程，再等待对该 commit 的审查。不处理人工发起的审查线程，也不回复审查评论。限额通知给出的重试时间早于原等待期限时，到达该时间后通过 `@coderabbitai review` 评论请求一次审查。

```bash
takt caccia 123
```

运行中显示审查等待、持续轮询、未解决线程数、临时 clone 创建、push 的 commit、已解决线程、轮数及上限，以及每轮后的复审等待。workflow 标题、step、流式输出和状态使用与普通 `takt run` 相同的显示形式。

必须指定 PR 编号，并使用已认证的 GitHub CLI（`gh`）。CodeRabbit 未解决线程清零时退出码为 `0`；非 GitHub、等待期限内没有审查、达到轮数上限或执行失败时以非零状态退出。达到轮数上限时显示剩余线程数。

`takt merge` 和 `takt caccia` 在临时 clone 中进行的 Git fetch/push 使用用户通常的 Git 配置和认证。

`wait_timeout_ms` 是初次审查及每次 push 后复审的等待期限，重新请求也包含在内。限额通知的重试时间早于期限时，到达该时间后请求一次；等于或晚于期限时立即跳过。收到限额通知后，到期仍未完成也会跳过。未收到限额通知时，初次等待超时会跳过，push 后等待超时则报错。本命令在跳过或出错时以非零状态退出。

### `takt list`

列出任务分支并执行操作：

```bash
# 交互式查看任务分支
takt list

# CI/脚本使用非交互模式
takt list --non-interactive
takt list --non-interactive --action diff --branch takt/my-branch
takt list --non-interactive --action delete --branch takt/my-branch --yes
takt list --non-interactive --format json
```

`--action` 接受 `diff`、`sync`、`try`、`merge` 或 `delete`。非交互模式下，除 `delete` 外的操作仍需要 `--branch`。交互模式中的 **Merge from root** 会将根仓库 HEAD 合并到任务分支，并使用 AI 辅助解决冲突。

`takt list --non-interactive --action delete` 的 `--status <status...>` 可指定一个或多个状态，允许值为 `pending`、`completed`、`failed`、`exceeded` 和 `pr_failed`。不能指定 `running`，因为运行中的任务不能删除。`--goal <goalId>` 只选择属于指定目标的任务。仍可使用 `--branch <branch>`，单独指定时只选择 `completed` 任务。

必须至少指定 `--status`、`--goal` 或 `--branch` 中的一个。不指定筛选条件时，命令报错退出且不删除任何内容。省略 `--yes` 时，显示匹配任务的名称、状态、分支和目标列表，然后正常退出，不执行删除。只有指定 `--yes` 才会删除。配合 `--format json` 可返回 JSON 格式的预览列表，JSON 输出包含 `goal_id`。

删除范围与交互列表中的删除相同，包括任务的工作 clone、worktree 会话文件、clone 元数据、分支和 `.takt/tasks.yaml` 中的记录。配置为 `worktree: false` 的任务会保留记录的分支和工作区中的修改。对于 `worktree` 设置为 `true` 或路径字符串且未记录 `worktree_path` 的任务，无论任务状态或分支是否已合并，都会保留记录的分支。如果该分支仍有 clone 元数据，则仍会清理对应 clone 和元数据。

```bash
# 先确认匹配列表，再执行删除
takt list --non-interactive --action delete --status failed pr_failed
takt list --non-interactive --action delete --status failed pr_failed --yes

# 以 JSON 查看预览列表
takt list --non-interactive --action delete --status failed pr_failed --format json
```

在交互模式中，**Delete selected…** 会打开复选列表，只显示非运行中的任务。按 Space 切换选择，按 Enter 确定，然后只需进行一次显示所选数量的删除确认。未选择任务、取消选择或拒绝确认时不会删除任何任务，并返回菜单。每个任务使用与单独 **Delete** 相同的清理流程，包括分支和 merge 任务的克隆；配置为 `worktree: false` 的任务，以及 `worktree` 设置为 `true` 或路径字符串但未记录 `worktree_path` 的任务，无论状态或分支是否已合并，都会保留记录的分支。如果该分支仍有 clone 元数据，则仍会清理对应 clone。某个任务删除失败后仍会继续处理其余任务，最后以 `Deleted M of N tasks.` 显示成功数和所选总数。**All Delete** 和单独 **Delete** 保持原有行为。

#### 咨询运行中的任务

在 `takt list` 中，**Stop** 经确认后请求停止一个运行中的任务。worker 自行中断并决定最终状态。**Mark as failed** 只修改任务状态，不会停止 worker。

在 `takt list` 中选择带有 worktree clone 的运行中任务后，会打开普通 assistant 对话，并将该任务作为 `/tell` 的初始目标。对话中可以查看其他任务、讨论新任务，并使用 `/go` 执行或保存。`/tell` 会显示任务名称、workflow、当前 step 和指令，确认后只向确认时选中的任务写入。没有交互式终端或无法取得确认时不会发送指令，并会显示原因；`/cancel` 会关闭对话或取消待处理操作。

`/tell` 只列出 TAKT 管理的有效 worktree clone 中运行的任务。打开选择界面后还会再次确认目标，因此在此期间结束的任务不会收到指令。

### 任务目录工作流（创建 / 运行 / 验证）

1. 运行 `takt add`，确认 `.takt/tasks.yaml` 中出现待处理记录。
2. 打开生成的 `.takt/tasks/{slug}/order.md`，按需补充详细规格和引用。
3. 运行 `takt run` 或 `takt watch`，执行 `tasks.yaml` 中的待处理任务。
4. 在 `.takt/runs/{run}/reports/` 中检查输出；实际 run slug 以 `tasks.yaml` 的 `run_slug` 为准。

## Pipeline 模式

指定 `--pipeline` 会启用非交互 pipeline 模式：自动创建分支、执行 workflow、commit 并 push，适合 CI/CD 自动化。

```bash
# pipeline 模式执行任务
takt --pipeline --task "Fix bug"

# 执行并自动创建 PR
takt --pipeline --task "Fix bug" --auto-pr

# 关联 Issue
takt --pipeline --issue 99 --auto-pr

# 指定 workflow 和分支
takt --pipeline --task "Fix bug" -w magi -b feat/fix-bug

# 指定创建 PR 的仓库
takt --pipeline --task "Fix bug" --auto-pr --repo owner/repo

# 只执行 workflow，跳过创建分支、commit 和 push
takt --pipeline --task "Fix bug" --skip-git

# CI 最小输出
takt --pipeline --task "Fix bug" --quiet
```

pipeline 模式不会自动创建 PR，除非指定 `--auto-pr`。在 GitHub Actions 中使用 TAKT 时，请参阅 [takt-action](https://github.com/nrslib/takt-action)。

## 工具命令

### 交互式选择 workflow

不带任务参数运行 `takt` 可交互选择 workflow：

```bash
takt
```

### `takt eject`

将 builtin workflow/persona 复制到本地以便定制：

```bash
# 复制到项目 .takt/ 以定制
takt eject

# 复制到 ~/.takt/（全局）
takt eject --global

# 复制指定 facet
takt eject persona coder
takt eject instruction plan --global
```

`eject` 的 facet 类型使用单数：`persona`、`policy`、`knowledge`、`instruction`、`output-contract`；`takt catalog` 使用复数形式。

### `takt workflow`

初始化和验证自定义 workflow：

```bash
# 在项目 .takt/workflows/ 创建最小 scaffold
takt workflow init sample-flow

# 在 ~/.takt/ 创建 faceted scaffold
takt workflow init review-flow --template faceted --global

# 按名称或路径验证 workflow
takt workflow doctor sample-flow
takt workflow doctor .takt/workflows/sample-flow.yaml

# 检查 workflow 的配置与解析来源
takt workflow inspect sample-flow
takt workflow inspect .takt/workflows/sample-flow.yaml
```

`takt workflow inspect` 按运行时相同的解析（包括 `--auto-strategy`）报告 workflow 的配置以及每个解析值的来源。

### `takt clear`

清除 agent 对话 session（重置状态）：

```bash
takt clear
```

### `takt export-cc`

将 builtin workflow/persona 部署为 Claude Code Skill：

```bash
takt export-cc
```

### `takt export-codex`

将 TAKT skill 文件部署为 Codex Skill（`~/.agents/skills/takt/`）：

```bash
takt export-codex
```

该命令部署 `SKILL.md`、`references/`、`agents/`、`workflows/` 和 `facets/`。

### `takt catalog`

列出各层可用 facet：

```bash
takt catalog
takt catalog personas
```

`catalog` 的 facet 类型参数使用复数：`personas`、`policies`、`knowledge`、`instructions`、`output-contracts`；`takt eject` 使用单数形式。

### `takt prompt`

预览每个 step 和阶段组装后的 prompt：

```bash
takt prompt
takt prompt default
```

### `takt reset`

重置设置：

```bash
# 重置全局配置为 builtin 模板（会备份原文件）
takt reset config

# 重置 workflow 分类为 builtin 默认值
takt reset categories
```

### `takt metrics`

显示分析指标：

```bash
# 显示审查质量指标（默认最近 30 天）
takt metrics review

# 指定时间范围
takt metrics review --since 7d
```

### `takt repertoire`

管理来自 GitHub 的外部 TAKT repertoire package：

```bash
# 从 GitHub 安装 package
takt repertoire add github:{owner}/{repo}@{ref}

# 从默认分支安装
takt repertoire add github:{owner}/{repo}

# 列出已安装 package
takt repertoire list

# 删除 package
takt repertoire remove @{owner}/{repo}
```

已安装的 package 保存在 `~/.takt/repertoire/`，其 workflow/facet 会出现在 workflow 选择和 facet 解析中。同名 workflow 的解析顺序为 `.takt/workflows/` → `~/.takt/workflows/` → builtins；repertoire workflow 通过 `@{owner}/{repo}/{workflow-name}` 显式引用。

### `takt telemetry`

管理有效 `auto_routing` 下使用的本地路由事件记录。决策以 NDJSON 写入 `.takt/events/`，TAKT 不会上传这些记录。

```bash
# 查看本地路由记录状态
takt telemetry status

# 启用本地路由记录
takt telemetry enable

# 禁用本地路由记录
takt telemetry disable
```

### `takt resume`

为当前项目目录中最近一次中止或失败的直接（one-shot）运行显示交互菜单（Requeue / Retry / Instruct / View reports / Cancel）。worktree/clone 运行不符合条件；恢复执行会将报告写入新的 run 目录。

```bash
takt resume
```

### `takt purge`

清理旧的分析事件文件：

```bash
# 清理超过 30 天的文件（默认）
takt purge

# 指定保留天数
takt purge --retention-days 14
```

### `takt merge`

`merge-review-fix` 和 `merge-review-fix-simple` 在 CI 完成后发现 `CONFLICTING` 时，会重新同步 base 分支并按需解决冲突。初次同步和重新同步均在无冲突时跳过完整审查，依次进行 push、Caccia、新 HEAD 的 CI 等待和合并判断；AI 解决冲突时，每次 push 前都先审查并修复。只有 `BEHIND` 时不重新同步，按现有审查和合并条件尝试合并。重新同步上限为 `max(2, 运行时并行数 - 1)`：并行数 2 或 3 时为 2 次，4 时为 3 次，不计初次同步。运行时并行数（包括 CLI `--concurrency`）保存在任务中，Requeue 和 Retry 继续使用。达到上限仍冲突时，在 PR 评论原因并以 ABORT 结束。已使用的 CI 修复和重跑次数在重新同步后继续保留。

本命令为目标 PR 启动 workflow。指定编号时只处理该 PR，并忽略筛选条件。省略编号时，先按创建顺序获取所有分页中的 open PR 编号，再读取每个 PR 的详情，处理满足条件的 PR 后退出。读取详情前已关闭的 PR 会排除。

只审查 CI 已成功的 PR 时，明确指定 `merge-review-ci`：

```bash
takt merge 123 --workflow merge-review-ci
takt merge --workflow merge-review-ci
takt merge --workflow merge-review-ci --include-forks
```

如果只需要审查和评价评论，不修改代码、commit、push 或合并，在现有项目配置 `.takt/config.yaml` 中设置：

```yaml
caccia:
  enabled: false
```

指定编号和批量处理都会先检查现有 `pr_status`。所有检查必须完成并成功；`SUCCESS`、`NEUTRAL` 和 `SKIPPED` 视为成功。未完成、失败或尚无检查时，不进行 AI 审查、Caccia 或评价评论，立即以 `COMPLETE` 结束。此预检不等待、不重试，也无需新配置或 CLI 选项。成功时，通过 `workflow_call` 调用现有 `merge-review`，沿用后续 CI 检查和 `TAKT evaluation: approved={true|false}. {reason}` 格式的评论。fork 的筛选和威胁检查保持不变：批量包含 fork 需要 `--include-forks`，指定编号只跳过筛选条件，仍进行威胁检查，拒绝时保留原有停止评论。其他合并 workflow 和默认 workflow 不变。

`merge-prepare` 执行与 `merge-review-fix-simple` 相同的准备流程，等待 CI 后正常结束，不进行合并。任务完成结果通过 `mergeOutcome` 区分准备完成、已合并和未解决，仅成功发布失败评论不算成功。属于目标的合并任务在 push 后将原仓库的目标分支安全地 fast-forward；分支分歧或正在检出时不修改，并报告情况。

只接受一个位置参数：纯十进制数字作为 PR 编号，其他文本作为 AI 筛选条件。指定编号时忽略筛选条件和 AI 判断，只处理该 PR。指定文本时，先应用现有 CLI 条件或 `merge.where` 配置以及 draft/fork 排除规则，再由 AI 判断剩余候选。判断材料包括标题、正文、标签、head/base 分支名称和全部变更文件路径，不包括差异正文或审查评论。只指定文本时保留配置中的筛选条件。

所有候选均返回有效的结构化判断后，显示选中的 PR 编号及理由和排除的 PR 编号，无需确认即可执行选中的 PR workflow。判断缺失或无效、提供商错误、材料获取失败或文件列表不完整时，不启动任何 PR workflow，并以非零退出码结束。候选或选中结果为空时，处理数和合并数均为 0，退出码为 0。处理数和实际合并数的显示保持原有含义。

可使用 `--author`、可重复的 `--label`（所有标签均须匹配）、`--base`、`--head`（支持 `*` 通配符）、`--managed-by-takt`、`--include-draft` 和 `--include-forks`。默认排除 draft 和 fork；后两个选项分别将其包含。任一 CLI 筛选条件都会替换全部配置筛选条件；仅指定 `--workflow` 时保留配置条件。workflow 按 CLI、`merge.workflow`、`merge-review-fix-simple` 的顺序选择。每个 PR 使用独立 clone，一个 PR 失败不会停止其他 PR；报告保留在原仓库的 `.takt/runs/`。

默认使用 `merge-review-fix-simple` workflow：先同步 PR 与 base 分支；无冲突时跳过完整审查并进入 push。AI 解决冲突后，先运行 gather，再由一个只读 reviewer 使用动态 facet 审查，通过独立 step 裁定问题、规划并修复、验证完成情况及重新审查。初次同步和重新同步均遵循此条件。此后与 `merge-review-fix` 相同，push 后执行明确的 Caccia effect，等待返回 head 的 CI，检查 CHANGES_REQUESTED 后再合并。需要并行审查时，可指定 `--workflow merge-review-fix`。不指定 PR 编号时，默认同时处理 2 个 PR；`merge.concurrency` 可更改默认值，`--concurrency` 可覆盖本次运行。指定编号时只处理该 PR。

合并 builtin 明确执行 Caccia：`merge-review` 按 `review → caccia → wait_ci → 评价评论` 执行，`merge-review-fix` 和 `merge-review-fix-simple` 按 `sync → commit_and_push → caccia → wait_ci → merge_pr` 执行。初次同步和重新同步均遵循相同条件：无冲突时跳过完整审查，直接进入 push → Caccia → 返回 head 的 CI 等待；AI 解决冲突后，必须先完成审查和修复，再执行 `commit_and_push`。`success` 与 `skipped` 继续等待返回 head 的 CI。`limit` 评论未解决线程数后以 ABORT 结束，不合并；执行错误评论 `error` 后以 ABORT 结束。Git push 本身不会启动 Caccia。PR 发布后的自动 Caccia 遵循[配置参考](./configuration.md#caccia-review-loop)中的启用条件、排除条件和执行顺序。

`merge-review-fix` 和 `merge-review-fix-simple` 在每次 CI 确定失败后，使用失败检查、run/attempt/job 引用、日志内容、PR 累计差异及相关代码进行调查。仓库缺陷（包括不稳定测试及 main 上也存在的失败）在当前 PR 工作树中根本修复，经只读审查后执行 push → Caccia → CI，最多两轮。只有证据证明是外部原因时才允许重跑一次；该预算独立于修复轮数，两轮修复后仍可使用。重跑后等待同一 HEAD 的新 attempt，并重新检查所有检查及既有合并条件。证据不足、两轮修复后仍有缺陷、修复审查 REJECT 或重跑失败时，将次数、最后失败的检查及引用、调查要点评论到 PR，然后 ABORT。调查和修复报告保留在 run 中。CI 首次通过时不执行恢复流程，CI timeout 时评论后以 ABORT 结束，`merge-review` 仍只发表评论。GitHub Actions 日志及重跑权限不足、Provider 不支持时会明确报告。

GitLab 支持指定 MR 编号和批量选择。Caccia 返回原因是 `github_unavailable` 的 `skipped`，然后 workflow 等待返回 head 的 CI。合并方式和 head 限制仍不受支持，使用这些参数的合并操作会失败。仅完成 CI 等待不计为合并成功。

每个 PR 的合并任务都会显示在 `takt list`。隔离 clone 与普通任务使用相同的 `worktree_dir`：默认位于 `../takt-worktrees`，父目录不可写时使用现有的 `.takt/worktrees` 后备位置。失败或冲突时会保留 clone 及 Git 合并状态，以便检查。再次运行 `takt merge` 会创建新任务和隔离 clone，并保留失败的任务及 clone。要继续原有任务，请在 `takt list` 中使用 **Requeue**；要修改指令后继续，请使用 **Retry**。继续执行时会重新核对 PR 身份和 fork 风险。同一 PR 的合并任务正在运行或等待执行时，会阻止新任务启动及失败任务继续执行。准备或合并成功后删除 clone。AI 可修改与冲突相关的源码、测试和 lockfile；TAKT 暂存本次修改，并保留此前未暂存或未跟踪的用户改动。

无论指定编号、批量处理还是自动启动，fork PR 都在主 workflow 前进行威胁检查。同一仓库的 PR 跳过此检查。首先检查 clone 中危险的 Git 配置键，以及累计差异中新增或更改的指令文件和 CI 定义。通过后，AI 在原仓库的项目根目录评估一次差异，并返回结构化判断。差异正文和变更文件列表作为不可信数据传入。

发现危险配置、更改或 AI 判定可疑的修改时，在 PR 评论检测内容或修改位置及原因，然后停止。差异超过 `merge.threat_check_max_diff_bytes`（默认 200,000 UTF-8 字节），或无法取得有效结构化判断时，不自动判断，而是评论请求人工确认。批量处理也不等待交互输入。

命令显示处理数、实际合并数和准备完成数。workflow 以 `COMPLETE` 结束视为成功，以 `ABORT` 结束视为失败（`unresolved`）。成功时，结束时 PR 已合并则为 `merged`，否则为 `prepared`。全部 workflow 成功时退出码为 0，存在未解决或失败时为 1，没有目标时为 0。

```bash
takt merge --concurrency 4
takt merge 123
takt merge "仅文档变更"
```
