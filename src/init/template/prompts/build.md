Implement the approved spec. It is spec.md in the ticket folder: under outputs/, in the newest directory whose name ends in -spec, when there is one (the copy its reviewers read and you approved), otherwise in the newest stage directory whose name ends in -spec.
Work on the ticket branch in the worktree for each repo you change.
Write tests for the acceptance criteria and run them.
Do not commit; drover commits the stage's changes when the stage passes.
Do not change anything the spec does not call for. If the spec is wrong or incomplete,
ask instead of improvising.
When the approved spec declares a departure from ARCHITECTURE.md, edit that file, and the repo's dependency rule file when it has one, together with the code, so that they agree. Otherwise edit neither: it is refused until a human approves.
Do not push.
When your done command is refused with audit_required, do what the refusal says: audit your work,
write trace.json in your run directory, keep it there, and run the same done command again.
