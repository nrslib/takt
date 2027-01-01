# director 使用指南

[English](./director.md) | [日本語](./director.ja.md) | [简体中文](./director.zh-CN.md)

director 将请求交给负责的 manager，检查目标进展，并回答约定范围内的问题。manager 推进其负责仓库中的工作。每个请求只交给一个 manager。

Manager 的 TUI 和 Web 对话也使用相同的方案保存和批准机制。负责人固定为当前对话的 Manager，目标仓库只能从其负责范围中选择。在 Web UI 点击「ゴール案を作成」，选择创建一份或批量新建。在 TUI 中使用 `/make-goal [补充说明]` 创建一份待批准提案，或使用 `/make-goals [补充说明]` 批量新建。通过「Goals」或 `Ctrl+P` 查看、编辑、明确撤回或批准。普通对话和关闭显示会保留方案；只有人的批准操作才会注册目标。编辑保持方案 ID 并递增版本，旧版本的批准会被拒绝。

## 修改已登记的目标

与director讨论新的目的、范围外事项、验收条件、兼容性、约束和规格，并明确manager、仓库及目标。内容确定后，在TUI使用 `/make-goal` 或在Slack发送 `make-goal`。在 Web UI 中，从 **Goals** 打开目标，选择与 Director 讨论，再在提案对话框中选择创建一份。现有登记提案会保留。

通过TUI的 `Ctrl+P`、Slack中该提案的消息或Web UI的 **Goals** 确认目标、基础版本、理由和修改前后的约定。只有人的批准操作才会应用修改。撤回、会话或转述消息不会改变约定。提案的版本与目标约定的版本不同。

仅支持 `created` 和 `awaiting_merge` 状态的独立目标。已完成、已中止的目标和Epic子目标会说明理由并拒绝。批准时若基础版本已过期，也会拒绝；请读取当前约定并创建新提案。修改等待合并的目标会使其回到 `created`，保留已保存的PR。

批准后，同一目标的约定版本递增。历史保留旧约定、修改理由、批准时间和旧完成证据，可通过 `takt_get_goal` 的 `path: definitionHistory` 读取。目标ID、分支、工作记录和已集成成果不变。

Manager会收到变更字段的前后比较和理由。较长内容会附带预览及历史记录路径，可从历史读取全文。通知失败后会重试通知，不回滚或重复应用修改。运行中和中断任务的继续、停止或重新安排由Manager判断，TAKT不会自动停止任务。后续任务、完成检查和评审使用新约定及规格，已有run的资料不会被重写。


## 开始对话

在交互终端中运行：

```bash
takt director
```

需要时会启动 daemon，由 daemon 持有对话。关闭并重新打开 TUI 后会继续同一个对话，从另一个负责的仓库启动也一样。之前的发言和回复不会重新显示。

人工对话和事件处理都会产生 provider 费用。

## 在 Web UI 中使用语音输入

在支持的浏览器中，`takt ui` 的 Director 和 Manager 对话、设置与 Workflow 编辑对话以及旧 Viewer 对话都提供语音输入按钮。点击按钮开始，再次点击或说完后停止。识别语言与界面语言一致，文字追加到已有草稿末尾。请检查内容后手动发送，语音输入不会自动发送。麦克风权限被拒绝或识别失败时会保留草稿并提示。不支持的浏览器隐藏按钮，仍可正常输入和发送文字。此功能不包括 TUI 和 Slack。

## 粘贴图片进行讨论

对话输入框中的剪贴板图片 `Ctrl+V` 粘贴仅支持 macOS。在支持的终端中也可以直接粘贴图片。正文会包含 `[Image #1]` 等引用。按 `Enter` 发送正文和图片；如果图片仍在准备中，会等待准备完成。与 director 讨论面向人的询问时也可使用图片。

图片默认保存在 `~/.takt/director` 下。关闭 TUI 后会回收未发送的图片。已发送的图片在未处理消息、中断消息或持续会话仍引用它时保留。执行 `/clear` 等操作后，没有引用的图片可由 daemon 清理。中断的消息在下一轮继续时使用相同图片。

支持原生图片输入的 Claude provider 直接接收图片，其他 provider 在 prompt 中接收图片路径。目前 OpenCode director 只能使用专用 MCP 工具，因此即使收到路径也无法读取图片文件。图片支持不会增加文件、写入或 shell 权限。

是否将图片交给 manager 由 director 的 AI 判断。它可以在 `takt_tell_manager` 的可选字段 `imageAttachmentIds` 中指定对话图片信息里的 ID。只能指定当前 Director 对话已经收到的图片，不能使用未发送的草稿或其他对话的图片。只要有一个 ID 未知、图片已清理或无法使用，整条消息就会被拒绝。省略该字段时只发送文本，不会自动附加已有图片。

