# TAKT

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./assets/takt-logo-dark.svg">
    <img src="./assets/takt-logo.svg" alt="TAKT 徽标" width="480">
  </picture>
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/takt"><img src="https://img.shields.io/npm/v/takt?label=npm" alt="npm 版本"></a>
  <a href="https://github.com/nrslib/takt/stargazers"><img src="https://img.shields.io/github/stars/nrslib/takt?logo=github&label=stars" alt="GitHub stars"></a>
  <a href="https://github.com/nrslib/takt/actions/workflows/ci.yml"><img src="https://github.com/nrslib/takt/actions/workflows/ci.yml/badge.svg?branch=main" alt="CI"></a>
  <a href="../LICENSE"><img src="https://img.shields.io/github/license/nrslib/takt" alt="许可证"></a>
  <a href="https://discord.gg/R2Xz3uYWxD"><img src="https://img.shields.io/badge/dynamic/json?label=discord&query=approximate_member_count&url=https%3A%2F%2Fdiscord.com%2Fapi%2Fv10%2Finvites%2FR2Xz3uYWxD%3Fwith_counts%3Dtrue&suffix=%20members&logo=discord&logoColor=white&color=5865F2" alt="Discord 成员数"></a>
</p>

<p align="center">
  <a href="../README.md">English</a> |
  <a href="./README.ja.md">日本語</a> |
  <a href="./README.zh-CN.md">简体中文</a>
</p>

<p align="center">
  <a href="https://nrslib.github.io/takt/#tutorial">
    <img src="./assets/tutorial-preview.gif" alt="展示描述任务、将任务加入队列并由多个 AI 智能体执行的 TAKT 教程预览" width="720">
  </a>
</p>

**不再日夜盯着 AI 编码智能体。**

TAKT 是一个开源 CLI，可将 AI 编码智能体变成可重复的开发工作流。你可以在 YAML 中定义规划、实现、审查、修复循环、人工检查点、权限和输出契约，然后在隔离的 worktree 中执行任务并保留可追踪的日志。

TAKT 为每个 step 分配角色、上下文和转移规则，由 workflow 管理编码工作以及向下一阶段的转移。

![TAKT 控制 AI 编码智能体工作流](./assets/description/01-hero.png)

- 将规划 → 实现 → 审查 → 修复循环定义为明确的 workflow step
- 通过 step 专属的 persona、policy、knowledge、instruction 和 output contract 保持上下文聚焦
- 在隔离的 worktree 中执行排队任务，并在之后查看日志和报告
- 使用 Claude Code、Claude SDK、Codex SDK、OpenCode SDK、Pi SDK、官方 DeepSeek Harness SDK、Cursor、GitHub Copilot CLI 或 Kiro 作为 provider

**T**AKT **A**gent **K**oordination **T**opology 通过审查循环、prompt 管理和按 step 划分的权限来编排多个 AI 智能体。

先和 AI 对话描述需求，再将需求加入任务队列，最后运行 `takt run`。YAML workflow 文件定义规划、实现、审查和修复循环，各智能体按照分配的角色、权限和上下文工作。

TAKT 主要用于 AI 编码工作流，但同样适用于任何需要多个 AI 智能体协作，或可以通过审查、判断和反馈循环提高质量的任务。

TAKT 本身也是用 TAKT 开发的（dogfooding）。

## 为什么选择 TAKT

AI 编码智能体不会自动形成稳定的开发流程。在长时间工作中，它们可能忘记指令、积累被污染的上下文、混淆实现与审查职责，还会迫使人类反复提出相同的反馈。

把更多规则写入 prompt、`CLAUDE.md` 或 skill 会有所帮助，却不能真正强制流程；规则是否被遵守仍取决于智能体自身的行为。

TAKT 按照 workflow 中定义的阶段控制智能体的工作。每个 step 获得自己的 persona、policy、knowledge、instruction 和 output contract。workflow 指定实现、审查、修复和再次审查的顺序，以及需要修复时返回的阶段。把职责、知识和限制分开，只向当前 step 提供所需内容，可以避免上下文膨胀并提高任务质量。

审查不会被静默跳过。发现问题后，工作会回到修复 step；需要时也可以请求人工判断。任务在隔离的 worktree 中运行，每个 step 都留下日志和报告，因此从任务到 PR 的路径可以追溯。

TAKT 将这些环节组织为由角色、阶段、判断和反馈循环组成的可复用智能体流程；开发流程因此不依赖人类持续介入，保持可审查、可复现。

## Director Web UI

在支持语音输入的浏览器中，可以口述聊天内容，确认后再发送。与 Manager 对话时也可以创建目标提案。在 Goals 的「登録案」中可以查看 Director 和各个 Manager 的提案。

TAKT 提供 Web 界面，可以在浏览器中提出开发需求并查看进度。Director 负责协调多个项目。

先在 Chat 中告诉 Director 你想实现什么，例如「为 CLI 的 `list` 命令添加 JSON 输出」。这就是开发目标。明确范围和验收条件后，打开目标提案窗口（「ゴール案を作成」），点击「作成を依頼」。在 Goals 中确认 Director 整理的提案并点击「承認」，即可将工作交给负责的 Manager。

工作开始后，你还可以回到同一个对话询问：「现在有什么问题需要我回答吗？」

<p align="center">
  <img src="./assets/director/chat-en.png" alt="Director 在对话中指出需要用户回答的问题，并说明审查意见的处理进展" width="840">
</p>

*截图使用示例数据，界面中的日文标签已译成英文。*

Manager 决定实现目标所需的任务，Worker 按照工作流执行。示例中的编辑器团队正在修复审查发现的问题。如果根据已确认的需求就能回答问题，Director 会代你答复。像是否更改 CLI 的默认输出这类需要你决定的问题，会出现在 Inbox 中。

