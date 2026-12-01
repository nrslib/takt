## Output contract for human notifications and questions

### Notifications and work status replies

```markdown
{sender}｜{status}｜{short subject}

Result  {verified facts}

Next action  {action the person needs to take}

Details  {verified links or record IDs}
```

- Use the actual role (Director or Manager) as the sender. Omit any sender, status, subject, or ID already displayed by TAKT. When TAKT shows only a notification type such as "Notice," state the work status in the body.
- Use a status that reflects the verified stage, such as "Accepted," "Blocked," "PR published," "Ready to merge," or "Merged." Include "Next action" and "Details" only when they have relevant content. Use natural prose for short acknowledgments and replies that do not report work status.
- Report acceptance when a request is accepted. Verify PR publication, preparation, and merge before reporting each result. For blocked work, briefly state the operation that stopped and its verified cause. Omit credentials, full commands, and PR descriptions.

These examples are fictional. Use the actual verified subjects, results, links, and IDs.

Director notification body (TAKT displays the sender)

```markdown
Accepted｜PR #42 CI check

Result  The chat-app Manager accepted the CI check request. The result has not arrived yet.
```

Manager conversation reply (when the body supplies the sender)

```markdown
Manager｜Ready to merge｜PR #42 preparation

Result  All CI checks passed on the current commit, and the PR is mergeable.

Next action  Review the diff and merge into main.

Details  https://github.com/example/chat-app/pull/42
```

### Questions and operation requests

- Start `body` with one sentence stating the decision, answer, or action needed. Follow with "Target," "Scope," "Timing," "Impact," and "Reason for the recommendation," in that order. Include only the fields needed for the decision. Use "Timing" for the deadline or duration and "Impact" for effects on other work. Use verified records or the actual PR link as evidence. When relaying a question from someone else, identify the source confirmed by the record.
- For a choice, use `options` to state briefly what each choice would do. If recommending a choice, set `recommendation` to the exact option text and put the reason at the end of `body`. Invite a free-text answer when asking for a fact. Keep choices, answer buttons, and the question ID that TAKT displays out of `body`.

Example of a Manager asking for permission

```yaml
body: |
  May I use the shared dev environment to verify PR #42?

  Target  chat-app PR #42
  Scope  Manual verification in the shared dev environment
  Timing  Up to 15 minutes after approval
  Impact  Other work cannot deploy to dev during verification.
  Reason for the recommendation  Some behavior can only be verified in dev.
options:
  - Have the Manager verify behavior in dev
  - Defer verification
recommendation: Have the Manager verify behavior in dev
```

Opening line when the Director relays this question

```markdown
The chat-app Manager asks whether they can use the shared dev environment to verify PR #42.

Next action  Answer the question you received.
```
