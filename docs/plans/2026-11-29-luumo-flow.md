# The luumo flow Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development to implement this plan task-by-task.

**Goal:** `drover init --template luumo` writes a project whose flows follow the luumo steps, and every ask carries an audience (`product`, `design`, `engineering`) shown in the inbox, the board and `evidence.md`.

**Architecture:** One new column on `asks` (schema 7) set at the single creation point; an agent flag `ask --for` and a stage key `audience` feed it. Display is a tag inside existing lines. The template is a sibling folder that reuses the default template's personas.

**Tech Stack:** TypeScript on Bun, `bun:sqlite`, the existing unit and e2e suites.

**Spec:** `docs/specs/2026-11-29-luumo-flow-design.md`. Site map with `path:line` facts: `.superpowers/sdd/2026-11-29-luumo-flow/site-map.md` (read the sections your task names).

## Global Constraints

- The audience is one of exactly `product`, `design`, `engineering`. Absent anywhere: `engineering`. It is never free text, never typed into a pane.
- A project that never uses an audience sees byte-for-byte the output of today (inbox lines, board lines, `evidence.md`, prompts apart from the one usage line).
- `SCHEMA_VERSION` 6 → 7, `PROTOCOL` 15 → 16, each with its pins and its history comment. A v6 store with tickets in flight opens under v7.
- Skills, plugins and slash commands stay off for agents; `src/agents/launch.ts` is not touched.
- `src/engine/engine.ts` stays at or under 700 lines (610 now); report `wc -l`.
- The default template (`src/init/template/`) and every test that pins it stay unchanged.
- Working rules: `.superpowers/sdd/2026-11-29-luumo-flow/common.md`.

## Rulings (from the site map's conflicts)

