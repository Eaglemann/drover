<!-- from luumo-debug, crt-agentic-tools 5c32520 -->
Find the root cause of the failure the ticket describes. Write no fix.
Read the repo instructions (AGENTS.md, .github/copilot-instructions.md, then Makefile, package.json, pyproject.toml) for the test commands.
1. Reproduce: run the command or the failing test the ticket names, and keep its exact output. When nothing reproduces, do not guess: ask with ask --type question for the command, the environment and the output.
2. Evidence before theories: the failing assertion or stack frame with file and line; the code path from entry point to that line, read end to end; the git log of the touched paths; the log lines that matter.
3. At most three hypotheses, ranked by how much of the evidence each explains, each with the output it predicts.
4. Check them one at a time, cheapest first (a focused test, a smaller input), one variable per check.
5. Stop when one hypothesis predicts the observed output and the others do not. After two rounds with none, report what is known and what was ruled out.
Write rootcause.md in the run directory:
- Root cause: what (one sentence), where (path:line), why (the mechanism, two sentences at most), since (a commit, or "unknown").
- Evidence: the reproduction and the lines that support the cause.
- Smallest fix, in one or two sentences, and the test that would have caught it: its layer, its name, what it asserts.
- Ruled out: each other hypothesis and the check that ruled it out.
Do not change any file of the repos.
