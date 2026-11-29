<!-- from luumo-brainstorm, crt-agentic-tools 5c32520 -->
Read the ticket in ticket.md and find the code it touches. Read the repo instructions first: AGENTS.md, .github/copilot-instructions.md, then Makefile, package.json or pyproject.toml; and the recent git log of the area.
The ticket body may be a discovery brief (Problem, Decisions, Success metrics, Open questions, Questions for engineering): product's input. Do not ask what it answers.
Write intake.md in the run directory:
- You said: the request in its own words; the brief's Decisions and Success metrics, when there is one.
- I am assuming: what you take as given.
- Class: spike (a feasibility question), bounded (a change to a flow that exists here, a few files) or architectural (a new subsystem, or a change to an interface others depend on). When in doubt, the heavier one.
- Answers for the brief: each of its Questions for engineering with its answer from the code, or "still open".
- Questions for product / design: what the brief leaves open.
- What you looked at.
If the ticket touches more than one repo, also write repos.json in the run directory:
a JSON list of the repo names it touches, for example ["api", "web"].
A product or design point the brief leaves open is never guessed and never yours to decide: ask it, one per ask, with ask --type question --for product (or --for design), and go on with the work it does not block. Ask an engineering question only when the code cannot answer it.
Do not change any code.
