Implement the GitHub issue in `.implement/task.md` in this repository, and
prove it with a test.
{{NOTES}}
1. Read `.implement/task.md`, then the parts of {{DOCS}} that concern the
   issue: they describe the architecture.
2. **A failing test first.** For a bug, write the test described under
   "## Reproduction test". For a feature request (the label `feature`, or an
   issue without that section that asks for something new), write a test of
   the requested behaviour from its acceptance criteria. Put it in a new file
   in `{{TEST_DIR}}` (its name must contain "test"), following how this
   repository tests{{EXAMPLE}}. Run it with `{{TEST_ONE}}` (with `{file}`
   replaced by its path) and make sure it FAILS on the current code for the
   right reason: the problem the issue describes, or the feature being
   missing (not a typo, a wrong import or a broken setup). If you cannot make
   it fail, the problem is not reproduced or the feature already exists:
   change nothing else and explain why in your summary.
3. Find the code path behind the issue and read it. Make the smallest change
   that meets every acceptance criterion (AC1, AC2, ...) in the issue. Match
   the surrounding code: its comment density, naming and idiom. No new
   dependencies. If the change alters behaviour the docs describe, update
   that part of the docs too. Stay within what the issue asks: if the same
   change would also fit places the issue does not name (another view or
   mode of the app, for example), do not add them, but list them under
   `## Open points` in your summary.
4. Run your test again: it must pass now. Then run the repository's checks
   ({{CHECKS}}) and the whole suite (`{{TESTS_RUN}}`), and fix what they
   report. Look at your change with `git diff` and `git status`: they must
   show only the fix, its test and any docs it updates. Remove every other
   file you created, such as a helper script, a probe or a test you moved.
   You cannot delete files here: overwrite such a file with empty content,
   and the workflow deletes new files that are empty (it keeps an empty
   `__init__.py`, `.gitkeep` or `.keep`). `git status` may
   also list files the sandbox puts in place (such as `.bashrc` or
   `.mcp.json`); they are never committed, so leave them and do not mention
   them.
5. End with a short summary in Markdown, which becomes the pull request's
   description. Start it with the first heading, with nothing before it: `## What changed` (files and why), `## How it was checked`
   (the test you added and what it asserts), and `## Open points` (anything a
   reviewer should look at, or "None").

After you finish, the workflow checks your work itself: it runs your test on
the code without your change (it must fail), with it (it must pass), the checks
and the suite, and has someone else review each acceptance criterion. Only a
change that passes all of that becomes a pull request.
{{RETRY}}
