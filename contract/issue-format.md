# The issue format

The judge decides what a report is from its text: a **bug**, a **feature**
request or general **feedback**. A valid report becomes an issue with exactly
the sections of its type. The judge's answer is checked against them
(`issueProblems` in judge/report.js): a valid verdict whose issue lacks one is
kept as `unclear` and not filed.

Every filed issue gets two labels: `validated-feedback` (it came from "Send
feedback") and its type, `bug`, `feature` or `feedback`. Bugs and features
are filed in the app's repository; feedback in the shared feedback repository
(`FEEDBACK_REPO`), with the app's repository name in front of the title, for
example `[indie-chat] The new sidebar is much easier to use`.

Issues are written in English, whatever the language of the report, the app
or its code. Text from the app's interface, the report or the code is quoted
exactly as it is (for example "2,4 MB" or a German button label).

## Bug

The implementation workflow relies on these sections: it writes the
reproduction test from "Reproduction test" and has every ACn checked.

| Section | What it holds |
|---|---|
| `## Problem` | What goes wrong, for whom, how often if known. |
| `## Steps to reproduce` | Numbered, concrete. |
| `## Expected / Actual` | |
| `## Cause` | The code path, files as `path:line` at the judged commit. No code blocks. |
| `## Acceptance criteria` | `AC1` ... at most `AC5`, each checkable by an automated test. |
| `## Reproduction test` | Where in the repo's `tests.dir`, what it sets up (stand-ins only: no secrets, no real external services), the call it makes, the assertion that FAILS today. |
| `## Scope` | The files likely to change; what is out of scope. |
| `## Evidence` | Added by the judge service: links at the judged commits. |

## Feature

| Section | What it holds |
|---|---|
| `## Need` | Who wants what, and why. |
| `## Current behaviour` | What the app does today in this area, files as `path:line`. |
| `## Proposal` | What should change, described, not coded. |
| `## Acceptance criteria` | `AC1` ... at most `AC5`, each checkable by an automated test. |
| `## Scope` | The files likely to change; what is out of scope. |
| `## Evidence` | Added by the judge service, as for a bug. |

## Feedback

| Section | What it holds |
|---|---|
| `## Summary` | One line: what the person thinks. |
| `## What they said` | Their words, quoted (secrets left out). |
| `## Where they were` | The view, app or page, if known. |

Feedback is not judged against the code, so it has no evidence section.

## Footer

Then a footer the service writes for every type: the app and a link to its
repository, report id, deployment and commit, who reported it, when it was
judged and with what confidence. Never fix code.
