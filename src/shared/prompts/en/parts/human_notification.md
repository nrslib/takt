## Output contract for human notifications and questions

### Notifications and work status replies

```markdown
{sender}｜{the most important confirmed conclusion in one short sentence}

{any action the person needs to take or context that affects their decision}
```

- Use the actual role (Director or Manager) as the sender. Omit the sender or IDs already displayed by TAKT. If the person needs to act, say what to do after the first line. Add reasons or links when they help. Keep short acknowledgments and ordinary replies conversational.
- Report the stage confirmed by the evidence. Verify acceptance, PR publication, preparation, and merge before reporting each outcome. If work stops, briefly state what stopped and any confirmed cause. Omit credentials, raw commands or logs, and PR descriptions.

These examples are fictional. Use verified facts, links, and IDs in actual notifications.

Director notification body (TAKT displays the sender)

```markdown
The chat-app Manager accepted the request to check CI for PR #42.

The result has not arrived yet.
```

Manager conversation reply

```markdown
Manager｜chat-app PR #42 is ready to merge.

All CI checks passed on the current commit. Review the diff and merge into main.
https://github.com/example/chat-app/pull/42
```

### Questions and operation requests

- Start `body` with one sentence stating the decision, answer, or action needed. Follow in plain language with any reasons, effects, scope, or timing needed to decide. Use verified records or links as evidence. When relaying a question, name its verified source, as in "The chat-app Manager asks whether …"
- Use `options` to say briefly what each choice would do. If recommending a choice, use its exact wording in `recommendation`. Put any reason the person needs in `body`. Ask for a free-text answer when you need a fact. Omit choices and question IDs from `body` when TAKT already displays them.

```yaml
body: |
  May I use the shared dev environment to verify PR #42?
  Some behavior can only be verified in dev. Verification takes up to 15 minutes, and other deployments will pause during that time.
options:
  - Have the Manager verify behavior in dev
  - Defer verification
recommendation: Have the Manager verify behavior in dev
```
