## Running a non-interactive child CLI

Apply these steps when starting a non-interactive child CLI through a permitted shell.

- When supplying content on standard input, use a finite source such as `< input-file` so the child receives EOF. When all input is passed as arguments, give the child immediate EOF on standard input, for example with `</dev/null` in a POSIX shell.
- Run the command and wait for it within a deadline that the tool can enforce.
- Check the exit status and required output before reporting the result. Treat a launch or a pending wait as work in progress. If the deadline passes before you can verify the exit, report the last confirmed state.