选中的图片会复制到目标 manager 的图片存储，并在 `director_message` 轮次交给 manager 的 AI。现有 manager 图片保持不变。Director 原图清理后，副本仍可使用；未处理消息引用的副本不会被提前清理。引用结束后，副本进入 manager 现有的 release / cleanup 流程。Slack 图片输入仍不支持。

## 选择负责的 manager

可以直接说“给博客添加文章列表页”。director 根据 `takt_list_managers` 的列表和请求内容选择 manager，无需先由人指定 manager ID。如果有多个候选等原因导致无法确定，会列出候选和需要确认的事项，不会创建目标。

如果仓库还没有 manager，请提供 Git 仓库的绝对路径，例如“在 /work/new-app 中做这项工作”。director 使用 `takt_add_manager` 准备 manager，返回其 ID；即使没有目标，该 manager 也会出现在列表中。相对路径、不存在的位置和非 Git 仓库目录会被拒绝。director 不会搜索其他仓库代替它。

要让一个 manager 负责多个仓库，请明确提供所有绝对路径，例如“把 /work/frontend 和 /work/backend 交给一个 manager”。director 使用 `takt_add_manager` 的 `repositoryDirectories: ["/work/frontend", "/work/backend"]` 创建一个 workspace manager，列表的 `assignment` 中会显示全部仓库。单个路径使用 `repositoryDirectory`。如果仓库已有负责的 manager，director 会继续使用该 manager 的 ID 和对话。两个输入字段只能提供其中一个。如果组合中的仓库已有正在负责的独立 manager，创建 workspace 的请求会被拒绝。

只要包含相对路径、不存在的位置、非 Git 目录或重复路径，整个请求就会被拒绝，并返回相关路径和原因。指向同一 Git 根目录的不同写法也算重复。不会只创建有效部分，也不会自动搜索父目录下的仓库。同一组仓库即使顺序相反，也返回已保存的 ID。与现有 workspace 仅部分重叠的组合会被拒绝，不会自动扩展负责范围。

查询 workspace 的目标列表、目标详情、问题列表或问题详情时，请说明目标仓库。director 使用 `managerId` 和该仓库的绝对路径 `cwd` 读取记录。针对仓库的消息（包括合并指示）也通过 `takt_tell_manager` 的 `cwd` 区分，不会混淆不同仓库中相同的 `goalId` 或 `questionId`。负责范围外的 `cwd` 会被拒绝。不指定目标仓库的一般消息可以省略它。

一次准备 manager 的请求最多可指定128个仓库。包括现有分配在内，daemon 的路由目标总数也不能超过128个不同仓库，已有路由中的同一仓库不会重复计数。超过任一上限的请求会在保存前被拒绝并返回原因，workspace、对话、项目注册和 manager 恢复状态均保持不变。

`takt_add_manager` 等名称是 director 使用的工具。用户通过对话提出请求即可。

