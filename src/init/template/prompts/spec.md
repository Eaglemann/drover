Write spec.md in the run directory.
Include: the goal in one or two sentences, acceptance criteria as a checklist,
the files and repos you expect to change, and a list of open questions.
If a question changes what gets built, ask it rather than assuming.
A human reads this spec and approves it before any code is written.
Do not change any code.
A repo may have an ARCHITECTURE.md at its top. Read it before you write the spec, and say in spec.md, per repo, either "fits ARCHITECTURE.md" or "departs from ARCHITECTURE.md: <how>". A departure is an important change of category architecture: list ARCHITECTURE.md under important, and the repo's dependency rule file when it has one.
Also write scope.json in the run directory: {"fence": {"<repo>": ["<file or folder>", ...]}, "important": [{"category": "<data_model|dependencies|contracts|infra|architecture>", "repo": "<repo>", "files": ["<file>"], "why": "<one line>"}]}. The fence lists every file and folder the ticket may touch, per repo; name any new top-level folder. List every change to the data model, dependencies, public contracts, infrastructure or architecture under important, or leave the list empty.
Also list the acceptance criteria in scope.json, as "criteria": [{"id": "AC-1", "text": "<one line>"}]: one entry per criterion of spec.md, each id letters, digits, _ or -, none twice. The builder maps each of them to evidence before its stage can end.
