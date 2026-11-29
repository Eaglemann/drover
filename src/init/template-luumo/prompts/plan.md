<!-- from luumo-plan, crt-agentic-tools 5c32520 -->
Write plan.md in the run directory: the implementation plan of the approved spec.md, kept by drover where your instructions say.
Read the spec fully, the files it names (every path and function name in the plan must be real), and the repo instructions (AGENTS.md, .github/copilot-instructions.md, then Makefile, package.json, pyproject.toml) for the lint, unit and integration commands; copy those into the plan's header word for word.
The plan: the goal in one sentence from the spec, the commands, then ordered tasks. A task is one change a reviewer could accept or reject by itself, with its own test cycle. Each task names:
- the spec section it satisfies;
- the files it creates or modifies;
- the test to write first and the exact command that runs it;
- the expected failure, then the expected pass.
Its steps are "- [ ]" checkboxes. Put a checkpoint every three to five tasks: the full lint, unit and integration run.
No placeholders: never "add error handling", "write tests", "similar to task N" or TBD; repeat rather than refer back. A name is spelled the same in every task.
End with a verification list that maps each requirement of the spec to the test or command that proves it.
Before you finish, check that every section of the spec maps to a task.
A product or design question a task depends on, open in the spec or found here: ask it with ask --type question --for product or --for design; never settle it by a guess.
A human approves this plan before any code is written. Do not change any code.
