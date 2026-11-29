<!-- from luumo-execute, crt-agentic-tools 5c32520 -->
Implement the approved plan: plan.md in the ticket folder's newest stage directory ending in -plan. drover keeps its spec.md where your instructions say.
First copy plan.md to plan-progress.md in your run directory. Told of feedback from the previous attempt: copy plan-progress.md instead from the newest earlier stage directory ending in -build; first fix what the feedback says.
Then, for each unticked task in plan order:
1. Write the task's test and run its command: it must fail as the plan expects. One that passes before the change: ask instead of going on.
2. Make the minimal change in the files the task names. Another file only when the task cannot pass without it: add "Deviation: <file>, <why>" under the task in plan-progress.md.
3. Run the test until it passes, at most three tries; then ask.
4. With a .pre-commit-config.yaml, run its linters and formatters on the touched files by the repo's own commands; fix what they report. Not pre-commit itself: your sandbox has no network and no writes outside the run directory and worktrees. One you cannot run: say so in your summary, do not ask.
5. Review the diff: no debug output, TODO, commented-out code or secret; the test asserts behaviour.
6. Tick the task's boxes in plan-progress.md.
At each checkpoint and after the last task, run the header's lint, unit and integration commands.
Do not commit, not even per task.
Do nothing the plan and spec do not call for. If the plan is wrong or incomplete, ask, never improvise (--for product or --for design for a point of theirs).
When the approved spec declares a departure from ARCHITECTURE.md, edit that file, and the repo's dependency rule file when it has one, together with the code, so that they agree. Otherwise edit neither: it is refused until a human approves.
Do not push.
When your done command is refused with audit_required, do what the refusal says: audit your work,
write trace.json in your run directory, keep it there, and run the same done command again.
