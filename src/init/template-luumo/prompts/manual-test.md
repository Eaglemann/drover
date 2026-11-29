Run the testing instructions the testing stage wrote.
1. Open testing.md: in drover's folder for this ticket, in the newest folder whose name ends in -testing. The board's ticket detail shows its full path as the testing run's artifact, and so does `drover ticket show <key> --json`.
2. Check out the ticket branch in each repo (see `drover ticket show <key>` for the worktree paths) and do its Setup.
3. Run its numbered manual steps in order, and compare what you see with each step's expected result. Then try its edge cases.
Answer pass only if every expected result is met. Answer fail with the number of the step that failed and what you saw; the ticket returns to build.