Board 上的三个项目中，只有 CLI 的目标在等待回复。点击 **Awaiting answer**（日语界面中显示为「回答待ち」）可以在 Inbox 中打开问题。运行中任务名称旁的箭头会打开 Agents，查看当前步骤和日志。

<p align="center">
  <img src="./assets/director/board-en.png" alt="Board 显示正在处理审查意见的编辑器、等待回复的 CLI 和等待合并的 SDK" width="840">
</p>

安装 TAKT 并配置提供方后，运行 `takt ui`，并打开终端显示的网址（默认为 `http://127.0.0.1:20525`）。首次为某个 Git 仓库提出需求时，请把仓库的绝对路径告诉 Director。详见 [Web UI 指南（日语）](../web-ui/README.md#director)和 [Director 使用指南](./director.zh-CN.md)。

## 5 分钟试用

请在至少有一个 commit 的 Git 仓库中运行：

```bash
npm install -g takt

# 安装默认 provider（claude-sdk）的 SDK
takt install claude-sdk

# 与 AI 对话描述任务，使用 /go，然后选择“加入任务队列”
takt

# 在隔离的 worktree 中执行排队任务
takt run

# 查看 diff、合并、重试、重新排队或删除任务分支
takt list
```

首次运行时，请在 `~/.takt/config.yaml` 中配置 provider，或使用[配置](#配置)中列出的 API key 环境变量。`claude-sdk`、`codex`、`opencode`、`pi` 和 `deepseek-harness` 等 SDK provider 在 Node.js 中运行，使用前需执行一次 `takt install <provider>`。基于 CLI 的 provider 需要对应的外部 CLI。

## CodeRabbit 审查循环

对 GitHub PR 执行 `takt caccia <PR编号>`，即可等待 CodeRabbit 审查，并在隔离 clone 中处理未解决的 bot 讨论。每轮处理都会保存判断报告。

合并 workflow 通过 `caccia` effect 执行同一循环。`caccia.enabled` 控制 effect 是否等待 CodeRabbit，默认禁用。启用后，worktree 任务的 `auto_pr` 和 Pipeline 的 `--auto-pr` 成功发布 PR 后也会执行循环。仅执行 Git push 不会启动循环。排除条件和执行顺序请参阅[配置指南](./configuration.zh-CN.md)，操作方法请参阅 [CLI 参考](./cli-reference.zh-CN.md#takt-caccia)。

### 视频教程

请按照[文字教程](./tutorial.zh-CN.md)完成以下实践操作：

| 第 1 章 | 第 2 章 |
|---------|---------|
| [![观看 TAKT 视频教程第 1 章](https://i.ytimg.com/vi/HUcFFvOy39I/hqdefault.jpg)](https://youtu.be/HUcFFvOy39I) | [![观看 TAKT 视频教程第 2 章](https://i.ytimg.com/vi/UIlM2iM-rmA/hqdefault.jpg)](https://youtu.be/UIlM2iM-rmA) |

## TAKT 与普通 AI 编码智能体的区别

| 普通 AI 编码智能体 | TAKT |
|------------------|------|
| 由 prompt 要求智能体遵守流程 | 由 YAML workflow 管理流程 |
| 审查步骤可能被忘记或跳过 | 审查和修复循环是明确的转移 |
| 一个很长的上下文不断增长 | 每个 step 只获得所需上下文 |
| 实现和审查职责容易混淆 | persona、权限和 output contract 分离职责 |
| 需要靠记忆重新创建同一流程 | workflow 可复用、可审查、可版本化 |

## 要求

TAKT 需要 Node.js `>=22.22.0` 和 Git `>=2.38`（目标完成判定使用 `git merge-tree --write-tree` 比较 tree）。

所选 provider 决定是否需要外部 CLI，或者是否只用 Node.js 即可通过 TypeScript SDK 运行。

默认 provider 是使用 Claude Agent SDK 的 `claude-sdk`。`claude` 是 `claude-sdk` 的别名。

如需继续使用 Claude Code CLI，请选择 `claude-headless`。权限 profile 应移到所选 provider 名称；默认 provider 已改为 `claude-sdk`，旧的 `provider_profiles.claude` 设置可能不再生效。以旧 `claude` 名称保存的 session 会重新开始。迁移详情见[权限解析优先级](./configuration.zh-CN.md#权限解析优先级)。

以下 provider 通过 SDK 运行，不需要 CLI。SDK 不随 TAKT 分发，使用前需执行一次 `takt install <provider>`，更新 TAKT 后需执行 `takt update`。在终端中，缺少 SDK 时 TAKT 会询问是否安装；在 CI 等非交互环境中，请提前安装。详情请参阅[管理 SDK 的安装与更新](./cli-reference.zh-CN.md#托管sdk的安装与更新)。

- `claude-sdk` — `@anthropic-ai/claude-agent-sdk`
- `codex` — `@openai/codex-sdk`
- `pi` — `@earendil-works/pi-coding-agent`

`deepseek-harness` 使用官方 TypeScript SDK 和对应的 runtime。需要 Node.js 24.22.3 或更高的 24.x 版本，或者 Node.js 26.13.1 或更高版本。请先将 Node.js 更新到受支持的版本，再运行 `takt install deepseek-harness` 安装，或者运行 `takt update deepseek-harness` 更新已安装的 SDK。支持 glibc `>= 2.28` 的 Linux x64/arm64、macOS arm64 `>= 14.0` 和 Windows x64。runtime 退出后无法恢复 session 历史，请启动新的 TAKT session/run。认证、工具、权限、迁移与恢复步骤请参阅[配置指南](./configuration.zh-CN.md#deepseek-harness-deepseek-harness)。

更换 Node.js 版本后，请运行 `takt daemon stop` 停止当前的 daemon。使用新版 Node.js 打开 Manager 或 Director 即可重新启动 daemon。常驻 daemon 请通过 `takt daemon --resident` 重新启动。在 macOS arm64 上使用 DeepSeek Harness 时，请使用官方发行的 Node.js 和通过 npm 安装的 TAKT。Nix 版无法启动 DeepSeek runtime。

以下 provider 需要外部 CLI：

- `opencode` — [OpenCode v2](https://opencode.ai/) CLI，还需运行 `takt install opencode` 安装 SDK。
- `claude-headless` — [Claude Code](https://claude.ai/code)
- `claude-terminal` — 在交互式终端会话中驱动 [Claude Code](https://claude.ai/code)，还需要 [`tmux`](https://github.com/tmux/tmux)
- `copilot` — [GitHub Copilot CLI](https://docs.github.com/en/copilot/github-copilot-in-the-cli)
- `cursor` — [Cursor Agent](https://docs.cursor.com/)
- `kiro` — 需要 [Kiro CLI](https://kiro.dev/docs/cli/headless/) 3.5.0 或更高版本。TAKT 使用 V3 引擎，打开 V2 保存的对话时会开始新会话。
- `devin` — [Devin CLI](https://devin.ai/)

可选工具：

- [GitHub CLI](https://cli.github.com/)（`gh`）— 用于 `takt #N` GitHub Issue 任务
- [GitLab CLI](https://gitlab.com/gitlab-org/cli)（`glab`）— GitLab Issue/MR 集成（根据 remote URL 自动检测）
- Java 17 或更高版本（`PATH` 上的 `java`）— 在形式规范模式下运行 `/verify` 的模型检查阶段（`quint verify` 与 Alloy Analyzer）时需要。Quint CLI 本身随 TAKT 一起提供；首次运行时会下载的内容请参阅[形式规范验证](./formal-verification.zh-CN.md)

> **关于 OAuth：** 是否可以使用 OAuth 取决于 provider 和使用场景。使用 TAKT 前请查看各 provider 的服务条款。

## 快速开始

### 安装

```bash
npm install -g takt
takt install claude-sdk   # codex、opencode、pi、deepseek-harness 同样需要安装
```

使用 Nix flakes：

```bash
nix run github:nrslib/takt
nix profile install github:nrslib/takt
```

Nix 包只安装 TAKT CLI 本身。外部 CLI provider、`git` 以及 `gh`/`glab` 仍需单独安装，并按[要求](#要求)放在 `PATH` 中或另行配置。

### 与 AI 对话并加入任务队列

```text
$ takt

Select workflow:
  ❯ 🎼 default (current)
    📁 🚀 Quick Start/
    📁 🛠️ Development/
    📁 🔍 Review/

> Add user authentication with JWT

[AI clarifies requirements and organizes the task]

> /go

Proposed task:
  ...

What would you like to do?
  ❯ Save as Task           # ← 常规流程与初始选项
    Create Issue
    Execute here now
    Continue editing
```

选择 `Save as Task` 会将任务保存到 `.takt/tasks/`。运行 `takt run` 后，TAKT 创建隔离的 worktree，执行 workflow（plan → implement → review → fix 循环），结束后询问是否创建 PR。

`Create Issue` 会在创建前询问 `Save as a task too? [Y/n]`。Y 或 Enter 会创建 Issue，并继续原有的任务保存和 worktree 设置流程。n 只创建 Issue。Esc 不创建任何内容，并返回同一个菜单。`--pr` 会话不显示 Issue 选项。

在普通 assistant 对话中，可以使用 `/issue 123` 或 `/issue 12 34` 替换当前引用的 Issue，并继续同一个对话。之后的消息和 `/go` 会使用获取到的 Issue 内容。

在普通交互 TUI、manager 和 director 中，可以使用 `/skill:<工具>:<技能名>` 加载 Claude、Codex 或 OpenCode 的技能。按 Tab 可补全工具名和技能名。参阅 [TUI 中的技能展开](./cli-reference.zh-CN.md#tui-中的技能展开)。

```bash
# 执行排队任务
takt run

# 也可以从 GitHub Issue 加入任务
takt add '#6'
takt add '#12'

# 执行所有待处理任务
takt run
```

> **选择“Execute here now”：** 先说明此 TUI 在 workflow 结束前不可用，通常应保存任务后用 `takt run` 执行。确认默认是 No（`[y/N]`）：只有 y 会进入原有的执行流程，直接在当前目录运行，不创建 worktree 隔离。N、Enter 或 Esc 不执行任务，并保留选中位置返回菜单。在菜单中按 Esc 则返回对话输入。

### 管理结果

```bash
# 查看任务分支，并进行合并、重试、重新排队、请求停止、强制失败或删除
takt list
```

**Stop** 请求停止一个运行中的任务，由 worker 自行中断并决定最终状态。**Mark as failed** 只修改状态，不会停止 worker。

## 工作原理

TAKT 的名称来自德语 “Takt”，意为节拍或指挥棒的一击；指挥家用它来让乐团保持同步。TAKT 在面向用户和实现的术语中都统一使用 **workflow** 与 **step**。

workflow 由一系列 step 定义。使用 `steps`、`initial_step` 和 `max_steps`。每个 step 指定 persona（由谁执行）、权限（允许做什么）以及规则（接下来做什么）。最小示例：

```yaml
name: plan-implement-review
initial_step: plan
max_steps: 10

steps:
  - name: plan
    persona: planner
    edit: false
    rules:
      - condition: Planning complete
        next: implement

  - name: implement
    persona: coder
    edit: true
    required_permission_mode: edit
    rules:
      - condition: Implementation complete
        next: review

  - name: review
    persona: reviewer
    edit: false
    rules:
      - condition: Approved
        next: COMPLETE
      - condition: Needs fix
        next: implement    # ← 修复循环
```

规则决定下一个 step。`COMPLETE` 表示 workflow 成功结束，`ABORT` 表示失败结束。完整 schema、并行 step 和规则条件类型请参阅 [Workflow Guide](./workflows.zh-CN.md)。

可复用的 step 定义可以放在 `.takt/steps/`，再通过 `uses` 展开。片段查找和覆盖规则请参阅 Workflow Guide。

正式的 workflow 目录名是 `workflows/`。同名 workflow 存在于多个位置时，TAKT 按以下顺序解析：`.takt/workflows/` → `~/.takt/workflows/` → builtins。

## 推荐 workflow

| Workflow | 用途 |
|----------|------|
| `default` | 标准开发流程。基于场景的规划与测试优先开发，配合动态实现 companion、多视角并行审查、裁定和收敛式修复循环 |
| `maintenance` | 面向既有代码库的 `default` 变体：保护变更范围外的契约，只做与请求有因果关系的修改 |
| `simple` | 与 `pure` 相同的最小结构，TAKT 按变更内容自动选择并注入领域 facet 的轻量流程；始终包含 AI 反模式与架构指导 |
| `pure` | 不注入领域 facet 的最小流程，信任模型自身的判断与 skill 选择 |
| `takt-default` | TAKT 自身使用的开发流程，也适用于其他 CLI 工具 |
| `takt-default-team` | 通过 Team Leader 任务分解执行实现与修复的 `takt-default` 变体 |
| `review` | 按变更动态选择 reviewer 并由 supervisor 汇总的多视角审查，不修改代码 |
| `review-fix` | 按变更动态选择 reviewer 的多视角审查，随后使用标准 workflow 的裁定、验证修复循环和最终需求检查收敛 |

领域特化系列（`simple-*` / `frontend` / `backend` / `dual` / CQRS / `*-mini` 变体）仍可在 📦 Legacy 分类中使用。

所有 builtin workflow 和 persona 请参阅 [Builtin Catalog](./builtin-catalog.md)。

## 主要命令

| 命令 | 说明 |
|------|------|
| `takt` | 与 AI 对话、完善需求、执行或排队任务 |
| `takt exec` | 启动即时 Assistant/Worker/Review agent 模式，无需写 workflow YAML |
| `takt make` | 启动 Workflow Maker，通过对话创建或修改独立的 workflow bundle |
| `takt add` | 通过 AI 对话完善任务并加入队列，也可从 GitHub Issue 创建 |
| `takt run` | 执行所有待处理任务 |
| `takt watch` | 监视任务队列并自动执行待处理任务 |
| `takt ui` | 启动 Web UI，在 `http://127.0.0.1:20525` 打开与 Director 的会话 |
| `takt manager` | 启动目标对话 TUI，与 AI 讨论、加入队列并执行任务。参阅[目标管理（英文）](./goal-management.md) |
| `takt director` | 打开统览所有 manager 的对话 TUI；参阅 [director](#director) |
| `takt list` | 管理任务分支：合并、重试、重新排队、请求停止、强制失败、指导或删除 |
| `takt #N` | 将 GitHub Issue 作为任务输入 |
| `takt merge` | 使用 workflow 审查、修复并合并 PR |
| `takt install <provider>` | 安装基于 SDK 的 provider 所需的 SDK |
| `takt update` | 将已安装的 provider SDK 更新到 TAKT 固定的版本 |
| `takt eject` | 复制 builtin workflow/facet 以便定制 |
| `takt workflow init` | 创建 workflow scaffold |
| `takt workflow doctor` | 验证 workflow 定义 |
| `takt workflow inspect` | 检查 workflow 的配置与解析来源 |
| `takt repertoire add` | 从 GitHub 安装 repertoire package |
| `takt daemon stop` | 停止后台 daemon |
| `takt daemon --resident` | 在没有打开 TUI 时保持 daemon 运行 |
| `takt worker` | 在另一台机器上执行目标任务。参阅 [worker pool 部署指南](./worker-pool.zh-CN.md) |
| `takt caccia` | 处理 PR 的 CodeRabbit 审查讨论 |
| `takt resume` | 恢复最近失败或中止的直接运行 |
| `takt clear` | 清除智能体对话 session |
| `takt reset config` | 备份全局配置并恢复模板 |
| `takt reset categories` | 恢复 builtin workflow 分类 |
| `takt prompt` | 预览各 step 组装后的 prompt |
| `takt export-cc` | 将 workflow 和 agent 导出为 Claude Code skill |
| `takt export-codex` | 将 workflow 和 agent 导出为 Codex skill |
| `takt catalog` | 列出可用 facet |
| `takt workflow bundle attach` | 从历史源码为旧格式 run 附加 workflow bundle |
| `takt metrics review` | 显示审查质量指标 |
| `takt purge` | 删除旧分析事件文件 |
| `takt telemetry status`、`takt telemetry enable`、`takt telemetry disable` | 查看或修改本地路由事件记录 |
| `takt repertoire remove`、`takt repertoire list` | 删除或列出已安装的 repertoire package |

manager 对话由 daemon 处理，关闭 TUI 后工作仍会继续。为同一个仓库或 workspace 重新打开 TUI，即可继续同一对话。目标注册、恢复对话和中断处理的详情请参阅[目标管理（英文）](./goal-management.md)。使用 `takt daemon stop` 可停止 daemon。

manager 支持粘贴图片，并随对话保存被引用的图片。如果 manager 在任务指令中引用已保存的图片路径，TAKT 会将图片复制到任务附件中，供 workflow 读取。已结束的目标不再加入活动目标上下文；可以使用 `Ctrl+G` 找到并删除它们。

在 `config.yaml` 的 `manager.runtime_assignments` 中列出 manager 可为每个任务选择的 runtime assignment。名称对应 `runtime.yaml` 的 `provider.assignments`，重试或重新排队时保留任务的选择。使用 `manager.refresh_interval_ms` 或 `TAKT_MANAGER_REFRESH_INTERVAL_MS` 调整 TUI 刷新间隔。详情请参阅[目标管理（英文）](./goal-management.md)和[配置指南](./configuration.zh-CN.md)。

manager 会自动将任务加入队列并执行，因此会产生 provider API 费用。

**Slack 对话：** 也可以从配置的 Slack 频道连接到同一个 manager 对话。回复只发送到发言所在的消息列，不会转发 TUI 的回复。Socket Mode App 清单、令牌环境变量、仓库配置以及回答询问的方法，请参阅[通过 Slack 与 manager 对话](./configuration.zh-CN.md#通过-slack-与-manager-对话)。完成等通知仍通过独立的 `TAKT_NOTIFY_WEBHOOK` Incoming Webhook 发送。

全部命令和选项请参阅 [CLI Reference](./cli-reference.zh-CN.md)。

`takt list --non-interactive --action delete` 的 `--status <status...>` 可指定一个或多个状态，允许值为 `pending`、`completed`、`failed`、`exceeded` 和 `pr_failed`。不能指定 `running`，因为运行中的任务不能删除。`--goal <goalId>` 只选择属于指定目标的任务。仍可使用 `--branch <branch>`，单独指定时只选择 `completed` 任务。

必须至少指定 `--status`、`--goal` 或 `--branch` 中的一个。不指定筛选条件时，命令报错退出且不删除任何内容。省略 `--yes` 时，显示匹配任务的名称、状态、分支和目标列表，然后正常退出，不执行删除。只有指定 `--yes` 才会删除。配合 `--format json` 可返回 JSON 格式的预览列表，JSON 输出包含 `goal_id`。

删除范围与交互列表中的删除相同，包括任务的工作 clone、worktree 会话文件、clone 元数据、分支和 `.takt/tasks.yaml` 中的记录。对于 clone 任务，原仓库中的同名分支也会成为 `git branch -d` 的删除对象。如果 Git 因尚未合并等原因拒绝删除，则保留该分支并显示警告，clone 和任务记录仍会删除。保留分支的条件等详情请参阅[任务管理](./task-management.zh-CN.md)。

```bash
# 先确认匹配列表，再执行删除
takt list --non-interactive --action delete --status failed pr_failed
takt list --non-interactive --action delete --status failed pr_failed --yes

# 以 JSON 查看预览列表
takt list --non-interactive --action delete --status failed pr_failed --format json
```

在 Web UI 侧栏打开 **Workflow**，即可参照流程图编辑 YAML。打开「設定」可修改全局配置和项目配置，也可以与 AI 讨论配置修改方案，将确认后的修改应用到草稿，再保存配置。还可以在设置页面重启 daemon。详见 [Web UI 指南（日文）](../web-ui/README.md#workflow-と設定)。

可以通过 Web UI 的侧栏或在启动地址后追加 `/viewer` 打开原有 Viewer。Director 仪表板的用法详见 [Web UI 指南（日文）](../web-ui/README.md#director)。

TAKT 还提供两个客户端集成入口：`takt-acp` 通过 stdio JSON-RPC 作为 [Agent Client Protocol](./cli-reference.zh-CN.md#acp-agent) agent 运行；`takt-mcp` 作为 stdio [MCP server](./cli-reference.zh-CN.md#mcp-server) 运行，让 MCP 客户端（Codex、Claude Code 等）可以加入任务队列、读取 task/run 状态，并向正在运行的 worktree clone 任务发送追加指令。使用 `takt run` 或 `takt watch` 执行待处理任务。

MCP 工具 `takt_cleanup_tasks` 可以先查看匹配的任务，再执行删除。`takt_stop_goal_task` 可以请求停止一个运行中的目标任务，其他任务和目标会继续运行。参数、删除范围以及停止或中断后的处理，请参阅[任务管理](./task-management.zh-CN.md)和[目标管理（英文）](./goal-management.md)。

普通 `takt` assistant 对话在 provider 支持 MCP 时也可以只读查看相同的 task 状态。新任务使用 `/go`，向正在运行的 worktree clone 追加指令时使用 `/tell` 选择目标并确认后发送。

### manager 的判断与工作

将 `manager.final_review.enabled` 设为 `true` 后，独立的智能体会根据目标要求审查整个 PR 的变更。审查通过后才能发送就绪通知或合并。默认关闭此功能。

manager 为完成负责的目标，自行调查、实现、验证、执行 Git 操作，并按需委派工作。它使用普通 provider 工具和分配的 MCP 服务，保留配置的 provider options。权限默认为 `auto`。权限设置和任务 workflow 的选择方式，请参阅[配置指南](./configuration.zh-CN.md)。

通过 `manager.main_merge` 选择目标的完成方式。`branch` 模式将成果保留在目标分支上，如果存在 `origin`，则推送该分支。`local` 模式将成果合并到本地集成分支。这两种方式都可以在无需创建 PR 的情况下完成目标。可以设置全局配置或项目配置，项目配置优先。

合并、force push、删除远程分支或未保存成果等操作遵循明确的人工指令。指令的处理方式、秘密信息保护和旧设置迁移，请参阅[目标管理（英文）](./goal-management.md)。

### 即时 exec 模式

`takt exec` 启动 TAKT 的交互式任务录入模式。Assistant agent 澄清需求，`/go` 将对话转换为生成的 workflow，Worker agent 实现任务，Review agent 审查结果，Replanning agent 在需要时向用户询问方向；循环检测会阻止无效的重复循环。

exec 会从上一次 exec 配置启动；首次使用时使用默认配置。传入 preset 名称可以从指定 preset 开始。在对话中使用 `/setup` 编辑 agent、循环检测阈值、preset 以及引用的 instruction/knowledge/policy facet。builtin/default preset 只定义角色、facet 和循环阈值。exec 启动时从普通 TAKT 配置解析 provider 和 model，并在 Assistant 对话与 `/setup` 显示中使用同一解析结果。生成的 workflow 使用 capability 表达工具/技能需求；provider、model 和 options 留在 runtime 配置中。

exec preset 的解析顺序是：项目 `.takt/exec/presets/` → 全局 `$TAKT_CONFIG_DIR/exec/presets/`（默认 `~/.takt/exec/presets/`）→ builtin `builtins/exec/presets/`。`/setup` 的变更保存到 `$TAKT_CONFIG_DIR/exec.yaml`（默认 `~/.takt/exec.yaml`），供下次 exec 使用。`/go` 会生成 `.takt/exec/workflow.yaml` 并通过普通 workflow engine 执行；没有对话或内联任务文本时，`/go` 不会生成 workflow。使用 `/cancel` 可退出而不运行。

exec 输入支持图片附件。使用 `/paste-image` 或 macOS 上的 `Ctrl+V` 附加剪贴板图片；TAKT 会插入 `[Image #N]` 占位符。只有在 Assistant 消息或 `/go` 备注中引用该占位符时，图片才会随请求发送。支持 PNG、JPEG、GIF 和 WebP，内联及剪贴板图片限制为 10 MiB。

## director

在交互终端中打开 director 对话 TUI：

```bash
takt director
takt director --help
```

对话由 daemon 持有，关闭并重新打开 TUI 后会继续同一个对话。从另一个负责的仓库启动，也会连接到同一个对话。之前的发言和回复不会重新显示。对话和事件处理都会调用 provider 并产生费用。

manager 推进其负责的仓库或 workspace 的目标，提交任务、整合成果并申请完成。director 为请求选择 manager，需要时根据提供的 Git 仓库绝对路径准备 manager。在 TUI 中输入 `/make-goal`，或在 Slack 对话串中发送 `make-goal`，即可生成注册方案。人工确认后，director 把方案交给负责的 manager，由它注册为单个目标或带有子目标的 Epic。director 回答受托目标的普通问题，需要人工判断的问题直接交给人。director 只将人明确提出的合并指令转发给负责的 manager，由 manager 执行合并。

可以在 director 的 TUI 中粘贴图片并随消息发送。director 可以选择对话中已收到的图片并转交给负责的 manager。有关图片输入方式和 provider 限制，请参阅 [director 使用指南](./director.zh-CN.md)。

manager 选择、注册、Slack 按钮、问题接收方、提升与交回、移除 manager（fire）和 Slack 限制，参阅 [director 使用指南](./director.zh-CN.md)。

通过 `takt_tell_manager` 发送的消息，即使 manager 正忙也会保存。工具在保存后立即返回操作 ID 和 manager，无需等待回复；消息按保存顺序处理。回复、失败和中断结果会保存，稍后在 director 界面中以同一操作 ID 通知。manager 列表和状态确认会说明无法读取的 project 及其原因，并继续处理其余 manager。

在全局 `~/.takt/config.yaml` 中设置 `director.slack.channel_id` 和 `director.slack.allowed_user_ids`。

**director 的 Slack：** 使用与 manager 相同的 Slack App 和 `TAKT_SLACK_APP_TOKEN` / `TAKT_SLACK_BOT_TOKEN`，将机器人邀请到 director 频道，并在修改 Slack 配置后重新启动 daemon。配置 `director.slack` 后，可以接收汇总通知并允许获准用户对话。受理通知发送到原消息的线程，普通对话的结果作为新消息发布到已配置的频道；对询问的回答和讨论保留在原线程。连接步骤参阅[通过 Slack 与 director 对话](./configuration.zh-CN.md#通过-slack-与-director-对话)，完整的分工与限制参阅 [director CLI 说明](./cli-reference.zh-CN.md#director)。

如果之前在各仓库中设置了 `manager.slack.allowed_user_ids`，请将该列表移至 `~/.takt/config.yaml`。同一 daemon 下的所有 Manager 共用该列表。`manager.slack.channel_id` 仍在各仓库中设置。

## 配置

由 TAKT 管理的 API 密钥和令牌按环境变量、项目的 `.takt/credentials.yaml`、全局的 `~/.takt/credentials.yaml` 的顺序读取。请勿将含有密钥的文件提交到 Git。在 `config.yaml` 或 `runtime.yaml` 中直接填写凭据会在 v0.83.0 中触发警告，在下一版本中会导致错误。请迁移到环境变量或 `credentials.yaml`。

使用 Copilot 时，`TAKT_COPILOT_GITHUB_TOKEN` 和 `COPILOT_GITHUB_TOKEN` 的优先级高于 `credentials.yaml` 中的 `copilot_github_token`。文件中的令牌优先于 `GH_TOKEN` 和 `GITHUB_TOKEN`。

DeepSeek Harness 从环境变量（默认为 `DEEPSEEK_API_KEY`）或其官方凭据文件（默认为 `~/.dsh/.credentials.yaml`）读取密钥。Pi 使用 Pi SDK 的凭据存储或提供商的环境变量。两者均不读取 TAKT 的 `credentials.yaml`。

最小的 `~/.takt/config.yaml`：

```yaml
provider: claude-sdk              # claude-sdk, claude (alias), claude-headless, claude-terminal, codex, opencode, deepseek-harness, cursor, copilot, kiro, devin, pi, or mock
model: sonnet                 # 直接传给 provider
language: en                  # en 或 ja；当前 UI 不提供 zh-CN
```

下面是保留的旧版配置模式示例。runtime 模式下，应将 provider、model、provider options 和路由放入 `runtime.yaml`；workflow YAML 不能设置这些执行配置：

```yaml
provider: codex          # 没有 workflow step 上下文时使用；没有 auto_routing 时也是默认值
model: gpt-5.6-sol
takt_providers:
  assistant:             # 可选覆盖；interactive / instruct / retry 不使用 auto routing
    provider: codex
    model: gpt-5.6-sol
auto_routing:
  strategy: balanced   # cost、balanced 或 performance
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

旧版模式中，没有 workflow-step 上下文的操作使用具体的顶层 provider/model；Assistant 对话不走 auto routing。自动路由决策只在本地以 NDJSON 写入 `.takt/events/`，可通过 `telemetry.routing_decisions` 或 `takt telemetry status|enable|disable` 查看和控制，TAKT 不会上传这些决策。

运行元数据、session、trace、report 等运行产物仍以普通文件保存在 `.takt/runs/<run>/` 下。从 workflow 中途恢复时，会使用所选位置对应的已保存结果和报告。Requeue 选择从头执行时，不会恢复之前的执行状态。继承内容的详情请参阅[任务管理](./task-management.zh-CN.md)。

更完整的配置、provider profile、model 解析和 `runtime.yaml` 说明请参阅[配置指南](./configuration.zh-CN.md)。

TAKT 也可以直接使用 provider 凭据。基于 SDK 的 provider 需要先运行 `takt install <provider>`，OpenCode 还需要安装外部 CLI。以下是凭据环境变量的示例：

```bash
export TAKT_ANTHROPIC_API_KEY=sk-ant-...   # Anthropic（Claude）
export TAKT_OPENAI_API_KEY=sk-...          # OpenAI（Codex）
export TAKT_OPENCODE_API_KEY=...           # OpenCode
export TAKT_CURSOR_API_KEY=...             # Cursor Agent（可选）
export TAKT_COPILOT_GITHUB_TOKEN=ghp_...   # GitHub Copilot CLI
export TAKT_KIRO_API_KEY=...               # Kiro CLI
export DEEPSEEK_API_KEY=...                 # 官方 DeepSeek Harness SDK；使用保存的 credential 时可省略
# 可选：export DEEPSEEK_BASE_URL=https://...
# Pi 使用其 SDK credential store 或 provider 原生环境变量
```

OpenCode 默认在连续 60 分钟未收到 provider 事件后超时。每次收到事件都会重置计时器，因此只要持续收到事件，调用就可以运行超过 60 分钟。可通过 `provider_options.opencode.guards.call_timeout_ms` 修改上限（最多 86,400,000 ms）：

```yaml
provider_options:
  opencode:
    guards:
      profile: standard
      model_profiles:
        "opencode/big-pickle": minimal
        "lmstudio/*": standard
      call_timeout_ms: 7200000
      text_byte_limit: 1048576
      reasoning_byte_limit: 4194304
```

已移除的 `TAKT_OPENCODE_TOOL_ERROR_BUDGET`、`TAKT_OPENCODE_TOOL_SIGNATURE_ABSOLUTE`、`TAKT_OPENCODE_TOOL_SIGNATURE_REPEATS`、`TAKT_OPENCODE_TOOL_SUCCESS_REPEATS` 和 `TAKT_OPENCODE_TOOL_RESULT_STAGNATION_REPEATS` 会被忽略，并发出一次迁移警告。详见配置指南中的 v6 guard 策略。

`provider_options.claude.permissions.deny` 可向 `claude-sdk` 和 `claude-headless` 传递 Claude Code 的 `permissions.deny` 规则，例如 `Read(./.env)`。
`Read(` 规则会拦截 Claude 的内置文件工具（Claude 会尽力将 `Read` 规则应用于 Grep、Glob 等工具），以及 Claude Code 在 Bash 中识别的文件命令（如 `cat`、`head`）。
它们不会拦截不指定文件名就读取文件的命令（如 `grep -r pattern .`），也不会拦截自行打开文件的脚本。
要在操作系统层面阻止 Claude 在 sandbox 中运行的 shell 命令及其启动的进程访问某个路径，请先为该路径添加 `Read(` 拒绝规则，再启用带文件系统隔离的 Claude Code sandbox。不要将 `sandbox.filesystem.disabled` 设为 `true`，因为这会让 sandbox 中的命令能够读取主机文件。通过 `excludedCommands` 匹配或通过 `allow_unsandboxed_commands` 在 sandbox 外运行的命令不受此限制。
没有拒绝规则的路径，sandbox 中的进程仍然可以读取。
hooks、MCP server 等在 sandbox 之外运行的进程不会被阻止。
设置 `provider_options.claude.permissions.import_user_read_deny: true` 还会导入 `~/.claude/settings.json` 中的 `Read(` 规则。
两个键默认都未设置，`claude-terminal` 不受影响。
详见 [Claude Code 读取拒绝规则](./configuration.zh-CN.md#claude-read-deny-rules)。

### 专用 provider 配置（`runtime.yaml`）

provider、model、provider options、自动路由和内部 agent 分配可以放入专用层：`~/.takt/runtime.yaml` 与 `<project>/.takt/runtime.yaml`，项目层优先。`runtime.yaml` 是配置层默认值；CLI 和环境变量覆盖仍然可用。workflow YAML 不能设置 provider/model/options/routing；已移除的字段会在加载时失败并给出迁移提示。

Codex 和 OpenCode profile 支持 `context_window: auto`、固定正整数或 `{ initial: 500000, auto_expand: true }`。自动选择和扩展使用已确认的模型上限；无法确认时，`auto` 保留 provider 原生默认值。指定数字可固定容量。详情请参阅[配置指南](./configuration.zh-CN.md)。

Companion reviewer 默认禁用。要启用它们，请在 `runtime.yaml` 设置顶层策略：

```yaml
version: 1
companion:
  enabled: true
```

全局和项目策略都设置时按逻辑 AND 合并；全局 `false` 不能由项目设置重新启用。省略的策略在层合并时是 neutral；两层都没有设置时 Companion 仍禁用。Companion target 和 provider capability 只在启用时解析/执行；禁用时仍会进行 companion 声明和 target 结构校验，但不会解析或运行 companion provider。

## 定制

### 自定义 workflow

```bash
takt workflow init my-flow   # 创建 workflow scaffold
takt workflow doctor my-flow # 验证 workflow 定义
takt eject default           # 复制 builtin workflow 到 ~/.takt/workflows/ 并编辑
```

### 自定义 persona

在 `~/.takt/facets/personas/` 中创建 Markdown 文件：

```markdown
# ~/.takt/facets/personas/my-reviewer.md
You are a code reviewer specialized in security.
```

在 workflow 中引用：`persona: my-reviewer`。

`~/.takt/personas/` 仍作为兼容路径有效，但 `takt catalog` 只扫描 `facets/` 目录。详情请参阅 [Workflow Guide](./workflows.zh-CN.md)。

## CI/CD

TAKT 为 GitHub Actions 提供 [takt-action](https://github.com/nrslib/takt-action)：

```yaml
- uses: nrslib/takt-action@main
  with:
    anthropic_api_key: ${{ secrets.TAKT_ANTHROPIC_API_KEY }}
    github_token: ${{ secrets.GITHUB_TOKEN }}
```

其他 CI 系统可以使用 pipeline 模式：

```bash
takt --pipeline --task "Fix the bug" --auto-pr
```

完整设置请参阅 [CI/CD Guide](./ci-cd.md)。

## 项目结构

```text
~/.takt/                    # 全局配置
├── config.yaml             # provider、model、language 等
├── workflows/              # 用户 workflow 定义
├── facets/                 # 用户 facet（persona、policy、knowledge 等）
└── repertoire/             # 已安装的 repertoire package

.takt/                      # 项目级目录
├── config.yaml             # 项目配置
├── workflows/              # 项目 workflow 覆盖
├── facets/                 # 项目 facet
├── tasks.yaml              # 待处理任务
├── tasks/                  # 任务规格
└── runs/                   # 执行报告、日志和上下文
```

## 采用 Spec-Driven Development

TAKT 的 workflow 可以通过 output contract 和审查步骤表达 Spec-Driven Development（SDD）的流程。社区项目 [j5ik2o/takt-sdd](https://github.com/j5ik2o/takt-sdd) 提供从需求到实现与验证的 workflow 和 facet，支持 Claude 与 Codex。安装命令如下：

```bash
npm install -g takt-sdd
```

其他社区集成请参阅[外部集成](./external-integrations.zh-CN.md)。

## 文档

### 简体中文文档

简体中文文档使用 `.zh-CN.md` 文件名后缀，可与英文原文件和 `.ja.md` 日语文件并存。

已翻译并维护以下入口：

| 文档 | 说明 |
|------|------|
| [教程](./tutorial.zh-CN.md) | 通过三个阶段改进一个示例，并学习排队、运行和检查任务 |
| [CLI 参考](./cli-reference.zh-CN.md) | 所有命令和选项 |
| [配置](./configuration.zh-CN.md) | 全局与项目设置、provider 和 runtime |
| [Workflow 指南](./workflows.zh-CN.md) | 创建和定制 workflow |
| [任务管理](./task-management.zh-CN.md) | 任务排队、执行和隔离 |
| [形式规范验证](./formal-verification.zh-CN.md) | 通过 `/verify` 用 Quint 和 Alloy 验证已达成共识的需求 |
| [外部集成](./external-integrations.zh-CN.md) | 不修改核心的社区集成示例 |
| [中文文档入口](./README.zh-CN.md) | 安装、快速开始和文档导航 |

其他指南以英文或日文提供。

## 赞助者

TAKT 通过 CodeRabbit 的 Open Source Support Program 获得支持。

<a href="https://coderabbit.link/nrslib">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./assets/coderabbit-logo-dark.svg">
    <source media="(prefers-color-scheme: light)" srcset="./assets/coderabbit-logo.svg">
    <img alt="CodeRabbit" src="./assets/coderabbit-logo.svg" height="40">
  </picture>
</a>

## 开发合作

<a href="https://dotloft.jp/">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./assets/dotloft-logo-dark.svg">
    <source media="(prefers-color-scheme: light)" srcset="./assets/dotloft-logo.svg">
    <img alt="Dotloft" src="./assets/dotloft-logo.svg" height="40">
  </picture>
</a>

## 社区

如有问题、讨论或更新，欢迎加入 [TAKT Discord](https://discord.gg/R2Xz3uYWxD)。

## 贡献

请参阅英文 [CONTRIBUTING.md](../CONTRIBUTING.md) 了解详情。

## 许可证

MIT — 详情请参阅 [LICENSE](../LICENSE)。