需要指定 GitHub 账号时，可告诉 Director“这个 manager 使用 gh 用户 nrslib”。Director 可在 `takt_add_manager` 中传入 `githubAccount`。已有 manager 使用 `takt_set_manager_github_account` 的 `managerId` 和 `githubAccount` 修改，传入 `null` 解除。编辑配置文件也使用同一存储：`TAKT_CONFIG_DIR`（默认 `~/.takt`）下 `config.yaml` 的 `daemon.manager_github_accounts`。workspace 共用一个账号。修改从后续操作开始生效；未指定时保持 daemon 原有认证。获取令牌失败会停止操作，并返回用户名及 gh 登录步骤。详见[配置指南](./configuration.zh-CN.md#manager-的-github-账号)。

## 确认方案并交给 manager

确定负责人和工作内容后，director 会提示如何创建注册方案。在 TUI 或 Web 对话中输入 `/make-goal [补充说明]`，或在 Slack 发送 `make-goal [补充说明]`，即可请求一份提案。在 Web 对话框中可选择创建一份或批量新建。两种方式的补充说明均为可选。注册方案包含 manager、仓库、目的、范围外事项、验收条件、Gherkin 和约束，对话中会显示方案 ID 和版本。可以同时保留多个待批准的方案，为其他请求创建方案不会覆盖已有方案。修改时请指定方案 ID 和修改内容。更新后 ID 保持不变，版本递增。无法确定目标方案时，director 会询问。

批量新建请使用 `/make-goals [补充说明]`。没有补充说明时，Director 会为对话中已达成一致的所有事项创建提案。要指定范围，请在同一行补充说明，例如 `/make-goals 为每个推荐的 Issue 创建一个方案`。在 Slack 发送 `make-goals` 时可以省略斜线。以前在 `/make-goal` 后追加说明会触发批量创建。现在该命令只创建一份提案，补充说明用于这一份提案。每个已确认的事项会成为单独的待批准方案，注册和是否创建跟踪 Issue 也分别选择。Manager 对话也可选择创建一份提案或批量新建。两种操作都可以添加补充说明，对话记录会显示操作名称和补充说明。

在 TUI 中按 `Ctrl+P` 打开“Goal proposals”（日语界面为“ゴール案一覧”）。列表显示所有待批准方案的 ID、版本和目的。用 `↑↓` 或 `PageUp` / `PageDown` 选择方案，按 `Enter` 查看详情。内容较长时可用 `PageUp` / `PageDown` 翻页。在详情中用 `↑↓` 选择“Register goal”“Verify with Quint”或“Dismiss proposal”，然后按 `Enter` 确认。验证进行中按 `Esc` 可中断。其他时候按 `Esc` 可从详情返回列表，或从列表返回对话。编辑消息时也能打开列表。当前界面不提供中文按钮名。

列表以 daemon 保存的待批准方案为准。注册、验证和撤回只影响选中的方案，其他方案继续保留。Quint 验证成功会更新该方案的版本。请先查看已验证的规范，再注册。受理与处理完成是两回事，请检查显示的结果。操作旧版本或已处理的方案时会显示拒绝原因。讨论修改或用 `/clear` 重置会话后，待批准方案仍会保留。

点击注册按钮后，约定的原方案会被持久化并交给选定的 manager。交接完成与注册完成是两回事。manager 判断一个仓库即可完成时注册单个目标；需要修改多个仓库时注册 Epic 和各仓库的子目标。无需在 manager 中再次批准同一方案。

目的、验收条件、Gherkin、约束和范围外事项保持约定的内容。Epic 的创建历史保留原方案，所有验收条件都分配给子目标。如需更改约定，manager 使用 `decision: { kind: 'return', reason }` 调用 `takt_register_director_goal`，不创建面向人的询问、目标或 Epic，而是将已批准的原方案和无法注册的理由返回给 Director。Director 的 AI 读取保存的原方案和理由，在 Director 对话中与人讨论修改。返回即结束此次交接，回答或重启后都不会恢复原方案的注册。人再次点击注册按钮批准修改后的方案时，会开始新的交接。目标保留 `creationOrigin: director`、初始 `questionRoute: director` 和已确认的方案版本。AI 发言和普通转达消息不构成批准。

注册方式及创建的目标和 Epic ID 会保存在记录中并通知人。交接或注册失败时，原方案和已创建的部分结果仍会保留，并通知人。不会自动重试；daemon 或 manager 重启后，也不会从同一方案重复创建目标或 Epic。

## 通过 Slack 确认

在全局 `~/.takt/config.yaml` 中配置 director 的 Slack 连接：

```yaml
director:
  slack:
    channel_id: C0DIR
    allowed_user_ids: [U0AAA]
```

使用与 manager 相同的 Slack App，并将机器人邀请到 director 频道。在启动 daemon 的 shell 中设置 `TAKT_SLACK_APP_TOKEN` 和 `TAKT_SLACK_BOT_TOKEN`，不要把令牌写进配置文件。修改 Slack 配置后重新启动 daemon。详细步骤参阅[配置指南](./configuration.zh-CN.md#通过-slack-与-director-对话)。

注册方案也会显示在配置的频道中。点击“Register goal”将方案交给 manager，点击“Verify with Quint”验证当前版本，或点击“Dismiss proposal”撤回方案。请确认当前方案，不要使用更改前的旧版本。

在对话中说“登録案出して”等请求，可以重新显示待批准方案。Slack 会为每个方案发送带注册按钮的新消息，不会修改之前的消息。点击过期按钮时会核对方案 ID 和版本并拒绝操作。TUI 中的同一对话也会显示列表摘要。

`director.slack.allowed_user_ids` 适用于发言、director 的注册按钮和询问按钮。不在列表中的人点击注册按钮也不会注册目标。配置 Slack 时此项必填，空数组表示不接受任何人的发言或操作。manager 的询问操作使用独立的 `manager.slack.allowed_user_ids`。

对于获准用户的发言，director 在原线程中发送受理通知。回复正文作为新消息发布到配置的频道，不附加原发言的链接或对发言者的提及。在已有线程中发言时也一样。面向人的询问仍在对应线程中交互。新通知仍按轮次汇总并发布到频道。接受操作与处理完成是两回事，请确认注册结果。未配置 `director.slack` 时，director 不通过 Slack 收发消息。

## 谁来回答问题

通过 director 创建的目标，其普通问题（`routine`）会交给 director，例如在约定范围内选择实现方法。直接在 manager 中开始的目标，问题最初交给人。

即使目标的问题接收方是 director，以下类型也始终交给人：

| 类型 | 需要人工处理的内容 |
|------|--------------------|
| `permission` | 授予权限 |
| `irreversible` | 不可逆操作 |
| `agreement` | 更改约定 |
| `humanTask` | 只有人能完成的工作 |
| `humanFact` | 只有人知道的事实 |
| `unsure` | director 无法确定如何回答的问题 |

director 拿不准时，会通过 `takt_escalate_goal_question` 将该问题以 `unsure` 类型交给人，不改变整个目标的问题接收方。发给人的问题直接出现在 director TUI 和已配置的 Slack 中。在 TUI 中按 `Ctrl+R` 选择问题并回答；在 Slack 中使用问题的选项按钮或消息列回答。director 不代替人回答发给人的问题。

回答者以 `human` 或 `director` 记录在 `answeredBy` 中，与表示回答途径的 `source`（如 `tui`、`slack`、`mcp`）分开。可以要求“显示这个目标的问题和回答”，director 会用 `takt_list_goal_questions` 和 `takt_get_goal_question` 读取包括人工回答在内的历史。

## 交给 director 或交回人

对于在 manager 中开始的目标，可以对 director 说“这个目标交给你”，让它处理普通问题，这称为提升。说“这个目标我自己处理”则将问题交回人。请说明仓库和目标，以便确定对象。

director 只有收到当前人的指示，才会通过 `takt_set_goal_question_route` 更改问题接收方，不会因自己的判断或监测事件自行切换。未回答的问题也会重新分配，但上述六种类型在提升后仍交给人。创建来源 `creationOrigin` 和过去的回答保持不变，`questionRoute` 记录当前的问题接收方。

## 删除已结束的目标

在 TUI 中按 `Ctrl+G`，选择已完成或已中止的目标后按 `D`，可删除单个目标。要批量删除，用 `Space` 选择或取消选择多个目标（也可包含未完成的目标），再按 `D`。确认列表显示每个目标的名称、仓库、目标 ID 和负责的 Manager；用 `PageUp`/`PageDown` 查看长列表。默认选择取消。取消或按 `Esc` 不会发送删除请求。

Web 的 Goals 和 Board 也可通过复选框选择目标（包括未完成的目标），再点击批量删除按钮并确认目标列表。删除成功后两个列表都会更新。每个目标沿用单个删除的处理：删除目标、相关任务及已保存的 Manager 事件记录，保留分支、run 记录和失败任务的 clone。未完成、有 pending 或 running 任务、或被 Epic 引用的目标不能删除，会保留并显示拒绝原因。某个目标失败不会阻止后续目标，界面会显示失败目标及原因。未选目标和其他仓库中相同 ID 的目标保持不变。

受理或结果未确认时，请使用结果查询或同一操作的重试功能；不会自动发送新的删除请求。

## 移除 manager（fire）

明确提出“移除博客的 manager”等请求后，director 会确认对象并使用 `takt_fire_manager`。只要负责范围内还有既未完成也未中止的目标，就会拒绝、说明原因，并将 manager 保留在列表中。暂停和等待合并的目标也属于未完成。

成功后，manager 不再出现在 director 列表中，仓库、目标记录、分支和对话都会保留。要恢复，请再次提供同一仓库的绝对路径并要求在那里工作；通过 `takt_add_manager` 重新准备后就会回到列表。没有自动隐藏长期未使用 manager 的机制，也没有专用的恢复操作。

恢复 workspace manager 时，请提供同一组仓库。即使顺序改变，也会以相同的已保存 ID 返回列表，负责范围和对话保持不变。

## 不支持的功能

daemon 停止或 PC 休眠期间漏收的 Slack 发言，不会从频道历史中重新读取。Slack 配置引导命令（如 `takt director slack init`）和随附的 director Slack App Manifest 也不在本次范围内。请按配置指南创建 Slack App。

director 不检查仓库内容或 run 内部信息，也不修改各仓库的 `main_merge` 等配置。工作细节由 manager 检查。只有人明确指示合并时，director 才向负责的 manager 转达请求，自己不执行合并。消息已接受不代表合并成功。有关处理方式和限制，参阅 [director CLI 说明](./cli-reference.zh-CN.md#与-manager-的分工和人工决定)。
