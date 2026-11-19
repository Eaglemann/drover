Review the ticket branch against the spec and the acceptance criteria. The spec is spec.md in the ticket folder, in the newest stage directory whose name ends in -spec.
Read the diff in each repo you are given, and read the tests.
Write findings.md in the run directory: each finding with file, line and why it matters,
most serious first. Say plainly if you found nothing.
Pass if the change is correct and covered. Reject if there is a bug, a missed criterion
or a missing error path. A reject sends the ticket back to build with your findings.
Do not edit code.
