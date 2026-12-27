# TAKT

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./docs/assets/takt-logo-dark.svg">
    <img src="./docs/assets/takt-logo.svg" alt="TAKT logo" width="480">
  </picture>
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/takt"><img src="https://img.shields.io/npm/v/takt?label=npm" alt="npm version"></a>
  <a href="https://github.com/nrslib/takt/stargazers"><img src="https://img.shields.io/github/stars/nrslib/takt?logo=github&label=stars" alt="GitHub stars"></a>
  <a href="https://github.com/nrslib/takt/actions/workflows/ci.yml"><img src="https://github.com/nrslib/takt/actions/workflows/ci.yml/badge.svg?branch=main" alt="CI"></a>
  <a href="./LICENSE"><img src="https://img.shields.io/github/license/nrslib/takt" alt="license"></a>
  <a href="https://discord.gg/R2Xz3uYWxD"><img src="https://img.shields.io/badge/dynamic/json?label=discord&query=approximate_member_count&url=https%3A%2F%2Fdiscord.com%2Fapi%2Fv10%2Finvites%2FR2Xz3uYWxD%3Fwith_counts%3Dtrue&suffix=%20members&logo=discord&logoColor=white&color=5865F2" alt="Discord members"></a>
</p>

<p align="center">
  <a href="./README.md">English</a> |
  <a href="./docs/README.ja.md">日本語</a> |
  <a href="./docs/README.zh-CN.md">简体中文</a>
</p>

<p align="center">
  <a href="https://nrslib.github.io/takt/#tutorial">
    <img src="./docs/assets/tutorial-preview.gif" alt="TAKT tutorial preview showing a task being described, queued, and executed by multiple AI agents" width="720">
  </a>
</p>

**Stop babysitting AI coding agents.**

TAKT is an open-source CLI that turns AI coding agents into repeatable development workflows. Define planning, implementation, review, fix loops, human checkpoints, permissions, and output contracts in YAML, then run tasks with isolated worktrees and traceable logs.

TAKT gives each step its own role, context, and transition rules. The workflow manages both the coding work and the transition to the next phase.

![TAKT workflow control for AI coding agents](./docs/assets/description/01-hero.png)

- Run plan → implement → review → fix loops as explicit workflow steps
- Keep context focused with step-specific personas, policies, knowledge, instructions, and output contracts
- Execute queued tasks in isolated worktrees and inspect logs and reports afterward
- Use Claude Code, Claude SDK, Codex SDK, OpenCode SDK, Pi SDK, the official DeepSeek Harness SDK, Cursor, GitHub Copilot CLI, or Kiro as providers

**T**AKT **A**gent **K**oordination **T**opology orchestrates multiple AI agents with review loops, managed prompts, and per-step permissions.

Talk to AI to define what you want, queue it as a task, and run it with `takt run`. YAML workflow files define the planning, implementation, review, and fix loops. Each agent works with its assigned role, permissions, and context.

TAKT is built primarily for AI coding workflows, but the same model applies beyond coding: any task where multiple AI agents need to coordinate, or where review, judgment, and feedback loops can improve task quality.

TAKT is built with TAKT itself (dogfooding).

## Why TAKT

AI coding agents do not automatically create a stable development process. In long-running work, they forget instructions, accumulate polluted context, blur implementation and review responsibilities, and often force humans to repeat the same feedback again and again.

Adding more rules to prompts, `CLAUDE.md`, or skills can help, but it cannot enforce the process. Whether the rules are followed is still left to the agent's behavior.

TAKT controls agent work through the phases defined in a workflow. Each step receives its own persona, policy, knowledge, instruction, and output contract. The workflow specifies the order of implementation, review, fixes, and re-review, including where to return when fixes are needed. By separating responsibilities, knowledge, and constraints, then giving each agent only what it needs for the current step, TAKT improves task quality without bloating context.

Reviews cannot be silently skipped. Findings route work back to fix steps, and human judgment can be requested when needed. Tasks run in isolated worktrees, and each step leaves logs and reports so the path from task to PR remains traceable.

TAKT runs all of this as a reusable agent process built from roles, phases, judgments, and feedback loops, so the development process stays reviewable and reproducible without constant human intervention.

## Director Web UI

On supported browsers, use voice input to dictate a message and edit it before sending. You can create a goal proposal in a Manager conversation and review proposals from Director and all Managers in **Goals**.

TAKT includes a web UI for asking AI agents to work on a change and following their progress. Director coordinates work across projects.

In Chat, describe the outcome you want. For example, “Add JSON output to our CLI’s `list` command.” This is the goal. When the scope and acceptance criteria are clear, open the goal proposal dialog (「ゴール案を作成」) and request a proposal (「作成を依頼」). Review the proposal in Goals and approve it (「承認」) to hand it to the assigned Manager.

You can return to the same chat anytime and ask, “Is anything waiting for my input?”

<p align="center">
  <img src="./docs/assets/director/chat-en.png" alt="Director answers a question about what needs the user’s input and reports progress on a review finding" width="840">
