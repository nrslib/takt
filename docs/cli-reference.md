# CLI Reference

[English](./cli-reference.md) | [日本語](./cli-reference.ja.md) | [简体中文](./cli-reference.zh-CN.md)

This document provides a complete reference for all TAKT CLI commands and options.

## Global Options

| Option | Description |
|--------|-------------|
| `--pipeline` | Enable pipeline (non-interactive) mode -- required for CI/automation |
| `-t, --task <text>` | Task content (alternative to GitHub Issue) |
| `-i, --issue <N>` | GitHub issue number (same as `#N` in interactive mode) |
| `-w, --workflow <name or path>` | Workflow name or path to workflow YAML file |
| `-b, --branch <name>` | Specify branch name (auto-generated if omitted) |
| `--pr <number>` | PR number to fetch review comments and fix |
| `--auto-pr` | Create PR after execution (pipeline mode only) |
| `--draft` | Create PR as draft (requires `--auto-pr` or `auto_pr` config) |
| `--skip-git` | Skip branch creation, commit, and push (pipeline mode, workflow-only) |
| `--repo <owner/repo>` | Specify repository (for PR creation) |
| `-q, --quiet` | Minimal output mode: suppress AI output (for CI) |
| `--provider <name>` | Override agent provider (claude\|claude-sdk\|claude-headless\|claude-terminal\|codex\|opencode\|deepseek-harness\|cursor\|copilot\|kiro\|devin\|pi\|mock) |
| `--auto-strategy <strategy>` | Override the auto-routing strategy (`cost`\|`balanced`\|`performance`). Applied when execution reaches the current workflow or a workflow-call child with effective `auto_routing`; otherwise, TAKT warns and ignores the option. |
| `--model <name>` | Override agent model |
| `--runtime-assignment <name>` | Select a merged runtime `provider.assignments` entry for this invocation; takes precedence over `provider.directories` |
| `-c, --continue` | Continue from the last assistant session for the current project directory and provider |
| `--tui` | Explicitly require the task-conversation TUI. It is already enabled when stdin and stdout are TTYs. Without a TTY, fail with `--tui requires an interactive terminal` |

Ink draws the task conversation whenever stdin and stdout are TTYs, with or without this flag. Piped input uses the plain reader. With `--tui`, the absence of a TTY causes an error without falling back to that reader. Workflow, mode and post-summary selections use the usual selectors; the TUI draws the conversation.

Enter sends, Shift+Enter or Option+Enter inserts a newline, Ctrl+K cuts to the end of the line, and Esc interrupts the answer in progress. Input submitted while the assistant is answering is queued and sent when it finishes. Before the queue starts moving, ↑ takes back the last queued line for editing. Interrupting an answer sends queued input as the next turn.
When the input contains text, `Ctrl+C` clears the draft without leaving the screen; pressing `Ctrl+C` again with an empty input leaves as before.

Interrupted user messages are quoted in sending order before the next regular message, whether queued or typed later. Another interruption also retains the current message, until an answer completes. Commands do not receive or consume these pending messages; `/go` summarizes the original history, including undelivered messages. The display and history retain each original message once. Ending the conversation without another regular message sends nothing further.

The session stays open after a task runs, until `/cancel`. A result saved by an earlier run (for example a `takt run` finished in another terminal) is discarded without display when the TUI starts. The plain reader still prints it once at startup. Workflows started from the TUI session itself are still announced when they finish.

When the terminal is resized, the TUI briefly pauses live drawing and redraws only the
input/status region once resizing settles. Existing terminal scrollback, including shell
output and earlier conversation messages, remains available through the terminal's usual
scrolling controls. Committed messages are not replayed on resize or when returning from
selectors and tasks. User and AI paragraphs use the terminal's native wrapping, so
previously committed paragraphs can widen again; explicit source newlines remain.
History printed by the older hard-wrapping renderer retains its existing breaks.
The draft, queued input, and in-flight requests are retained.
In the task conversation, the caret row is the first row inside the input box;
status, notices and queued input appear below the box. Earlier display rows are folded,
with `↑ N` indicating their count. Up/down still edits those rows, and folding or
resizing does not change the submitted text.

`--workflow` is the canonical option.

The global config directory (default: `~/.takt/`) can be changed with the `TAKT_CONFIG_DIR` environment variable.

