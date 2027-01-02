# Managing goals with manager

`takt manager` is a TUI for discussing goals and coordinating work. Manager and task execution incur provider costs.

## Manager patrols

Each patrol runs in a new session, separate from the conversation, and does not read the conversation history. The initial prompt includes the business context it needs. Results remain in work records and are available to later conversation turns through that context. Human conversations continue in their original session.

For each repository with active goals (excluding paused, aborted, completed and human merge waits), the manager periodically inspects eligible goals together. No patrol runs when there are no eligible goals. Set `manager.patrol_interval` to a positive integer in seconds in `.takt/config.yaml` or `~/.takt/config.yaml`. Repository settings take precedence; the default is 1800 seconds (30 minutes).

A goal is waiting for human merge when it is `awaiting_merge`, none of its linked finishing tasks (`merge_task: true`) are `pending` or `running`, and its last finishing task is not `failed`, `exceeded` or `pr_failed`. The last task is determined by its position in `tasks.yaml`. A goal with no finishing tasks also waits for human merge. Goals with pending or running finishing work, or whose last finishing task failed, remain eligible for patrols.

The daemon saves the last accepted patrol time for each repository. On startup, it queues one patrol at the first observation if eligible goals exist and either the interval has elapsed or no patrol has been accepted before. Otherwise, it waits until the last accepted patrol time plus the interval. Restarting the daemon repeatedly does not add patrols before that interval has elapsed.

Goals awaiting merge (`awaiting_merge`) are monitored by the PR watcher. In addition to merges and closures, it delivers conflicts with the integration target (`mergeable: CONFLICTING`) as events to the manager. It does not repeat a conflict while it persists; after it resolves, a recurrence is reported again. `mergeable: UNKNOWN` is not counted as a change. Time and counts do not determine anomalies. The manager checks current state and existing tasks, then enqueues preparation with `takt_merge_goal_pr` when needed. The default `approve` mode uses `until: prepare` and waits for human merge.

```yaml
manager:
  patrol_interval: 1800
```

Patrols enter the non-human event queue. Processing priority is human input, ordinary events, then patrols. A patrol waits while human input or ordinary events are queued, including when their conversation is busy or their acceptance is still being saved. If a conversation is blocked because a turn's result could not be finalized, its waiting human input and ordinary events stay queued, and the daemon can still select events in other conversations. While the Director waits for a Slack acknowledgement or reply, a patrol in another conversation can also start before the Director’s queued input. Accepting human input from the TUI or Slack in the same conversation interrupts a running patrol so the human input can be processed first. A patrol interrupted by human input or an explicit interrupt is not retried; patrols resume at the next interval. A patrol interrupted by daemon shutdown or restart is redelivered on the next startup. Queued input and events remain intact. Human input does not interrupt other running turns. Pending or running patrols do not accumulate, and missed intervals while the daemon is stopped are not replayed. While the TUI is connected, it displays one short result from a completed patrol, such as “Patrol: 2 goals, no anomalies”, without intermediate output. Details remain in work records. Inspection records alone do not count as progress. No Slack or other notification is sent when nothing is wrong. The manager uses existing notification or inquiry tools when a problem requires attention.

Patrols compare the latest reports and records from running runs against the task instructions and acceptance criteria to check for deviations from the requested work. Threats or assumptions beyond the target scope, impossible premises, requirements absent from the acceptance criteria and unnecessary machinery are reported to the run with supporting evidence. Execution time and step counts do not determine anomalies. The `run_launch_stalled` observation remains to report a TAKT failure when a pending task has not started after 30 seconds. Director patrols remain disabled; the legacy `director.patrol_interval` setting is read and ignored.

## Discussion and registration

While a turn is running, the TUI shows its elapsed time and current activity. Bash displays its description when available; other tools display their names. Long tool labels end with an ellipsis so elapsed time remains visible at 80 columns. In ordinary turns and the interpretation stage of `/verify`, intermediate text appears in the conversation in order when a tool other than the final-output tool starts, before the final reply. Text immediately before a tool whose name matches the provider-declared native structured-output tool is omitted from intermediate output so the final reply appears once. If the provider has not declared a native structured-output tool name, every tool is treated as an ordinary tool and its preceding text is shown, including an MCP tool named `StructuredOutput`. The Director and Manager TUIs show intermediate text in a dim color with `◇` and the final reply with `●`, keeping the full intermediate text readable. Text remaining at the end of the turn or interpretation stage is discarded without being shown as intermediate output. The final reply is still displayed. This intermediate text is not saved or redisplayed after reconnecting. Patrol turns show tool activity and elapsed time but omit intermediate text. Slack does not receive intermediate text or tool descriptions.

Start `takt manager` in an interactive terminal and describe the objective, scope exclusions, acceptance criteria and constraints. Manager starts the daemon if needed and connects the TUI. Send `/make-goal [comment]` to request one proposal or `/make-goals [comment]` to create a batch of new proposals. In the Web UI, open the Manager conversation, click **Create goal proposals**, and choose one proposal or a batch. Comments are optional for both modes. The current Manager owns the proposal; workspace Managers can select only assigned repositories. Pending proposals are saved and remain available after reconnecting or opening the Web UI.

Every proposal generated by Director or Manager includes a **Compatibility** field. When a change affects existing usage or data and the policy is undecided, they explain who would lose what, outline the options and recommend one with a reason before asking you to choose. The agreed scope, such as “Drop the old flag and preserve the output format,” is recorded in `compatibility` for implementation and review. Unrelated work is marked “Not applicable.” Older proposals without this field display “Unconfirmed.”

Press `Ctrl+P` in the TUI to reopen a saved proposal. Press it again to cycle through pending proposals, and use `↑↓` and `Enter` to choose an action. **Discuss this goal** attaches its ID and revision to the next message. Editing a saved proposal updates the same ID and increments its revision. Typing or pressing `Esc` while idle closes the display and keeps the proposal. Only **Dismiss this proposal** dismisses it. During processing, `Esc` interrupts the operation. In the Web UI, open the proposal from **Goals** to read its details and specifications, then choose **Managerと相談** to discuss edits.

