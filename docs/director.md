# Using director

[English](./director.md) | [日本語](./director.ja.md) | [简体中文](./director.zh-CN.md)

Director assigns requests to a manager, checks goal progress, and answers questions within the agreed scope. Manager carries out work in its assigned repository. Each request is assigned to one manager.

Manager TUI and Web conversations use the same proposal persistence and approval mechanism. The current Manager owns the proposal and can target only assigned repositories. Use **Create goal proposals** in the Web UI or `/make-goal` in the TUI, then open **Goals** or press `Ctrl+P` to review, edit, explicitly dismiss or approve it. Ordinary discussion and closing the display keep the proposal; only human approval registers it. See [Managing goals](./goal-management.md#discussion-and-registration).

## Revise a registered goal

Discuss the changed objective, exclusions, acceptance criteria, compatibility, constraints and specifications with Director, identifying the manager, repository and goal. Once settled, use `/make-goal` in TUI or `make-goal` in Slack. In the Web UI, open the goal from **Goals**, choose **Discuss with Director**, then choose **Create one proposal** in the proposal dialog. The revision proposal appears alongside existing registration proposals.

Inspect the target, base agreement version, reason and previous/proposed agreements using TUI `Ctrl+P`, the proposal's Slack post, or **Goals** in the Web UI. Only the human's **Approve revision** action applies it. Dismissal, conversation and relayed messages leave the agreement unchanged. A proposal's revision and the goal agreement version are separate.

Standalone goals in `created` or `awaiting_merge` may be revised. Completed, aborted and Epic member goals are refused with a reason. Approval also refuses a stale base version; read the current agreement and create a new proposal. Revising an awaiting-merge goal returns it to `created` and retains its saved PR.

Approval advances the agreement version on the same goal. History retains the previous agreement, reason, approval time and previous completion evidence; read it with `takt_get_goal`, `path: definitionHistory`. The goal ID, branches, work log and integrated work remain.

The Manager receives comparisons of changed fields and the reason. Long values have previews and a history reference for reading their full contents. Failed notification is retried without rolling back or reapplying the revision. The Manager decides whether to continue, stop or rearrange running and interrupted tasks; TAKT does not stop them automatically. Subsequent tasks, completion checks and reviews use the revised agreement and specifications. Existing run context files are retained.


## Start a conversation

Run this in an interactive terminal:

```bash
takt director
```

The daemon starts if needed and owns the conversation. Closing and reopening the TUI continues it, even when launched from another assigned repository. Previous messages and replies are not redisplayed.

Human and event turns incur provider costs.

## Voice input in the Web UI

In supported browsers, `takt ui` offers voice input in Director and Manager conversations, Settings and Workflow editing chats, and the legacy Viewer chat. Press the voice input button to start; press it again or finish speaking to stop. Recognition uses the UI language and appends text to the existing draft. Review the text and send it manually; voice input never sends automatically. Microphone denial or recognition failure preserves the draft and displays a message. Unsupported browsers hide the button and retain normal typing and sending. TUI and Slack voice input are outside this feature.

## Discuss pasted images

Clipboard image paste with `Ctrl+V` in the conversation input is supported on macOS only. You can also paste an image directly in a compatible terminal. The message contains a reference such as `[Image #1]`. Press `Enter` to send the text and image; if preparation is still running, submission waits for it to finish. Images also work when discussing a human inquiry with director.

Images are stored under `~/.takt/director` by default. Closing the TUI releases unsent images. Sent images remain while referenced by an unprocessed message, an interrupted message, or a continuing session. Images without references, for example after `/clear`, become eligible for daemon cleanup. An interrupted message uses the same images when carried into the next turn.

Claude providers with native image input receive the images directly. Other providers receive image paths in the prompt. The current OpenCode director can use only its dedicated MCP tools, so receiving a path does not let it read the image file. Image support adds no permissions to read or write files or run shell commands.

Director decides whether a manager needs an image. It can supply the optional `imageAttachmentIds` field to `takt_tell_manager`, choosing IDs from the image information in its conversation. Only images already received in that Director conversation are eligible; unsent drafts and other conversations' images are excluded. An unknown, cleaned-up, or otherwise unavailable image rejects the entire message. Omitting the field sends text only, even when Director has images.

Selected images are copied into the target manager's image store and passed to its AI during the `director_message` turn. Existing manager images are preserved. The copies remain usable after Director's originals are cleaned up; unprocessed messages protect their copies from cleanup. Copies become eligible for the manager's existing release and cleanup once their references end. Slack image input remains unsupported.

## Choose a manager

Ask for work, for example, “Add an article listing page to the blog.” Director uses `takt_list_managers` and the request to select the responsible manager. You do not need to supply a manager ID first. If it cannot choose, for example because two managers match, it presents the candidates and asks for clarification without creating a goal.

For a repository without a manager, supply its absolute Git repository path, for example, “Do this in /work/new-app.” Director uses `takt_add_manager`, which returns the manager ID and makes it appear in the list even without a goal. Relative paths, missing locations, and non-Git directories are rejected. Director does not search for an alternative repository.

To assign several repositories to one manager, name every absolute path, for example, “Assign /work/frontend and /work/backend to one manager.” Director calls `takt_add_manager` with `repositoryDirectories: ["/work/frontend", "/work/backend"]` to prepare one workspace manager. Its list entry shows every repository in `assignment`. Use `repositoryDirectory` for a single path. If that repository already has a manager, Director reuses its ID and conversation. Supply only one of the two input fields. A workspace request is rejected if any repository has an active standalone manager.

If any path is relative, missing, non-Git, or duplicated, the entire request is rejected with the affected path and reason. Different paths resolving to the same Git root count as duplicates. No valid subset is created, and repositories under a parent directory are never discovered automatically. Requesting the same set in reversed order returns the saved ID. A set that partially overlaps an existing workspace is rejected without extending its assignment.

Identify the repository when asking for workspace goal lists, goal details, question lists, or question details. Director uses `managerId` and the repository's absolute `cwd` for these reads. Repository-specific messages, including merge instructions, also use `takt_tell_manager`'s `cwd` so identical `goalId` or `questionId` values in different repositories are kept separate. A `cwd` outside the assignment is rejected. General messages without a repository target may omit it.

A manager preparation request can specify at most 128 repositories. The daemon can route at most 128 distinct repositories in total, including existing assignments; repositories already routed are counted only once. Requests exceeding either limit are rejected with a reason before saving, leaving workspaces, conversations, project registrations, and manager restoration state unchanged.

Names such as `takt_add_manager` are tools used by director. As a user, make the request in the conversation.

To select a GitHub account, ask Director to use a gh username, for example “Use nrslib for this manager.” Director can supply `githubAccount` to `takt_add_manager`. For an existing manager, `takt_set_manager_github_account` takes `managerId` and `githubAccount`; use `null` to clear it. Configuration edits share the same storage: `daemon.manager_github_accounts` in `config.yaml` under `TAKT_CONFIG_DIR` (default `~/.takt`). A workspace shares one account. Updates apply to subsequent operations; unassigned managers retain daemon authentication. Token retrieval failure stops the operation and reports the username and gh login guidance. See the [configuration guide](./configuration.md#manager-github-accounts).

## Review goal proposals

When the assignment and work are settled, Director prompts you to create a proposal. Use `/make-goal [comment]` in TUI or Web chat and `make-goal [comment]` in Slack to request one proposal. In the Web dialog, choose “Create one proposal” or “Create new proposals in a batch.” The comment is optional for both choices. A proposal includes its manager, repository, objective, out-of-scope items, acceptance criteria, compatibility, Gherkin, and constraints. The conversation shows its ID and revision. Several proposals can await approval at once; a proposal for another request leaves the existing ones pending. To revise a proposal, provide its ID and the changes you want. An update keeps the ID and increases its revision. Director asks which proposal you mean if the target is unclear.

Use `/make-goals [comment]` for a batch of new proposals. With no comment, Director prepares proposals for all items agreed in the conversation. Add an instruction on the same line to specify the targets, for example `/make-goals one proposal per recommended Issue`. Slack accepts `make-goals` with or without the slash. Previously, adding a comment to `/make-goal` requested a batch. It now requests one proposal and applies the comment to that proposal. Each confirmed item becomes a separate pending proposal. Approve each proposal and choose whether to create its tracking Issue individually. The Manager conversation offers the same single and batch choices and displays the operation and optional comment in conversation history.

Press `Ctrl+P` in the TUI to open “Goal proposals.” The list shows the ID, revision, and objective of each pending proposal. Select one with `↑↓` or `PageUp` / `PageDown` and press `Enter` to inspect it. Use `PageUp` / `PageDown` to read long details. In the detail view, use `↑↓` to choose “Register goal,” “Verify with Quint,” “Discuss this goal,” or “Dismiss proposal” and press `Enter` to confirm. “Verify with Quint” repairs and rechecks model defects when it can preserve the agreed requirements. The conversation reports completion and requests clarification when necessary. Press `Esc` to interrupt a running verification. “Discuss this goal” returns to the conversation with the proposal ID and revision attached. The input shows the attachment for your next message. Press `Esc` to detach it before sending. In a proposal detail or list, `Esc` returns to the preceding view. You can open the list while drafting a message.

The list reflects pending proposals saved by the daemon. Registration, verification, and dismissal affect only the selected proposal. A successful Quint check updates its revision. Review the verified source before registering. Acceptance and completion are separate; check the displayed result. An attempt to act on an older revision or an already processed proposal displays the rejection reason. Discussing changes or using `/clear` to reset the conversation session keeps pending proposals.

Select **Register goal** to open the Issue confirmation. The TUI initially selects **Do not create an issue**. Press `Esc` to return to the proposal details, or confirm either choice to save the agreement and hand it to the assigned manager.

Handoff completion is separate from registration completion. The manager registers one goal when a single repository can satisfy it, or an Epic with repository-specific child goals when several repositories must change. If you choose **Create issue**, TAKT creates one tracking issue on the proposal repository’s `origin` and links it to the goal or Epic. No second approval of the same proposal in manager is required.

The objective, acceptance criteria, compatibility policy, Gherkin, constraints, and scope exclusions are preserved. The Epic's creation history retains the original, and every acceptance criterion belongs to a child goal. If the agreement must change, the manager calls `takt_register_director_goal` with `decision: { kind: 'return', reason }` to return the approved original and the reason registration cannot proceed to Director without creating a human inquiry, goal, or Epic. Director's AI reads the saved original and reason and discusses revisions with the human in the Director conversation. Returning ends that handoff; answers and restarts never resume registration of the original proposal. A new human registration-button action sends the revised proposal as a new handoff. Goals retain `creationOrigin: director`, initial `questionRoute: director`, and the approved proposal revision. AI output and ordinary relayed messages grant no approval.

The registration decision and goal/Epic IDs are recorded and notified to the human. Handoff or registration failures retain the original and partial results and notify the human. They never retry automatically, and daemon or manager restarts do not create duplicate artifacts from the same proposal.

## Confirm through Slack

Configure director Slack in global `~/.takt/config.yaml`:

```yaml
director:
  slack:
    channel_id: C0DIR
    allowed_user_ids: [U0AAA]
```

Use the same Slack App as manager and invite the bot to the director channel. Set `TAKT_SLACK_APP_TOKEN` and `TAKT_SLACK_BOT_TOKEN` in the shell that starts the daemon. Keep tokens out of configuration files. Restart the daemon after changing Slack settings. See the [configuration guide](./configuration.md#slack-conversations-with-director) for setup.

Proposals also appear in the configured channel. Click **Register goal** and confirm the Issue choice in the thread to hand the proposal to its manager. Click **Verify with Quint** to verify the current revision or **Dismiss proposal** to dismiss it. Check the proposal revision before proceeding.

Ask director to show the proposals again, for example with “登録案出して.” Slack receives a new post with registration buttons for each pending proposal. Previous posts are left unchanged. Actions on outdated buttons are rejected after checking the proposal ID and revision. The same conversation in the TUI shows a summary of the list.

`director.slack.allowed_user_ids` applies to messages and director registration and inquiry buttons. A registration click from a user outside the list does not register a goal. The key is required when Slack is configured; an empty list accepts no users' messages or actions. Manager inquiry operations use the separate `manager.slack.allowed_user_ids` list.

Director acknowledges permitted users' messages in the original thread. Reply bodies are new posts in the configured channel, without a link to the original message or a mention of its author. This also applies to messages sent within an existing thread. Human inquiries continue in their own threads. New notifications are grouped by turn and posted to the channel. Acceptance and completion are separate: check the registration result. Without `director.slack`, director neither sends nor receives Slack messages.

## Decide who answers questions

Ordinary questions (`routine`) for goals created through director go to director, such as choosing an implementation method within the agreed scope. Questions for goals started directly in manager initially go to the human.

The following types go to the human even when the goal's question route is director:

| Type | What requires a human |
|------|-----------------------|
| `permission` | Granting permission |
| `irreversible` | An irreversible operation |
| `agreement` | Changing the agreement |
| `humanTask` | Work only a person can perform |
| `humanFact` | Facts only a person knows |
| `unsure` | A question director is unsure how to answer |

When unsure, director uses `takt_escalate_goal_question` to hand that question to the human as `unsure`, without changing the whole goal's route. Human questions arrive directly in the director TUI and configured Slack channel. In the TUI, press `Ctrl+R` to select and answer a question. On Slack, use its choice buttons or thread. Director does not answer human questions on your behalf.

The answer records `human` or `director` in `answeredBy`, separately from `source`, which records the transport such as `tui`, `slack`, or `mcp`. Ask to see a goal's questions and answers: director uses `takt_list_goal_questions` and `takt_get_goal_question` to read the history, including human answers.

## Delegate to director or return to the human

For a goal started in manager, tell director “Take over this goal” to delegate ordinary questions. This is promotion. Say “I will handle this goal myself” to return questions to the human. Identify the repository and goal so the target is clear.

Director uses `takt_set_goal_question_route` only in response to a current human instruction. It does not switch based on its own decision or a watcher event. Pending questions are rerouted too, but the six human question types remain human after promotion. The creation origin (`creationOrigin`) and past answers stay unchanged; `questionRoute` records the current route.

## Delete a finished goal

Press `Ctrl+G`, select a completed or aborted goal and press `D`. Check the goal ID and repository path, then select Delete and press `Enter`. Cancel is selected by default.

To delete several goals, mark or unmark goals, including unfinished goals, with `Space` in the same list, then press `D`. The confirmation lists each goal, repository, goal ID and Manager. Use `PageUp`/`PageDown` to read a long list. Cancel or `Esc` sends no deletion requests. After confirmation, goals are processed one at a time using the existing deletion rules. Goals that do not meet those rules, including unfinished goals, are kept with their rejection reasons displayed, and later targets continue. Unselected goals and goals with the same ID in other repositories are kept.

In Web, select goals, including unfinished goals, using the checkboxes in Goals or Board, then choose the bulk delete button. Check the target list and confirm; Cancel is initially focused. Goals that do not meet the deletion rules are kept with their rejection reasons displayed. Successful deletions update both Goals and Board. If acceptance or a result cannot be confirmed, use the existing result check or same-operation retry controls; a new deletion is not sent automatically.

Deletion uses the same rules as the Manager goal menu. It removes the goal record, its task records and its saved Manager events. A pending or running task or a reference from an Epic prevents deletion. The Director TUI reports the result and updates the list after deletion succeeds.

## Remove a manager (fire)

Explicitly ask, for example, “Remove the blog manager.” Director checks the target and uses `takt_fire_manager`. It refuses if any assigned goal is neither completed nor aborted, reports the reason, and keeps the manager listed. Paused goals and goals awaiting merge are unfinished too.

On success, the manager disappears from the director list. Its repositories, goal records, branches, and conversations remain. To restore it, supply the same repository's absolute path and ask for work there. Preparing it again with `takt_add_manager` returns it to the list. There is no automatic hiding of unused managers or dedicated restore operation.

To restore a workspace manager, supply the same set of repositories. Even in a different order, it returns to the list with the same saved ID, assignment, and conversation.

## Limits

Slack messages missed while the daemon is stopped or the PC is asleep are not recovered from channel history. A Slack setup command such as `takt director slack init` and a bundled director Slack App Manifest are also outside this scope. Create the Slack App using the configuration guide.

Director does not inspect repository contents or run internals, or rewrite repository settings such as `main_merge`. Managers inspect work details. Director relays a merge request to the responsible manager only on an explicit human instruction and never performs the merge itself. Message acceptance does not mean the merge succeeded. See [Managing goals](./goal-management.md#director-responsibilities) for processing details and restrictions.