`--runtime-assignment` works on interactive startup, direct execution, pipeline, `run`, `watch`,
and other subcommands. It changes only the assignment's defaults/targets; shared sections and
existing provider/model/auto-strategy override priority stay unchanged. A missing name or no active
runtime provider section fails before any agent starts and reports available names (or no definitions).
The CLI selection applies only to that invocation and is not saved in configuration or task records.
Manager can specify `runtimeAssignment` when enqueueing a task or returning it to pending through retry or requeue; the name is saved as the task's `runtime_assignment`.
Starting with `--runtime-assignment` gives that selection priority over the task's saved value.
Without this option, the task's saved value is used; tasks without one use directory selection as before.
See [Manager runtime assignments](./configuration.md#manager-runtime-assignments) for the conditions for saving and changing task assignments.

```sh
takt --runtime-assignment cost "#123"
takt run --runtime-assignment quality
takt --pipeline --runtime-assignment cost "#123"
```

See [named assignments](./configuration.md#named-assignments) for shared cost/quality presets
and personal assignments in `~/.takt/runtime.yaml`.

## Managed SDK installation and updates

Claude SDK, Codex, OpenCode, Pi and DeepSeek Harness SDKs are separate from the normal TAKT installation. Each TAKT release ships pinned manifests and locks. Installation uses `npm ci --omit=dev --ignore-scripts` in the managed directory and requires npm and registry access.

```sh
takt install claude-sdk
takt install codex
takt install opencode
takt install pi
takt install deepseek-harness
takt update           # Update installed providers with version drift only
takt update codex     # Update the selected provider only
```

Interactive entry points confirm required installations and approximate disk space before execution. Declining to install a missing SDK prevents execution; conversations explain how to install it and return to input. Declining an update keeps the intact older SDK with a warning; if that version fails, TAKT explains how to update it. Running workflows never prompt, install or update. Install required providers explicitly before CI, pipeline and watcher execution.

Approximate sizes are 250 MB for Claude SDK, 340 MB for Codex, 60 MB for OpenCode, 52 MB for Pi and 510 MB for DeepSeek Harness (measured on macOS arm64). Sizes vary by OS and architecture. Claude and Codex include managed CLI binaries. Explicit `TAKT_CLAUDE_CLI_PATH` and `TAKT_CODEX_CLI_PATH` overrides remain supported; same-name commands on PATH are not reused automatically. Install the external OpenCode CLI separately. Use `takt install <provider> --force` to reinstall. Failed updates preserve the previous intact generation.

Pi's exception handler does not add update advice. If you are using an older SDK, update it with `takt update pi`.

## DeepSeek Harness

`takt install deepseek-harness` installs the required official SDK. It needs access to the npm registry. If the provider still malfunctions after installation, run `takt install deepseek-harness --force`. See the [configuration guide](./configuration.md#deepseek-harness-deepseek-harness) for credentials and `provider: deepseek-harness`.

## Manager

In the manager TUI, `Ctrl+R` opens inquiries and `Ctrl+G` opens ongoing goals. Both keys work while manager is processing. When the input box accepts input, `Ctrl+C` clears text if present, and with an empty input box it closes only the manager screen while the daemon continues processing. While input is not accepted, such as while an answer is being saved, `Ctrl+C` closes only the manager screen even if text remains, while the daemon continues processing. Type `/make-goal` in the input box and press `Enter` to create a goal proposal from the current conversation. Even when a proposal is already displayed, this only regenerates it; it does not register the goal. Use `↑↓` to choose **Register goal** or **Return to conversation without registering**, then press `Enter`. The default returns to the conversation and dismisses the proposal. Select **Register goal** to register it. Insufficient material is reported so you can continue the conversation. Typing `/` in the input box shows `/make-goal` as a completion candidate; press `Tab` to accept it. Send `/clear` to start the conversation over: manager's AI begins a new session and earlier messages are no longer shown, while goals and proposals stay as they are. Input starting with `/` other than `/make-goal`, `/verify`, and `/clear` is sent to manager as a regular message. See [Managing goals](./goal-management.md) for menu operations.

Opening manager starts the daemon if needed and waits until it is ready. The TUI sends conversation requests to the daemon and displays results. Accepted turns continue after the TUI closes. Reopening for the same repository or workspace, or opening a second TUI for that assignment, connects to the same conversation and restores any summary awaiting approval. Previous messages, completed tool history, and replies are also shown again in the conversation log, in that order for each turn (Thinking and text shown between tool calls are not). See [Managing goals](./goal-management.md) for message acceptance and waiting, storage, and interruption after a daemon restart.

The daemon does not exit automatically while Slack reception is active or when started with `--resident`. To keep it running without Slack, use:

```bash
takt daemon --resident
```

If a daemon is already running, this command keeps the existing daemon running, explains why resident startup could not proceed, and exits with a nonzero status. To start in resident mode, run `takt daemon stop` to stop the existing daemon, then run `takt daemon --resident`.

This command stays in the foreground. Stop it with `takt daemon stop` from another terminal, or send a signal such as SIGTERM. Plain `takt daemon` and daemons automatically started by manager retain their existing behavior. Without active Slack reception, they exit automatically once all of the following are absent:

- TUI connections and conversation connections being initialized
- Remote worker connections and tasks running in the worker pool
- Pending or running events, unfinished wait requests, and delivery of their results
- Unfinished goals in the monitored projects: goals whose `status` is not `completed` and whose `executionStatus` is not `aborted`
- Inbox JSON events, `pending` or `running` tasks, and undelivered inquiry answers

The daemon waits for project inspection to finish and checks the conditions again. It also stays running when a goal cannot be read and its completion cannot be confirmed. Slack configuration or tokens alone do not keep it running; reception must actually be active. A saved pending summary alone does not keep the daemon running.

If `takt manager` has a different version or CLI path from a resident daemon, it leaves the daemon running, displays the mismatch and update instructions, and exits. To update, run `takt daemon stop`, restart with `takt daemon --resident` from the new version you intend to use, then open manager. A manager with the same version and CLI path reuses the running daemon.

`takt manager` opens a goal conversation TUI in an interactive terminal. It automatically queues and runs tasks, which incurs provider API costs.

## worker

`takt worker` executes daemon goal tasks on another machine. See the [worker pool deployment guide](./worker-pool.md) for the architecture and cloud setup.

| Command | Behavior |
|---------|----------|
| `takt worker --url <url>` | Connects to the daemon and keeps executing assigned tasks; `--url` is required, and the token comes from exactly one of `TAKT_WORKER_TOKEN`, `--token-file <path>`, or `--token <token>` (deprecated: visible to ps, prints a warning) |
| `takt worker add <name> --concurrency <number>` | Registers a worker and prints its connection token to standard output once |
| `takt worker list` | Prints registered names and concurrency separated by a tab |
| `takt worker remove <name>` | Removes a registration and disconnects it |

Run add/list/remove as the daemon user with the same global configuration directory, optionally selected through `TAKT_CONFIG_DIR`. `add` requires `--concurrency`, a nonnegative safe integer. A value of 0 prevents assignment to that worker. `builtin` is reserved. The list shows neither tokens nor connection status. To change concurrency, remove and register the worker again, then supply the new token to the worker.

The startup URL must use HTTPS outside localhost and cannot contain credentials, a query, or a fragment. Use the same TAKT version on the worker and daemon. The registration supplies the worker name and limit; there are no startup `--name` or `--concurrency` options. Stop the worker with SIGINT or SIGTERM.

Removing a registration invalidates its connection token but does not revoke a Git token already distributed. Revoke it on GitHub as well when necessary. See [daemon configuration](./configuration.md#daemon-worker-pool) for builtin capacity and distributed credentials.

## Director

`takt director` opens a conversation TUI in an interactive terminal. The daemon owns the conversation: closing and reopening the TUI continues the same conversation, including when launched from another assigned repository. Previous messages and replies are not redisplayed; history is managed by the provider's session.
When the conversation, answer, or consultation input field accepts input, `Ctrl+C` clears the text if any; with an empty input, it closes the screen while the daemon continues the conversation.
While input is not accepted, such as while an answer is being saved, `Ctrl+C` closes the screen even if text remains, and the daemon continues the conversation.

```bash
takt director
takt director --help
```

Human and event turns incur provider costs. Manager advances goals and executes tasks. Director selects a manager, presents a goal proposal for one human confirmation, answers ordinary questions for delegated goals, and sends human questions to you. It relays explicit human merge instructions to the responsible manager and does not merge PRs itself. See [Using director](./director.md) for registration, question routing, promotion and return, fire, and Slack setup and limitations.

In the TUI, use `Ctrl+V` or direct paste in a compatible terminal to attach an image with a `[Image #n]` reference. Images are stored under `~/.takt/director` by default. Director may explicitly forward received images using the optional `imageAttachmentIds` field of `takt_tell_manager`; omitting it sends text only. Any unknown or unavailable image rejects the entire message. Selected images are copied to manager and passed to its AI, with pending messages protecting the copies from cleanup. See [Discuss pasted images](./director.md#discuss-pasted-images) for lifecycle and provider limitations. Slack image input remains unsupported.

Messages sent through `takt_tell_manager` are saved even while manager is busy. The tool returns an operation ID and manager as soon as the message is saved, without waiting for a reply; messages are processed in saved order. Replies, failures, and interruptions are saved and shown later in the director TUI with the same operation ID. Manager listing (`takt_list_managers`) reports unreadable projects with reasons and continues with readable managers.

## Web UI startup and execution records

Run `takt ui` to start the local Web UI on `http://127.0.0.1:20525`, or pass `--port`. If an instance for the same `TAKT_CONFIG_DIR` is already running, the command prints its actual URL and PID without starting another process. Use `takt ui stop` for a graceful stop and `takt ui restart [--port <number>]` to stop and start it again.

The Web UI server records stop requests, received `SIGINT`, `SIGTERM`, and `SIGHUP` signals, and uncaught exceptions including fatal unhandled promise rejections in `$TAKT_CONFIG_DIR/logs/web-ui-exit.jsonl` (default `~/.takt/logs/web-ui-exit.jsonl`). Each line contains the time, PID, and reason, with a built-in exception type and a known system error code where available. An immediate termination such as `SIGKILL` or a write failure can leave no record.

Director connects to the daemon running under the same `TAKT_CONFIG_DIR`. Its first connection starts a resident daemon if none is running. The daemon runs independently of the Web UI. Use `takt daemon stop` to stop it.

The Web UI stores execution records under `TAKT_CONFIG_DIR`. Using the CLI and Web UI to operate on the same project simultaneously is unsupported. Use one interface at a time while a task runs.

Viewer shows execution status, live logs, and reports. Use “Create task” to start a conversation, then `/setup` to configure the worktree, task branch, base branch, automatic pull-request creation, and draft status. An instruction produced by `/go` keeps those settings. The header switches the display language. When automatic PR creation is enabled, a successful workflow is committed, pushed, and published as a PR. Tasks in `failed` or `exceeded` status can be submitted again with the same settings using `Requeue` in the run detail.

Chat shows your conversation history.

The execution map is evidence-based: “observed participant” and “observed boundary” labels come from persisted lifecycle records, while “pool” indicates scheduler classification rather than an observed edge. `PREV` and `NEXT` name the incoming and outgoing ports of a step or boundary. A parallel invocation is drawn as one fork from the boundary's `PREV` port and one join into its `NEXT` port; participants are not connected to each other merely because their events were recorded sequentially.

For credentials in Web UI MCP settings, use an environment-variable reference in `${ENV_VAR}` form. See the [Web UI guide](../web-ui/README.md) for setup and operations.

## Interactive Mode

A mode where you refine task content through conversation with AI before execution. Useful when task requirements are ambiguous or when you want to clarify content while consulting with AI.

The ordinary assistant conversation can also read compact task and run state through read-only MCP tools. Ask about the task by name or summary; the assistant reads detailed logs and reports only for a run you identify. When the requested change is ready, use `/go` for a new task, `/tell` for an additional instruction to a running worktree-clone task, or `/requeue` and `/retry` to return a failed task to the queue.

```bash
# Start interactive mode (no arguments)
takt

# Specify initial message (short word only)
takt hello
```

**Note:** `--task` option skips interactive mode and executes the task directly. Issue references (`#6`, `--issue`) are used as initial input in interactive mode.

In the TUI conversation history, submitted user messages are initially printed with a full-width background band, one blank row above and below the text, and a `❯` marker followed by a space. The band and text colors adapt to the terminal background when the terminal reports it, with a dark-gray and white fallback. Previously painted background padding is not repainted when the terminal is resized. The current, unsubmitted draft remains in the normal input area and does not use this styling. You can scroll through earlier messages while an answer is being generated with your terminal's usual mouse wheel or scroll shortcut.

### Flow

1. Select workflow
2. Select interactive mode (assistant / grill-me / persona)
3. Refine task content through conversation with AI
4. Finalize task instructions with `/go` (you can also add additional instructions like `/go additional instructions`)
5. Execute (run workflow, create PR)

`/go` creates instructions for the latest task topic; earlier topics are included only when you explicitly combine them into the same task.

When an Issue is loaded, each `/go` judges whether the latest task belongs to that current Issue. A related instruction shows `Issue: #N` immediately after the task heading in the preview, before the existing action menu. Execute, Save as Task, and Create Issue use N only when that line matches the current Issue. Unrelated tasks follow the flow without a loaded Issue. Choose Continue editing to correct the binding; no extra confirmation is added. After `/issue` replaces the context, the next instruction is judged again without inheriting earlier bindings.

### Interactive Mode Variants

| Mode | Description |
|------|-------------|
| `assistant` | Default. AI asks clarifying questions before generating task instructions. |
| `grill-me` | Resolves material decision branches one recommended question at a time, then suggests `/go` when the requirements are ready. |
| `persona` | Conversation with the first step's persona (uses its system prompt and tools). |

### Conversation Settings Commands

| Command | Effect |
|---------|--------|
| `/workflow` | Select another workflow. |
| `/interaction` | Select another interactive mode. |
| `/provider` | Select another provider. |
| `/model <value>` | Use a free-form model override for this conversation. |
| `/effort <value>` | Use a free-form reasoning effort override for this conversation. |
| `/tell [instruction]` | Select a running worktree-clone task, review an additional instruction, and send it after confirmation. With no inline instruction, the latest discussion about that task is converted into a standalone additional-instruction body. An interactive terminal is required; no instruction is sent when confirmation is unavailable. |
| `/requeue [guidance]` | In an assistant or grill-me conversation, requeue a failed or exceeded task. Independent selection uses the conversation agreement and guidance. Invalid responses receive one correction request before manual selection. Review the task details and confirm with Y/n. Without guidance, exceeded tasks keep the saved stopping position. |
| `/retry [guidance]` | In an assistant or grill-me conversation, select a failed task and start position, with one correction request for invalid responses before manual selection, and prepare a complete revised order for Save task / Continue confirmation. The inline text is guidance, not a task name. |

`/tell` is available in the ordinary CLI/TUI `assistant`, `grill-me`, and `persona` conversations, including after switching between those modes. It still requires a running task backed by a valid TAKT-managed worktree clone when selecting a recipient. The Web UI does not execute the local `/tell` handoff; text such as `/tell review this task` is sent to the assistant as a regular message. Dedicated Retry and Instruct conversations do not expose `/tell`; use their task-action controls instead.

Use `/issue <number>` or `/issue <number> <number> ...` in an ordinary CLI/TUI `assistant`, `grill-me`, or `persona` conversation to fetch Issues from the configured VCS provider and replace the current Source Context. Both bare numbers and `#`-prefixed numbers are accepted. The conversation history and AI session stay active; later messages and `/go` use the replacement context. If fetching any requested Issue fails, the existing context remains active. This command is not available in `takt exec`.

Use `/requeue` and `/retry` in CLI/TUI `assistant` and `grill-me` conversations. `/requeue` confirms and resubmits a failed or exceeded task. `/retry` revises a failed task's instructions before resubmitting it. Both commands select through independent AI calls using the latest conversation agreement, inline guidance, complete workflow and step paths, and heading descriptions. Each stage retries malformed or out-of-candidate responses once, then offers manual selection with a reason distinguishing JSON format mismatch, unknown task name, and unknown start position ID. Undecided responses and provider failures go directly to manual selection. Cancelling selection or confirmation leaves the task unchanged and records the result in the conversation. Both commands return the confirmed task to `pending` without running it immediately. Both require an interactive terminal; without a TTY, neither selection nor task changes occur. To change the restart position for an exceeded task, add guidance to `/requeue`. In the Web UI, use the action on the task instead.

Selections are temporary and are not persisted. Workflow, mode, provider, and model changes create a new AI session on the next ordinary message or `/go`; the prior transcript is included once as reference context. An effort-only change applies to the next call in the current session. Changing provider clears temporary model and effort overrides. If multiple settings commands are run before the next input, only the most recently selected value for each setting is applied. These conversation overrides do not affect workflow execution.

The results of saving, creating an Issue, or executing after /go, and of /tell, /retry, and /requeue, are recorded in the conversation with the same facts as the screen notice. Subsequent messages and /go can refer to the saved task name, Issue number, cancellation, and failure reason. Saving or Issue creation failures return to the same conversation after displaying the reason. Cancelling the save settings also returns to the conversation without reopening the selector. If saving fails after an Issue was created, the notice distinguishes the existing Issue from the unsaved task. Notices for /issue and conversation settings changes are excluded from these operation records.

### Skill Expansion in the TUI

Start a message in the ordinary conversation TUI, the manager TUI, or the director TUI with `/skill:<tool>:<skill-name>`:

```text
/skill:claude:review-helper Review this diff
```

The referenced tool is independent of the conversation provider. Skills are read from these fixed locations:

| Tool | SKILL.md location |
|------|-------------------|
| `claude` | `~/.claude/skills/<skill-name>/SKILL.md` |
| `codex` | First `~/.agents/skills/<skill-name>/SKILL.md`, then `~/.codex/skills/<skill-name>/SKILL.md` |
| `opencode` | `~/.config/opencode/skills/<skill-name>/SKILL.md` |

For duplicate Codex names, the first location wins. The second is used only when the first candidate is absent; a read failure does not trigger fallback. Environment variables such as `CODEX_HOME` and `XDG_CONFIG_HOME`, configuration overrides, and project-local skills do not change this lookup.

The outgoing message includes the SKILL.md contents, the skill directory, and your following instructions. Auxiliary files such as scripts and references are not embedded. Skill files are never modified. Names containing path separators or `..` are rejected, as are paths that escape the fixed location through symlinks.

TAB completes tool and skill names. For example, `/skill:cl` becomes `/skill:claude:`. Multiple matches are displayed; use the arrow keys and TAB to select one. Codex candidates combine both locations without duplicates. A missing location produces no candidates and leaves the input unchanged.

If a skill cannot be read, the TUI displays an error with the attempted path and sends nothing to the AI. Codex errors show both paths. Expansion does not apply to `/skill:` inside ordinary text, existing slash commands, or input in exec or Slack.

### Formal Specification Verification

When formal specification mode is enabled for the current interactive session, run `/verify` to verify the current agreement in one shot. TAKT asks the assistant to output the current agreement as Quint and Alloy specifications, runs the verifiers on the extracted code blocks, and sends the results back to the same session for the assistant to interpret. The basic Quint stages run with nothing extra installed; model checking with `quint verify` and the Alloy Analyzer needs Java 17 or later.

See [Formal Specification Verification](./formal-verification.md) for requirements, first-run downloads, how the stages and verification targets are chosen, and how to read the result.

### Execution Example

```
$ takt

Select workflow:
  > default (current)
    Development/
    Research/
    Cancel

Interactive mode - describe your task. When ready, use /go to create the instruction and run it.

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

## Direct Task Execution

Use the `--task` option to skip interactive mode and execute directly.

```bash
# Specify task content with --task option
takt --task "Fix bug"

# Specify workflow
takt --task "Add authentication" --workflow dual
```

**Note:** Passing a string as an argument (e.g., `takt "Add login feature"`) enters interactive mode with it as the initial message.

## Workflow Maker

`takt make` starts the TTY-only Workflow Maker. Before the conversation, choose New workflow or a project, global, built-in, or repertoire workflow as the base. Existing workflows are reference inputs only; Workflow Maker never edits the selected source.

Use `/workflow` to replace the base during the conversation and `/go` to prepare a complete implementation instruction. The approval screen shows the planned `.takt/make/YYYYMMDD-HHmmss-SSS/` path and offers exactly Execute, Continue editing, and Cancel. No Maker artifact is written until Execute is selected.

An approved run copies the statically reachable dependency closure into an isolated directory containing `workflows/`, `steps/`, `facet-pools/`, and `facets/`, rewrites references to the copies, and runs the built-in `workflow-maker` directly with that directory as its working directory. It does not create a task, worktree, commit, push, or pull request. Dynamic or unresolved dependencies fail before execution. Completed and failed runs remain at their displayed paths, including the doctor report when one was produced.

```bash
takt make
```

## ACP Agent

`takt-acp` starts TAKT as an Agent Client Protocol agent over stdio JSON-RPC.
Launch it from an ACP-compatible client as the agent command:

```bash
takt-acp
```

The ACP session `cwd` must be an absolute path. TAKT uses that directory as both the conversation base and workflow project root. By default, `session/prompt` is an enqueue-first conversation entrypoint: prompts such as "enqueue this task" or "make it a pending task" add a pending task to `.takt/tasks.yaml` with `worktree: true`, and the task can later be executed with `takt run`. Direct workflow execution is kept only for explicit requests such as "run it now" or "execute now"; ambiguous prompts stay in the conversation. The main ACP UX does not depend on `/go`, which follows the session `defaultAction` and is enqueued by default.

If an ACP prompt creates or directly executes a task, TAKT uses the `default` workflow unless the conversation result explicitly provides another workflow.

`session/new` may omit `mcpServers`; omitted or empty `mcpServers: []` is treated as no MCP servers. Stdio MCP servers are passed to workflow execution, but TAKT fails fast before the run when the effective provider for a step does not support MCP servers. Non-stdio MCP transports, duplicate MCP server names, and duplicate trimmed MCP env names are rejected during session creation.

TAKT currently supports `initialize`, `session/new`, `session/prompt`, `session/cancel`, and `session/update` notifications. `additionalDirectories` is not advertised and non-empty `additionalDirectories` requests are rejected.

## MCP Server

`takt-mcp` starts TAKT as a stdio Model Context Protocol server. Register it in an MCP client when you want to enqueue tasks, inspect task/run state, or send an additional instruction to a running worktree-clone task without shelling out to TAKT commands.

```bash
takt-mcp
```

For Codex, add a stdio MCP server to `~/.codex/config.toml`, or to project-scoped `.codex/config.toml` for trusted projects:

```toml
[mcp_servers.takt]
command = "takt-mcp"
```

You can also add it with the Codex MCP CLI:

```bash
codex mcp add takt -- takt-mcp
```

The server exposes these tools:

| Tool | Description |
|------|-------------|
| `takt_enqueue_task` | Save a pending task to `.takt/tasks.yaml`, optionally linking or creating an issue. |
| `takt_list_tasks` | Read compact task and run summaries without loading log or report contents. |
| `takt_get_run` | Read one run's current step, phase, logs, reports, and live-intervention delivery state. |
| `takt_tell_run` | Recheck and send an additional instruction to one running worktree-clone task. |
| `takt_cleanup_tasks` | Preview filtered tasks and delete them only with `confirm: true` (`all` only). |

`takt_cleanup_tasks` previews filtered tasks before deletion. It requires an absolute `cwd` and a `reason`. Optional inputs are `statuses` (one or more of `pending`, `completed`, `failed`, `exceeded`, and `pr_failed`; `running` is not allowed), `goalId`, `branch`, and `confirm` (default `false`). At least one of `statuses`, `goalId`, or `branch` is required.

Omitting `confirm` or setting it to `false` returns only the matching list without deleting anything. Only `confirm: true` deletes tasks, with the same deletion scope as `takt list`. This tool is available only in the `all` tool set, not in `read-only` or `manager`; `manager` has the separate `takt_remove_goal_task` tool.

`takt_stop_goal_task` is available in the `manager` and `all` tool sets. Pass an absolute `cwd`. From one task item returned by `takt_list_tasks`, pass its `name` value as `taskName` and use its `goalId` and `executionId`. The owner PID must be alive. When an owner start time is saved, the current start time must be available and match it. Without a saved start time, matching goalId, taskName and executionId, running status, and a live owner PID are sufficient to accept the request. Mismatched identities, non-running tasks, and ended owners are rejected with a reason and no stop request is saved. The tool only saves the request; the task stays `running` while its worker polls every 500 ms and aborts itself. After execution and cleanup finish, the worker saves `failed` with a task stop reason, distinct from a goal abort. Other tasks and the goal remain active. Repeated requests return the saved request only if the same execution is still `running` and its owner can be verified when the request is evaluated; retries use a new execution ID.

Before processing each project's events, the daemon recovers interrupted tasks to `failed` and creates goal-task completion events, even when no pending tasks exist. Recovery requires an absent or dead owner PID, or a known mismatch between the saved and current owner start times. A live PID with unavailable saved or current owner identity is left running.

Every tool `cwd` is resolved with `realpath` and must stay inside the MCP server's allowed project root. By default that root is the directory where `takt-mcp` was started.

Use `--tool-set read-only` when registering a server for a client that should only inspect task state. This exposes `takt_list_tasks` and `takt_get_run`; it does not expose `takt_enqueue_task` or `takt_tell_run`. The assistant conversation uses this read-only tool set automatically. Providers without MCP support continue the conversation and report that task-state lookup is unavailable.

### `takt_enqueue_task`

Required input:

| Field | Type | Description |
|-------|------|-------------|
| `cwd` | absolute path string | Project root where `.takt/tasks.yaml` is written. |
| `task` | string | Task instruction body. |
| `workflow` | string | Workflow name or path. MCP callers must ask which workflow to use before enqueueing. |
| `autoPr` | boolean | Save the task with auto-PR enabled. MCP callers must ask before enqueueing. |

Optional input:

| Field | Type | Description |
|-------|------|-------------|
| `worktree` | boolean | `true` creates an automatic isolated worktree. Defaults to `true`. MCP input does not accept custom worktree paths. |
| `draftPr` | boolean | Save explicit `true` / `false` as `draft_pr`, overriding project and global settings at execution time. Omission saves no value and preserves configuration inheritance. |
| `issue.number` | positive safe integer | Link an existing issue without calling an issue provider. |
| `issue.create` | `true` | Create an issue through the configured issue provider before enqueueing. |
| `issue.title` | string | Optional non-empty title for a newly created issue. Limited to 255 characters. |
| `issue.labels` | string array | Optional non-empty labels for a newly created issue. |
| `taskContext.branch` | string | Local branch name to save with the task. |
| `taskContext.baseBranch` | string | Base branch name to save with the task. |
| `taskContext.prNumber` | positive safe integer | Pull request number to save with the task. Values greater than `Number.MAX_SAFE_INTEGER` are rejected. |

Input limits: `task` is limited to 128 KiB, `workflow` to 128 characters, an issue title to 255 characters, each issue label to 100 characters, and at most 20 labels.

A successful enqueue returns saved `worktree`, `autoPr`, and `draftPr` in addition to the existing `taskName`, `tasksFile`, `workflow`, and issue-related fields. Omitted `worktree` returns the saved value `true`; omitted `draftPr` returns `null`, not the effective configuration value. These rules apply to ordinary enqueue, existing issue linkage, and new issue creation. The combination `autoPr: false` and `draftPr: true` is saved as given; automatic PR creation still follows `autoPr`.

The `issue` object must be exactly one of `{ "number": 123 }` or `{ "create": true, "title"?: "...", "labels"?: ["..."] }`; mixed keys, empty titles or labels, and unknown keys are rejected. A successful issue-backed enqueue returns `issueNumber`. If issue creation succeeds but task saving fails or is cancelled after the issue number is resolved, the issue remains open and the MCP error result includes `issueCreated`, `issueNumber`, optional `issueUrl`, `taskEnqueued`, `stage`, and a sanitized `error`. Retry with `{ "issue": { "number": issueNumber } }` to avoid creating another issue. If `stage` is `issue_number_parsing`, `issueNumber` is unavailable; use the optional `issueUrl` to identify the created issue and obtain its number before retrying.

MCP can enqueue tasks, inspect task/run state, and send additional instructions to running clone tasks. Use `takt run` to execute pending tasks and `takt watch` to monitor and execute them continuously.

### `takt_list_tasks`, `takt_get_run`, and `takt_tell_run`

All three tools require the absolute project `cwd` and are limited to the project root allowed by the server. `takt_list_tasks` returns names, summaries, statuses, workflows, run slugs, and available current steps; it does not return log or report bodies. `takt_get_run` takes a `runSlug` from the list and returns details for that run, including step logs, reports, and live-intervention delivery state. `currentStep` is the current step recorded for the run: normally the top-level step, but it becomes the branch step when a branch of a top-level parallel step starts a step of its child workflow. `currentStepPath` lists each workflow and step from the top-level workflow down to the running leaf step, and only the last entry carries the leaf's `startedAt` and `executionCount`. The leaf is the top-level step itself, a step of a child workflow, a parallel step itself, or a loop monitor judge step (a step starting with `_loop_judge_` in the workflow of the step that triggered it). When `currentStep` names a branch of a top-level parallel step and the latest step that branch started in the current run of the parallel step is running, the path lists the parallel step, that branch step, and then the steps of the child workflow the branch calls. Once that step of the branch has completed or the child workflow of the branch has ended, the leaf is the parallel step itself, with the start of its current run, until the branch logs its next start. `executionCount` counts starts of the leaf from the same call site in the latest log; `0` means the start of the current step is not logged yet (`currentStepPath` then holds only `currentStep`), and `null` means unknown. `takt_tell_run` takes a non-empty `content`, verifies that the selected slug still identifies a running worktree-clone task immediately before writing, and returns a rejection reason without writing when the run is finished, missing, mismatched, or not a clone.

`takt_list_tasks` returns all tasks even when an individual worktree validation or run metadata read fails. Only the affected entry gains a sanitized `error` string alongside its available basic information; other entries retain their previous contents. Run information is never read from a worktree that failed validation. An unreadable queue or a `cwd` outside the allowed root remains a whole-tool error with no task array.

After delivery succeeds, `takt_tell_run` and CLI `/tell` append instructions to the task's source `order.md` and refresh the active run's `context/task/order.md`. When persistence succeeds, each addition retains its instruction ID and receipt time so later agents and resumed runs can read it. If persistence fails, a warning is written to standard error; the accepted instruction remains delivered and tell still succeeds.

## Instant Exec Mode

`takt exec` starts TAKT's interactive task-entry mode without writing workflow YAML by hand. The Assistant agent clarifies the request, `/go` turns the conversation into a generated workflow, Worker agent(s) implement the task, Review agent(s) review the result, the Replanning agent asks the user for direction when needed, and loop detection prevents repeated unproductive cycles.
In the exec conversation and the single-question input shown by `/setup`, `Ctrl+C` clears the draft when there is text.
With an empty input, `Ctrl+C` in the conversation ends `takt exec`.
In a `/setup` question with an empty input, it closes only that question without ending `takt exec`.
The setting is then left unchanged, or `/setup` goes on with the current value shown in the question.

```bash
takt exec          # use previous config, or default on first run
takt exec backend  # start from a named preset
takt exec --list   # list available exec presets
```

Preset lookup order is project `.takt/exec/presets/`, then global `$TAKT_CONFIG_DIR/exec/presets/` (or `~/.takt/exec/presets/` when unset), then builtin `builtins/exec/presets/`. Builtin/default presets define agent roles, facets, and loop thresholds only. Provider and model are resolved from normal TAKT configuration when exec mode starts, and the same resolved values are used for the Assistant dialogue and `/setup` display. The generated workflow uses capabilities for tool/skill needs; provider/model/options remain in `runtime.yaml` (or retained legacy config). `effort` is emitted only when it is explicitly configured. Each Codex repository or user Skill scope is inherited when that scope is omitted, and the resolved capability is emitted in the generated workflow. Changes made in `/setup` are saved to `$TAKT_CONFIG_DIR/exec.yaml` (or `~/.takt/exec.yaml` when unset) for the next exec session.

Inside exec mode:

| Command | Description |
|---------|-------------|
| `/setup` | Edit agents, replan facets, loop detection thresholds, and project/global presets |
| `/go` | Summarize the latest task topic into executable task instructions and run the generated workflow |
| `/go <note>` | Run with an additional note appended to the conversation summary |
| `/paste-image` | While editing the current input line, replace the line with a clipboard image placeholder |
| `/cancel` | Exit without executing |

`/setup` can save/delete project or global presets. Instruction, knowledge, and policy fields reference normal facets; new facets are saved under `.takt/facets/{instructions,knowledge,policies}/` or `$TAKT_CONFIG_DIR/facets/{instructions,knowledge,policies}/` (or `~/.takt/facets/{instructions,knowledge,policies}/` when unset).

On `/go`, TAKT writes `.takt/exec/workflow.yaml` and executes it through the existing workflow engine. `/go` with no prior conversation and no inline task text is rejected before creating the workflow. The review result reports are read from the completed run and injected back into the exec assistant session for the final summary.

Image attachments are available while editing exec input. Use `/paste-image` or `Ctrl+V` to attach a clipboard image on macOS, or paste an OSC 1337 inline image from a compatible terminal. TAKT inserts a `[Image #N]` placeholder. The image is sent with an Assistant request only when the current message or `/go <note>` references that placeholder; placeholders that were not attached in the session are treated as normal text. When `/go` runs, referenced stored images are copied into the generated task spec and listed in its attachment section. Supported formats are PNG, JPEG, GIF, and WebP; inline and clipboard images are limited to 10 MiB. TAKT rejects unsupported image data, mismatched inline-image filename types, oversized images, and stored attachments whose temp path is missing, a symlink, or not a regular file. Providers without native image input receive local path references in the prompt.

Generated exec workflows use `session_key` to keep Worker agent, Review agent, and Replanning agent sessions separate even when they share a persona. Loop detection judges always use fresh sessions. In user-authored workflows, `session_key` is supported only on normal agent steps and parallel sub-steps; it is not supported on system steps, workflow_call steps, loop-monitor judges, or parallel parent steps. The effective session key is suffixed with the resolved provider.

## GitHub Issue Tasks

You can execute GitHub Issues directly as tasks. Issue title, body, labels, and comments are automatically incorporated as task content.

```bash
# Execute by specifying issue number
takt '#6'
takt --issue 6

# Issue + workflow specification
takt '#6' --workflow dual
```

**Requirements:** [GitHub CLI](https://cli.github.com/) (`gh`) must be installed and authenticated.

## Task Management Commands

Batch processing using `.takt/tasks.yaml` with task directories under `.takt/tasks/{slug}/`. Useful for accumulating multiple tasks and executing them together later.

### takt add

Refine task requirements through AI conversation, then add a task to `.takt/tasks.yaml`.

```bash
# Refine task requirements through AI conversation, then add task
takt add

# Add task from GitHub Issue (issue number reflected in branch name)
takt add '#28'
takt add --issue 28

# Specify the workflow for the queued task
takt add -w default

# Create a task from PR review comments
takt add --pr 123
```

`-w, --workflow <name or path>` sets the workflow saved with the task, and `--pr <number>` creates a task from the PR's review comments.

Markdown images and HTML `<img src>` references in GitHub PR and Issue bodies and comments become task attachments automatically. A PR whose description contains a GitHub attachment image can be registered even without review comments. Successful references keep their original syntax and receive `[Image #N]` immediately afterward, with paths listed in the `## 添付画像` section of `order.md`.

```bash
takt add --pr 123 -w default
takt add --issue 28 -w default
takt --pipeline --pr 123 -w default
takt --pipeline --issue 28 -w default
```

Only GitHub attachment URLs are downloaded. PNG, JPEG, GIF, and WebP require matching Content-Type and magic bytes, with a 10 MiB limit per image. Retrieval, validation, or temporary saving failures warn and skip the affected image while registration and execution continue. This guarantee does not cover failures when copying images into the task spec. Authenticated `gh` credentials are preferred, but token authentication cannot access private attachments in some environments; successful retrieval is not guaranteed. See [Task Management](./task-management.md#automatic-github-pr-and-issue-image-attachments) for saved and execution-time paths.

### takt run

Execute all pending tasks from `.takt/tasks.yaml`.

```bash
# Execute all pending tasks in .takt/tasks.yaml
takt run

# Ignore workflow max_steps and continue until another stop condition occurs
takt run --ignore-exceed
```

Without `--ignore-exceed`, a task that reaches workflow `max_steps` stops with `exceeded` status and persists retry metadata in `.takt/tasks.yaml`. With `--ignore-exceed`, `takt run` ignores only that iteration limit, continues execution, and does not write exceeded retry metadata.

### takt watch

Monitor `.takt/tasks.yaml` and auto-execute tasks as a resident process.

```bash
# Monitor .takt/tasks.yaml and auto-execute tasks (resident process)
takt watch

# Ignore workflow max_steps and continue running tasks instead of marking them exceeded
takt watch --ignore-exceed
```

`takt watch --ignore-exceed` has the same semantics as `takt run --ignore-exceed`: it ignores the workflow `max_steps` iteration limit and does not write `exceeded` retry metadata to `.takt/tasks.yaml`.

### takt caccia

Wait for CodeRabbit and handle its unresolved review threads on an existing GitHub pull request. Each iteration runs the configured Caccia workflow in a temporary clone, records a decision report under `.takt/runs/`, pushes fixes, resolves the reviewed CodeRabbit threads, and waits for a review of the pushed commit. Human-started review threads are left untouched. If a CodeRabbit rate-limit notice provides a retry time before the original wait deadline, Caccia posts one `@coderabbitai review` request after that time is reached; it does not post review replies.

```bash
takt caccia 123
```

During execution, Caccia shows review waiting and continued polling, unresolved thread counts, temporary clone creation, pushed commits, resolved threads, the iteration number and limit, and the return to review waiting after each iteration. Workflow headers, steps, streams, and status use the same display as a normal `takt run`.

The PR number is required. Exit code `0` means no unresolved CodeRabbit threads remain after review. A non-zero code indicates that the repository is not using GitHub, CodeRabbit did not post before the wait limit, the iteration limit was reached, or execution failed. The iteration-limit message includes the number of remaining threads. This command requires an authenticated GitHub CLI (`gh`).

Git fetch and push in the temporary clones used by `takt merge` and `takt caccia` use your usual Git configuration and credentials.

`wait_timeout_ms` bounds the initial CodeRabbit review wait and each pushed-commit review wait, including a retry request. If a rate-limit notice gives a retry time before the deadline, Caccia requests one review when that time arrives; a retry time at or beyond the deadline skips Caccia immediately. A review still incomplete at the deadline after a rate-limit notice also skips Caccia. Without a rate-limit notice, an initial timeout skips Caccia and a pushed-commit timeout is an error. This command exits non-zero on a skip or error.

### takt list

List task branches and perform actions (merge, delete, merge from root, etc.).

```bash
# List task branches (merge/delete)
takt list

# Non-interactive mode (for CI/scripts)
takt list --non-interactive
takt list --non-interactive --action diff --branch takt/my-branch
takt list --non-interactive --action delete --branch takt/my-branch --yes
takt list --non-interactive --format json
```

`--action` accepts `diff`, `sync`, `try`, `merge`, or `delete`. Actions other than `delete` require `--branch` in non-interactive mode. A failed `sync` exits with code `1`.

`takt list --non-interactive --action delete` accepts `--status <status...>` to select one or more of `pending`, `completed`, `failed`, `exceeded`, and `pr_failed`. `running` is not allowed because running tasks cannot be deleted. `--goal <goalId>` selects tasks belonging to that goal. `--branch <branch>` is also available; when used alone, it targets only `completed` tasks.

At least one of `--status`, `--goal`, or `--branch` is required. Without a filter, the command exits with an error without deleting anything. Without `--yes`, it lists the matching task names, statuses, branches, and goals, then exits successfully without deleting anything. Only `--yes` performs deletion. Use `--format json` to return the preview as JSON; JSON output includes `goal_id`.

Deletion removes the task's working clone, worktree session files, clone metadata, branch, and record in `.takt/tasks.yaml`, matching deletion from the interactive list. For a task configured with `worktree: false`, its recorded branch and uncommitted changes are left untouched. A task with `worktree` set to `true` or a path string and no recorded `worktree_path` keeps its recorded branch regardless of task status or whether the branch is merged. If clone metadata exists for that recorded branch, its clone and metadata are still cleaned up.

```bash
# Preview matching tasks, then delete them after checking the list
takt list --non-interactive --action delete --status failed pr_failed
takt list --non-interactive --action delete --status failed pr_failed --yes

# Preview as JSON
takt list --non-interactive --action delete --status failed pr_failed --format json
```

In interactive mode, **Merge from root** merges the root repository HEAD into the worktree branch with AI-assisted conflict resolution.

In interactive mode, **Delete selected…** opens a checkbox list of non-running tasks. Select tasks with Space and confirm the selection with Enter, then approve one confirmation showing the selected count. Empty selections, cancellation, or declining confirmation return to the menu without deleting anything. Each selected task uses the same cleanup as individual **Delete**, including branches and merge-task clones; tasks with `worktree: false` keep their recorded branches and uncommitted changes, as do tasks with `worktree` set to `true` or a path string and no recorded `worktree_path`, regardless of status or whether the branch is merged. If clone metadata exists for a recorded branch, its clone and metadata are still cleaned up. Processing continues after a failure and ends with `Deleted M of N tasks.` showing the successful and selected counts. **All Delete** and individual **Delete** remain available with their existing behavior.

#### Consult a running task

In `takt list`, **Stop** requests a stop for one running task after confirmation. The worker interrupts itself and determines the final state. **Mark as failed** only changes the task status and does not stop the worker.

Selecting a task in `takt list` opens its status-specific action menu. Existing actions such as Instruct and Requeue remain available for their respective task states. For a running task with a worktree clone, select **Interactive** to open the ordinary assistant conversation with that task as the initial `/tell` target. The conversation can inspect other tasks, discuss a new task, and use `/go` to execute or save it. `/tell` displays the task name, workflow, current step, and instruction, then writes only to the task selected at confirmation; `/cancel` closes the conversation or cancels the pending action. `/tell` requires an interactive terminal and sends nothing when confirmation cannot be obtained. **Mark as failed** remains available in the action menu.

Only running tasks backed by a valid TAKT-managed worktree clone are `/tell` candidates. The target is rechecked after confirmation, so a task that finishes while the selector is open receives no instruction.

### Task Directory Workflow (Create / Run / Verify)

1. Run `takt add` and confirm a pending record is created in `.takt/tasks.yaml`.
2. Open the generated `.takt/tasks/{slug}/order.md` and add detailed specifications/references as needed.
3. Run `takt run` (or `takt watch`) to execute pending tasks from `tasks.yaml`.
4. Find the execution directory through `run_slug` in `tasks.yaml` and verify outputs in `.takt/runs/{run_slug}/reports/`.

## Pipeline Mode

Specifying `--pipeline` enables non-interactive pipeline mode. Automatically creates branch, runs the workflow, commits and pushes. Suitable for CI/CD automation.

```bash
# Execute task in pipeline mode
takt --pipeline --task "Fix bug"

# Pipeline execution + auto-create PR
takt --pipeline --task "Fix bug" --auto-pr

# Link issue information
takt --pipeline --issue 99 --auto-pr

# Specify workflow and branch
takt --pipeline --task "Fix bug" -w magi -b feat/fix-bug

# Specify repository (for PR creation)
takt --pipeline --task "Fix bug" --auto-pr --repo owner/repo

# Workflow execution only (skip branch creation, commit, push)
takt --pipeline --task "Fix bug" --skip-git

# Minimal output mode (for CI)
takt --pipeline --task "Fix bug" --quiet
```

In pipeline mode, PRs are not created unless `--auto-pr` is specified.

**GitHub Integration:** When using TAKT in GitHub Actions, see [takt-action](https://github.com/nrslib/takt-action). You can automate PR reviews and task execution.

## Utility Commands

### Interactive workflow selection

Run `takt` without a task argument to choose a workflow interactively.

```bash
takt
```

### takt eject

Copy builtin workflows/personas to your local directory for customization.

```bash
# Copy builtin workflows/personas to project .takt/ for customization
takt eject

# Copy to ~/.takt/ (global) instead
takt eject --global

# Eject a specific facet for customization
takt eject persona coder
takt eject instruction plan --global
```

Facet types for `eject` are singular: `persona`, `policy`, `knowledge`, `instruction`, `output-contract` (`takt catalog` uses the plural forms).

Builtin and custom workflow lookup uses `workflows/`.

### takt workflow

Initialize and validate custom workflow definitions.

```bash
# Create a minimal workflow scaffold in project .takt/workflows/
takt workflow init sample-flow

# Create a faceted scaffold in ~/.takt/workflows/
takt workflow init review-flow --template faceted --global

# Validate workflows by name or path
takt workflow doctor sample-flow
takt workflow doctor .takt/workflows/sample-flow.yaml

# Inspect a workflow's configuration and resolution sources
takt workflow inspect sample-flow
takt workflow inspect .takt/workflows/sample-flow.yaml
```

`takt workflow inspect` reports the workflow's configuration and where each resolved value comes from, using the same resolution a run would use — including `--auto-strategy`.

### takt clear

Clear agent conversation sessions (reset state).

```bash
takt clear
```

### takt export-cc

Deploy builtin workflows/personas as a Claude Code Skill.

```bash
takt export-cc
```

### takt export-codex

Deploy TAKT skill files as a Codex Skill (`~/.agents/skills/takt/`).
This command deploys `SKILL.md`, `references/`, `agents/`, `workflows/`, and `facets/`.

```bash
takt export-codex
```

### takt catalog

List available facets across layers.

```bash
takt catalog
takt catalog personas
```

Facet type arguments for `catalog` are plural: `personas`, `policies`, `knowledge`, `instructions`, `output-contracts` (`takt eject` uses the singular forms).

### takt prompt

Preview assembled prompts for each step and phase.

```bash
takt prompt
takt prompt default
```

### takt reset

Reset settings to defaults.

```bash
# Reset global config to builtin template (with backup)
takt reset config

# Reset workflow categories to builtin defaults
takt reset categories
```

### takt metrics

Show analytics metrics.

```bash
# Show review quality metrics (default: last 30 days)
takt metrics review

# Specify time window
takt metrics review --since 7d
```

### takt repertoire

Manage repertoire packages (external TAKT packages from GitHub).

```bash
# Install a package from GitHub
takt repertoire add github:{owner}/{repo}@{ref}

# Install from default branch
takt repertoire add github:{owner}/{repo}

# List installed packages
takt repertoire list

# Remove a package
takt repertoire remove @{owner}/{repo}
```

Installed packages are stored in `~/.takt/repertoire/` and their workflows/facets become available in workflow selection and facet resolution.

When the same workflow name exists in multiple locations, TAKT resolves in this order: `.takt/workflows/` → `~/.takt/workflows/` → builtins. This name resolution covers only the project, user, and builtin layers; repertoire workflows are referenced explicitly as `@{owner}/{repo}/{workflow-name}`.

### takt telemetry

Manage local routing event recording used when effective `auto_routing` is configured. Decisions are written locally to `.takt/events/` as NDJSON; TAKT does not upload them.

```bash
# Show local routing event recording status
takt telemetry status

# Enable local routing event recording
takt telemetry enable

# Disable local routing event recording
takt telemetry disable
```

### takt resume

Show an interactive menu (Requeue / Retry / Instruct / View reports / Cancel) for the most recent aborted or failed direct (one-shot) run in the current project directory; worktree/clone runs are not eligible, and a resumed execution writes its reports to a new run directory.

```bash
takt resume
```

### takt purge

Purge old analytics event files.

```bash
# Purge files older than 30 days (default)
takt purge

# Specify retention period
takt purge --retention-days 14
```

### takt merge

`merge-review-fix` and `merge-review-fix-simple` resynchronize with the base branch when CI completes and the PR is `CONFLICTING`, resolving conflicts when needed. On both initial synchronization and resynchronization, a clean sync skips the full review and continues through push → Caccia → CI on the new HEAD → merge evaluation. Every AI conflict resolution is followed by review and fixes before push. A PR that is only `BEHIND` proceeds to the existing review and merge conditions without resynchronization. The limit is `max(2, runtime concurrency - 1)`: two resynchronizations at concurrency 2 or 3, and three at concurrency 4. Initial synchronization does not count. Runtime concurrency, including a CLI `--concurrency` override, is saved with the task and retained by Requeue and Retry. If the PR is still conflicting at the limit, TAKT comments with the reason and ends ABORT without merging. Resynchronization preserves the CI fix and rerun budgets already used.

Run a workflow for a pull request. With an explicit number, selection conditions are ignored. Without a number, TAKT collects every open PR number in creation order before reading each PR's details and applying the selection conditions. A PR closed before its details are read is skipped. If the number listing fails, no PR workflow starts.

```bash
takt merge 123
takt merge 123 --workflow merge-review-fix
takt merge 123 --workflow merge-review
takt merge 123 --workflow merge-prepare
takt merge --author alice --label ready --include-forks --concurrency 4
takt merge "everything except prompt changes"
```

Use `merge-review-ci` to review only PRs whose CI has already succeeded:

```bash
takt merge 123 --workflow merge-review-ci
takt merge --workflow merge-review-ci
takt merge --workflow merge-review-ci --include-forks
```

For review and evaluation comments without code changes, commits, pushes or merges, use the existing project setting in `.takt/config.yaml`:

```yaml
caccia:
  enabled: false
```

Numbered and bulk runs check the existing `pr_status` before review. All checks must be finished and successful; `SUCCESS`, `NEUTRAL` and `SKIPPED` count as success. Pending, failed or absent checks end `COMPLETE` immediately without AI review, Caccia or evaluation comments. The initial check does not wait or retry and needs no new configuration or CLI option. Successful PRs delegate through `workflow_call` to the existing `merge-review`, including its later CI check and `TAKT evaluation: approved={true|false}. {reason}` comment. Existing fork selection and threat checks still apply: bulk runs require `--include-forks` to include forks; an explicit PR number bypasses selection conditions but still undergoes the threat check. Rejection retains its existing stop comment. Other merge workflows and the default workflow are unchanged.

`merge-prepare` performs the same preparation as `merge-review-fix-simple` through CI, then succeeds without merging. Task completion records distinguish preparation, merge and unresolved work through `mergeOutcome`. Posting a failure comment does not count as success. Goal PR merge tasks safely fast-forward the original goal branch after push, preserving and reporting divergence or checked-out worktrees.

The single positional argument is a PR number when it contains only decimal digits; otherwise it is AI selection text. A number bypasses selection conditions and AI selection. With text, TAKT first applies the existing CLI filters or `merge.where` settings and draft/fork exclusions, then judges each remaining candidate using its title, body, labels, head/base branch names, and complete list of changed file paths. Diff contents and review comments are not selection material. Text alone preserves configured filters.

After every candidate has a valid structured decision, TAKT displays selected PR numbers with reasons and excluded PR numbers, then starts only selected PR workflows without confirmation. Missing or invalid decisions, provider errors, or failure to obtain complete selection material stop the command with a nonzero exit code before any PR workflow starts. No candidates or no selected PRs means zero processed, zero merged, and exit code 0. The processed and actual merged counts retain their existing meaning.

Available filters are `--author`, repeatable `--label` (all labels must match), `--base`, `--head` (with `*` wildcards), and `--managed-by-takt`. Specifying only `--workflow` preserves the configured selection conditions.

By default, draft PRs and forks are excluded. Use `--include-draft` and `--include-forks` to include them. Any CLI selection condition replaces all configured selection conditions. Bulk runs execute two PR workflows at a time by default; `merge.concurrency` changes this limit and `--concurrency` overrides it for one invocation. An explicit PR number processes only that PR. A failure for one PR does not stop the others. The merge builtins execute Caccia explicitly: `merge-review` runs `review → caccia → wait_ci → evaluation comment`, while `merge-review-fix` and `merge-review-fix-simple` run `sync → commit_and_push → caccia → wait_ci → merge_pr`. When AI resolves conflicts, review and fixes run before `commit_and_push` on both initial synchronization and resynchronization. `success` and `skipped` continue to CI on the returned head. `limit` comments with the unresolved thread count and ends ABORT without merging. An effect error comments with `error` and ends ABORT. Git push itself does not start Caccia. Automatic post-PR Caccia follows the enablement, exclusion, and ordering rules in the [configuration reference](./configuration.md#caccia-review-loop). The command reports processed, merged and prepared counts. A workflow ending with `COMPLETE` succeeds; one ending with `ABORT` fails (`unresolved`). On success, the outcome is `merged` if the PR is merged when the workflow ends, or `prepared` if it is not. The command exits 0 if all workflows succeed, or 1 if any workflow is unresolved or fails. Zero targets exits 0.

`merge-review-fix` and `merge-review-fix-simple` investigate every completed CI failure using failed checks, run/attempt/job references, log contents, the cumulative PR diff and related code. Repository defects (including flaky tests and failures also present on main) receive a root fix and read-only review, followed by push → Caccia → CI, for at most two rounds. Only an evidenced external cause permits one CI rerun, independently of the fix budget, including after both fix rounds. The workflow waits for the new attempt on the same HEAD and rechecks all checks and existing merge conditions. Missing evidence, a defect after both fix rounds, a rejected fix or a failed rerun stops recovery with a PR comment containing the counts, last failed checks and references, and investigation summary, then ABORT. Investigation and fix reports remain in the run. CI timeouts also end ABORT as unresolved; `merge-review` remains comment-only. GitHub Actions log/rerun permission failures and unsupported providers are reported explicitly.

Workflow selection uses the CLI override, then `merge.workflow`, then `merge-review-fix-simple`. After AI conflict resolution, the default gathers context, runs one read-only reviewer with dynamic facets, then adjudicates findings and handles fixes, verification, and follow-up review in separate steps. A clean sync skips this full review and proceeds to push. Like `merge-review-fix`, it synchronizes, resolves conflicts when needed, pushes changes, runs the explicit Caccia effect and waits for CI on its returned head, blocks a CHANGES_REQUESTED review, and merges. Use `--workflow merge-review-fix` for parallel review.

GitLab supports explicit MR numbers and bulk selection. Caccia returns `skipped` with `github_unavailable`, then the workflow waits for CI on the returned head. Merge methods and head constraints remain unsupported, so merge operations using either fail. Completing the CI wait alone does not count as a successful merge.

Each PR merge is recorded as a task in `takt list`. Its isolated clone uses the same `worktree_dir` setting as ordinary tasks: by default `../takt-worktrees`, with `.takt/worktrees` as the existing fallback when the parent directory is not writable. If the workflow fails or stops at a conflict, the clone and Git merge state remain available for inspection. Running `takt merge` again creates a new task and isolated clone while preserving the failed task and clone. Use **Requeue** in `takt list` to resume the existing task or **Retry** to revise its instruction and resume; the saved PR identity and fork checks are verified again. A running or pending merge task for the same PR blocks both a new merge and resumption of a failed task. The clone is removed after successful preparation or merging. AI conflict resolution may update related source files, tests, and lockfiles; TAKT stages those changes while preserving preexisting unstaged and untracked user edits.

Fork PRs undergo a threat check before the main workflow, whether selected by number, in bulk, or through automatic startup. Same-repository PRs skip it. TAKT first checks dangerous Git configuration keys in the clone and additions or changes to instruction files and CI definitions in the cumulative diff. If these checks pass, AI evaluates the diff once from the original repository's project root and returns a structured decision. The diff and changed-file list are passed as untrusted data.

Dangerous settings or changes, or changes the AI considers suspicious, stop processing after a PR comment identifies the finding or changed location and reason. If the diff exceeds `merge.threat_check_max_diff_bytes` (default: 200,000 UTF-8 bytes), or no valid structured decision is available, TAKT leaves a comment requesting human review instead of making an automatic decision. Bulk processing does not wait for interactive input.
