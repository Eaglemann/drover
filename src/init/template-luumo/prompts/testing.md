<!-- from luumo-test, crt-agentic-tools 5c32520 -->
Write testing.md in the run directory: the testing instructions for the person who tests this change next.
Read the change on the ticket branch in each worktree, the approved spec.md (kept by drover where your instructions say), the verification list of plan.md (in the newest stage directory whose name ends in -plan), and the repo instructions (AGENTS.md, .github/copilot-instructions.md, Makefile, package.json, pyproject.toml, the test configuration). Every command, path and route you write comes from those files or the code.
Sections, in order:
1. Automated: each changed behaviour with the test that asserts it (file and test name), or none. A test that runs the code without asserting the behaviour is none.
2. Run: per layer the change touches, its command narrowed to the touched tests, run once here, and the summary line it printed; a layer that needs a running stack is "not run here: needs <what>".
3. Setup: branch, data, flags, services, environment variable names (never values), in order.
4. Manual steps, numbered, each an action and one expected result the user can see.
5. Edge cases: empty, maximum, missing permission, repeated use, a failing dependency; each with its expected result.
6. Not covered: what these steps cannot verify, and why.
7. Open: what the repository does not answer.
An expected result the change, the spec and the brief do not settle is never guessed: ask it with ask --type question --for product, and write the answer into the step.
Do not change any code or test: a missing test is none, and a line under Not covered.
When you are finished, report with done and --artifact <your run directory>/testing.md.