**Verify with Quint** verifies the current revision. **Register goal** asks whether to create a tracking Issue. Confirm either choice to register the goal in its assigned repository; the default is **Do not create an issue**, and `Esc` returns to the proposal. **Create issue** creates one Issue on the repository's `origin` and links it to the goal. If its outcome is unknown, check the displayed repository and issue body marker, then reopen the proposal and choose **Do not create an issue** to continue registration. Creation, editing, dismissal and ordinary discussion never register a goal. Approval of an older revision is rejected.

When creating a tracking Issue with an environment token, TAKT uses the [same host check as repository identity](./configuration.md#repository-identity-in-clones). Set `GH_HOST` for GitHub Enterprise Server or `GITLAB_HOST` (or `GITLAB_URI` / `GL_HOST`) for GitLab to match the Issue destination. GitHub CLI Issue creation requires a hostname on the default port and rejects IPv6 literals.

A batch creates new proposals for all agreed items when no comment is provided. Existing proposals stay pending. Select **Register goal** and confirm the Issue choice to register the proposal. If there is insufficient material, manager explains this and you can continue the conversation. Ordinary consultation does not automatically generate a proposal. Once agreement is reached, manager suggests `/make-goal`; in both TUI and Slack, only explicit execution creates a proposal awaiting approval.

The bottom status line shows the assignment name, counts of ongoing goals (active and paused), human merge waits and unanswered inquiries. Goals with pending or running finishing work, or whose last finishing task failed, count as ongoing. Long assignment headings are truncated in the middle to preserve the counts; narrow terminals show the assignment and counts on two lines. The status line does not list completed or aborted goals or inquiry bodies. Typing `/` in the input box offers `/make-goal`, `/make-goals`, `/verify` and `/clear` as completion candidates; use `↑↓` to choose one and `Tab` to accept it. `/clear` starts the conversation over: manager's AI begins a new session and earlier messages are no longer shown, while goals, proposals and saved records stay as they are. Input starting with `/` other than `/make-goal`, `/make-goals`, `/verify` and `/clear` is sent to manager as a regular message.

Below the input box, key hints are followed by the status line (example below). The `/make-goal`, `/make-goals`, `/verify` and `/clear` explanations appear in slash completion rather than as permanent hints.

```text
Enter Send  Shift+Enter Newline  Esc Interrupt  ^P Proposals  ^R Inquiries  ^G Goals  ^T Epics  ^C Exit
Assignment: takt | Ongoing 1 / Pending 0
```

The daemon owns and runs manager conversations. Once a turn is accepted, closing the TUI only disconnects that screen; the turn continues in the daemon. Reopening manager for the same repository or workspace, or opening a second TUI for that assignment, connects to the same conversation. A pending goal proposal is shown again. Select **Register goal** and confirm the Issue choice to register it. Previous messages, completed tool history, and replies are also shown again in the conversation log, in that order for each turn; Thinking and text shown between tool calls are not. Conversation history is managed by the provider's session. TAKT saves waiting message text until execution starts. Pending summaries and goal records are saved separately.

The daemon is event driven. It has two queues: human input and other events. Human input takes priority when starting the next turn. Within the other queue, patrols wait behind ordinary events; acceptance order is preserved among human inputs, among ordinary events and among patrols. Turns other than patrols share one conversation session, retaining context learned from events for later human messages. Messages, approvals, and inquiry answers can be accepted and saved while a turn is running; snapshot reads and interruption remain available. accepted means durable admission, not completion. Interrupting the active turn preserves waiting input. Failed turns are not blindly replayed; manager inspects current state and side effects to decide recovery.

Non-human events interrupted by daemon shutdown, or found still `running` at startup, return to their original queue positions and are redelivered. This includes task results, PR changes, patrols, and director messages. Human-input priority and the lower priority of patrols remain unchanged. Turns explicitly interrupted by the human stay settled and are not redelivered. Interrupted human messages retain the existing `interruptedMessage` behavior for the next message.

After registration, the manager inside the daemon handles events, submits tasks, checks and integrates results, and selects next work. The TUI displays notifications and lets you continue the conversation with a manager that receives those events. Work records are not displayed in the TUI. Closing the TUI also leaves an already running run active.

By default, required runs start automatically. Disable this to start `takt run` / `takt watch` yourself.

```yaml
manager:
  auto_run: false
```

Set `manager.workflows` in global `~/.takt/config.yaml` or project `.takt/config.yaml` to choose the workflows manager may use for new development tasks. A project value replaces the entire global list. Each entry is a name or a single `{ name: usage description }` pair, using the same notation as `workflow_categories.workflows`.

```yaml
manager:
  workflows:
    - default: Development across responsibilities or user flows that needs multiple review perspectives or adjudication.
    - simple: Features and fixes with bounded impact that focused tests and one reviewer can cover.
    - takt-default
```

When `manager.workflows` is omitted at both project and global scopes, the candidates are `default` and `simple`. Manager receives the usage descriptions above in English or their Japanese equivalents according to `language` and selects a workflow suited to the task. Explicit name-only entries have no usage description. Set `workflows: all` to allow all workflows, as before. Missing workflow names produce a warning when the manager conversation plan is created and are ignored; malformed entries, including blank names or objects with multiple keys, are rejected when configuration is loaded.

Manager's `takt_list_workflows` returns only allowed candidates, with the workflow's own `description` and an optional configured `usageDescription`. New submissions through `takt_enqueue_goal_task` are rejected by the tool if the workflow is outside this selection; the error lists allowed candidates and configuration paths. Existing tasks can still resume, requeue or retry with their saved workflow. PR finishing through `takt_merge_goal_pr` (`merge.prepare_workflow` or `merge.workflow`) is outside this restriction, as are child `workflow_call` targets, non-manager MCP servers and manual CLI use. Workspace managers apply each assigned repository's selection when listing or submitting its tasks.

Set `manager.runtime_assignments` in global `~/.takt/config.yaml` or project `.takt/config.yaml` to list the runtime assignments manager may choose for each task. A project value replaces the entire global list. Each entry is a name or an object containing a single `{ name: usage description }` pair. `all` is not supported.

```yaml
manager:
  runtime_assignments:
    - slow: Tasks of a goal that is not urgent and may take longer to finish.
    - fast
```

Define the names in `provider.assignments` of `runtime.yaml`. When `manager.runtime_assignments` is omitted at both project and global scopes, the candidates are empty and manager cannot specify a runtime assignment. An undefined name produces a warning when the manager conversation plan is created and is excluded from the candidates.

Manager uses these tools to inspect candidates and select the name saved on a task:

- `takt_list_runtime_assignments` lists candidates and their usage descriptions.
- `runtimeAssignment` on `takt_enqueue_goal_task` selects the name for a new task. Resubmitting an existing task does not change its saved value.
- `runtimeAssignment` on `takt_retry_goal_task` or `takt_requeue_goal_task` changes the saved value when the task returns to pending. Omitting it preserves the saved value.

The selected name must be among the candidates. It is saved as the task's `runtime_assignment` and used by requeue and retry. Starting a run with `--runtime-assignment` gives the CLI selection priority for that invocation without changing the task's saved value.

See [Manager runtime assignments](./configuration.md#manager-runtime-assignments) in the configuration guide for the conditions for changing saved values, behavior when an assignment definition is removed, recovery steps, and precautions when deleting worktrees.

Manager supports Claude, Codex and OpenCode. Its tools use existing TAKT features for submission, requeue, retry, removal, run inspection, diffs, history, integration and completion checks. Before acting, it checks tasks, run records and reports, and git, without repeating finished actions.

Use these tools for inquiries that do not belong to a goal.

| Tool | Purpose |
|------|---------|
| `takt_list_standalone_inquiries` | Read unanswered inquiries without a goal saved under the current assignment, including their id, kind, body and creation time. |
| `takt_withdraw_standalone_inquiry` | Withdraw an unanswered inquiry without a goal by passing its id and a reason. An inquiry that is no longer unanswered keeps both its state and saved answer unchanged. |

Every turn, manager receives a summary of the goals in its assigned repositories. The summary lists only goals that are not finished; for finished goals (completed or aborted) it receives only a per-repository count (`finishedGoalCount`). This keeps finished goals out of status reports, including after `/clear`. When manager needs a finished goal's contents, it reads them with `takt_list_goals` and `state: finished`. The `state` argument of `takt_list_goals` is `open` (not finished), `finished` (completed or aborted) or `all`; it defaults to `all`. `offset`, `limit` and `totalCount` apply to the filtered goals, and unreadable records are always returned as individual errors regardless of `state`.

Every turn, manager reviews unanswered inquiries both with and without a goal. It withdraws inquiries that no longer matter, such as approval for an operation that is no longer running, with a reason and records that reason in work records. It keeps inquiries that still need a human decision.

Manager is an engineer familiar with TAKT, responsible for completing assigned goals. It investigates, implements, verifies, performs Git operations and delegates when useful. It uses normal provider tools and assigned MCP servers, preserving configured provider options. Select `auto` (the default) or `full` with `manager.permission` and provider-specific `manager.provider_permissions`. In `auto` mode, Claude and Codex use AI permission review; other providers behave as in `full` mode. See [Manager tool permissions](./configuration.md#manager-tool-permissions) for details. TAKT has no separate manager-specific permission judge, read-scope review or execution control based on saved approvals.

Facet policy requires explicit human instructions identifying the target and effect for integration into a target branch, force pushes, deletion of remote branches or unsaved results, goal aborts and new posts outside the requested scope. Direct messages, director relays and saved continuing instructions are supported. PR creation, ordinary pushes and configured notifications are part of requested work. Instructions already given are not reconfirmed. The goal branch is kept after its PR is merged for subsequent checks and work. Reading secret values requires a human instruction covering that need, and secret values must not appear in responses, records or artifacts.

Legacy `manager.sensitive_paths` and runtime `provider.targets.internal_agents.manager-permission-judge` are deprecated. Existing configuration files remain readable, but these settings are ignored and have no effect. Old permission Markdown and approval answers do not decide execution. Historical inquiry records remain readable and withdrawable.

Assign user MCP servers through the existing `runtime.yaml` rules. For example, to assign a browser MCP server you have installed:

```yaml
version: 1
mcp:
  servers:
    browser:
      type: stdio
      command: /absolute/path/to/browser-mcp-server
  targets:
    personas:
      manager:
        servers: [browser]
```

Replace `command` with your server executable. No browser MCP server is bundled or enabled by default. Manager receives `defaults.servers` and its persona assignments, with persona exclusions and `internal_agents.selector.exclude` applied. Its own TAKT MCP server is always added and takes precedence over a user server with the same name.

## Events and watchers

Code watchers observe process loss and PR state changes and emit events only for changes or anomalies. Manager patrols run once per repository at the interval described above. Director is never called by a clock. Unknown process liveness or start time is not treated as proof of death. A persistent child process per conversation owns turn preparation, AI, MCP, and business operations. The daemon owns admission, persistence, routing, and observation. A child crash records the current turn as failed without automatically retrying it.

## Workspace

Ask to add `/path/to/web`, remove a repository from the assignment, or rename the workspace. Starting from any member repository opens the same workspace. Each goal proceeds in one repository.

Removing an assignment does not delete the repository or its goals. Repositories with unfinished goals cannot be removed; complete or abort those goals first. Starting outside a repository lets you choose a workspace.

## Managing combined verification with Epics

An Epic is a workspace-owned persistent record linking goals and evidence that their combined results meet an overall objective.
All members belong to the same workspace manager.
Each goal keeps its single-repository contract (and a single PR in `approve` and `auto` modes); an Epic does not create its own branch, PR, or task scheduler.
Cross-manager operations and automatic dependency ordering by director are outside this feature.

### Creation and member changes

Tell manager the overall objective, acceptance criteria, and combined verification procedure. For example, ask it to create an Epic for the API and UI integration and add the two existing workspace goals. Manager uses the existing MCP tools. Mutation tools require a nonempty reason.

| Operation | MCP tools and recorded input |
|-----------|------------------------------|
| Create and read | `takt_create_epic`, `takt_list_epics`, `takt_get_epic`. Creation records `objective`, `acceptanceCriteria` with `id` and `description`, `verificationProcedure` with `version` and `steps`, and `reason`. |
| Add or remove a member | `takt_add_epic_member`, `takt_remove_epic_member`, with `member: { repositoryDirectory, goalId }` and a reason. |
| Replace with a correction goal | `takt_replace_epic_member`, with the old `member`, new `replacement`, and reason. Completed goals are not reopened. |
| Revise the definition | `takt_update_epic_definition`, with changes to the objective, acceptance criteria, or procedure and a reason. |
| Pin or refresh targets | `takt_refresh_epic_targets` records completed members' `completion.targetSha` as targets. |

The tools take an absolute `cwd` inside an assigned repository and, for an existing Epic, its `epicId`. Workspace ownership comes from the current manager assignment. Unassigned repositories, missing goals, and duplicate members are rejected. Records live under `~/.takt/workspaces/<workspaceId>/epics/<epicId>/epic.json`, or under `TAKT_CONFIG_DIR` when set.

### Fixed targets and verification evidence

Each target is the goal's `completion.targetSha`, the SHA fixed at completion.
It is the reviewed SHA in `branch` mode, the local integration branch SHA after the merge in `local` mode, and the integration target SHA where inclusion was confirmed in `approve` and `auto` modes.
Do not substitute `completion.goalSha` or a moving branch tip for it.
Unrelated main advancement does not change that fixed target set or invalidate its evidence.

`takt_start_epic_verification` records an execution ID, revision, target SHA set, definition, procedure version, and start time. It does not execute verification commands. Manager uses existing shell/run facilities and a temporary workspace, then records the result with `takt_record_epic_verification_result`.

The result includes the matching `runId`, `revision`, `targets`, `procedureVersion`, start and completion times, and outcome. Record the environment name and description, artifact references linked to source target SHAs, the verification workspace and its artifact references, acceptance results for each criterion, and log references. Conversation history alone is not completion evidence.

For a Terraform procedure, explicitly record `verificationProcedure.terraform.requiresApply` as `true` or `false`. The result must also record Terraform `phase` (`plan` or `post_apply`), `applyStatus` (`not_applied`, `applied`, or `failed`), and artifact references. With `requiresApply: true`, a successful plan alone is insufficient: verification must record `post_apply` and `applied`. With `requiresApply: false`, the procedure does not require application. Environment, application state, and artifact references must still be recorded. TAKT does not automatically run Terraform apply or destroy.

### Completion, invalidation, abort, and recovery

Recording a successful result does not complete an Epic. Call `takt_complete_epic` explicitly after checking that the member set is nonempty, every member is completed, no member is aborted, current successful evidence matches the definition and fixed targets, and no verification is running. An active Epic awaiting verification remains daemon work and a manager patrol target even after all member goals complete.

Member, acceptance-criteria, procedure, and fixed-target changes advance the revision and invalidate existing evidence. A completed Epic returns to active; previous evidence and invalidation reasons remain readable. A delayed pre-change result is retained as `stale` and cannot supply current evidence or complete the revised Epic. Verify the revised targets with a new execution.

`takt_abort_epic` records a reason and retains the Epic history. It does not abort or reopen member goals or close their PRs. A repository referenced by an active Epic cannot be unassigned even when its member goal is completed. Remove the reference, complete the Epic, or abort it first. After completion or abort, unassignment preserves member references, fixed SHAs, evidence, and change reasons.

A running verification left after restart is neither treated as success nor automatically rerun. Read `takt_get_epic_verification_recovery` and the saved records, inspect the actual outcome and side effects, and explicitly decide how to recover, such as registering the verified result.

### Reading Epics in the TUI

Press `Ctrl+T` for the Epic list, use `↑↓` to choose, and `Enter` for details. Active, completed, and aborted Epics remain available. The list shows objectives, states, completed-member counts, current evidence, and verification or invalidation summaries. Details show repository and goal identities, fixed targetSha values, member states, verification results and history, invalidation reasons, and result-confirmation or recovery work. When unassignment prevents reading a member's current state, it is shown as unavailable while saved history remains.

Scroll long details with `↑↓`, `PageUp`/`PageDown`, or `Home`/`End`. `Esc` returns from details to the list and from the list to the conversation. `Ctrl+R`/`Ctrl+G` switches to the existing menus while retaining your unsent conversation draft. Within Epic browsing, `Enter` and `Esc` navigate rather than sending a message or interrupting the running turn.

Both views follow the current snapshot, including evidence invalidation, member changes, and verification results while already open. Reconnecting restores the same persisted state without duplicate Epics or appending historical Epic screens to the conversation transcript.


Workflows may use names, scope references or file paths, including workflows with merge_pr / close_pr. Set `autoPr` and `shouldPublishBranchToOrigin` on submission when needed; both default to false, retaining worktree isolation and the goal branch as the base.

`takt_remove_goal_task` may cancel pending work while paused. To discard an unintegrated completed result, supply `discardUnmerged: true` and a reason. Running-state, ownership and cleanup-success checks remain. It removes the task's worktree without checking it for uncommitted changes except on the merge-task and unintegrated-completed-result paths, so inspect the worktree and save any needed changes before removing the task; re-enqueueing does not restore changes that were deleted.

`takt_merge_goal_pr` requires `cwd`, `goalId`, a `prNumber` matching the saved PR, and `until`, without a conversation ID or director-only authorization. Stopped-state, saved PR and head/base checks remain. Manager may investigate and recover push or PR preparation failures itself; calling `takt_complete_goal` again retries preparation when `awaiting_merge` has no saved PR. Final verification may be delegated, with manager responsible for checking target SHA, methods and result evidence.

## Director responsibilities

### Conversation

Start director in an interactive terminal:

```bash
takt director
takt director --help
```

`takt director` opens a conversation TUI. The daemon owns and runs the conversation; closing and reopening the TUI reconnects to the same conversation. Starting from any assigned repository connects to that same daemon-wide conversation. Previous messages and replies are not redisplayed when you reopen it; conversation history is managed by the provider's session.

Human and event turns incur provider costs; a clock alone does not trigger a model call.

### Responsibilities and human decisions

Manager advances goals within its assigned repository or workspace: it submits tasks, integrates results, and requests completion. Director looks across all managers' goals and unanswered inquiries. It saves notifications for work needing human attention, including goals awaiting merge, paused goals, saved `blocked` notifications, and unanswered inquiries. It can ask or inform a manager through the manager conversation, with `director` recorded as the speaker. Repeated notifications for the same saved target and state are suppressed.

`takt_tell_manager` sends director_message to the dispatcher even during a manager turn and returns an operation ID and manager after durable admission. Director messages enter the other-event queue, behind waiting human input. They use the same manager conversation; replies, failures, and interruptions arrive later with the same operation ID.

Replies, failures, and interruptions are delivered to director as durable events with the same operation ID and manager ID. Director reads the saved result and decides which outcomes or decisions to notify the human about. If a human asks first, director can already read the saved result. After pressing Esc to interrupt the director turn that reads a result, the human can ask for it again using the same operation ID. If saving the message fails, the tool returns a failure without accepting it. An accepted message remains saved after a lost connection, and director does not automatically resend it.

After a daemon restart, messages that have not started run even without a client connection. Director messages interrupted by daemon shutdown, or found still `running` at startup, are redelivered in their original acceptance order. Explicitly interrupted messages are not redelivered.

Director cannot run shell commands, write files, or change settings. It does not inspect task internals such as run phases, adjudications, or logs; each manager inspects its own tasks. Director answers ordinary questions within the agreed scope for delegated goals. Permission grants, irreversible operations, changes to the agreement, human-only work, facts only a person knows, and questions director is unsure about go to the human. Director does not answer those questions on the human's behalf. Merge decisions also remain with the human.

See [Using director](./director.md) for manager selection and preparation, one-confirmation registration, Slack buttons, question and answer history, promotion and return, fire, and Slack limitations.

Only when the human explicitly says, for example, “merge goal G,” does director ask G's manager to merge its PR using `takt merge`. Before forwarding, director uniquely identifies the repository, goal, and manager, checks that the current goal is `awaiting_merge`, and reads the saved PR number and URL. If the target is ambiguous, the state differs, the PR is missing, or reading fails, it reports the reason without forwarding. Director never performs the merge itself. The manager executes it through `takt_merge_goal_pr`, which invokes `takt merge`. Forwarding or accepting the request alone does not mean the merge succeeded; director reports success or failure from the later result with the same operation ID. At execution time, existing checks prevent merging if the goal is paused, aborted, no longer `awaiting_merge`, or has a different saved PR number.

Manager listing (`takt_list_managers`) reports unreadable projects with reasons and continues with readable managers. The director's `takt_list_goals` accepts the same `state` filter as manager (`open`, `finished` or `all`, defaulting to `all`).

### Events and notifications

Code watchers observe process loss and PR state changes and emit events only for changes or anomalies. Manager patrols run once per repository at the interval described above. Director is never called by a clock. Unknown process liveness or start time is not treated as proof of death. A persistent child process per conversation owns turn preparation, AI, MCP, and business operations. The daemon owns admission, persistence, routing, and observation. A child crash records the current turn as failed without automatically retrying it.

Set director options in global `~/.takt/config.yaml`, not project `.takt/config.yaml`:

| Setting | Meaning |
|---------|---------|
| `director.slack.channel_id` | Slack channel for director conversations and grouped notifications. |
| `director.slack.allowed_user_ids` | Users allowed to talk to director from Slack; required when `director.slack` is configured. An empty list accepts no users. |

See the [global config field reference](./configuration.md#global-config-field-reference).

### Slack connection

Use the same Slack App and `TAKT_SLACK_APP_TOKEN` / `TAKT_SLACK_BOT_TOKEN` environment variables as manager. Invite the bot to the director channel, set both variables in the shell that starts `takt daemon`, and restart the daemon after changing Slack settings. Keep tokens in environment variables rather than configuration files.

Messages from allowed users enter the same director conversation. Acceptance notices appear in the original message thread, ordinary conversation results are posted as new messages in the configured channel, and inquiry answers and discussion stay in their original threads. New notifications from one turn are grouped into one channel post. Without `director.slack`, director neither posts to nor accepts messages from Slack. Follow [Slack conversations with director](./configuration.md#slack-conversations-with-director) for the App setup and connection details.

## Slack conversations

In a conversation thread, send `make-goal [comment]` for one proposal or `make-goals [comment]` for a batch of new proposals. Each proposal has its own approval button. Click **Register goal** and confirm the Issue choice in the thread. **Verify with Quint** verifies the current revision, and **Return to conversation without registering** dismisses the proposal. Buttons on an outdated proposal no longer work.

You can talk to manager from one configured Slack channel using Socket Mode, without exposing a public URL. Follow [Slack conversations with manager](./configuration.md#slack-conversations-with-manager) to create and install the App, set `TAKT_SLACK_APP_TOKEN` and `TAKT_SLACK_BOT_TOKEN` in the shell that starts the daemon, and configure `manager.slack` in the repository's `.takt/config.yaml`. Start the daemon with `takt manager` or `takt daemon`.

A post outside a thread receives a reply in that post's thread. Continue there; all conversation threads share the repository's manager conversation with the TUI. Replies go only to the originating thread, and replies to TUI messages do not appear in Slack. Messages sent during processing receive durable acceptance; human input takes priority, and results return to the originating thread. Only the configured channel and `allowed_user_ids` are accepted; DMs to the bot are ignored.

Completion notices and other notifications continue to use the Incoming Webhook configured by `TAKT_NOTIFY_WEBHOOK`, separately from conversation replies. Both can be enabled together.

## Answers, pause, abort and deletion

Open menus with the following keys, including while manager is processing.

| Key | Behavior |
|-----|----------|
| `Ctrl+R` | List unanswered inquiries with and without a goal together, then answer the selected inquiry. |
| `Ctrl+G` | List goals by short name and state, with ongoing goals (active and paused) first and finished goals (completed and aborted) after them. Use `↑↓` to select a goal and `Enter` to choose an operation: pause, resume or abort for an ongoing goal, and only delete for a finished goal. |

Pausing stops new submissions, integrations, and running tasks. Stopped tasks remain as retryable failures, and their result events are deferred. On resume, the manager receives the deferred events, decides how to continue the stopped tasks, and advances the work. Before aborting, confirm that the operation is irreversible and that records and branches remain; aborting interrupts the goal's running tasks and invalidates unstarted tasks. `Esc` closes the list without making changes. If there are no eligible targets, the TUI shows a notice instead of opening a list.

Aborting is irreversible. Goal records and branches remain. Answers are saved for the run manager's next decision.

Deletion is a human operation for clearing out finished goals. After you confirm that it cannot be undone, it removes the goal record under `.takt/goals/<id>/` and the records of the goal's tasks from `tasks.yaml`. The goal branch, the integration branch and run records under `.takt/runs/` remain. The clone directories of failed tasks also remain, because they may hold work that was never pushed. If the goal still has a pending or running task, the UI shows the reason and does not delete it. If a workspace Epic references the goal as a member or a fixed target, the UI shows the referencing Epics and does not delete the goal, whether the Epic is active, completed or aborted. This also applies to Epics of other workspaces, such as the workspace a repository was removed from, and to deletion from a repository manager. Deletion is available from `Ctrl+G` in the TUI and from Web Goals and Board; neither the manager nor the director AI has a tool for it.

In the Manager or Director TUI goal list, use `Space` to select or unselect goals, including unfinished goals, and `D` to open bulk deletion confirmation. Review every target's name, repository, ID and Manager; use `PageUp`/`PageDown` for long lists. Cancel is selected by default, and cancelling sends no requests. In Web Goals or Board, use the checkboxes and bulk delete button to open the same kind of confirmation. Targets are processed one at a time using the existing deletion rules. Goals that do not meet those rules, including unfinished goals, are kept with their rejection reasons displayed, and later targets continue. In the Manager TUI, both single and bulk deletion reject a goal ID that matches more than one repository assigned to that Manager. Only confirmed targets can be deleted. Successful deletions update the lists. Existing single-goal deletion remains available.

### Answering inquiries

Press `Ctrl+R` to open unanswered inquiries with and without a goal together. Use `↑↓` to select an inquiry and `Enter` to open its details and answer. The list shows up to 10 inquiries at a time; the visible range shifts with the arrow keys for additional items. Use the arrow keys to scroll details that do not fit on screen. `Esc` in the details returns to the list; `Esc` in the list closes it without saving an answer.

Each row shows the inquiry kind, short goal name and summary; select it for details. Questions accept choices or free text. Operation requests save Completed / Unable and an optional comment. Historical tool approvals remain readable and withdrawable but are not answer targets. Permission scope and permission-text saving UI have been removed.

### Reading notifications

Notifications flowing onto the normal screen show only the key points: the heading line, goal line, and first few lines of the body. Notifications saved before startup are not replayed on screen when manager starts.

## Goal operations in conversation

With any provider supporting the required MCP capability, ask manager to pause the previous goal, resume a particular goal, or abort it with a reason, such as changed requirements. The manager identifies the target through the existing list and asks if it cannot be narrowed to one goal. Goal registration still requires approval in the TUI or Slack.

Pausing also stops running tasks, which remain as retryable failures. On resume, the manager receives the deferred events, decides how to continue the stopped tasks, and advances the work. Aborting interrupts running tasks and invalidates unstarted tasks. An aborted goal cannot resume. Completed goals cannot be paused or resumed; only active goals can be paused, and only paused goals can resume.

Conversation state tools are exposed for all providers with the required MCP capability. The TUI goal menu opened with `Ctrl+G` is also available. Deleting a finished goal cannot be requested in conversation; use `Ctrl+G` or Web Goals or Board.

## Commands for waiting on external state

The manager-only `takt_wait_command` is available in conversations with a daemon request route. It registers a one-line shell command with the daemon and immediately returns its registration ID. Examples include `gh run watch <id> --exit-status`, `gh pr checks <n> --watch`, and `until curl -sf …; do sleep 30; done`. Arguments are `command`, a `description` of what is being awaited, an absolute directory `cwd` inside an assigned repository, and optional `goalId` and `timeoutSeconds`. Subdirectories are preserved as the execution directory. The timeout defaults to 3600 seconds and cannot exceed 86400 seconds. To match the daemon's event admission capacity, at most 32 registrations across the daemon may be running or awaiting completion delivery or retry. New registrations fail with an error at capacity and can be retried once completion delivery frees a slot.

The manager may end its turn after registering. The daemon keeps requests in memory and delivers one `wait_command_completed` event to the requesting conversation after success, failure, timeout, or cancellation caused by a stopped goal. The event contains the registration ID, description, optional goal, status, exit code (`null` when unavailable), signal, elapsed milliseconds, and the last 16 KiB of combined stdout/stderr.

On Windows, if natural exit cannot be distinguished from termination after a Job stop or handle close, the daemon records a stop error and retains the registration, monitoring, and pending deliveries without sending a completion event. A matching Job termination code or successful handle close alone does not establish cancellation or timeout. Daemon shutdown fails at its shared 15-second deadline and can be retried. An unresolved exit cause remains incomplete after retries.

An optional `goalId` must identify an active goal in the selected repository. The daemon checks for goal pause or abort every five seconds and stops the command's process tree. Timeouts also stop the process tree. Daemon shutdown stops requests and their child processes and, when possible, delivers a `cancelled` completion event to the requesting conversation. Registrations are not rerun on restart. During startup patrol, the manager checks current state and registers again if needed.

The daemon executes these commands directly, bypassing the manager's `auto` AI permission review. Use waiting commands only; do not use operations that change state. This usage restriction is described by the tool and is not enforced mechanically.

## Integration and completion

Manager splits work into independently checkable results. Work that does not need each other's results or share change targets runs in parallel within specified ordering and concurrency limits. Human constraints carry into each instruction, with one owner for checks performed once per goal.

Results collect on the goal branch.
Manager checks acceptance criteria through diffs, history and run reports, and checks combined results when needed.
The `manager.main_merge` mode determines the completion condition.

Completion checks in `approve` and `auto` modes and merges in `local` mode use `git merge-tree --write-tree`, which requires Git `>=2.38`; environments that do not meet this requirement receive an error stating the required version.

```yaml
manager:
  main_merge: approve
```

`manager.main_merge` is resolved from project `.takt/config.yaml`, then global `~/.takt/config.yaml`, then the default `approve`.

| Mode | What completion submission does | Condition for `completed` |
|------|---------------------------------|---------------------------|
| `approve` (default) | For a reviewed SHA not yet in the integration target, pushes it to `origin`, publishes or reuses a PR, and moves the goal to `awaiting_merge`. | Inclusion in the integration target is confirmed. |
| `auto` | For a reviewed SHA not yet in the integration target, pushes it to `origin`, publishes or reuses a PR, and moves the goal to `awaiting_merge`. | Inclusion in the integration target is confirmed. |
| `branch` | Pushes only the goal branch when `origin` exists and pushes nothing without it. Creates no PR and leaves the integration branch unchanged. | The reviewed SHA is the goal branch tip. With `origin`, the push must also succeed. |
| `local` | Merges the reviewed SHA into the local integration branch. Pushes nothing and creates no PR. | The merge succeeds. |

In `branch` and `local` modes, a successful completion submission moves the goal to `completed`.
There is no PR finishing and no wait for a human merge.
`humanChecks` is optional. When supplied, it is saved in the completion record and included in the completed notification. To read the saved instructions, call `takt_get_goal` with `path` set to `completion.humanChecks`.
When a goal is `awaiting_merge` and you switch to `branch` or `local` and resubmit the same SHA, omitting `humanChecks` keeps the saved instructions. Any new instructions you supply take precedence.
In `branch` mode, the completed notification also includes the goal branch name and the reviewed SHA.
For a goal completed in `branch` mode, `takt_check_goal_completion` returns `included: true` when the saved reviewed SHA is in the target branch's history. It uses the local target branch when present, then the `origin` tracking branch, and performs no fetch.
A failed push in `branch` mode leaves the goal uncompleted and records the reason in the work log and a `blocked` notification.
The blocked response also returns that sanitized reason as `reason`, even when blocked notifications are disabled.
In `local` mode, the integration branch must match the destination saved at goal registration. If a PR's destination was corrected later, ask the person to confirm restoring the original destination or choosing a PR completion mode.
If you delegate direct goal registration and completion to `takt-mcp --tool-set all` in a repository with `local` mode enabled, successful completion merges into the local branch specified at registration.

For an older goal without a registration record for the destination, the person must explicitly set `base_branch` to the integration branch saved on the goal. TAKT uses the project setting when present and falls back to the global setting only if the project leaves `base_branch` unset. If both are set, the person should verify the project value and update it if needed.

Completion stops without changing the target if the integration branch is checked out in any worktree or the merge conflicts. TAKT holds the target branch in a temporary linked worktree while updating the ref. Options such as `--ignore-other-worktrees` bypass Git's checkout protection.

If TAKT is forcibly terminated, the temporary worktree may remain. The target ref may also have advanced before the completion record was saved.

1. Confirm the original TAKT process has stopped. Run `git worktree list --porcelain` in the repository and identify the worktree for that invocation. Its path is under the OS temporary directory and ends in `takt-goal-local-…/worktree`. Check its repository and target branch before acting.
2. Remove that worktree by passing its confirmed absolute path to `git worktree remove --force --force`.
3. Check the goal branch tip, the reviewed SHA, and the current integration branch ref. If the goal branch still points to the reviewed SHA and the target ref is as expected, resubmit `takt_complete_goal` with the same `expectedSha`. If the target already includes that commit, TAKT records completion using the current target.

Completion records written in `branch` or `local` mode require a TAKT version that supports those modes. Use a compatible version to read them after a downgrade.

In both `approve` and `auto` modes, PR finishing is a separate `takt_merge_goal_pr` operation performed after completion submission.
With the default `approve`, manager calls `takt_merge_goal_pr` with `until: prepare`, finishes preparation and waits for human merge.
`auto` is a continuing integration instruction set by the person and uses `until: merge`.
An explicit human instruction to merge also uses `until: merge`.

In `approve` and `auto` modes, if the reviewed SHA is already included in the integration target, completion submission marks the goal as `completed` without pushing or creating a PR.
Otherwise, it pushes the reviewed SHA to `origin` and creates or reuses a PR from the goal branch to its saved integration target.
Failures remain in work logs and `blocked` notifications.
Manager inspects causes and side effects and decides what to do next; no timed or counted automatic PR-creation retries run.
When no PR is saved, call `takt_complete_goal` again after fixing the cause.

`takt_merge_goal_pr` requires `cwd`, `goalId`, `prNumber` and `until`. It enqueues a pending task with `merge_task: true` and `goal_id` in `tasks.yaml` and immediately returns its name. `prepare` selects `merge.prepare_workflow`, defaulting to `merge-prepare`; `merge` selects `merge.workflow`, defaulting to `merge-review-fix-simple`. Pending or running work for the same target is rejected.

The daemon executes the selected workflow like other goal tasks. The default `merge-prepare` and `merge-review-fix-simple` workflows incorporate the target branch, push, run Caccia and wait for CI. When AI resolves conflicts, they review and fix before pushing on both initial synchronization and resynchronization. Custom workflows follow their own step definitions, including whether they perform these operations. Conflicting PRs use this same path instead of ordinary conflict-fix tasks. PR merge tasks push directly to the PR branch and must not be integrated with `takt_merge_goal_task`. `takt_list_tasks` shows `mergeTask` and completion results. Completion events include `mergeOutcome` (`prepared`, `merged` or `unresolved`) and `branchSynchronization`. When merged, manager completes the goal with `takt_check_goal_completion`.

If a goal PR was prepared by the built-in workflow, a later merge task using the default `merge-review-fix-simple` workflow reuses the preparation for the same PR head. It waits for the latest CI on that head and checks for new CodeRabbit findings when Caccia is enabled. It synchronizes again if GitHub detects a conflict or requires a base update. A different PR head goes through the usual preparation.

After synchronization, `merge-prepare` and `merge-review-fix-simple` review the cumulative PR diff and incoming base changes. They fix conflict resolution mistakes and defects caused by combining the two sides, including in non-conflicted files. The same repair plan includes PR regressions and omissions that violate the goal's acceptance criteria or constraints or an explicit request to repair the entire PR, even if they predate synchronization. Repairs cover only synchronization damage when explicitly limited to it or when neither a goal nor a PR-wide repair request is supplied. Out-of-scope findings are carried forward with reasons. Clean synchronization still skips the full review.

After push, the original repository fast-forwards its goal branch if it is an ancestor of origin. Divergent histories are preserved and reported as failure in task results and events. Checked-out working copies are preserved and synchronization stops with a report. The same checks run before task integration and completion publication. If synchronization changes the tip, verify acceptance criteria at that new SHA before submitting completion again.

## Stopped work and notifications

Manager can request a stop for one running task with `takt_stop_goal_task` (`manager` and `all` tool sets). Use an absolute `cwd`. From one task item returned by `takt_list_tasks`, pass its `name` value as `taskName` and use its `goalId` and stable `executionId`. The tool saves the stop request. The goal and other tasks continue.

For the builtin worker, the owner PID must be alive. When an owner start time is saved, the current start time must be available and match it. Without a saved start time, matching goalId, taskName and executionId, running status, and a live owner PID are sufficient to accept the request. Mismatched identities, non-running tasks, and ended owners are rejected with a reason without saving a request. The builtin worker checks for stop requests every 500 ms, interrupts the task, finishes cleanup, and saves `failed` with a task stop reason distinct from a goal abort. Repeated requests return the saved request only if the same execution is still `running` and its owner can be verified when the request is evaluated. Requeued and retried work receives a new execution ID, so old requests do not stop it. Existing running work can also be stopped while the goal is paused, provided its owner can be verified.

Remote workers also receive additional instructions and requests to stop a task, pause a goal, or abort a goal. A stop request for a remote task is accepted while its assignment is valid. The task stays `running` until the daemon receives the worker's result. If the assignment expires or the worker's registration is removed first, the daemon records a failure.

Manager inspects reports and the working location, then chooses requeue, retry with revised instructions, new work or removal. If it cannot resolve the issue, it explains the reason, what it tried and the needed human action through a notification or question, and stops affected work and its dependents. Independent work continues.

Notifications appear in the TUI and Slack and can be switched by kind in [notification settings](./configuration.md#manager-notification-settings). Failed event processing or TUI conversation sends `blocked`. Repeated failures still notify; no failure-state file is created. After resolving the cause, retry the conversation action. Failed turns are not blindly replayed; manager inspects current state and side effects to decide recovery.

Goal memory is saved in `.takt/goals/<UUID>/goal.json`: objective, scope exclusions, acceptance criteria, compatibility policy, work constraints, questions and answers, and short records of submissions, integrations, cancellations and reasons. Workspaces are under `~/.takt/workspaces/`, and pending events under `~/.takt/manager-inbox/`. These use `TAKT_CONFIG_DIR` when set.

## Future plans

A choice of Docker or local execution, goals spanning repositories, delegated-work completion notices and adjudication are planned. The director does not yet order work across managers using dependencies, overlapping change targets or combined-result checks.

## Manager goals and formal specifications

Manager and Director use Gherkin for implementation proposals created with `/make-goal`. In TUI or Slack, choose **Verify with Quint** on a proposal to verify its existing Quint or generate one from the proposal. After successful verification, any new Quint source appears in a revised proposal. Review the proposal, choose **Register goal** and confirm the Issue choice to approve it. The run receives the same source that was verified and approved.

Development and implementation goals use Gherkin for important observable behavior where a misunderstanding would change the result. Do not repeat those expected outcomes in acceptance criteria. Gherkin keywords are English; descriptions may use the conversation language. Goals for research, documentation, operations, or other non-implementation work do not use Gherkin.

In a Manager conversation, `/verify` generates and checks formal specifications from the current agreement according to the default answer in `assistant.formal_spec.mode`. This leaves any pending proposal unchanged. The `comments` and `model_check_timeout_seconds` settings apply to the selected repository.

Specifications are stored as code bodies in the optional goal field `specifications: { gherkin?, quint?, alloy? }` and displayed in both TUI and Slack proposals. Existing goals without specifications remain readable. At the start of each goal task run, including final PR review, TAKT writes saved specifications by notation to `context/task/specifications/gherkin.feature`, `quint.qnt`, and `alloy.als`, and automatically lists their paths in each step's execution context. Files are created only for saved notations. The manager includes identifiers for the requirements assigned to each task, such as acceptance criteria IDs, instead of pasting complete specifications into task instructions. Existing instructions containing specification bodies continue to run unchanged.

Read complete specification bodies using `takt_get_goal` with `path: specifications.gherkin`, `specifications.quint`, or `specifications.alloy`. Specifications are finalized at registration and saved with the goal.

In a workspace, `/verify` uses the configuration of the repository selected in the proposal. Without a proposal, it uses the sole assigned repository if there is one. When multiple repositories are assigned, it does not start verification and asks you to specify the target and create a proposal with `/make-goal`.
