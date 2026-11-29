# The luumo flow in drover — design

Status: draft, awaiting approval.

## Intent

Run the luumo spec-driven process (discover, brainstorm, spec, plan, execute, review, test, pr; debug and fix) inside drover, so that
every step has a named owner and every question an agent raises says who should answer it: product, design or engineering.

Why: in the luumo skills today it is unclear which role runs which step, and people get questions outside their role. drover already
has the steps as stages and the questions as asks; it lacks a flow shaped like the luumo process and a "who answers" mark on an ask.

## Goals

1. `drover init --template luumo` writes a project whose flows follow the luumo steps.
2. An agent's question carries an audience (`product`, `design`, `engineering`), and so does a stage's gate or human task.
3. The inbox and the board show the audience, and the inbox can list one audience only, so the owner can pass those questions on.

## Non-goals

- More than one human user, logins, or sending an ask to another person. drover has one owner; the audience is a label.
- Loading skills or plugins in a drover agent. They stay off (the launch guard is unchanged).
- Running `luumo-discover` in drover. Discovery happens before the ticket; its brief is the ticket body (`ticket add --body-file`).
- Porting the stack rule references of `luumo-review` (47 KB). The review prompt reads the repo's own patterns file when it exists.
- Keeping the prompts in step with the skills repository by machine. Each prompt names the skills commit it was written from.

## Anti-goals

- A product question answered by a guess from the agent, or shown with no mark among the engineering asks.
- Any audience text typed into a pane or taken from an agent as free text: the value is one of three fixed words.

## Approaches

| | What | Verdict |
|---|---|---|
| A | A template with luumo flows; prompts written for drover from the skill text; an audience on asks | chosen: no change to how agents start; smallest engine change |
| B | A stage key `skill: <folder>` that snapshots a skill folder for the agent | rejected for now: an engine change, and the skills are written for chat, so each still needs a drover wrapper |
| C | Skills switched on for drover agents | rejected: removes a guard |

Cost of A: the prompts are a copy and can drift from the skills. Accepted; the source commit is named in each prompt.

## The flows

`luumo` (default):

| Stage | Owner | Luumo step | Output | Gate / audience |
|---|---|---|---|---|
| `intake` | planner | brainstorm | `intake.md`: the request in its own words, class (spike, bounded, architectural), answers to the brief's "Questions for engineering" | none; open product or design points are asked with `--for` |
| `spec` | planner | spec | `spec.md` in the luumo template's sections (Goal, Non-goals, Context, Decisions table, Questions for product / design) | `gate: human`, panel `comprehension`, `readiness`; engineering |
| `plan` | planner | plan | `plan.md`: ordered test-first tasks with file paths and the repo's own test commands | `gate: human`; engineering |
| `build` | minimalist | execute | the change, task by task, failing test first | `max_attempts: 3` |
| `review` | panel of four | review | findings | `on_reject: build` |
| `testing` | scribe | test | `testing.md`: automated coverage, numbered manual steps, edge cases, what stays unverified | none |
| `test` | human | test | pass or fail on the manual steps | `audience: product`; `on_reject: build` |
| `pr` | scribe | pr | `pr.md` with Why, What, Decisions, How tested | `gate: human`; engineering |
| `watch` | drover | | | `on_reject: build` |

`luumo-fix`: `debug` (planner, read-only: `rootcause.md` with the evidence), `build` (the failing test that reproduces it, then the
minimal change), `review`, `pr`, `watch`.

Differences from the skills, stated in the template's comments:
- drover commits once per stage, not once per plan task.
- The product sign-off of the spec is an ask `--for product` raised by `spec` when its "Questions for product / design" is not empty; the
  `spec` gate itself stays the engineering approval and the scope approval, as in every drover flow.
- "Ask the user" in a skill becomes `drover ask --type question --for <audience>`; "stop and wait" becomes the stage's gate.

Prompts live in `prompts/` of the template (`brainstorm.md`, `spec.md`, `plan.md`, `execute.md`, `review.md`, `testing.md`,
`manual-test.md`, `pr.md`, `debug.md`, `fix.md`), each well under the size of its skill, personas reused from the existing template.

## The audience

- Agent: `ask ... [--for product|design|engineering]`. Anything else: usage error. Absent: `engineering`.
- Config: stage key `audience:` with the same three values, valid on a stage with `gate: human` or `owner: human`; it marks that stage's
  gate or task ask. Absent: `engineering`.
- Every ask drover raises by itself (grants, budget, stopped stage, vault, pr failures) is `engineering`.
- Store: a column on the ask (schema 7). Socket answers that list asks carry it (PROTOCOL 16).
- `drover inbox`: a tag in front of the title for `product` and `design` (none for `engineering`, so today's output is unchanged for a
  project that never uses it). `drover inbox --for <audience>` lists that audience only, with the bodies, to paste to that person.
- Board: the same tag in the list and the detail view. `evidence.md`: the audience beside each ask that had one.
- The supervisor's proposals are unchanged.

## Left to the builder

- Whether the human `test` stage can show `testing.md` by itself or its instructions name the file's path.
- Where the template choice lives in `init` (a second folder beside `template/`), and how the two templates share the persona files.
- The exact tag text, within the board's 80 columns.

## Testing

Unit: flag and config validation, the stored value, inbox and board output with and without tags, the filter, a v6 store opened under
v7 with asks open. e2e with the fake agent: one ticket through `luumo` and one through `luumo-fix`, each with a product question
asked and answered. The template project loads and its prompts are found.
