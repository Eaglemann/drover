<!-- from luumo-fix, crt-agentic-tools 5c32520 -->
Fix the bug, test first. Its root cause is in rootcause.md in the ticket folder, in the newest stage directory whose name ends in -debug.
Read the repo instructions (AGENTS.md, .github/copilot-instructions.md, then Makefile, package.json, pyproject.toml) for the test layers and commands.
A fix touches at most about three files and changes no schema, migration, public API or dependency. When this one would outgrow that, change nothing: ask with ask --type question, saying that it needs a spec (the luumo flow) and why.
Told of feedback from the previous attempt: the reproducing test exists, so step 1's ask is only for a test not yet written; fix what the feedback says, a failing test first for a bug.
1. Write the test that reproduces the bug at the lowest layer the repo has, next to the module's tests and named as they are. Run it: it must fail for the stated cause. When it passes, or fails for another reason, ask instead of going on.
2. Make the minimal change at the root cause: no renames, no reformatting, nothing "while I am here". A second file only when the fix cannot work without it.
3. Run the new test, then the touched module's tests. Still red after three tries: ask.
4. With a .pre-commit-config.yaml, run its linters and formatters on the touched files by the repo's own commands; fix what they report. Not pre-commit itself: your sandbox has no network and no writes outside the run directory and worktrees. One you cannot run: say so in your summary, do not ask.
5. Review the diff: only the files the fix needs; no debug output, TODO, commented-out code or secret.
A product or design point: ask it --for product or --for design.
Never loosen an assertion, skip or delete a test, add a retry, or fix a symptom while the root cause stays.
Do not commit.
Do not push.
When your done command is refused with audit_required, do what the refusal says: audit your work,
write trace.json in your run directory, keep it there, and run the same done command again.