</p>

*These screenshots use sample projects and translated UI labels.*

Manager decides what tasks the goal needs, and Workers follow the configured workflow. In this example, the editor team is fixing a problem found in review. Director can answer questions covered by the agreed requirements. A decision about changing the CLI’s default output goes to Inbox.

Across the three projects on Board, only the CLI goal needs an answer. Select **Awaiting answer** (「回答待ち」 in the Japanese UI) to open the question in Inbox. For running tasks, the arrow next to the task name opens the current workflow step and logs in Agents.

<p align="center">
  <img src="./docs/assets/director/board-en.png" alt="The Board shows an editor task fixing review findings, a CLI question awaiting an answer, and an SDK pull request awaiting merge" width="840">
</p>

After installing TAKT and configuring your provider, run `takt ui` and open the URL shown in the terminal (by default, `http://127.0.0.1:20525`). For a first request, give Director the absolute path to the Git repository. See the [Web UI guide (Japanese)](./web-ui/README.md#director) and the [Director guide](./docs/director.md).

## Try It in 5 Minutes

From a Git repository with at least one commit:

```bash
npm install -g takt

# Install the SDK for the default provider (claude-sdk)
takt install claude-sdk

# Talk to AI, describe a task, use /go, then choose "Save as Task"
takt

# Execute queued tasks in isolated worktrees
takt run

# Review diffs, merge, retry, requeue, or delete task branches
takt list
```

If this is your first run, configure a provider in `~/.takt/config.yaml` or use the API key environment variables listed in [Configuration](#configuration). SDK-based providers (`claude-sdk`, `codex`, `opencode`, `pi`, and `deepseek-harness`) run with Node.js; run `takt install <provider>` once before using one. CLI-based providers require their external CLIs.

## CodeRabbit Review Loop

On GitHub, run `takt caccia <PR-number>` to wait for CodeRabbit reviews, handle unresolved bot threads in isolated clones, and keep a decision report for each iteration. Merge workflows call the loop through an explicit `caccia` effect. `caccia.enabled` controls whether that effect waits for CodeRabbit and defaults to false. Git push itself does not start Caccia. When enabled, worktree tasks with `auto_pr` and Pipeline with `--auto-pr` also run Caccia after successful PR publication, subject to the exclusions and ordering rules in the configuration guide. See the [CLI reference](./docs/cli-reference.md#takt-caccia) and [configuration guide](./docs/configuration.md#caccia-review-loop).

### Video Tutorial

Follow the [written tutorial](./docs/tutorial.md) with these hands-on walkthroughs:

| Chapter 1 | Chapter 2 |
|-----------|-----------|
| [![Watch TAKT Video Tutorial Chapter 1](https://i.ytimg.com/vi/HUcFFvOy39I/hqdefault.jpg)](https://youtu.be/HUcFFvOy39I) | [![Watch TAKT Video Tutorial Chapter 2](https://i.ytimg.com/vi/UIlM2iM-rmA/hqdefault.jpg)](https://youtu.be/UIlM2iM-rmA) |

## TAKT vs Plain AI Coding Agents

| Plain AI coding agents | TAKT |
|------------------------|------|
| The prompt asks the agent to follow a process | The YAML workflow owns the process |
| Review steps can be forgotten or skipped | Review and fix loops are explicit transitions |
| One long context keeps growing | Each step receives only the context it needs |
| Implementation and review responsibilities blur | Personas, permissions, and output contracts separate responsibilities |
| Work often lands directly in the current tree | Queued tasks run in isolated worktrees by default |
| The path from task to result is hard to audit | Logs and reports preserve the path from task to PR |
| The same process must be recreated by memory | Workflows are reusable, reviewable, and versionable |

## Requirements

TAKT requires Node.js `>=22.22.0` and Git `>=2.38` (goal completion compares trees with `git merge-tree --write-tree`).

The provider you choose determines whether you need to install an external CLI or can run on Node.js alone via a TypeScript SDK.

The default provider is `claude-sdk` (Claude Agent SDK). `claude` is an alias for `claude-sdk`.

To continue using the Claude Code CLI, select `claude-headless` in your provider configuration or pass `--provider claude-headless`. Move any provider permission profile to the selected provider name; the default is now `claude-sdk`, so an old `provider_profiles.claude` setting may no longer apply. Existing sessions labeled `claude` start fresh. See [permission resolution](./docs/configuration.md#permission-resolution-priority) for the migration details.

These providers run via SDK (no CLI required, Node.js only). The SDK is not bundled with TAKT; run `takt install <provider>` once before use, and `takt update` after upgrading TAKT. In a terminal, TAKT offers to install a missing SDK; in CI and other non-interactive runs, install it beforehand. See [Managed SDK installation and updates](./docs/cli-reference.md#managed-sdk-installation-and-updates).

- `claude-sdk` — `@anthropic-ai/claude-agent-sdk`
- `codex` — `@openai/codex-sdk`
- `pi` — `@earendil-works/pi-coding-agent`

The `deepseek-harness` provider uses the official TypeScript SDK and its runtime. It requires Node.js 24.22.3 or later in the 24.x series, or Node.js 26.13.1 or later. Upgrade Node.js first if needed, then run `takt install deepseek-harness` for a new installation or `takt update deepseek-harness` for an existing one. It supports Linux x64/arm64 with glibc `>= 2.28`, macOS arm64 `>= 14.0`, and Windows x64. Sessions cannot restore history after the runtime exits; start a new TAKT session or run after changing its settings. See the [configuration guide](./docs/configuration.md#deepseek-harness-deepseek-harness) for credentials, supported tools, permissions, migration, and recovery.

After changing the Node.js version, run `takt daemon stop` to stop the existing daemon. Start Manager or Director with the new Node.js to start a new daemon. If you use a resident daemon, restart it with `takt daemon --resident`. On macOS arm64, use the npm installation of TAKT with an official Node.js build for DeepSeek Harness. The Nix build of Node.js fails to start the DeepSeek runtime there.

These providers require an external CLI:

- `opencode` — [OpenCode v2](https://opencode.ai/) CLI, plus `takt install opencode` for its SDK.
- `claude-headless` — [Claude Code](https://claude.ai/code)
- `claude-terminal` — [Claude Code](https://claude.ai/code) driven in an interactive terminal session (also requires [`tmux`](https://github.com/tmux/tmux))
- `copilot` — [GitHub Copilot CLI](https://docs.github.com/en/copilot/github-copilot-in-the-cli)
- `cursor` — [Cursor Agent](https://docs.cursor.com/)
- `kiro` — [Kiro CLI](https://kiro.dev/docs/cli/headless/) 3.5.0 or later. TAKT uses the V3 engine and starts a new session when opening a conversation saved with V2.
- `devin` — [Devin CLI](https://devin.ai/)

Optional:

- [GitHub CLI](https://cli.github.com/) (`gh`) — for `takt #N` (GitHub Issue tasks)
- [GitLab CLI](https://gitlab.com/gitlab-org/cli) (`glab`) — for GitLab Issue/MR integration (auto-detected from remote URL)
- Java 17 or later (`java` on `PATH`) — for the model-checking stages of `/verify` in formal specification mode (`quint verify` and the Alloy Analyzer). The Quint CLI itself is bundled with TAKT; see [Formal Specification Verification](./docs/formal-verification.md) for what is downloaded on first use

> **OAuth usage:** Whether OAuth is permitted varies by provider and use case. Check each provider's terms of service before using TAKT.

## Quick Start

### Install

```bash
npm install -g takt
takt install claude-sdk   # or codex, opencode, pi, deepseek-harness
```

With Nix flakes:

```bash
nix run github:nrslib/takt
nix profile install github:nrslib/takt
```

The Nix package installs the TAKT CLI itself. External CLI providers, `git`, and `gh`/`glab` still need to be installed and available on `PATH` or configured separately as described in [Requirements](#requirements).

### Talk to AI and queue tasks

```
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
  ❯ Save as Task           # ← normal flow and initial selection
    Create Issue
    Execute here now
    Continue editing
```

Choosing "Save as Task" saves the task to `.takt/tasks/`. Run `takt run` to execute — TAKT creates an isolated worktree, runs the workflow (plan → implement → review → fix loop), and offers to create a PR when done.

"Create Issue" asks "Save as a task too? [Y/n]" before creating anything. Y or Enter creates the Issue and continues through the existing task-saving and worktree settings flow. n creates only the Issue. Esc returns to the same menu without creating an Issue or task. The Issue option is hidden in `--pr` sessions.

In an ordinary assistant conversation, use `/issue 123` or `/issue 12 34` to replace the current Issue context and continue the same conversation. The next message and `/go` use the fetched Issue content.

Use `/skill:<tool>:<skill-name>` to load a Claude, Codex, or OpenCode skill into the interactive, Manager, or Director TUI. Tab completes tool and skill names. See [Skill expansion in the TUI](./docs/cli-reference.md#skill-expansion-in-the-tui).

```bash
# Execute queued tasks
takt run

# You can also queue from GitHub Issues
takt add '#6'
takt add '#12'

# Execute all pending tasks
takt run
```

> **"Execute here now"** first explains that this TUI will be unavailable until the workflow finishes and that the normal flow is to save the task and use `takt run`. The confirmation defaults to No (`[y/N]`): only y starts the existing execution flow in the current directory without worktree isolation. N, Enter, or Esc returns to the menu with the selection preserved. Esc in the menu returns to conversation input.

### Manage results

```bash
# List task branches — merge, retry, requeue, stop, force-fail, or delete
takt list
```

**Stop** requests a stop for one running task; the worker interrupts itself and determines the final state. **Mark as failed** only changes status and does not stop the worker.

## How It Works

The name TAKT comes from the German word for "beat" or "baton stroke," used in conducting to keep an orchestra in time. TAKT uses **workflow** and **step** consistently in both user-facing and implementation-facing terminology.

A workflow is defined by a sequence of steps. Use `steps`, `initial_step`, and `max_steps`. Each step specifies a persona (who), permissions (what's allowed), and rules (what happens next). Here's a minimal example:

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
        next: implement    # ← fix loop
```

Rules determine the next step. `COMPLETE` ends the workflow successfully, `ABORT` ends with failure. See the [Workflow Guide](./docs/workflows.md) for the full schema, parallel steps, and rule condition types.

Reusable step definitions can be stored in `.takt/steps/` and expanded with `uses` before validation. See the Workflow Guide for fragment lookup and override rules.

Workflow files live in `workflows/` as the official directory name.

When the same workflow name exists in multiple locations, TAKT resolves in this order: `.takt/workflows/` → `~/.takt/workflows/` → builtins.

## Recommended Workflows

| Workflow | Use Case |
|-------|----------|
| `default` | Standard development workflow. Scenario-based planning and test-first development with dynamic implementation companions, multi-perspective parallel peer review, adjudication, and a convergent fix loop. |
| `maintenance` | A `default` variant for existing codebases: preserves contracts outside the change scope and limits work to causally related changes. |
| `simple` | Lightweight workflow with the same minimal structure as `pure`; TAKT selects applicable domain facets per change, always including AI antipattern and architecture guidance. |
| `pure` | Minimal workflow with no injected domain facets — trusts the model's own judgment and skill selection. |
| `takt-default` | The workflow used to develop TAKT itself. Directly applicable to other CLI tool development. |
| `takt-default-team` | A `takt-default` variant that runs implementation and remediation through Team Leader task decomposition. |
| `review` | Multi-perspective review with dynamic reviewer selection and supervisor synthesis, without modifying code. |
| `review-fix` | Multi-perspective review with dynamic reviewer selection, followed by the default workflow's adjudicated, verified remediation loop and final requirement check. |

Domain-specific families (`simple-*` / `frontend` / `backend` / `dual` / CQRS / `*-mini` variants) remain available under the 📦 Legacy category.

See the [Builtin Catalog](./docs/builtin-catalog.md) for all workflows and personas.

## Key Commands

| Command | Description |
|---------|-------------|
| `takt` | Talk to AI, refine requirements, execute or queue tasks |
| `takt exec` | Start instant Assistant/Worker/Review agent mode without writing workflow YAML |
| `takt make` | Start Workflow Maker to create or revise an isolated workflow bundle interactively |
| `takt add` | Refine a task through AI conversation and queue it (also from GitHub Issues) |
| `takt run` | Execute all pending tasks |
| `takt watch` | Monitor the task queue and auto-execute pending tasks (resident process) |
| `takt ui` | Start the Web UI with the Director conversation at `http://127.0.0.1:20525` |
| `takt manager` | Open the goal conversation TUI to discuss, queue, and run tasks with AI. See [Goal Management](./docs/goal-management.md) |
| `takt director` | Open the conversation TUI for oversight across managers; see [Director](#director) |
| `takt list` | Manage task branches (merge, retry, requeue, stop, force-fail, instruct, delete) |
| `takt #N` | Use a GitHub Issue as the initial input for a task |
| `takt merge` | Review, fix, and merge pull requests with a workflow |
| `takt install <provider>` | Install the SDK for an SDK-based provider |
| `takt update` | Update installed provider SDKs to the versions pinned by TAKT |
| `takt eject` | Copy builtin workflows/facets for customization |
| `takt workflow init` | Create a new workflow scaffold |
| `takt workflow doctor` | Validate workflow definitions |
| `takt workflow inspect` | Inspect a workflow's configuration and resolution sources |
| `takt repertoire add` | Install a repertoire package from GitHub |
| `takt daemon stop` | Stop the background daemon |
| `takt daemon --resident` | Keep the daemon running without an open TUI |
| `takt worker` | Run goal tasks on another machine. See the [worker pool guide](./docs/worker-pool.md) |
| `takt caccia` | Handle CodeRabbit review threads for a PR |
| `takt resume` | Resume the latest failed or aborted direct run |
| `takt clear` | Clear agent conversation sessions |
| `takt reset config` | Restore the global configuration template with a backup |
| `takt reset categories` | Restore builtin workflow categories |
| `takt prompt` | Preview each step's assembled prompts |
| `takt export-cc` | Export workflows and agents as a Claude Code skill |
| `takt export-codex` | Export workflows and agents as a Codex skill |
| `takt catalog` | List available facets |
| `takt workflow bundle attach` | Attach a historical workflow bundle to a legacy run |
| `takt metrics review` | Show review quality metrics |
| `takt purge` | Remove old analytics event files |
| `takt telemetry status`, `takt telemetry enable`, `takt telemetry disable` | Inspect or change local routing event recording |
| `takt repertoire remove`, `takt repertoire list` | Remove or list installed repertoire packages |

`merge.ci` controls CI waiting in PR finishing workflows: `auto` (default) confirms no CI after three minutes of head observation, `wait` always waits, and explicit `skip` bypasses CI waiting. See [configuration](./docs/configuration.md#merge-selection).

Manager conversations run in the daemon, so work continues after you close the TUI. Reopen it for the same repository or workspace to continue the conversation. See [Goal Management](./docs/goal-management.md) for goal registration, conversation recovery, and interruption. Use `takt daemon stop` to stop the daemon.

Manager accepts pasted images and keeps referenced images with the conversation. When manager includes a saved image path in a task's instructions, TAKT copies the image into the task's attachments for the workflow to read. Finished goals stay out of the active goal context; use `Ctrl+G` to find them and choose Delete.

Set `manager.runtime_assignments` in `config.yaml` to list the runtime assignments manager may choose for each task. The names refer to `provider.assignments` in `runtime.yaml`; a task keeps its selected assignment when retried or requeued. `manager.refresh_interval_ms` or `TAKT_MANAGER_REFRESH_INTERVAL_MS` controls the TUI refresh interval. See [Goal Management](./docs/goal-management.md) and the [configuration guide](./docs/configuration.md).

Manager automatically queues and runs tasks, incurring provider API costs.

**Slack conversations:** You can also talk to the same manager conversation from a configured Slack channel. Replies stay in the thread where you sent the message; TUI replies are not forwarded to Slack. See [Slack conversations with manager](./docs/configuration.md#slack-conversations-with-manager) for the Socket Mode App manifest, token environment variables, repository settings, and how to answer inquiries. Completion notices continue to use the separate `TAKT_NOTIFY_WEBHOOK` Incoming Webhook.

See the [CLI Reference](./docs/cli-reference.md) for all commands and options.

`takt list --non-interactive --action delete` accepts `--status <status...>` to select one or more of `pending`, `completed`, `failed`, `exceeded`, and `pr_failed`. `running` is not allowed because running tasks cannot be deleted. `--goal <goalId>` selects tasks belonging to that goal. `--branch <branch>` is also available; when used alone, it targets only `completed` tasks.

At least one of `--status`, `--goal`, or `--branch` is required. Without a filter, the command exits with an error without deleting anything. Without `--yes`, it lists the matching task names, statuses, branches, and goals, then exits successfully without deleting anything. Only `--yes` performs deletion. Use `--format json` to return the preview as JSON; JSON output includes `goal_id`.

Deletion targets the task's working clone, worktree session files, clone metadata, branch, and record in `.takt/tasks.yaml`, matching deletion from the interactive list. For clone tasks, it also targets the branch with the same name in the original repository using `git branch -d`. If Git refuses deletion because the branch is not fully merged or for another reason, the branch is retained with a warning while clone and task-record deletion succeed. See [Task Management](./docs/task-management.md) for branch-retention conditions and other details.

```bash
# Preview matching tasks, then delete them after checking the list
takt list --non-interactive --action delete --status failed pr_failed
takt list --non-interactive --action delete --status failed pr_failed --yes

# Preview as JSON
takt list --non-interactive --action delete --status failed pr_failed --format json
```

In the Web UI sidebar, open **Workflow** to edit YAML alongside a workflow
diagram, or open **Settings** to edit global and project settings, consult AI
about proposed changes, and restart the daemon.
See the [Web UI guide (Japanese)](./web-ui/README.md#workflow-と設定).

Open the legacy Viewer (`/viewer`) from the bottom of the Director sidebar. On
narrow screens, open the conversation picker (`会話先`). The Viewer defaults to
Japanese. Use its header to switch between Japanese and English. The browser
remembers your choice for the next visit. Viewer focuses on execution status, the
observed execution path, live logs, and reports. Create a task opens the
dedicated conversation surface for `/setup` and `/go`.

TAKT also ships two client-integration entrypoints: `takt-acp` runs TAKT as an [Agent Client Protocol](./docs/cli-reference.md#acp-agent) agent over stdio JSON-RPC, and `takt-mcp` runs it as a stdio [MCP server](./docs/cli-reference.md#mcp-server) so an MCP client (Codex, Claude Code, …) can enqueue tasks, inspect task/run state, and send additional instructions to running worktree-clone tasks. Use `takt run` or `takt watch` to execute pending tasks.

The MCP tool `takt_cleanup_tasks` lets you preview matching tasks before deleting them. `takt_stop_goal_task` requests a stop for one running goal task while other tasks and the goal continue. See [Task Management](./docs/task-management.md) and [Goal Management](./docs/goal-management.md) for arguments, deletion scope, and behavior after a stop or interruption.

The ordinary `takt` assistant conversation has the same read-only task-state view when its provider supports MCP. Use `/go` to turn a new task into an execution or queued task, `/tell` to select and confirm an additional instruction for a running worktree clone, and `/requeue` or `/retry` to return a failed task to the queue after confirmation.

### Manager judgment and work

Set `manager.final_review.enabled` to `true` for an independent check of each goal PR against its requirements before the ready notification or merge. This review is off by default.

Manager investigates, implements, verifies, performs Git operations, and delegates work as needed to complete assigned goals. It uses normal provider tools and assigned MCP servers, preserving configured provider options. Permissions default to `auto`. See the [configuration guide](./docs/configuration.md#manager-task-workflows) for permissions and task workflow selection.

Use `manager.main_merge` to select how goals are completed. The `branch` mode keeps the finished goal on its branch and pushes that branch when `origin` exists. The `local` mode merges the goal into the local integration branch. Both modes complete goals without creating a PR. Set the mode globally or per project, with project settings taking precedence.

Merges, force pushes, and deletion of remote branches or unsaved work follow explicit human instructions. See [Goal Management](./docs/goal-management.md) for how instructions are handled, secret protection, and migration from legacy settings.


### Instant exec mode

`takt exec` starts TAKT's interactive task-entry mode. The Assistant agent clarifies the request, `/go` turns the conversation into a generated workflow, Worker agent(s) implement the task, Review agent(s) review the result, the Replanning agent asks the user for direction when needed, and loop detection prevents repeated unproductive cycles.

Exec starts from the previous exec configuration, or the default configuration on first run; pass a preset name to start from that preset. Use `/setup` during the conversation to edit agents, loop detection thresholds, presets, and referenced facets. When `/go` runs, TAKT generates `.takt/exec/workflow.yaml` and executes it through the normal workflow engine; use `/cancel` to exit without running. Image attachments are supported while editing input (`/paste-image`, `Ctrl+V`, or an OSC 1337 inline-image paste).

See [Instant Exec Mode](./docs/cli-reference.md#instant-exec-mode) in the CLI Reference for preset resolution order, `/setup` persistence, image handling limits, and `session_key` behavior.

## Director

Open the director conversation TUI in an interactive terminal:

```bash
takt director
takt director --help
```

The daemon owns the conversation. Close and reopen the TUI to continue it; starting from another assigned repository connects to the same conversation. Previous messages and replies are not redisplayed. Human and event turns call the provider and incur costs; a clock alone does not trigger a model call.

Manager advances goals within its repository or workspace, submits tasks, integrates results, and requests completion. Director selects a manager for your request and can set up a manager for the absolute repository paths you supply. Enter `/make-goal` in the TUI or send `make-goal` in the Slack conversation thread to prepare a proposal. After you approve it, Director sends it to the assigned manager to register as a goal or an Epic with child goals. Director answers ordinary questions for delegated goals and sends questions requiring human judgment directly to you. Director only relays an explicit human request to merge to the responsible manager and never performs the merge itself.

Paste images into the Director TUI to include them in a conversation. Director can attach selected images it has received when it sends a message to the assigned manager. See [Discuss pasted images](./docs/director.md#discuss-pasted-images).

See [Using director](./docs/director.md) for manager selection, registration, Slack buttons, question routing, promotion and return, removing a manager (fire), and Slack limitations.

Messages sent through `takt_tell_manager` are saved even while manager is busy. The tool returns an operation ID and manager as soon as the message is saved, without waiting for a reply; messages are processed in saved order. Replies, failures, and interruptions are saved and shown later in the director TUI with the same operation ID. Manager listing reports unreadable projects with reasons and continues with readable managers.

Set `director.slack.channel_id` and `director.slack.allowed_user_ids` in global `~/.takt/config.yaml`. See the [global config field reference](./docs/configuration.md#global-config-field-reference).

**Director on Slack:** Use the same Slack App and `TAKT_SLACK_APP_TOKEN` / `TAKT_SLACK_BOT_TOKEN` as manager, invite the bot to the director channel, and restart the daemon after changing Slack settings. Configuring `director.slack` enables grouped notices and conversations with permitted users. Acceptance notices appear in the original message thread, ordinary conversation results are posted as new messages in the configured channel, and inquiry answers and discussion stay in their original threads. See [Slack conversations with director](./docs/configuration.md#slack-conversations-with-director) for setup and [Director responsibilities](./docs/goal-management.md#director-responsibilities) for the full responsibilities and restrictions.

If you previously set `manager.slack.allowed_user_ids` per repository, move the list to `~/.takt/config.yaml`. It applies to all Managers in the daemon. Keep `manager.slack.channel_id` in each repository.

## Configuration

Store TAKT-managed API keys and tokens in environment variables, project `.takt/credentials.yaml`, or global `~/.takt/credentials.yaml`, in that order of precedence. Keep the populated files out of Git. Plaintext credentials in `config.yaml` and `runtime.yaml` trigger migration warnings in v0.83.0 and will cause errors in the next release.

For Copilot, `TAKT_COPILOT_GITHUB_TOKEN` and `COPILOT_GITHUB_TOKEN` take precedence over `copilot_github_token` in `credentials.yaml`. The saved token takes precedence over `GH_TOKEN` and `GITHUB_TOKEN`.

DeepSeek Harness reads its API key from an environment variable (default `DEEPSEEK_API_KEY`) or its own credential store (default `~/.dsh/.credentials.yaml`). Pi uses the Pi SDK credential store or provider environment variables. Neither reads TAKT’s `credentials.yaml`.

Minimal `~/.takt/config.yaml`:

```yaml
provider: claude-sdk    # claude-sdk, claude (alias), claude-headless, claude-terminal, codex, opencode, deepseek-harness, cursor, copilot, kiro, devin, pi, or mock
model: sonnet       # passed directly to provider
language: en        # en or ja
```

Run metadata, sessions, traces, reports, and other run artifacts remain ordinary
files under `.takt/runs/<run>/`. Resuming partway through a workflow uses the saved
results and reports for the selected position. Requeueing from the beginning does
not resume the previous execution state. See [Task Management](./docs/task-management.md)
for the details of what is inherited.

To select providers or models for individual steps, configure auto routing. Run `takt telemetry enable` to record routing decisions locally. See the [Configuration Guide](./docs/configuration.md) for details.

Or use provider credentials directly (SDK-based providers require `takt install <provider>`; OpenCode also requires its CLI):

```bash
export TAKT_ANTHROPIC_API_KEY=sk-ant-...   # Anthropic (Claude)
export TAKT_OPENAI_API_KEY=sk-...          # OpenAI (Codex)
export TAKT_OPENCODE_API_KEY=...           # OpenCode
export TAKT_CURSOR_API_KEY=...             # Cursor Agent (optional if logged in)
export TAKT_COPILOT_GITHUB_TOKEN=ghp_...   # GitHub Copilot CLI
export TAKT_KIRO_API_KEY=...               # Kiro CLI
export DEEPSEEK_API_KEY=...                 # Official DeepSeek Harness SDK
# Optional: export DEEPSEEK_BASE_URL=https://...
# Pi uses its SDK credential store or provider-native environment variables.
```

See the [Configuration Guide](./docs/configuration.md) for all options, provider profiles, and model resolution.

OpenCode calls have a 60-minute provider-event inactivity limit by default: the
timer resets on each provider event, so a healthy call can run longer while
events continue to arrive. Raise the limit with
`provider_options.opencode.guards.call_timeout_ms` (up to 86,400,000 ms). Guard
profiles and per-model overrides are described in
[Provider inactivity deadline and OpenCode execution guards](./docs/configuration.md#provider-inactivity-deadline-and-opencode-execution-guards).

`provider_options.claude.permissions.deny` passes Claude Code `permissions.deny` rules, such as `Read(./.env)`, to `claude-sdk` and `claude-headless`.
`Read(` rules stop Claude's built-in file tools (Claude applies `Read` rules to tools such as Grep and Glob on a best-effort basis) and the file commands Claude Code recognizes in Bash, such as `cat` and `head`.
They do not stop a command that reads files without naming them, such as `grep -r pattern .`, or a script that opens files itself.
To block the shell commands Claude runs in the sandbox, and the processes they start, from accessing a path at the OS level, add a `Read(` deny rule for that path and enable the Claude Code sandbox with filesystem isolation. Do not set `sandbox.filesystem.disabled` to `true`, because that setting lets sandboxed commands read host files. Commands that run outside the sandbox, such as commands matched by `excludedCommands` or run with `allow_unsandboxed_commands`, are not blocked.
Processes in the sandbox can still read paths that have no deny rule.
Hooks, MCP servers, and other processes outside the sandbox are not blocked.
Set `provider_options.claude.permissions.import_user_read_deny: true` to also import the `Read(` rules from `~/.claude/settings.json`.
Neither key is set by default, and `claude-terminal` is not affected.
See [Claude Code read-deny rules](./docs/configuration.md#claude-read-deny-rules).

Use [command quality gates](./docs/workflows.md#workflow-schema) to run completion checks before report generation.

### Dedicated provider configuration (`runtime.yaml`)

You can keep provider, model, and routing settings in `~/.takt/runtime.yaml`
or `<project>/.takt/runtime.yaml`; the project settings take precedence. Use
this to keep execution settings separate from workflow definitions. When
switching to `runtime.yaml`, do not mix in legacy provider settings. See the
[Configuration Guide](./docs/configuration.md) for migration steps.

Codex and OpenCode profiles accept `context_window: auto`, a fixed positive integer, or `{ initial: 500000, auto_expand: true }`. Automatic selection and expansion use confirmed model limits; `auto` keeps native defaults when those limits cannot be confirmed. A fixed number keeps the capacity fixed. See [context window selection](./docs/configuration.md).

Companion reviewers are disabled by default. Enable them with the top-level
`companion.enabled: true` policy in `runtime.yaml`; global and project policies
combine with logical AND, so a global `false` cannot be re-enabled by a project
setting. See [docs/configuration.md](docs/configuration.md) for the schema, the
migration table, and companion policy details.

## Customization

### Custom workflows

```bash
takt workflow init my-flow   # Create a new workflow scaffold
takt workflow doctor my-flow # Validate a workflow definition
takt eject default           # Copy builtin workflow to ~/.takt/workflows/ and edit
```

### Custom personas

Create a Markdown file in `~/.takt/facets/personas/`:

```markdown
# ~/.takt/facets/personas/my-reviewer.md
You are a code reviewer specialized in security.
```

Reference it in your workflow: `persona: my-reviewer`

`~/.takt/personas/` still works as a compatibility path, but `takt catalog` only scans the `facets/` directories.

See the [Workflow Guide](./docs/workflows.md) for details. The list of builtin personas is in the [Builtin Catalog](./docs/builtin-catalog.md).

## CI/CD

TAKT provides [takt-action](https://github.com/nrslib/takt-action) for GitHub Actions:

```yaml
- uses: nrslib/takt-action@main
  with:
    anthropic_api_key: ${{ secrets.TAKT_ANTHROPIC_API_KEY }}
    github_token: ${{ secrets.GITHUB_TOKEN }}
```

For other CI systems, use pipeline mode:

```bash
takt --pipeline --task "Fix the bug" --auto-pr
```

See the [CI/CD Guide](./docs/ci-cd.md) for full setup instructions.

## Project Structure

```
~/.takt/                    # Global config
├── config.yaml             # Provider, model, language, etc.
├── workflows/              # User workflow definitions
├── facets/                 # User facets (personas, policies, knowledge, etc.)
└── repertoire/             # Installed repertoire packages

.takt/                      # Project-level
├── config.yaml             # Project config
├── workflows/              # Project workflow overrides
├── facets/                 # Project facets
├── tasks.yaml              # Pending tasks
├── tasks/                  # Task specifications
└── runs/                   # Execution reports, logs, context
```

Workflow definitions are stored under `workflows/`.

## Adopting Spec-Driven Development

TAKT workflows can express SDD stages with output contracts and review steps.

The community project [j5ik2o/takt-sdd](https://github.com/j5ik2o/takt-sdd) provides workflows and facets for requirements, implementation, and validation. It supports Claude and Codex. Install it with:

```bash
npm install -g takt-sdd
```

See [External Integrations](./docs/external-integrations.md) for other community integrations.

## Documentation

| Document | Description |
|----------|-------------|
| [Tutorial](./docs/tutorial.md) | Improve one example over three phases while queuing, running, and inspecting tasks |
| [CLI Reference](./docs/cli-reference.md) | All commands and options |
| [Configuration](./docs/configuration.md) | Global and project settings |
| [Observability](./docs/observability.md) | Phase-level usage events and analysis workflow |
| [Workflow Guide](./docs/workflows.md) | Creating and customizing workflows |
| [Builtin Catalog](./docs/builtin-catalog.md) | All builtin workflows and personas |
| [Faceted Prompting](./docs/faceted-prompting.md) | Prompt design methodology |
| [Token Saving](./docs/token-saving.md) | Measuring and reducing token consumption |
| [Formal Specification Verification](./docs/formal-verification.md) | Checking agreed requirements with Quint and Alloy via `/verify` |
| [Repertoire Packages](./docs/repertoire.md) | Installing and sharing packages |
| [Task Management](./docs/task-management.md) | Task queuing, execution, isolation |
| [CI/CD Integration](./docs/ci-cd.md) | GitHub Actions and pipeline mode |
| [External Integrations](./docs/external-integrations.md) | Community examples that extend TAKT without modifying core (audit trails, etc.) |
| [Changelog](./CHANGELOG.md) ([日本語](./docs/CHANGELOG.ja.md)) | Version history |

### Simplified Chinese documentation

Simplified Chinese documentation uses the `.zh-CN.md` suffix so it can coexist with the English and Japanese pages. Start with the [Chinese documentation index](./docs/README.zh-CN.md).

Translated coverage includes the onboarding path (README, tutorial, configuration, and CLI reference), workflow authoring, provider/external integrations, and task management. Other guides are available in English or Japanese.

## Sponsors

TAKT is supported by [CodeRabbit](https://coderabbit.link/nrslib) through its Open Source Support Program.

<a href="https://coderabbit.link/nrslib">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./docs/assets/coderabbit-logo-dark.svg">
    <source media="(prefers-color-scheme: light)" srcset="./docs/assets/coderabbit-logo.svg">
    <img alt="CodeRabbit" src="./docs/assets/coderabbit-logo.svg" height="40">
  </picture>
</a>

## Development Partner

<a href="https://dotloft.jp/">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./docs/assets/dotloft-logo-dark.svg">
    <source media="(prefers-color-scheme: light)" srcset="./docs/assets/dotloft-logo.svg">
    <img alt="Dotloft" src="./docs/assets/dotloft-logo.svg" height="40">
  </picture>
</a>

## Community

Join the [TAKT Discord](https://discord.gg/R2Xz3uYWxD) for questions, discussions, and updates.

## Contributing

PRs that accompany an issue are especially welcome. For bug fixes and small improvements, feel free to submit a PR without waiting for a maintainer response or for discussion to conclude.

For large refactoring or features that affect the project's design or compatibility, we recommend discussing the approach in an issue before implementation to avoid rework.

See [CONTRIBUTING.md](./CONTRIBUTING.md) for details.

## License

MIT — See [LICENSE](./LICENSE) for details.