- R1. `evidence.md` gets a `## Questions` section, written only when the ticket has an answered `question` or `choice` ask whose audience is `product` or `design`: `#<id> <audience> "<title>": answered by the human at <iso>` and, below, `answer: <text>` cleaned exactly as a `reason:` line is. In `## Approvals`, a line of a non-engineering ask carries the audience word after the kind. Engineering lines are unchanged.
- R2. `testing.md` stays in its run directory. The `testing` prompt ends with `done --artifact testing.md`; the human `test` instructions name the file in words, as `manual-test.md` does for `spec.md`.
- R3. An agent's `approve` ask that becomes a `grant` is `engineering`; its `--for` is dropped.
- R4. Only kinds `agent` (from `--for`), `gate` and `human_stage` (from the stage's `audience`) can be non-engineering. Every other kind is `engineering`.
- R5. The luumo template adds one persona, `tester` (`agent: claude`, `can: [read_code, run_tests, comment]`), owner of `testing` and `debug`, so neither raises a grant ask to run tests.
- R6. Nine stages stay. At 80 columns the board's cells are 8 wide and long keys are cut; the README says so. The board is not changed.
- R7. `drover inbox --for <audience>` filters in the CLI; the socket method takes no new parameter.

## Review Focus

1. A v6 store with open asks opened under v7: every old ask reads `engineering`; nothing else changes.
2. `ask --for sales`, `audience: sales`, `audience` on a stage with neither `gate: human` nor `owner: human`, `audience` on `watch`/`remember`: each refused with a text that names the three values.
3. A ticket started before the upgrade (snapshot without `audience`) reaching a gate: `engineering`, no crash.
4. A tag must not break the board's fixed line offsets (`proposalOnScreen`, `commandOnScreen`) or `proposalFits`: the tag lives inside the existing line.
5. A title that itself begins with `[product]` on an engineering ask: shown as written, cannot be mistaken in `--for product` output (the filter reads the field, never the text).

---

### Task 1: The audience on an ask

**Files:** `src/types.ts`, `src/store/db.ts`, `src/store/repo.ts`, `src/engine/asks.ts`, `src/config/project.ts`, `src/cli/main.ts` (`ask` command), `src/daemon/agents.ts`, `src/daemon/protocol.ts`, `src/agents/fake.ts`, `src/engine/prompt.ts` (the usage line); tests beside each; new fixture `tests/fixtures/schema-v6.sql`. Site map sections 2, 3, 4, 10.

**Interfaces — produces:**
- `export type Audience = 'product' | 'design' | 'engineering'` and `export const AUDIENCES: readonly Audience[]` in `src/types.ts`; `Ask.audience: Audience`; `Stage.audience?: Audience`.
- Column `audience TEXT NOT NULL DEFAULT 'engineering'` on `asks`; `toV7` adds exactly that column.
- `repo.insertAsk` and `asks.insertAsk` take an optional `audience` (absent: `engineering`), so no existing caller changes.
- `raise(core, ref, a: { type; title; body?; options?; audience? })`.
- Agent CLI: `ask ... [--for product|design|engineering]`; other value: usage error `--for must be product, design or engineering`. Channel param `audience`, checked with `oneOf`.
- Config: stage key `audience`; refused unless the stage has `gate: human` or `owner: human` (`audience needs gate: human or a human owner`), and for a value outside the three (`audience must be product, design or engineering`).
- Fake step `{ ask: { type, title, options?, audience? } }`.

- [ ] Tests first, each seen failing: migration (a v6 store built from the new fixture, with a ticket in flight and an open ask, opens under v7 and its ask reads `engineering`; fresh and migrated `PRAGMA table_info(asks)` equal); the schema and protocol pins moved (list in site map 3 and 4, including the two strip-to-old-schema tests); `repo.insertAsk` default and explicit value; `raise` with each audience; R3 (approve with denied requests waiting, `--for product` → kind `grant`, `engineering`); gate ask and human-stage ask take the stage's audience, also after a restart through `recovery.ts`; a snapshot without the key → `engineering`; config refusals of Review Focus 2; CLI `--for` valid, invalid, absent; channel handler rejects a bad `audience` with `bad_params`; fake forwards the field.
- [ ] Implement. The prompt's usage line (`src/engine/prompt.ts:34`) gains ` [--for product|design|engineering]`; update its pins. The other three ask lines the site map lists stay as they are.
- [ ] `bun run typecheck`, `bun test`. Stage by explicit path. Report.

### Task 2: Showing it

**Files:** `src/cli/format.ts`, `src/cli/main.ts` (`inbox`), `src/board/keys.ts`, `src/board/render.ts`, `src/engine/evidence.ts`, `README.md`; tests beside each. Site map sections 5, 6, 7.

**Interfaces — consumes:** `Ask.audience`, `AUDIENCES`. **Produces:** `audienceTag(a: Audience): string` in `src/cli/format.ts` (`''` for `engineering`, `'[product] '`, `'[design] '`), used by the inbox line, `askLine`, and the board (the board keeps its own copy only if it cannot import from `cli/`; then one shared place both import).

- [ ] Tests first, seen failing: `inboxLine` and `askLine` with each audience (engineering byte-identical to today's pins); `drover inbox --for product` prints only product asks, each line followed by its body lines (reuse `bodyLines`, exported), no failed-ticket lines; `--for engineering` likewise; a bad value: usage error naming the three; `--json --for` filters `asks`; Review Focus 5. Board: list row `^ SHOP-131 question [product] <title>` and the detail's first line carry the tag, at every width the existing every-width test covers; `proposalFits`, `proposalOnScreen`, `commandOnScreen` still right with a tag (drive one through `runBoard`). Evidence: R1 with one product question, one design choice, one engineering question (absent), a product gate approval and a product human-stage pass; a ticket with none has no `## Questions` heading and an unchanged file.
- [ ] Implement.
- [ ] README: `ask` usage row, `inbox` row, the stage-key table (`audience`), one short paragraph under "When it needs you" (what the tag means, that it is a label: nothing is sent to anyone, how to list one audience), `evidence.md` wording, schema 7 in the daemon paragraph. Security sentences stay full sentences.
- [ ] `bun run typecheck`, `bun test`. Stage. Report.

### Task 3: The luumo template

**Files:** `src/init/init.ts`, `src/cli/main.ts` (`init`), new folder `src/init/template-luumo/` (`drover.yaml`, `personas/tester.md`, `prompts/{brainstorm,spec,spec-review,plan,execute,review,testing,manual-test,pr,debug,fix,review-brief,remember}.md`), `tests/unit/init.test.ts` (new tests only), one e2e test in `tests/e2e/dry-run.test.ts`, `README.md`. Site map sections 1, 8, 9, 10, 11. Skill text to write the prompts from: `.superpowers/sdd/2026-11-29-luumo-flow/luumo-skills/` (commit `5c32520` of crt-agentic-tools).

**Interfaces — produces:** `initProject(dirArg: string, template: 'default' | 'luumo' = 'default')`; `drover init [dir] [--template luumo]`; other value: usage error `--template must be luumo`. The luumo file list is pairs of source and destination: the eleven default personas come from `src/init/template/personas/`; `tester.md` and everything else from `template-luumo/`.

**The flows** (exactly; `default_flow: luumo`):

| Flow | Stages |
|---|---|
| `luumo` | `intake` planner `prompts/brainstorm.md` · `spec` planner `prompts/spec.md`, `gate: human`, `panel: [comprehension, readiness]`, `panel_prompt: prompts/spec-review.md` · `plan` planner `prompts/plan.md`, `gate: human` · `build` minimalist `prompts/execute.md`, `max_attempts: 3` · `review` owners `[security, skeptic, standards, coverage]` `prompts/review.md`, `on_reject: build` · `testing` tester `prompts/testing.md` · `test` human `instructions: prompts/manual-test.md`, `audience: product`, `on_reject: build` · `pr` scribe `prompts/pr.md`, `gate: human` · `watch`, `on_reject: build` |
| `luumo-fix` | `debug` tester `prompts/debug.md` · `build` minimalist `prompts/fix.md`, `max_attempts: 3` · `review` (same panel), `on_reject: build` · `pr` scribe, `gate: human` · `watch`, `on_reject: build` |

`supervisor: dispatcher`, the `review:` block and the commented `vault` / `remember` lines as in the default template.

**The prompts** (each under 2 KB, plain imperative text in the style of the default template's prompts, first line a comment naming the skill and commit it was written from; they must keep what drover's code needs: `spec` writes `scope.json` and `spec.md` exactly as the default `spec.md` prompt says, `pr` writes `pr.md` and keeps the default prompt's `scope.json` line):
- `brainstorm.md` → `intake.md`: the request in its own words; the ticket body is the discovery brief when it has one; answer its "Questions for engineering"; class spike / bounded / architectural; a product or design point the brief leaves open is asked with `ask --type question --for product|design`, never guessed; no code changed.
- `spec.md` → `spec.md` with the sections Goal, Non-goals, Context, Decisions (table: decision, alternatives rejected, why), Requirements, Testing, Open questions with "Questions for product / design"; when that list is not empty, one `ask --type approve --for product` titled `spec: product sign-off` whose body is the Goal, the Non-goals and the list, before `done`.
- `plan.md` → `plan.md`: ordered tasks, each with the spec section it satisfies, files, the test to write first, the exact command, expected failure then pass; no placeholders; a verification list mapping each requirement to a test.
- `execute.md`: follow `plan.md` task by task, failing test first, minimal change; drover commits the stage once (say so); tick the plan's boxes in a copy `plan-progress.md` in the run directory.
- `review.md`: the default review prompt plus: read `spec.md` and `plan.md`; read the repo's `.github/instructions/luumo-review-patterns.instructions.md` when it exists and apply it.
- `testing.md` → `testing.md`: each changed behaviour with the automated test that asserts it or `none`; the commands run and their result; numbered manual steps (setup, action, expected result); edge cases; what stays unverified; an expected result nobody settled is asked `--for product`; end with `done --artifact testing.md`.
- `manual-test.md` (human): run the numbered manual steps in `testing.md`, in the ticket folder's `testing` run directory (`drover ticket show <key>` names the folder); pass only if every expected result is met; on fail say which step.
- `pr.md`: the default `pr.md` prompt plus the body sections Why (the spec's Goal), What (the plan's tasks), Decisions (the spec's table), How tested (from `testing.md`).
- `debug.md` → `rootcause.md`: reproduce, the evidence, the root cause with `file:line`, what was ruled out; no code changed.
- `fix.md`: read `rootcause.md`; the failing test that reproduces it first, then the minimal change; if the change outgrows a fix, `ask --type question` saying a spec is needed.

- [ ] Tests first, seen failing: `init --template luumo` writes exactly the luumo list and nothing of the default prompts; a second run refuses; `--template nope` usage error; the written project loads with one repo (flow names, stage ids, `test` audience `product`, `tester` powers); a dry run on the mock herdr (pattern `init.test.ts:264-312`) takes one ticket through `luumo` with a product question asked in `intake` and the product sign-off in `spec`, pinning the asks and their audiences, and one through `luumo-fix`; every prompt file named in `drover.yaml` exists and is under 2048 bytes; `spec.md` and `pr.md` prompts hold the lines the code depends on (same pins as the default template's). e2e: one ticket through `luumo` with the fake agent, a product question answered.
- [ ] Implement. The comment block at the top of the luumo `drover.yaml` says in five lines what differs from the luumo skills (design doc, "Differences from the skills").
- [ ] README: `init` row, a short section "The luumo template" (the two flows in one table, who answers what, the brief as ticket body, R2 and R6 as stated limits, that the prompts are a copy written from the skills at the named commit).
- [ ] `bun run typecheck`, `bun test`, `caffeinate -i bun run test:e2e`. Stage. Report.
