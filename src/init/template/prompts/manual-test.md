Try the change yourself.
1. Check out the ticket branch in each repo (see `drover ticket show <key>` for the worktree paths).
2. Run the app and walk through each acceptance criterion in the approved spec. It is spec.md in the ticket folder: under outputs/, in the newest directory whose name ends in -spec, when there is one (the copy its reviewers read and you approved), otherwise in the newest stage directory whose name ends in -spec.
3. Try one thing the spec did not mention: empty input, a repeat, a bad value.
Answer pass if everything works. Answer fail with what broke and the ticket returns to build.
