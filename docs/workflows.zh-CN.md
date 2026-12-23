# Workflow 指南

[English](./workflows.md) | [日本語](./workflows.ja.md) | [简体中文](./workflows.zh-CN.md)

本文说明如何创建和定制 TAKT workflow。

## Workflow 基础

workflow 是定义 AI agent 执行的 step 序列的 YAML 文件。每个 step 指定：

- 使用哪个 persona
- 提供哪些指令
- 如何根据规则路由到下一步

## 文件位置

- builtin workflow 随 npm package 发布，位于 `builtins/`
- `~/.takt/workflows/` — 用户 workflow（同名时覆盖 builtin）
- 使用 `takt eject <workflow>` 将 builtin 复制到项目的 `.takt/workflows/` 后定制。添加 `--global` 则复制到 `~/.takt/workflows/`

## Workflow 分类

要在 workflow 选择 UI 中使用分类，请配置 `workflow_categories`。详见[配置指南](./configuration.zh-CN.md#workflow-分类)。

## 创建 Workflow 文件

使用 `takt workflow init <name>` 在 `.takt/workflows/` 创建自定义 workflow scaffold；传入 `--global` 时创建到 `~/.takt/workflows/`。

- `--template minimal`：生成带通用 step 路由的自包含 scaffold
- `--template faceted`：生成 workflow 以及本地 persona/instruction facet 文件

编辑后运行 `takt workflow doctor <name or path>`，在执行前验证引用、路由目标和不可达 step。

## Workflow Schema

```yaml
name: my-workflow
description: Optional description
max_steps: 10
initial_step: first-step          # 可选，默认第一个 step

all_steps:
  rules:
    - findings-handling
    - ref: careful-findings
      position: before_instruction

# Section map（key → 相对于 workflow YAML 的文件路径）
personas:
  planner: ../facets/personas/planner.md
  coder: ../facets/personas/coder.md
  reviewer: ../facets/personas/architecture-reviewer.md
policies:
  coding: ../facets/policies/coding.md
  review: ../facets/policies/review.md
knowledge:
  architecture: ../facets/knowledge/architecture.md
instructions:
  plan: ../facets/instructions/plan.md
  implement: ../facets/instructions/implement.md
report_formats:
  plan: ../facets/output-contracts/plan.md

steps:
  - name: step-name
    session_key: shared-coder        # 可选：此 step 的显式 session key
    persona: coder                   # persona key（引用 personas map）
    persona_name: coder              # 显示名称（可选，不影响 provider_routing.personas）
    tags: [implementation, edit]     # provider routing tag（可选）
    policy: coding                   # policy key（单值或数组）
    knowledge: architecture          # knowledge key（单值或数组）
    instruction: implement           # instruction key（引用 instructions map）
    edit: true                       # step 是否可以编辑文件
    required_permission_mode: edit   # 最低权限：readonly、edit 或 full
    capabilities: edit               # 可选 capability preset
    rules:
      - condition: "Implementation complete"
        next: next-step
      - condition: "Cannot proceed"
        next: ABORT
    output_contracts:                # Report 文件配置
      report:
        - name: 00-plan.md
          format: plan               # 引用 report_formats map
    quality_gates:                   # agent step 完成 gate
      - "Review the implementation before finishing" # AI 指令
      - type: command                # 机器执行的命令 gate
        name: quality-check
        run_at: before_report        # 在工作结束后、生成报告前执行
        command: "./.takt/quality-gates/check.sh"
        covers: ["npm test -- fixtures.test.ts"]
        guidance: "检查失败时查看生成的测试夹具"
        cwd: "."
        timeout_ms: 300000
```

如果要在 step 中直接写入指令，请将上面的 `instruction: implement` 替换为：

```yaml
    instruction: |
      Your instructions here with {variables}
```

`instruction` 也支持非空有序数组。每项可以是 facet 引用或内联文本，TAKT 按书写顺序解析，并以 `\n\n---\n\n` 连接。可调用 workflow 的数组项还可以使用 `{ $param: name }` 引用 `instruction` 类型的 `facet_ref` 或 `facet_ref[]` 参数；数组参数会在原位置展开。单值写法保持原有行为。

step 通过 key 引用 section map（例如 `persona: coder`），而不是直接引用文件路径。section map 中的路径相对于 workflow YAML 所在目录解析。section map 可以省略；裸名称会按项目 `.takt/facets/<type>/` → 全局 `~/.takt/facets/<type>/` → `builtins/{lang}/facets/<type>/` 查找。只有需要自定义别名或显式文件路径时才需要 map。

### Workflow-wide 规则（`all_steps.rules`）

在 `all_steps.rules` 中声明应用于每个 agent step 的规则。每项可以是规则引用，也可以是带 `ref` 和可选 `position: before_instruction` 的对象。省略 `position` 时规则放在自动执行规则之后；`before_instruction` 会将它放到 `Instructions` section 之前。

规则文件是 `workflows/rules/<ref>.md`，按项目 `.takt/workflows/rules/` → 全局 `~/.takt/workflows/rules/` → builtin 目录查找。适用性提示和规则标题每个 prompt 只渲染一次。它们只影响 Phase 1 agent instruction，不影响 output report、状态路由或 companion reviewer。被调用的 workflow 会先继承父 workflow 的规则，再叠加自己的 `all_steps.rules`。规则文件不能包含 required-output heading 或 `{report:...}` 引用；省略 `all_steps` 会保留原有 prompt 行为。

### 可复用 Step Fragment

在 `steps/` 目录下创建只包含一个 step 对象的根级 `<name>.yaml` 或 `<name>.yml`，再使用 `uses` 引用：

```yaml
steps:
  - name: final-gate
    uses: final-gate
    rules:
      - condition: COMPLETE
        next: COMPLETE
```

例如 `.takt/steps/final-gate.yaml` 可以是：

```yaml
kind: workflow_call
call: supervisor-final-gate
```

每个声明 `uses` 的具体 workflow step（包括 parallel 子 step）都必须在调用位置声明自己的非空规则。非 parallel 调用方使用 `rules` 数组；parallel 调用方使用下面的 rule tree。fragment 根部不能声明 `rules`，因为路由必须由知道目标 step 名称的 workflow 拥有；loader 不会复制、继承或合成 fallback 规则。

Fragment 可以在根级 `params` 中声明类型化参数，调用方通过 `with` 绑定。支持的参数类型包括 `facet_ref`、`facet_ref[]`（配合 `facet_kind: policy`、`knowledge`、`instruction`、`persona` 或 `report_format`）、`workflow_ref` 和 `facet_pool_ref`。可调用 workflow 的参数还可以通过 `workflow_call.args` 传入。用 `{ $param: name }` 引用参数；嵌套 fragment 使用词法作用域，必须显式通过 `with` 转发，不能隐式捕获外层参数。

Fragment 不支持可选参数或默认参数。loader 会在 schema validation 前消费 `params`、`with` 和参数引用，验证缺失/未知绑定、类型或 cardinality 不匹配，并保留 `workflow_call` fragment 自身的 `args`。未展开的 `$param`、不支持字段中的参数引用以及未知 facet 都会在加载时失败。

可调用 workflow 可以通过 `facet_pool_ref` 参数选择子 workflow 的本地实现 pool，而无需复制 fragment 定义：

```yaml
subworkflow:
  callable: true
  params:
    implementation_pool:
      type: facet_pool_ref
      default: coding-facets

facet_pools:
  coding-facets:
    candidates:
      - id: backend
        description: Handle backend changes
        knowledge: backend

steps:
  - name: implement
    uses: implementation-step
    with:
      implementation_pool:
        $param: implementation_pool
    dynamic_facets:
      pool:
        $param: implementation_pool
```

当 fragment 展开为 parallel step 时，调用方必须提供严格的 rule tree：`self` 是 parallel parent 的规则数组，`parallel` 为每个唯一最终 child name 映射规则数组；必须恰好列出所有 child。

```yaml
steps:
  - name: reviewers
    uses: reviewers
    rules:
      self:
        - condition: all("approved")
          next: COMPLETE
      parallel:
        architecture:
          - condition: approved
          - condition: needs_fix
        security:
          - condition: approved
          - condition: needs_fix
```

对象字段深合并；`parallel` 等数组整体替换。名称按调用方 `name` → fragment `name` → `uses` 最终名称解析。fragment 可以引用其他 fragment，但循环引用会失败。裸名称按项目、全局、所选语言 builtin 的 `steps/` 查找；`@owner/repo/name` 显式选择 repertoire package。最多展开 64 层、总计 512 个引用；每个 fragment 必须是可读的普通文件且不超过 1 MiB。绝对路径、遍历、符号链接逃逸、不可读文件、循环引用和未知引用都是配置错误。

`type: command` 的质量门禁可设置 `run_at: before_report`，在工作阶段（Phase 1）结束后、生成报告和判定前执行。失败时，TAKT 会将退出码等诊断信息和可用的私有日志路径交给同一步骤的下一次工作。成功时，执行记录会传给报告阶段。并行步骤请在子步骤中设置。并行父步骤和 arpeggio 步骤不支持此设置。共享 `workflow_overrides.quality_gates` 中的报告前门禁只由支持此设置的代理步骤继承，包括并行子步骤。

Phase 1 会告诉代理哪些完成检查由 TAKT 负责。门禁只直接执行 `command`。对于 `run_at: before_report`，可用可选的 `covers` 列出门禁已执行的命令，例如由包装脚本调用的命令。每一项必须是非空白字符串。代理仅在检查命令（`command` 或 `covers` 中的一项）及其工作目录均匹配时，才将该检查交给 TAKT。提示中的 `cwd` 相对于工作树根目录。省略时为 `.`，即根目录。如果包装脚本检查其他目录，请在 `covers` 中使用能从门禁的 `cwd` 明确定位目标的命令，例如 `npm --prefix packages/api test`。代理仍需执行其余必需的验证。仅在 `guidance` 中提及的命令不算已覆盖。工作过程中仍可按需运行有针对性的测试或复现故障。

可选的 `guidance` 必须是非空白字符串。TAKT 会将其放入初始提示，并在该检查失败时随诊断信息一并提供。`covers` 和 `guidance` 中的花括号按原文保留。重复的门禁只运行一次。对于 `covers` 和 `guidance`，分别按全局配置、项目配置、workflow YAML 的顺序采用首个指定的值。`covers` 列表不会合并，显式的空列表表示没有额外覆盖的命令。

## 可用变量

| 变量 | 说明 |
|------|------|
| `{task}` | 原始用户请求（自动注入） |
| `{iteration}` | workflow 总 turn 数（执行的 step 总数） |
| `{max_steps}` | 允许的最大 step 数 |
| `{step_iteration}` | 当前 step 执行次数 |
| `{previous_response}` | 上一个 step 的输出（自动注入） |
| `{user_inputs}` | workflow 中额外的用户输入（自动注入） |
| `{report_dir}` | report 目录路径，例如 `.takt/runs/20250126-143052-task-summary/reports` |
| `{report:filename}` | 按照[报告引用的查找规则](#报告引用的查找规则)内联报告内容 |
| `{review_scope}` | TAKT 计算出的本任务变更文件列表 |

`{review_scope}` 包括工作树中的 committed changes、未提交 changes 和未跟踪文件（忽略文件除外）；PR-derived run 还会加入 PR 的 `base...head` diff。非 Git 目录或未检测到变更时会明确说明，而不是返回空字符串。列表超过 200 个文件时会显示剩余数量。通用 builtin reviewer 会自动获得该变量。

`{task}`、`{previous_response}` 和 `{user_inputs}` 会自动注入 instruction；只有需要控制它们在模板中位置时才需要显式占位符。

### 报告引用的查找规则

`{report:filename}` 依次查找当前工作流命名空间、resume snapshot 中 consumer 与引用名称的 exact mapping（可用时）、直接父工作流、更上层的祖先，最后是 run 的 reports 根目录。使用第一个匹配 scope 的内容。同名报告存在于多个 scope 时，离引用来源较近的 scope 优先（shadowing）。不会查找兄弟或后代工作流的命名空间。

父工作流、祖先及 run 根目录的报告都是只读引用。报告始终写入当前工作流自己的 `reportDir`；解析父报告引用不会改变写入位置。报告不存在时，引用替换为明确的报告缺失说明。无效路径、保留名称、symlink 以及非缺失的 I/O 错误仍然作为错误处理。

step 的 Phase 1 instruction 引用的报告内容也会传给该 step 的 Phase 2 报告生成。Phase 1 中缺失的引用会以缺失说明继续传递，Phase 2 不会重新读取或替换。

`takt workflow doctor` 也验证 callable 工作流的 instruction，检查自身的先行 producer 和每次调用开始前可用的祖先报告。已知调用上下文分别验证；无法生产的引用会附带使用该引用的 step 名称、引用名称和调用路径。不会假定未知调用者或 resume snapshot 中存在报告。

## Rules

Rules 决定每个 step 如何路由到下一个 step。instruction builder 会自动注入状态输出规则，让 agent 知道应输出哪些 tag。

```yaml
rules:
  - condition: "Implementation complete"
    next: review
    command_gates: required
  - condition: "Cannot proceed"
    next: ABORT
    command_gates: skip
    appendix: |
      Explain what is blocking progress.
```

### Rule 条件类型

| 类型 | 语法 | 说明 |
|------|------|------|
| Semantic label | `approved` | status judge 选择一次去重后的 label |
| State predicate | `when(...)` | 确定性地评估 workflow state |
| Aggregate | `all("X")` / `any("X")` | 聚合 parallel 子 step 结果 |
| Combined | `approved && when(...)` | 同时要求 label 和 state predicate |
| Aggregate + state | `all("X") && when(...)` / `any("X") && when(...)` | 同时要求 aggregate 和 state predicate |

规则按 YAML 顺序计算，选择第一个匹配项；不会按规则类型优先，也没有 fallback transition。没有规则匹配时 workflow 以 `rule_no_match` 中止。

### 特殊 `next` 值

- `COMPLETE` — workflow 成功结束
- `ABORT` — workflow 失败结束

### `appendix`

可选的 `appendix` 是该规则匹配时附加 AI 输出的模板，适合结构化错误报告或要求特定信息。

### `interactive_only`

`interactive_only: true` 的规则只在交互执行中考虑。`--pipeline` 或 `takt run` 等非交互运行会跳过它，就像该规则未声明一样。可用于需要人工输入的转移。

### `command_gates`

`command_gates` 控制省略 `run_at` 的命令质量门禁。`required` 在规则解析后执行门禁，并仅在通过后应用 transition。`skip` 直接应用选中的 transition。省略时等同于 `required`。设置 `run_at: before_report` 的门禁在选择规则前执行。

## Step 类型

TAKT 支持 Normal、Parallel、Dynamic Parallel、Arpeggio、Team Leader、Workflow Call 和 System 七种 step 类型。

### Normal Step

单个 agent 执行 step；前面示例都是 Normal step。

### Parallel Step

子 step 并发执行，parent 通过 `all()` / `any()` 聚合结果：

```yaml
  - name: reviewers
    parallel:
      - name: arch-review
        session_key: arch-review
        persona: architecture-reviewer
        policy: review
        knowledge: architecture
        edit: false
        rules:
          - condition: approved
          - condition: needs_fix
        instruction: review-arch
      - name: security-review
        session_key: security-review
        persona: security-reviewer
        policy: review
        edit: false
        rules:
          - condition: approved
          - condition: needs_fix
        instruction: review-security
    rules:
      - condition: all("approved")
        next: COMPLETE
      - condition: any("needs_fix")
        next: fix
```

- `all("X")`：所有子 step 都匹配 X 时为真
- `any("X")`：任意子 step 匹配 X 时为真
- 子 step 的 `rules` 定义可能结果；`next` 可省略，由 parent 路由
- 子 step 可以指定可选的 `description`，说明该 step 做什么。
- parallel 子 step 不支持 `promotion`
- parent 可设置 `concurrency: <N>`（最小 1）限制并发数；省略时全部同时启动

### Dynamic Parallel Step

`parallel` 也可以定义固定集合和可选 pool。进入 step 时 TAKT 运行内部 selector；selector 不是 workflow step，不能创建 agent 或改变 workflow。selector 使用新 session 和只读权限，只能使用 `Read`、`Glob`、`Grep`（provider 遵守 allowlist 时）。

```yaml
  - name: reviewers
    parallel:
      fixed:
        - name: architecture
          persona: architecture-reviewer
          instruction: Review architecture
          rules: [{ condition: approved }]
      pool:
        - name: frontend
          persona: frontend-reviewer
          description: Review frontend and UI changes
          selection_hint: Select when changes affect user-facing behavior or presentation
          instruction: Review frontend
          rules: [{ condition: approved }]
        - name: backend
          persona: backend-reviewer
          description: Review API and persistence changes
          instruction: Review backend
          rules: [{ condition: approved }]
      selection:
        mode: replace
    rules:
      - condition: all("approved")
        next: COMPLETE
```

`pool` 必须非空，且每个候选项都需要非空 `description`，说明该候选项的职责。如果仅凭职责无法确定何时选择候选项，可以用 `selection_hint` 编写选择标准。`selection_hint` 是仅允许用于 `pool` 候选项的可选字段，指定时必须是非空字符串。selector 同时参考 `description` 和 `selection_hint`。没有 `selection_hint` 的现有 YAML 仍按原有方式，仅根据 `description` 选择。在其他 step 或子 step 中设置 `selection_hint` 会导致加载错误。

`fixed` 总是运行，selector 只能选择展开后的 pool step name。`replace`（默认）在新 round 替换上一轮 pool selection；`cumulative` 保留之前选中的 item。在 `replace` 模式下，如果重试时仍有未解决的报告前门禁，则保留上一次选择，让相应的子步骤重新运行其门禁。恢复运行不会恢复保存的 selection，而是针对当前 pool 再次调用 selector。

`all()` 和 `any()` 只聚合当前 round 的 fixed 与 selected pool item。selector 输出无效或选择未知项时，在任何 agent 启动前失败；没有 all-pool fallback。缺失/空 pool、重复展开名称、非 agent 子 step、无效 selection mode、provider 未解析、严格 structured output 无效或 fixed 加 selected 为空都会在执行前失败。Selector 输入包括任务、Report Directory 路径、目标 report 名称、相对 `HEAD` 的变更文件路径、候选项 ID 及其 `description`（职责）和 `selection_hint`（若指定，则为选择标准）、`cumulative` 的上一轮 selection 以及是否首次进入/新 round。报告引用按当前 scope、resume snapshot 和父 scope 解析；读取工具只允许 `Read`、`Glob` 和 `Grep`。

### Dynamic Facet Selection（Facet Pool）

Normal agent step 或 parallel 子 step 可以在 agent 启动前从经过验证的 candidate pool 动态选择额外的 `policy` 和 `knowledge` facet。固定 facet 始终保留，只附加当前情况需要的 facet。

在 workflow 顶层 `facet_pools` 定义 pool，再通过 step 的 `dynamic_facets` 引用。pool 可以内联，也可以使用外部资源文件。

#### 内联 Pool

内联 pool 中的 candidate facet 引用使用 workflow 自己的 `policies` / `knowledge` section map，或同一 facet 命名空间中的裸名称。

```yaml
name: backend-fix

policies:
  transaction-correctness: ../facets/policies/transaction-correctness.md
  backward-compatibility: ../facets/policies/backward-compatibility.md
knowledge:
  backend-api: ../facets/knowledge/backend-api.md
  database-transaction: ../facets/knowledge/database-transaction.md

facet_pools:
  fix:
    candidates:
      - id: backend
        description: Handle API, repository, and server-side implementation
        knowledge: backend-api
      - id: transaction
        description: Handle transaction boundaries, rollback, and concurrency control
        policy: transaction-correctness
        knowledge: database-transaction
      - id: backward-compatibility
        description: Preserve compatibility of public APIs and schemas
        policy: backward-compatibility

steps:
  - name: fix
    persona: coder
    policy: [coding, testing]
    knowledge: architecture
    dynamic_facets:
      pool: fix
      max_selected: 3
    instruction: fix
    edit: true
    rules:
      - condition: Fix complete
        next: review
```

#### Candidate 要求

每个 candidate 共享以下结构：

```yaml
- id: transaction
  description: Handle transaction boundaries and rollback
  policy:
    - transaction-correctness
  knowledge:
    - database-transaction
```

`id` 必须在 pool 内非空且唯一；`description` 必须是非空字符串；`policy` 和 `knowledge` 可以是标量或非空数组，并且至少提供其中一个。一个 candidate 可以代表单个 facet 或小型 facet bundle，selector 可以选择多个 candidate。空选择表示不需要额外 facet，是合法结果；同一 pool 中任意 candidate 组合必须有效，MVP 不引入 `requires`、`conflicts_with` 或互斥组。`max_selected` 可选；未设置时最多可选择 pool 中的全部 candidate。selector 失败时没有隐式的全选或空选 fallback。

#### Parallel 子 Step

`dynamic_facets` 也可以放在 static parallel child、dynamic parallel 的 fixed 或 pool item 上。participant selector 先运行，只有被选中的 child 才执行 facet selector；所有适用 selector 完成后才启动 parallel child。

```yaml
facet_pools:
  security-review:
    candidates:
      - id: web
        description: Review HTTP and browser security boundaries
        knowledge: [security-web, security-api]
      - id: cli
        description: Review command-line and local process boundaries
        knowledge: security-local

steps:
  - name: reviewers
    parallel:
      pool:
        - name: security-review
          description: Review security for the selected system
          persona: security-reviewer
          knowledge: security
          dynamic_facets:
            pool: security-review
            max_selected: 1
          instruction: review-security
          rules: [{ condition: approved }]
      selection:
        mode: replace
    rules:
      - condition: all("approved")
        next: COMPLETE
```

无效 pool、candidate ID 或 `max_selected` 会阻止该 child 及同一 parent 下的 sibling 启动。对于嵌套 callable workflow，应让拥有该 pool 的顶层 workflow 选择狭窄的 adapter，而不要把 pool 参数扩散到每个可能的 callable target；未声明的 callable 参数会在加载时被拒绝。

#### Facet composition

动态 facet 的有效组合为：

```text
effective policy    = fixed policy    + selected dynamic policy
effective knowledge = fixed knowledge + selected dynamic knowledge
```

固定 facet 在前，动态 facet 按 pool 定义顺序追加；selector 返回顺序不改变 facet 顺序。重复的同一 resolved facet 会去重，固定侧优先。安全、隐私、授权和强制质量条件应放在固定侧。动态 facet 不能修改 persona、instruction、provider、permission、MCP、tools 或 output contract。

#### Rounds、session 与 resume

每次重新进入同一 step 作为新 round 时都会重新选择并替换上一次动态 selection；没有 cumulative 模式：

```text
round 1: selects frontend
round 2: selects transaction

round 2 effective facets:
  fixed + transaction
```

主 agent session 按 round 隔离；进程 resume 从空的 run-local selection 开始并重新调用 selector。动态选择变化只在下一次到达 step 时生效。selector 结果和解析后的有效 facet 集会在主 agent 启动前写入 runtime state；加载时内联和外部 pool 会统一为同一种 resolved pool，执行阶段不会根据来源分支。MVP 不支持执行期间热切换 facet。

#### External pool

外部 pool 可以这样引用：

```yaml
facet_pools:
  fix:
    uses: implementation-fix
```

`facet-pools/implementation-fix.yaml` 必须只定义一个 pool 资源；它的 facet 引用只在该文件自己的 section map 中解析：

```yaml
policies:
  transaction-correctness: ../facets/policies/transaction-correctness.md
  backward-compatibility: ../facets/policies/backward-compatibility.md

knowledge:
  backend-api: ../facets/knowledge/backend-api.md
  database-transaction: ../facets/knowledge/database-transaction.md

candidates:
  - id: backend
    description: Handle API, repository, and server-side implementation
    knowledge: backend-api
  - id: transaction
    description: Handle transaction boundaries, rollback, and concurrency control
    policy: transaction-correctness
    knowledge: database-transaction
  - id: backward-compatibility
    description: Preserve compatibility of public APIs and schemas
    policy: backward-compatibility
```

外部 pool 不支持嵌套 `uses`、`params` 或 `$param`，也不能与内联 `policies`、`knowledge`、`candidates` 混用。

#### External pool lookup

查找顺序是 repertoire package 本地、项目 `.takt/facet-pools/`、全局 `$TAKT_CONFIG_DIR/facet-pools/`、`builtins/<lang>/facet-pools/`、共享 builtin `builtins/facet-pools/`；每层先查 `<name>.yaml` 再查 `<name>.yml`。`@owner/repo/name` 显式选择 repertoire package。绝对路径、遍历、root-escaping symlink、不可读和过大的文件会被拒绝；来源和依赖资源会被跟踪，供 doctor、preview、eject 以及 repertoire install/remove 使用。

#### Selector 行为

selector 使用新 session、只读权限和 `Read`/`Glob`/`Grep` 工具。输入包括用户请求、叶 workflow、workflow-call instance、step identity、round 信息、Report Directory 和 report 名称、调用时 `git diff HEAD` 对应的变更路径以及 candidate ID/description。candidate facet body 不会单独发送；selector 通过读取目标 prompt 和 report 获取所需上下文。输出必须是只含 `selected_ids` 和 `rationale` 的严格 JSON；未知/重复 ID、非数组和超出 `max_selected` 都会在主 agent 启动前失败，失败时没有 fallback。selector guidance 可以配置 `instruction`（必填）和 `persona`（可选）：

```yaml
steps:
  - name: fix
    dynamic_facets:
      pool: implementation
      selector:
        persona: facet-selector
        instruction: select-implement-facets
  - name: reviewers
    parallel:
      fixed: []
      pool:
        - name: backend
          persona: backend-reviewer
          description: Review backend changes
          instruction: Review the backend
          rules: [{ condition: approved }]
      selection:
        mode: replace
        selector:
          persona: reviewer-selector
          instruction: select-reviewers
```

#### Fail-fast conditions

在执行前加载失败的情况包括：pool schema 无效、pool 为空、candidate ID 重复、description 缺失、candidate 同时没有 `policy` 和 `knowledge`、facet 引用未知、`uses` 与内联字段混用、外部 pool 隐式引用调用方 facet namespace、外部资源 lookup/trust/文件校验失败、`dynamic_facets.pool` 未知、`max_selected` 无效或超过 candidate 数量，以及 dynamic facet 写在非 agent step 或 parallel parent 上。selector provider 无法解析、structured output 未建立、`selected_ids` 不是数组，或出现非字符串/重复/未知 ID 时，也会在主 agent 启动前失败。

#### Selector guidance

配置 selector 时，`instruction` 必填、`persona` 可选；guidance 只描述如何选择 facet 或 participant ID。证据引用、只读 structured 执行和工具、输出契约、candidate 校验、selection mode 与权限绕过禁用仍由 TAKT 负责。selector 不能改变 selected agent 的 persona、instruction、provider、权限、tools、MCP 或 output contract。未知 selector key、空 selector、缺少 instruction 或无法解析的 persona/instruction 会在校验时失败。

#### Packages、eject 与 authoring tools

Repertoire package 可以安装/移除 `facet-pools/`；`takt eject <workflow>` 会复制外部 pool 及其 facet 依赖；`takt workflow doctor` 校验 pool、candidate 和 facet 引用；`takt workflow inspect <workflow>` 显示 pool 名称、candidate ID、引用的 facet 和来源。builtin en/ja pool（如果提供）应保持相同的 candidate ID 集合。

### Arpeggio Step

从 CSV、JSON 等 data source 读取数据，并以受限并发对每行应用相同 step 模板：

```yaml
  - name: batch-process
    persona: coder
    arpeggio:
      source: csv
      source_path: ./data/items.csv
      batch_size: 5
      concurrency: 3
      template: ./templates/process.txt
      max_retries: 2
      retry_delay_ms: 1000
      merge:
        strategy: concat
        separator: "\n---\n"
      output_path: ./output/result.txt
    rules:
      - condition: "Processing complete"
        next: COMPLETE
```

`merge.strategy` 可以是默认的 `concat` 或 `custom`。`concat` 拼接每行结果，不接受 `inline_js` 或 `file`；`custom` 必须提供其中一个。用于批量处理文件列表、Issue 列表或生成的测试用例。

### Team Leader Step

Team Leader agent 在运行时将任务分解成独立子部分，并把每部分派给 worker agent：

```yaml
  - name: implement
    team_leader:
      max_concurrency: 2
      initial_max_parts: 2
      timeout_ms: 600000
      inspect_tools: [read, glob, grep]
      part_tags: [coding]
      part_persona: coder
      part_edit: true
      part_permission_mode: edit
      part_allowed_tools: [Read, Glob, Grep, Edit, Write, Bash]
    instruction: |
      Decompose this task into independent subtasks.
    rules:
      - condition: "All parts completed"
        next: review
```

`max_concurrency` 和兼容 key `max_parts` 最大为 3；均省略时默认 3。`initial_max_parts` 只限制第一批分解。每批完成后才请求下一批，因此同一批的 parts 不应互相依赖。`part_tags` 设置生成 part step 的 provider routing tags；省略时继承父 step 的 tags。`inspect_tools` 只控制分解阶段的只读工具，生成的 child part 工具由 `part_allowed_tools` 单独控制。

### Workflow Call Step（Subworkflow）

一个 step 调用另一个 workflow。子 workflow 在同一次 run 中运行，结果通过父级 `rules` 路由：

```yaml
  - name: peer-review
    kind: workflow_call
    call: peer-review
    args:
      impl_knowledge: cqrs-es
    rules:
      - condition: approved
        next: COMPLETE
      - condition: needs_fix
        next: fix
```

子 workflow 可以通过 `subworkflow.params` 声明参数，父级用 `args` 传值。`workflow_call` 规则只能使用 `COMPLETE`、`ABORT` 或子 workflow 在 `subworkflow.returns` 中声明的 semantic return label。子 step 使用 `return:` 结束子 workflow，父级再按该 label 路由。

`workflow_call` 不接受 provider、model、provider-options 或 routing override；子 workflow 继承父级已经解析的 runtime context，provider target/profile/options/routing 必须在 `runtime.yaml` 配置。`max_steps` 由根 workflow 拥有并在所有后代之间共享。`workflow_call` 本身不消耗预算，根 workflow 和后代 workflow 中的可执行 step 都会消耗迭代次数。例如，`plan → workflow_call(implement → review) → supervise` 消耗4次迭代，将 `implement` 和 `review` 提取为可调用 workflow 后，无需增加 `max_steps`。嵌套调用也遵循同一规则。

可调用 workflow 还可以通过 `vars` 传递非 facet 的执行上下文；agent instruction 用 `{var:name}` 读取。嵌套调用会继承字符串、有限数字和布尔值，重新声明同名 key 时覆盖父值；缺失值会渲染为 `unspecified`，instruction 可以据此显式定义安全 fallback。`workflow_call` 是 control node，不是 agent step。

```yaml
- name: follow-up-review
  kind: workflow_call
  call: peer-review-suite
  vars:
    review_mode: follow_up
  rules:
    - condition: COMPLETE
      next: COMPLETE
```

### System Step

System step 由 TAKT engine 执行，不启动 agent。使用 `kind: system` 或简写 `mode: system`，两者不能同时声明。System step 不能声明 `persona`、`instruction`、`provider`、`structured_output`、`output_contracts` 或 `quality_gates` 等 agent 字段。

`system_inputs` 从 engine context 读取数据或执行固定命令，并通过 `as` 绑定名称；支持 `task_context`、`branch_context`、`pr_context`、`issue_context`、`task_queue_context`、`pr_list`、`pr_selection`、`issue_list`、`issue_selection`、`pr_status`、`pr_ci_failure` 和 `command`。执行 `command` 需要授权设置，详见[固定命令 input](#固定命令-input)。绑定的值可通过 `when(context.<step>.<binding>...)` 使用，也可在后续 agent instruction 中使用 `{context:step.binding.field}`：

```yaml
  - name: route_context
    mode: system
    system_inputs:
      - type: task_queue_context
        source: current_project
        as: active_queue
        exclude_current_task: true
      - type: pr_selection
        source: current_project
        as: selected_pr
    rules:
      - condition: when(context.route_context.active_queue.pending_count > 0)
        next: wait_before_next_scan
      - condition: when(context.route_context.selected_pr.exists == true)
        next: plan_from_existing_pr
```

#### 固定命令 input

`type: command`执行workflow中固定的shell命令。以下权限默认禁用。project的显式值优先于global，未指定时使用global值。此权限独立于`workflow_command_gates.custom_scripts`。未授权的workflow在加载时失败。

独立clone使用原project配置。每次运行解析权限并传给root和子workflow，`wait`期间不重新加载。参见[配置指南](configuration.zh-CN.md)。

当 pipeline 或交互模式在当前目录检出 PR 时，会在切换分支前解析权限。交互会话在同一目录中保留该权限，切换到 Issue 后也使用该权限。仅由 PR 添加的 project 设置不会授予权限。

```yaml
workflow_system_commands:
  custom_scripts: true
```

```yaml
name: approval-command
steps:
  - name: check
    kind: system
    system_inputs:
      - type: command
        as: approval
        command: node scripts/check-approval.mjs
        timeout_ms: 1000
        output: json
    wait:
      until: when(context.check.approval.json.ready == true)
      interval_ms: 1000
      max_retries: 30
      on_timeout: ABORT
    rules:
      - condition: when(context.approval.json.status == "approved")
        next: consume
      - condition: when(true)
        next: ABORT
  - name: consume
    instruction: "审批结果: {context:check.approval.json.status}"
    rules:
      - condition: when(true)
        next: COMPLETE
```

`timeout_ms` 必填，必须是 1～2147483647 的整数，没有默认值或无限设置。`output: json` 可省略。YAML 不能指定 `cwd`，命令在任务执行目录中运行（worktree 任务使用克隆目录）。Pipeline 与交互模式行为相同。不支持 command effect。

结果包含 `exit_code`（无法取得时为 `null`）、`timed_out`、`stdout` 和 `stderr`。仅当指定 `output: json`、退出码为 0、未超时且解析成功时才包含 `json`。非零退出和超时作为结果交给 rules。stdout 与 stderr 合计超过 65536 字节、启动失败、成功退出时的 JSON 无效都会使 step 失败，不执行 effects 或 rules。

TAKT 在公开结果或写入上一响应的结构化输出前，会隐藏 JSON 字符串值和对象键中已注册的执行秘密值。无需转换的键保留原名。如果隐藏后的键发生冲突，TAKT 会先保留所有无需转换的键，再依次添加 `#1`、`#2` 等后缀以选择未使用的键名，保留每个值。例如，注册 `fixture-key-token` 后，`{"fixture-key-token":1,"[REDACTED]":2}` 会变为 `{"[REDACTED]#1":1,"[REDACTED]":2}`。`stdout` 和 `stderr` 按文本进行隐藏，不会从 `json` 重新生成，因此发生键冲突时，解析隐藏后的 `stdout` 可能得到与 `json` 不同的结果。

条件求值时还可用 `context.approval...` 引用当前 command binding；同名的现有 step scope 优先。持久化的 context 和后续 instruction 使用完整的 `context.check.approval...` scope。

TAKT 不展开 command 占位符，也不追加参数。`TAKT_PREVIOUS_RESPONSE_FILE` 提供上一响应正文的私有文件路径，没有正文时文件为空。仅当同一响应有结构化输出时才设置 `TAKT_PREVIOUS_STRUCTURED_OUTPUT_FILE`。脚本负责读取文件并验证内容。文件保留在 run context 中作为运行产物。环境变量仅包含 command gate 的基本允许列表及这两个文件路径。

不应用无通信超时。在 POSIX 上，执行超时或中断时向进程组发送 SIGTERM，100ms 后仍未退出则发送 SIGKILL。在 Windows 上，使用 `taskkill /T /F` 强制终止进程树，并等待 taskkill 完成。`wait` 每次检查重新执行命令，每次都有独立的 `timeout_ms`，并读取同一个上一响应。后续 system step 读取前一个 system 的响应。不会保留之前尝试的 JSON。沿用现有的 `wait.max_retries`、`on_timeout`、step 计数、`loop_monitors` 和 agent session 继续规则。

`effects` 执行 engine-side action：`commit_and_push`, `caccia`, `enqueue_task`、`comment_pr`、`sync_with_root`、`resolve_conflicts_with_ai`、`merge_pr` 和 `close_pr`。每种 effect 在一个 step 中最多一次，结果通过 `when(effect.<step>.<type>.<field>)` 路由。

```yaml
  - name: prepare_merge
    mode: system
    effects:
      - type: sync_with_root
        pr: "{context:route_context.selected_pr.number}"
    rules:
      - condition: when(effect.prepare_merge.sync_with_root.success == true)
        next: merge_pr
      - condition: when(effect.prepare_merge.sync_with_root.conflicted == true)
        next: resolve_conflicts
```

`merge_pr` 的 `head_sha` 可引用已验证提交的 SHA。PR 克隆的 HEAD 与该 SHA 一致后，TAKT 会向 GitHub 请求合并同一个 SHA。

System step 可与 agent step 的 `structured_output` 配合：agent step 使用 `structured_output: { schema_ref: <name> }`，引用顶层 `schemas:` map；验证后的字段可用于 `when(structured.<step>.<field> ...)` 和 `{structured:step.field}`。`structured_output` 不属于 system step。

## Output Contract（Report 文件）

Step 可以在 report 目录生成 report 文件。以下是三种独立的配置示例。

引用 `report_formats` map 中的 format：

```yaml
output_contracts:
  report:
    - name: 00-plan.md
      format: plan
```

内联定义 format：

```yaml
output_contracts:
  report:
    - name: 00-plan.md
      format: |
        # Plan
        ...
```

输出多个 report：

```yaml
output_contracts:
  report:
    - name: 01-scope.md
      format: scope
    - name: 02-decisions.md
      format: decisions
```

Phase 2 沿用 provider 现有的 readonly 设置，只读取报告所需的证据。本次 Phase 1 执行记录以脱敏后的 JSONL 保存，并以路径和字节数传入。长字符串会拆成多行，便于搜索后只读取附近内容。Phase 2 不修改文件，不运行测试或构建，不开始新的调查，也不新增指摘、判定或计划；报告需区分 Phase 1 实际完成的确认与 Phase 2 读取的内容。TAKT 会把最终回答保存到报告文件。Phase 3 仍不使用工具。

每项必须有 `name` 和 `format`。可选字段：`use_judge`（默认 `true`，决定 report 是否作为 Phase 3 status judgment 证据）和 `order`（替换默认 report-writing instruction 的 report-format facet）。需要 judgment 的规则至少保留一个 `use_judge` report。

### 从指定 step 接收报告（`input_reports`）

Agent step、`workflow_call`、parallel 父 step 或子 step 可以用 `input_reports` 声明从同一 workflow 的另一个 step 接收报告：

```yaml
- name: follow-up-review
  input_reports:
    from_step: remediation
    reports: [fix-plan.md, fix-report.md]
  persona: reviewer
  instruction: |
    Review the completed repair against this plan:
    {report:fix-plan.md}
    And this result:
    {report:fix-report.md}
```

`reports: all` 选择生成方已完成的执行所产生的所有报告，包括选中的并行 reviewer 和嵌套调用。显式列表选择对应的公开报告文件名；缺失或无法唯一匹配时会报错。`{report:filename}` 在该位置插入选中报告的正文，即使使用方的本地或祖先作用域有同名报告，也仍使用选中的报告。如果 `reports: all` 选中了多个同名报告，单个 `{report:filename}` 无法确定目标，step 会失败。选中但未通过占位符引用的报告会追加到 agent 的 Phase 1 指示中。

所有声明的生成方选中的名称必须唯一，包括 `reports: all` 和可选的尚未执行的生成方；即使未使用占位符，doctor 和 runtime 也会拒绝有歧义的声明。`workflow_call` 将相同输入传给子 agent，嵌套调用也一样。parallel 父 step 的声明适用于子 step，但子 step 自己声明输入时使用自己的声明。报告缺失、不完整或无关时，step 失败；TAKT 不会搜索相邻报告目录。

仅当有效路由允许使用方先于生成方执行时，才使用 `optional_if_unrun: true`。生成方执行前，会保留其输出契约中的报告名，因此 `{report:filename}` 不会回退到本地或祖先作用域中无关的同名报告。生成方一旦开始执行，其报告就成为必需输入。

多个生成方可以声明为非空数组，也继续支持单对象形式。每项独立应用 `optional_if_unrun` 和 `history`：

```yaml
input_reports:
  - from_step: remediation
    reports: [fix-plan.md, fix-report.md]
    history: {previous: 2}
  - from_step: adjudicate
    reports: [review-resolution.md]
    optional_if_unrun: true
```

`{report:filename}` 最多插入当前正文的 8,000 个 UTF-16 代码单元。超出时，会附上省略提示和对应固定版本的精确路径，以便读取剩余内容。自动追加的当前报告也使用这个代码中的常量，不能在 YAML 中配置。

`history: {previous: N}` 从同一生成方、同一执行系列中选择当前执行之前最多 N 次已完成的执行。N 必须是非负安全整数；0 表示不选择历史执行。`{report_history:filename}` 按从旧到新的顺序插入列表，不插入历史正文。每行包含执行标识、顺序、完成状态、生成方和固定版本的路径。同次执行的计划和报告共享执行标识。

所有选中的行都会传入，没有额外的列表长度上限。历史不足、执行未完成、报告缺失都会明确标识，不会用无关执行或更旧版本填补。并行、嵌套调用和恢复执行都会保留这些标识和版本。没有执行记录的旧 run 无法取得历史，不会根据时间戳推断。声明但未引用的历史也会自动追加。

请求历史的输入还包含当前执行的记录。开始和完成顺序使用同一执行系列共享的计数器。除调用的执行标识外，每份报告的实际生成方还有自己的开始和完成顺序，可以据此比较验证是否在修复完成后开始。缺失的顺序会标为不可用。

`loop_monitors[].judge.input_reports` 接受相同形式和历史设置。每个 `from_step` 必须属于该监视器的 `cycle`，doctor 和 runtime 会拒绝范围外的生成方。声明输入的 judge 按相同展开规则接收 `Report Directory`、当前报告正文和历史。未声明时保持现有输入。

## Runtime Provider Promotion

Workflow promotion 只推进 `runtime.yaml` 选择的 ladder。每项必须严格是 `{at: N}`；provider、model、provider-options 和 condition 字段会在加载时被拒绝：

```yaml
steps:
  - name: review
    persona: reviewer
    promotion:
      - at: 3
      - at: 6
```

每个阶段的 provider/model/options 在 `runtime.yaml` 定义。parallel 子 step 不支持 promotion。

## Step 选项

| 选项 | 默认值 | 说明 |
|------|--------|------|
| `description` | - | 自由编写的描述，说明该 step 做什么。normal step、`workflow_call` 和静态 `parallel` 子 step 中可选；dynamic parallel 的 `pool` 候选项中必填，作为候选项的职责传给 selector |
| `selection_hint` | - | 仅允许用于 dynamic parallel 的 `pool` 候选项的可选字段。当仅凭职责无法确定何时选择候选项时，编写选择标准。selector 同时参考 `description` 和 `selection_hint`。在其他 step 或子 step 中设置会导致加载错误 |
| `persona` | - | persona key 或裸 facet 名称 |
| `persona_name` | - | 日志和 prompt 中的显示名，不影响 routing |
| `session_key` | - | normal agent step 和 parallel 子 step 的显式 session key；provider 会追加到 runtime key |
| `session` | `continue` | 适用于 normal agent step 和 parallel 子 step。`continue` 恢复已保存的 persona session；在 worktree clone 中，仅在同一 run 内恢复相同 persona、provider 和 model 的 session，不会使用其他 clone 或项目根目录的 session。通过 retry、requeue 或 instruct 在现有 clone 中开始新的尝试时，每个 persona 首次执行都创建新 session，后续 step 继续该新 session。provider fallback 不恢复已保存的 session。`refresh` 不恢复，`compact` 恢复后仅在 Phase 1 前请求 provider 压缩，不在 report 或 status phase 前压缩。不支持压缩的 provider 直接继续；压缩失败时不执行 Phase 1，并丢弃已保存的 session |
| `requires_user_input` | `false` | 标记可等待用户输入的 normal agent step；需要交互模式和 input handler |
| `tags` | - | 按顺序与配置中的 `provider_routing.tags` 匹配 |
| `policy` | - | policy key 或数组 |
| `knowledge` | - | knowledge key 或数组 |
| `instruction` | - | instruction key、内联文本，或由两者组成的非空有序数组；facet 名称按项目 → 用户 → builtin 解析 |
| `edit` | - | 是否可以编辑项目文件。由 TAKT 管理 Codex 权限时，显式 `false` 禁止 Phase 1 写入，网络权限由 `network_access` 独立控制 |
| `companion` | - | 在 normal agent step 或 Team Leader step 上运行 companion reviewer |
| `completion_retry` | - | opt-in 的 reviewer 完整性检查与有界重试 |
| `pass_previous_response` | `true` | 将上一个 step 输出传给 `{previous_response}` |
| `capabilities` | - | capability preset；解析工具、网络、sandbox 和 skill，不选择 provider/model |
| `mcp_servers` | - | step 级 MCP server 配置 |
| `allow_git_commit` | `false` | 允许 instruction 中执行 `git add` / `commit` / `push` |
| `required_permission_mode` | - | 最低权限：`readonly`、`edit` 或 `full` |
| `output_contracts` | - | report 文件配置 |
| `input_reports` | - | 从指定生成 step 接收报告；支持可选的未执行来源和历史版本 |
| `quality_gates` | - | agent step 完成 gate；字符串是 AI 指令，`type: command` 是机器 gate |

Phase 1 保留现有的空响应和 provider error 恢复机制。若收到 `session_continuation_unsupported`，TAKT 会丢弃已保存的 session，并在新 session 中重试一次；包括首次调用在内，仍最多执行三次。若该次重试也失败，即使处于 completion retry 或 companion 修复中，也会以错误结束，不会退回先前的成功响应。`session_verification_failed` 和 `credential_binding_changed` 不触发此恢复。normal step 与 parallel 子 step 使用相同规则，成功的其他子 step 结果会保留。

每次新 session 恢复的提示都会附上前次失败原因、观测到的工具名称及各事件类型的次数，以及是否有进度笔记。工具事件不能证明工作已完成，没有观测也不能证明工具未执行。即使没有笔记或前次工具结果，仍须先检查当前状态，避免重复已完成的工作或副作用，再继续剩余工作。重试开始和交接失败会写入日志。非空成功响应的处理保持不变。

`completion_retry` 必须显式设置为对象，省略时禁用。对象必须包含 `retry_instruction`，该 instruction facet 说明 reviewer 如何补足遗漏，同时保持原始指示的范围和权限。`min_retry` 可选，必须是 0～4 的整数，默认 0；`max_retry` 可选，必须是非负整数。省略 `max_retry` 时使用内部上限 4。满足 `min_retry` 后，completion judge 可通过 `complete: true` 提前结束本轮检查；未完成时重试至上限。显式指定的 `max_retry` 优先，可大于 4。`true`、`false`、字符串、空对象和 `mode` 等不支持的字段均会被拒绝。

Reviewer 每次成功响应后，新的 completion judge 使用其解析后的 runtime profile，按实际的原始 reviewer 指示、任务、范围、证据和报告检查完整性。Reviewer 重试继续使用同一 reviewer 会话。Judge 不可用时立即结束本轮检查，不受 `min_retry` 影响；reviewer 重试失败时，只有剩余重试次数允许继续。最终失败时，TAKT 保留最近一次有效的 reviewer 响应，并输出供参考的 Phase 2 诊断。不完整的判断达到重试上限时，`max_retry_reached` 诊断会保留剩余的 `missingObligations`。

`review_completion` 仍可作为已弃用别名使用，不能与 `completion_retry` 同时指定。Provider 和 model 不是 workflow 字段，必须由 `runtime.yaml` 的 profile/routing 提供；CLI 和环境变量覆盖仍可使用。在 workflow 中写入已移除字段会在加载时失败，并显示迁移提示。

由 TAKT 管理 Codex 权限时，显式 `edit: false` 会禁止 Phase 1 写入，不受解析出的 permission mode 影响。设置 `network_access: true` 时，TAKT 传递允许网络访问的只读权限 profile；否则使用 `read-only` sandbox。使用 `permission_control: codex` 时，即使设置 `edit: false`，写入与网络权限也由 Codex 自身配置决定。team leader 的 part（通过 `part_edit` 或继承的 `edit`）、parallel 子 step 和 `workflow_call` 子 workflow 中的各 step，分别使用自身的实际 `edit` 设置。Phase 2 和以 `strict-readonly` 运行的 TAKT 内部调用（例如隔离的结构化调用）即使委托权限也由 TAKT 管理。未设置 `readonly_permission_base` 时使用 `read-only` sandbox 并禁用网络访问；设置后使用继承基础 profile 的只读、禁用网络的权限 profile。通用权限解析与其他 provider 的行为保持不变。详见 [Codex 权限控制](./configuration.zh-CN.md#codex-权限控制permission_control)。

TAKT 管理权限的 Codex 调用也会为可写 step、新 session 和恢复的 session 传递 `--ignore-rules`，防止用户或项目 execpolicy `.rules` 绕过 sandbox。委托给 Codex 的调用保留这些规则，但 Phase 2 和以 `strict-readonly` 运行的 TAKT 内部调用（例如隔离的结构化调用）始终禁用规则并禁止写入和网络访问。Phase 2 和这些内部调用选择的 `config_profile` 可与 `--ignore-rules` 同时生效。设置 `readonly_permission_base` 时，TAKT 还会省略 `--sandbox`。

## Workflow 级配置

### `max_steps`

run 的迭代预算必须是正整数，或用于持续循环 workflow 的 `infinite`：

```yaml
max_steps: infinite
```

根 workflow 拥有预算，可调用的子 workflow 不能声明自己的 `max_steps`。

### `schemas`

`structured_output.schema_ref` 映射到 schema 名称。文件按项目 `.takt/schemas/` → `~/.takt/schemas/` → bundled `schemas/` 查找：

```yaml
schemas:
  followup-task: followup-task
  pr-followup-task: pr-followup-task
```

### Provider Routing 与自动路由

`auto_routing`、provider/model 默认值、provider options 和 routing 在 `runtime.yaml`（或保留的旧版 `config.yaml`）中配置，不能写进 workflow YAML。workflow YAML 只能通过 `capabilities` 指定 provider 的能力要求；`rate_limit_fallback` 也不能写进 workflow YAML。

### 已移除的 Workflow 执行设置

`workflow_config.provider`、`workflow_config.model`、`workflow_config.provider_options`、step `provider`/`model`/`provider_options`、`loop_monitors.judge` 的 provider 设置以及 `workflow_call.overrides` 都会被拒绝。请迁移到 `runtime.yaml`；`workflow_config.runtime.prepare` 仍然支持。

### `capabilities`

`capabilities` 可以在 workflow 顶层、step 或 parallel 子 step 使用。step 自己的值替换 workflow 默认值；数组按从左到右合并。常见 preset 是 `readonly`、`edit` 和 `enable-skills`，只能引用 capability preset，不能写内联 provider option。`system` 和 `workflow_call` 不接受 `capabilities`。preset 只能提供 `allowed_tools`、`network_access`、`sandbox` 和 `skills` 等能力 leaf；`effort`、`base_url`、`guards` 等质量或机器配置必须放入 `runtime.yaml`。

```yaml
capabilities: readonly

steps:
  - name: implement
    capabilities: [edit, enable-skills]
```

### `repository_identity`

`repository_identity: true` 会在 clone 中运行的任务（`worktree: true`）里为 `gh` 和 `glab` 提供项目仓库，因为 clone 中没有可读的 `origin` remote。TAKT 会把 `GH_REPO` 或 `GITLAB_REPO` 传给该 workflow 的 agent 步骤、命令质量门禁和 system `command` 输入；不会添加 remote 或凭据。

```yaml
repository_identity: true
```

默认关闭，因此不操作仓库的 workflow 不会收到任何变量。每个 workflow 自行决定：被调用的 workflow 既不继承调用方的声明，也不会失去自己的声明。在项目根目录运行的任务不提供，已经自行设置的变量不会被覆盖。变量、主机规则以及 GitHub / GitLab 检测见 [clone 中的仓库标识](configuration.zh-CN.md#clone-中的仓库标识)。


### `workflow_config.runtime`

在 workflow 执行前准备运行环境。builtin `node`/`gradle` preset 始终允许；自定义脚本需要 `workflow_runtime_prepare.custom_scripts: true`：

```yaml
workflow_config:
  runtime:
    prepare: [node, gradle, ./custom-script.sh]
```

### `loop_monitors`

检测 step 间循环并让 AI judge 判断是否取得进展：

```yaml
loop_monitors:
  - cycle: [review, fix]
    ignore_steps: [verify]
    threshold: 3
    judge:
      persona: supervisor
      instruction: "Evaluate if the fix loop is making progress..."
      rules:
        - condition: "Progress is being made"
          next: fix
        - condition: "No progress"
          next: ABORT
```

`loop_monitors.judge` 不接受 provider、model 或 provider-options；使用 `provider.targets.internal_agents.loop-judge` 的 runtime target 或触发 step 的 fallback。judge 始终使用新 session，因此不接受 `session_key`。限流 fallback 也必须在 runtime 或旧版 config 中配置。

### `subworkflow`

可调用 workflow 可以这样声明参数：

```yaml
subworkflow:
  callable: true
  visibility: internal
  params:
    impl_knowledge:
      type: facet_ref[]
      facet_kind: knowledge
      default: []
    supervisor_persona:
      type: facet_ref
      facet_kind: persona
      default: supervisor
    reviewer_suite:
      type: workflow_ref
      default: peer-review-suite-base
```

`facet_ref`、`facet_ref[]` 使用 `facet_kind`：`policy`、`knowledge`、`instruction`、`persona` 或 `report_format`。`workflow_ref` 用于 `call: { $param: reviewer_suite }`；`facet_pool_ref` 用于 `dynamic_facets.pool`；`companion_ref[]` 用于普通 agent step 或 Team Leader step 的固定 companion。参数默认值可选，数组参数可以为空；`facet_ref[]` 在 `policy` 或 `knowledge` 中会在原位置展开，`facet_pool_ref` 必须是 child 顶层 `facet_pools` 的标量 key，`companion_ref[]` 的空数组会省略 `companion` 字段。未知 child-local pool、未展开参数、非数组 companion 参数和未知 companion 定义都会在执行前失败。

## 示例

### 简单实现 Workflow

```yaml
name: simple-impl
max_steps: 5

personas:
  coder: ../facets/personas/coder.md

steps:
  - name: implement
    persona: coder
    edit: true
    required_permission_mode: edit
    capabilities: edit
    rules:
      - condition: Implementation complete
        next: COMPLETE
      - condition: Cannot proceed
        next: ABORT
    instruction: |
      Implement the requested changes.
```

### 带审查的 Workflow

```yaml
name: with-review
max_steps: 10

personas:
  coder: ../facets/personas/coder.md
  reviewer: ../facets/personas/architecture-reviewer.md

steps:
  - name: implement
    persona: coder
    edit: true
    required_permission_mode: edit
    capabilities: edit
    rules:
      - condition: Implementation complete
        next: review
      - condition: Cannot proceed
        next: ABORT
    instruction: |
      Implement the requested changes.

  - name: review
    persona: reviewer
    edit: false
    capabilities: readonly
    rules:
      - condition: Approved
        next: COMPLETE
      - condition: Needs fix
        next: implement
    instruction: |
      Review the implementation for code quality and best practices.
```

### 在 Step 间传递数据

```yaml
personas:
  planner: ../facets/personas/planner.md
  coder: ../facets/personas/coder.md

steps:
  - name: analyze
    persona: planner
    edit: false
    capabilities: readonly
    rules:
      - condition: Analysis complete
        next: implement
    instruction: |
      Analyze this request and create a plan.

  - name: implement
    persona: coder
    edit: true
    pass_previous_response: true
    required_permission_mode: edit
    capabilities: edit
    rules:
      - condition: Implementation complete
        next: COMPLETE
    instruction: |
      Implement based on this analysis:
      {previous_response}
```

## Companion Reviewer

在普通 agent step 或 Team Leader step 上增加 `companion`，即可运行无状态、只读 reviewer。列表形式选择固定 reviewer；对象形式可以组合 fixed、runtime 启动时选择一次的 pool 和可选 moderator，最多同时运行三个 reviewer。

Companion 默认禁用；在 `runtime.yaml` 设置 `companion.enabled: true` 才会运行 workflow 声明的 companion。

在 `runtime.yaml` 设置 `companion.review_mode` 选择触发策略。默认值是 `completion`：
implementer 成功响应完成后、workflow 继续前审查累计 diff，响应期间不使用 quiet、forced
或 commit 触发。已接受的 finding 仍通过现有 follow-up prompt 传递。设置为 `live` 可保留
现有的 quiet、forced、commit、queue 和 completion drain 行为。该设置只支持 global 或
project 层级，不支持 step 或 Companion 定义级覆盖。

在 `runtime.yaml` 中使用 `companion.fix_policy` 选择 finding 在审查中被采纳后的修复方式。
默认值 `single` 最多执行一次 advisory 修复 follow-up，且不会再次审查该 follow-up。显式设置
`loop` 后会保留原有行为，持续审查和修复，直到针对当前累计 diff 的完成处理不再产生新的已接受
finding。已经审查过的 digest 不会重复审查。与 `review_mode` 相同，该设置只支持 global 或
project 层级，不支持 step 或 Companion 定义级覆盖。

```yaml
- name: implement
  persona: coder
  companion:
    fixed: [security-reviewer]
    pool: [design-reviewer, frontend-reviewer]
    moderator: adjudicator
  rules:
    - condition: implementation complete
      next: final-review
```

workflow transition rule 不能引用 `companion.*` state。companion finding 和 failure 是 advisory diagnostic；主 workflow 仍由普通 semantic condition 和 Phase 3 judgment 控制。定义文件按 `.takt/companions/` → `~/.takt/companions/` → `builtins/{language}/companions/` 查找，只能包含名称、描述、facet 引用和 `interval_ms`，不能包含 provider/tool 设置；`interval_ms` 必须是 1 到 `2,147,483,647` 的正整数。

对于 Team Leader step，每个 part 都使用独立的 Companion runtime，并遵循已配置的 fix policy。
TAKT 在 part 响应后审查当时的累计 diff，将采纳的 finding 传回同一 part session，并在
part-level policy settle 后才发布 `PartResult`；其他 part 继续并行执行。全部 part 完成且
Team Leader 判断无需新增工作后，TAKT 会在确定 aggregated response 前执行独立的 Team 完成审查。

使用 `single` 时，采纳的 Team finding 只会作为 advisory typed evidence 传给一次追加 part
规划，最多执行一个 correction batch。每个 correction part 仍走普通 part 执行路径，但不会
创建或执行该 part 自身的 part-level Companion review；batch settle 后不会再次执行父 Team
完成审查。
显式使用 `loop` 时，correction part 完成后会再次执行父 Team 完成审查，并且不设轮数上限，
持续审查和修复，直到针对当前累计 diff 的完成处理不再产生新的已接受 Team finding。已经审查
过的 digest 不会重复审查。该流程不会创建 part 专用 worktree、patch、changed-path 所有权或
Companion 专用 scheduler。

在 `live` mode，TAKT 观察 mutating tool event，并在 quiet period、强制间隔或 commit 触发后审查
当前累计 diff。在 `completion` mode，TAKT 等待 implementer 响应边界再审查。每个 round 使用新的
finding list；可选 moderator 按 round-local index 接受或拒绝 finding。已接受 finding 以 NDJSON
写入 `.takt/runs/{run}/companion/{step}/{companion}.jsonl`。

完成时，TAKT 停止新触发并排空正在运行及已排队的 review round，只在 diff digest 尚未审查时
执行 completion review。默认 `single` 下，如果没有采纳的 finding，step 立即结束；如果有，
finding 只会作为 advisory reference information 传给一次修复 follow-up。implementer 独立判断
哪些 finding 值得修复；轻微、琐碎或不必要的 finding 可以不处理，但应说明原因。TAKT 不会再次
审查该 follow-up，也不会执行第二次修复。

显式 `loop` 下，采纳的 finding 会传入 follow-up prompt，并在每次修复后重复完成处理。针对当前
累计 diff 的完成处理不再产生新的已接受 finding 时结束；如果当前 digest 已经审查过，则跳过
重复审查。该循环没有轮数上限；workflow 或 step abort signal 也可以将其中止。两种 policy 下，
follow-up 的错误、限流、blocked 或异常都不会由 Companion 处理再次重试；step 会继续使用最近
一次成功的 implementer response 和 session ID，
同时记录 `completionSettled: false`、已尝试的 `followUpRounds` 和清理后的失败原因。AbortSignal
取消仍会向上传播，Companion 调用在 fail-soft 前仍保留 provider 的有限重试策略。

## 最佳实践

1. 合理设置迭代数。开发 workflow 通常使用 10-30 次。
2. 审查 step 使用 `edit: false`，防止 reviewer 修改代码。将权限控制委托给 Codex 时，还需在 Codex 侧禁止写入。
3. 使用描述性 step 名称，便于阅读日志。
4. 逐步测试 workflow，从简单结构开始再增加复杂度。
5. 使用 `takt eject` 复制 builtin workflow，再进行编辑和定制。

## PR 状态与 system step 的等待

修复或合并 PR 时，TAKT 将等待目标与 push 后的 head SHA 对照。合并时通过 `--match-head-commit` 传入 clone 的最新 head SHA，因此 CI 检查后 PR head 发生变化时，不会合并其他提交。该选项的说明见 [GitHub CLI 手册](https://cli.github.com/manual/gh_pr_merge)。

在 `pr_status` 输入中设置 `source: current_pr`，可取得目标 PR 的 `number`、`headSha`、`ci.finished`、`ci.passed`、`mergeable`、`mergeStateStatus`、`reviewDecision` 和 `merged`。所有 check 和 status context 确定前，`ci.finished` 保持 `false`。CheckRun 的 `SUCCESS`、`NEUTRAL`、`SKIPPED` 和 StatusContext 的 `SUCCESS` 视为成功。尚无检查时也会等待。

每次 PR 状态获取在 15 秒后超时。`wait` 中的获取超时会计入 `max_retries`，随后再次尝试。CLI 失败或响应无效时会报错。

```yaml
- name: wait_ci
  mode: system
  system_inputs:
    - type: pr_status
      source: current_pr
      as: status
  wait:
    until: 'when(context.wait_ci.status.ci.finished == true)'
    interval_ms: 15000
    max_retries: 120
    on_timeout: comment_timeout
  rules:
    - condition: when(true)
      next: evaluate
```

`wait` 只能用于 system step。`until` 是 `when(...)` 条件，`on_timeout` 指定重试次数耗尽后的目标 step。TAKT 立即获取一次状态，之后默认每 15 秒重试，最多 120 次。间隔合计 30 分钟，另加获取状态的时间。`interval_ms` 必须是不超过 `2,147,483,647` 的正整数，`max_retries` 必须是非负整数。条件成立时，TAKT 执行 effect 一次；达到重试上限时进入 `on_timeout`。`wait` 也可用于 CI 以外的 system input。

`commit_and_push` effect 接受 `pr`，在对应 PR 的 clone 中提交修改并 push 到 head remote。没有变更时不创建 commit；失败时返回 `success: false` 和 `error`。`sync_with_root` 和 `resolve_conflicts_with_ai` 也使用同一 clone。

Merge 命令在 workflow 开始前检查 fork 威胁，无论是指定 PR 编号还是自动选择；同一仓库的 PR 不做此检查。发现威胁或无法判断时，TAKT 会评论原因，不启动 workflow。Git fetch、push 和 provider 工具使用普通配置。

`merge-review` 执行 `review` 和 Caccia effect，并在 PR 中评论 CI 结果和评估。`merge-review-fix` 先同步，初次同步或重新同步中只要 AI 解决了冲突，就执行 `review-fix`。无冲突的同步跳过完整 review。两种情况随后都 push、执行 Caccia、检查 CI 和 review 状态，再合并。Review 中止时停止合并并评论原因；CI 失败时进入下述恢复处理。

`takt merge` 的默认 workflow 是 `merge-review-fix-simple`，先将 PR 与 base branch 同步。无冲突时跳过完整 review，直接进入 push；初次同步或重新同步中只要 AI 解决了冲突，就调用 `review-fix-simple`。收集上下文后，一个只读 reviewer 使用与变更相符的 facet 审查。其他 step 分别裁定问题、制定修复计划、修复、验证完成情况并再次审查。Review 流程还会进行最终需求检查，然后进入共同流程：push、执行 Caccia、检查其返回 head 的 CI、GitHub review 和可合并状态，再合并。子 workflow 中止时不合并，并在 PR 中评论结果。CI 失败时进入下述恢复处理。需要并行专家审查时，可选择 `merge-review-fix`。

`merge-prepare` 和 `merge-review-fix-simple` 的同步后审查会检查 PR 的完整累积差异和 base branch 新增的变更。只修复冲突解决错误，以及两侧变更组合后产生的缺陷，包括无冲突文件中的缺陷。与同步无关的既有问题会记录原因并留待后续处理，不触发修复计划、修复或最终检查的退回。无冲突同步仍跳过完整审查，常规开发的审查和裁定标准保持不变。

### 仅审查 CI 已成功的 PR

`merge-review-ci` 只在显式选择时运行。首个 system step 读取现有 `pr_status`，仅当 `ci.finished` 和 `ci.passed` 都为真时，才通过 `workflow_call` 调用 `merge-review`。成功定义与现有逻辑相同，包括 `SUCCESS`、`NEUTRAL` 和 `SKIPPED`。检查未完成、失败或尚未创建时，以 `COMPLETE` 结束，不执行 review、Caccia 或评估评论。初次检查不等待、不重试，也不新增配置项或 CLI 选项。

```bash
takt merge 123 --workflow merge-review-ci
takt merge --workflow merge-review-ci
takt merge --workflow merge-review-ci --include-forks
```

只做 review 和评论，不修改代码、commit、push 或合并时，使用现有的 `.takt/config.yaml` 设置：

```yaml
caccia:
  enabled: false
```

通过初次检查后，现有 `merge-review` 负责 review、Caccia、后续 CI 检查、评估及 `TAKT evaluation: approved={true|false}. {reason}` 评论，并保留其 `COMPLETE` 或 `ABORT` 结果。Workflow 前的 fork 选择和威胁检查不变：批量选择默认排除 fork，除非显式包含；指定编号时跳过选择条件，但仍执行威胁检查。拒绝时沿用现有的停止评论。`merge-review`、`merge-review-fix`、`merge-review-fix-simple` 的直接执行行为和默认值保持不变。

### CI恢复输入与效果

`merge-review-fix` 和 `merge-review-fix-simple` 在 CI 完成后发现 PR 为 `CONFLICTING` 时，会重新与 base branch 同步，并按需解决冲突。初次同步和重新同步中，无冲突时跳过完整 review，继续 push → Caccia → 新 HEAD 的 CI → 合并判断；每次 AI 解决冲突后，都先 review 和修复再 push。仅为 `BEHIND` 的 PR 不重新同步，继续检查已有的 review 和合并条件。重新同步最多 `max(2, runtime concurrency - 1)` 次：并发数为 2 或 3 时最多2次，为 4 时最多3次；不计初次同步。运行时并发数（包括 CLI 的 `--concurrency` 覆盖）保存到任务中，并由 Requeue 和 Retry 保留。达到上限仍有冲突时，TAKT 评论原因并以 ABORT 结束，不合并。重新同步不会重置已用的 CI 修复和重跑次数。

重跑前会获取当前PR HEAD，若与证据的HEAD不同则拒绝重跑。接受重跑后若HEAD变化，恢复流程立即退出等待，保留原HEAD的失败检查和日志，评论说明HEAD不匹配后ABORT。`pr_status`的system input始终提供`rerunHeadChanged`和`rerunHeadChangeReason`；普通polling返回`false`和空字符串。run、repository和attempt验证继续生效。

`comment_pr`支持可选的`body_format: plain_text`。整个插值后的正文使用代码块输出，反引号分隔符比正文中的最长连续反引号更长。CI恢复停止及push失败评论使用该格式，使检查名、job名、调查摘要和错误保持为字面文本。未指定时继续按原样传递Markdown正文。

恢复输入`pr_ci_failure`接受`source: current_pr`和完整的HEAD状态引用`head_sha`，返回PR、HEAD、完整性、包含run/attempt/job及日志的`checks`、`unavailable`、`fixRounds`、`rerunCount`及评论用`details`。在同一失败run中于执行中途被取消且`--log-failed`为空的job，仅当该job没有失败step（所有step的conclusion均为`success`、`cancelled`、`skipped`或`neutral`）、兄弟job的失败完成时间落在该job的开始到完成时间之间、该job的Check Run注释确认了fail-fast取消，且已收集到该兄弟job的失败日志时，才会以`cancelledBySibling: true`保留在`checks`中，不算作证据缺失；其他无法确认原因的取消仍归入`unavailable`。commit status、第三方check等没有Actions日志的失败列在`external`中；它们仍视为失败，但不会使其他check的证据变为不完整。只有应当存在的证据进入`unavailable`，或没有任何可判断的Actions check时，`complete`才为`false`。`rerun_ci` effect接受`pr`和完整证据引用`failure`，仅在证据完整且调查判断为外部原因时对失败run去重并重跑一次。其`rerun`结果保存PR、HEAD及旧attempt；将完整引用传给`pr_status.rerun_from`即可等待新attempt。重跑step执行前，该可选引用保持普通polling。计数属于同一次workflow执行。

### Caccia system effect

在 GitHub 上，effect 验证开始时的 head 后，检查由 `coderabbitai` 发起且尚未解决的线程。没有符合条件的线程时，不等待审查，直接返回 `skipped`，原因为 `skipReason: no_review_threads`。合并 workflow 继续进入 `wait_ci`，等待返回 head 的 CI 完成。有符合条件的线程时，执行既有的审查处理循环。独立命令 `takt caccia` 和 PR 发布后的自动 Caccia 保留初次审查等待。

内置合并和审查 workflow 通过 `pr_status.recheck_caccia_from` 指定 Caccia 步骤名称。Caccia 成功或因 `no_review_threads` 跳过后，如果同一个 head 的 CI 通过且 PR 可以继续处理，此输入会再次检查未解决的线程。`hasLateCodeRabbitReviewThreads` 为 `true` 时，workflow 返回 Caccia。如果 Caccia 推送修复，则等待新 head 的 CI。

如果复查超时，workflow 会在现有的 CI 等待限制内重试。如果查询线程时 PR 的 head 发生变化，workflow 会重新获取 PR 状态。如果状态仍报告旧的 head，也会按 CI 等待规则重试。

此 effect 要求 `takt merge` 或 `enqueue_task mode: from_pr` 任务提供与目标 PR 一致的隔离 clone 执行上下文。`pr` 接受正整数或完整模板引用，不接受普通字符串中的嵌入引用。effect 使用既有 `caccia.enabled`、`wait_timeout_ms`、`max_iterations` 和 `workflow` 配置；关闭或未配置时跳过 CodeRabbit 审查等待。独立命令 `takt caccia <PR>` 不受 `enabled` 限制。

在 GitHub 上执行前，effect 将 PR head 与 clone 开始时的 HEAD 比较。不一致时每隔2秒重新获取 PR 信息，包含获取时间在内最多等待60秒。同一次 PR 信息获取中观测到不同 head 时，也在同一期限内重试。只有与预期 SHA 一致时才继续；到期仍不一致则返回包含预期 SHA 和最后观测到的 SHA 的 `error`。如果最后一次观测不一致，还会显示冲突的两个 SHA。PR 身份信息变化、认证失败等其他获取异常或取消都会立即导致失败。如果存在执行元数据和 push 记录器，记录跳过结果前也会执行相同检查，因此关闭或未配置时仍可能等待 GitHub head 更新。此固定等待独立于 `wait_timeout_ms` 控制的审查等待，不适用于非 GitHub 的跳过检查或执行结束后的 head 验证。

```yaml
  - name: caccia
    mode: system
    effects:
      - type: caccia
        pr: "{context:identify.pr.number}"
    rules:
      - condition: when(effect.caccia.caccia.success == false)
        next: error_comment
      - condition: when(effect.caccia.caccia.outcome == "limit")
        next: limit_comment
      - condition: when(true)
        next: wait_ci
```

正常结果包含 `success: true`、`failed: false`、`outcome`（`success` / `skipped` / `limit`）、`headSha`、`unresolvedCount`、`skipReason` 和 `reason`；不适用的原因字段为 `null`。条件使用 `effect.<step>.caccia.*`，模板使用 `{effect:<step>.caccia.<field>}`。跳过原因包括 `config_disabled`、`github_unavailable`、`no_review_threads`、`initial_review_unavailable`、`review_rate_limited` 和 `review_skipped`。失败返回 `success: false`、`failed: true` 与 `error`，不保证 head。读取正常字段前先判断失败。

修复 push 后验证 SHA 并对同一个 clone 进行 fast-forward。CI 将 PR status 的 head 与 `effect.caccia.caccia.headSha` 对照，合并使用 clone 当前 HEAD 作为 expected SHA。此前 push effect 的结果作为历史记录保留。

GitLab 也提供 MR 详情和 CI 状态，原因是 `github_unavailable` 的 `skipped` 会继续等待返回 head 的 CI。合并方式和 head 限制仍不受支持，传入这些参数的 `merge_pr` 会失败。

合并 builtin 明确执行 Caccia：`merge-review` 按 `review → caccia → wait_ci → 评价评论` 执行，`merge-review-fix` 和 `merge-review-fix-simple` 按 `sync → commit_and_push → caccia → wait_ci → merge_pr` 执行。初次同步和重新同步均遵循相同条件：无冲突时跳过完整审查，直接进入 push → Caccia → 返回 head 的 CI 等待；AI 解决冲突后，必须先完成审查和修复，再执行 `commit_and_push`。`success` 与 `skipped` 继续等待返回 head 的 CI。`limit` 评论未解决线程数后以 ABORT 结束，不合并；执行错误评论 `error` 后以 ABORT 结束。Git push 本身不会启动 Caccia。PR 发布后的自动 Caccia 遵循[配置参考](./configuration.md#caccia-review-loop)中的启用条件、排除条件和执行顺序。

`merge-review-fix` 和 `merge-review-fix-simple` 在每次 CI 确定失败后，使用失败检查、run/attempt/job 引用、日志内容、PR 累计差异及相关代码进行调查。仓库缺陷（包括不稳定测试及 main 上也存在的失败）在当前 PR 工作树中根本修复，经只读审查后执行 push → Caccia → CI，最多两轮。只有证据证明是外部原因时才允许重跑一次；该预算独立于修复轮数，两轮修复后仍可使用。重跑后等待同一 HEAD 的新 attempt，并重新检查所有检查及既有合并条件。证据不足、两轮修复后仍有缺陷、修复审查 REJECT 或重跑失败时，将次数、最后失败的检查及引用、调查要点评论到 PR，然后 ABORT。调查和修复报告保留在 run 中。CI 首次通过时不执行恢复流程，CI timeout 时评论后以 ABORT 结束，`merge-review` 仍只发表评论。GitHub Actions 日志及重跑权限不足、Provider 不支持时会明确报告。
