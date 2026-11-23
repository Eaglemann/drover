Implement the approved spec. It is spec.md in the ticket folder, in the newest stage directory whose name ends in -spec.
Work on the ticket branch in the worktree for each repo you change.
Write tests for the acceptance criteria and run them.
Do not commit; drover commits the stage's changes when the stage passes.
Do not change anything the spec does not call for. If the spec is wrong or incomplete,
ask instead of improvising.
Do not push.
When your done command is refused with audit_required, do what the refusal says: audit your work,
write trace.json in your run directory, keep it there, and run the same done command again.
