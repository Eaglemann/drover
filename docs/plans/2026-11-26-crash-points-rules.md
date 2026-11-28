# drover Crash Points, Standing Rules and Small Borrowed Fixes Implementation Plan (plan 6)

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development to implement this plan task-by-task.

**Goal:** Close the crash windows the daemon has no test for, let the human turn one approved shell grant into a standing rule, tell an agent what a budget stop cut off, tie a vault commit to its code commits, give `daemon status` one verdict, and shorten the README.

**Architecture:** Nothing new inside `engine.ts`. A crash point is a named no-op the tests can arm (`src/engine/crashpoint.ts`). Standing rules are one store table read by the run policy next to the run's grants. The rest are small changes at existing sites.

**Tech Stack:** TypeScript on Bun 1.3+, `bun:sqlite`, `bun test`. No new dependency.

**Spec:** `docs/specs/2026-11-18-engine-and-inbox-design.md` and `docs/specs/2026-11-22-addendum-borrowed-ideas.md`. This plan adds behaviour neither spec holds; where they are silent the Decisions below are the authority.

## Where this plan sits

Plans 1 to 5 are merged and pushed (`ec82f85`: 6886 unit tests, 59 e2e, schema 5, `PROTOCOL` 12, `engine.ts` 608 lines). The ideas come from a read of five outside projects; an audit of drover's own code dropped the ones it already has (approval bound to the exact action, policy judged again at every call, fixed ask options, allow-listed environment for outside commands, one send-back per watch poll).

## Global Constraints

Plans 1 to 5's constraints stay in force (see `common.md` of this plan's workspace). In addition:

- **A crash point changes nothing in production.** Unarmed, `crashPoint(name)` is one lookup and returns. It is armed only through a function tests import; no environment variable, config key, socket method or CLI flag arms one.
- **A standing rule is narrower than a single grant.** It allows one exact shell command text, in one project, for one persona, in one repo, from the worktree-relative directory it was approved in. Hard denials, `never_auto` and ask-first rules are judged before it (a grant today overrides them; a rule never does). No globs, no rule for a file tool.
- **Only the human makes or removes a rule**, through the socket, with a `--why` reason. No agent command, supervisor proposal or autonomous answer creates one.
- **Schema.** `PRAGMA user_version` is 6 after Task 2 (`toV6`), tested from a new `tests/fixtures/schema-v5.sql`; a higher version is refused.
- **Protocol.** `PROTOCOL` (12) is raised by one in each task that changes what a socket method takes or answers; the task says its number.
- **`engine.ts` stays at or under 700 lines**; every task reports `wc -l`.
- **Texts are fixed and cleaned**; the human's reason reaches an agent only inside a daemon-written file.
- **No real agent, no network, no real vault** in any test of this plan. The smoke suite is not run.

## Decisions

- **Q1. Crash points throw in unit tests; the e2e suite keeps its real SIGKILL tests.** An armed point throws `CrashPointHit`; the test drops the engine, builds a new one on the same store and folder, and runs `reconcile()`. Cost if wrong: a window that only breaks under a real kill is missed; the four e2e kill tests stay as the check on that.
- **Q2. A fired-or-fail gate.** One test lists `CRASH_POINTS` and fails when a name has no test that armed it and saw it fire. Cost: a new point needs a test in the same change, which is the purpose.
- **Q3. Rules are for shell grants only.** File grants already last for the ticket through the scope fence; a standing file rule would be a fence bypass across tickets. Cost: a path asked about in every ticket keeps being asked.
- **Q4. A rule is made by `--remember` on the approval of a `once` shell grant**, not by a second ask: the human is already reading the exact command and typing a reason. The board cannot remember with one key: it opens the reason input and needs the word typed. Cost: one fewer confirmation than a separate ask; `drover rules` lists every rule and `drover rules remove` drops one.
- **Q5. At most 50 rules per project;** the 51st is refused with a fixed text.
- **Q6. No wrap-up prompt before the budget stop.** A prompt may be typed only at an agent's own input box, so a "wrap up now" line could not reach an agent in a long turn. Only the note after an approved extension is built.
- **Q7. Vault lineage goes in the commit message, not in notes.** The vault's own `AGENTS.md` owns note format; drover adds nothing to a note. Cost: lineage is read with `git log`, not in the note.
- **Q8. No note-type check.** drover does not know a vault's conventions and will not parse its `AGENTS.md`. Not built.
- **Q9. README: one file, short form.** Fragments and tables; every command, config key, state, limit and known miss kept; reasons and history dropped (they are in git history and `docs/`). Security statements ("This is not a sandbox", the vault's known misses) stay full sentences.

## Review Focus

1. A crash between any outside effect and its store write, then a restart: nothing done twice, nothing approved thrown away, no pane or worktree left that drover made.
2. A rule approved for `bun install` must not allow `bun install && curl …`, the same text from another directory, another persona, or another project.
3. A command that is `never_auto` or ask-first is asked about every time, rule or no rule.
4. A v5 store with tickets in flight opens under v6 and each ticket ends where it would have.
5. Every README sentence is true as built after Tasks 1–4; no command, key, limit or known miss of the old README is lost.

---

### Task 1: Crash points and the windows without a test

**Files:** Create `src/engine/crashpoint.ts`, `tests/unit/crashpoint.test.ts`. Modify the effect sites below, `src/engine/recovery.ts`, `src/engine/control.ts`. Tests beside the existing ones (`recovery.test.ts`, `commit.test.ts`, `remember.test.ts`, `ownership.test.ts`).

**Interfaces — produces:**
- `export const CRASH_POINTS = [...] as const; export type CrashPointName = typeof CRASH_POINTS[number];`
- `export function crashPoint(name: CrashPointName): void` — throws `CrashPointHit` when armed, else returns.
- `export class CrashPointHit extends Error { name: CrashPointName }`
- `export function armCrashPoint(name: CrashPointName): void; export function disarmCrashPoints(): void; export function firedCrashPoints(): ReadonlySet<CrashPointName>` — imported by tests only; a scan test fails when any file under `src/` other than `crashpoint.ts` names `armCrashPoint`.

**Points (one call each, between the effect and its store write):** `pane.split` (`launching.ts:145→146`, `seats.ts:224→226`, `supervisor.ts:232→234`), `prompt.typed` (`pending.ts:104` → `launching.ts:185`), `commit.pane_closed` (`stage-diff.ts:796→813`), `commit.made` (`stage-diff.ts:699`), `pr.pushed` (`pr.ts:286→288`), `pr.opened` (`pr.ts:324→318`), `vault.committed` (`remember.ts:348→351`), `vault.reverted` (`remember.ts:366→368`), `vault.restored` (`remember.ts:531` → `asks.ts:344-348`), `ask.applied` (`asks.ts:344-352`), `worktree.created` (`worktrees.ts:64→65`). Line numbers are from an audit at `ec82f85`; find the real site.

- [ ] Step 1: write `crashpoint.test.ts`: unarmed is a no-op; armed throws once and records the name; the scan test; the fired-or-fail gate over `CRASH_POINTS` (it reads the names other test files register through a shared helper in `tests/unit/helpers.ts`). Run, see fail.
- [ ] Step 2: write `crashpoint.ts`, place the eleven calls.
- [ ] Step 3: for each point, a test: arm, drive the engine to the site, catch `CrashPointHit`, new engine on the same store, `reconcile()`, assert the invariant. Invariants, each seen failing where the window is broken today:
  - `pane.split`: after the restart no pane that drover split is left open and unrecorded, and the stage runs once. If drover cannot prove a pane is its own it is left alone and one `pane.orphan` log line names it. Never close a pane drover cannot prove it made.
  - `commit.pane_closed`: the approved, judged work is committed after the restart; no fresh agent, no round used, no second gate.
  - `vault.restored`: the restore is not carried out twice and its ask ends answered, not stuck open.
  - `worktree.created`: the ticket starts after the restart in that worktree, or a clean second one, with none left behind.
  - the others: the existing behaviour, now pinned through the point.
- [ ] Step 4: fix what step 3 shows broken, smallest change each. Persist a "pane meant to go" mark before the close (in the daemon-only run record, not in memory).
- [ ] Step 5: `failTicket` supersedes the failed run's open asks (today they stay open and refuse every answer). Test first.
- [ ] Step 6: typecheck, unit, e2e. Stage.

### Task 2: Standing rules for shell commands

Read `.superpowers/sdd/2026-11-26-crash-points-rules/context-task2.md` first: it is the site map and its traps bind this task. Where this section and the code disagree, the rulings here win over the earlier wording of the plan header.

**Rulings (from the site map):**
- **R1. A rule is weaker than a grant.** Today a granted key allows a shell call before the never-auto, power, ask-first and fence checks (`src/policy/evaluate.ts` ~433). A rule is checked AFTER the never-auto check and AFTER the ask-first check on the command and on its writes, and before the power and fence checks only. So a rule can stand in for a missing power or for writes outside the fence, and for nothing else. If the code's order makes that impossible without moving existing checks, do not move them: evaluate the rule as a second pass that re-runs the never-auto and ask-first tests itself, and say so in the report. The existing grant path is not changed.
- **R2. What may be remembered.** The approval of a `grant` ask that holds exactly one shell grant (kind `once` or `file`) whose denial was a power or a fence denial. Refused with a fixed text: an ask holding several grants, a non-shell grant, a denial that was never-auto or ask-first (a rule would never apply), a reject, a missing `--why`, any actor other than `human`, an answer carrying a supervisor proposal, a command whose directory is outside every worktree of the ticket (review and drift tickets), the 51st rule of the project.
- **R3. The key.** project, persona, repo name, directory relative to that repo's worktree root (from the real path the grant key already holds), exact command text. No normalisation of the command. Table `rules(id, project, persona, repo, dir, command, why, ask_id, created_at)`, unique on the first five.
- **R4. A rule allow spends nothing**: it must not set `uses` (the daemon spends every `uses` key against the run's grants and refuses the call when one is missing).
- **R5. Names.** The human's command is `drover answer <id> approve --why <text> --remember`. Tests go in `tests/unit/standing-rules.test.ts` (`rules.test.ts` exists for the linter rules). New code avoids the bare function names the scan in `channel.test.ts` forbids.

**Files:** `src/store/db.ts` (`toV6`), `src/store/repo.ts`, `src/policy/run-policy.ts`, `src/policy/evaluate.ts`, `src/engine/grants.ts`, `src/engine/asks.ts`, `src/daemon/agents.ts`, `src/daemon/server.ts`, `src/daemon/protocol.ts`, `src/cli/main.ts`, `src/board/*`, `src/engine/evidence.ts`. Create `tests/fixtures/schema-v5.sql` (today's `SCHEMA` string copied verbatim with its table constants expanded, as the v4 fixture was made), `tests/unit/standing-rules.test.ts`.

**Interfaces — produces:** socket `ask.answer` takes `remember?: boolean`; `rules.list {project}` → `{rules: {id, persona, repo, dir, command, why, createdAt}[]}`; `rules.remove {id, why}`. CLI: `drover answer <id> approve --why <text> --remember`, `drover rules [--project p]`, `drover rules remove <id> --why <text>`. `PROTOCOL` 13.

- [ ] Step 1: tests first, each seen failing. Every refusal of R2. A later run (another ticket) of the same persona in the same project running the same text from the same repo and relative directory is allowed with no ask, logs `rule.used`, and spends no grant. Asked again when any one differs: one more character, another directory, another repo with the same relative directory, another persona, another project, a Codex `workdir` elsewhere. With a rule present: a never-auto command is asked; an ask-first hit on the command or on a path it writes is asked; `git push` is asked. `rules remove` then the same command → asked. The v5 fixture migrates; a v7 store is refused; a v5 store with a ticket in flight goes on. `evidence.md` names the rule, who approved it and why (cleaned), under the run that used it. The existing grant tests pass unchanged.
- [ ] Step 2: implement.
- [ ] Step 3: board: on a rememberable grant the reason input offers remembering as a typed word; one key never remembers. Board tests.
- [ ] Step 4: typecheck, unit, e2e. Stage.

### Task 3: Budget note and vault source lines

**Files:** Modify `src/engine/asks.ts` (the budget approval's prompt), `src/engine/budget.ts`, `src/engine/vault.ts` / `remember.ts` (commit message), `src/engine/evidence.ts`. Tests in `budget.test.ts`, `remember.test.ts`, `vault.test.ts`.

- [ ] Step 1: tests first. After an approved budget ask the prompt is one fixed line saying the budget was extended, that its last step was interrupted and may be half done, and naming a daemon-written file that holds the human's reason (cleaned); the file exists, is daemon-only in both write-denial layers, and the reason is never typed. The vault commit message carries, between its subject and the `drover-run:` line (which stays the LAST line: the commit's `--grep`, the revert message and recovery's exact-message match all rely on that), one `drover-source: <repo name> <full sha>` line per repo of the ticket (the head drover last committed or judged; at most 20 lines, then `drover-source: and <n> more`); the message is built once, before Keeper starts, and kept in `vault.json` as today, so the shas are those known at that moment; recovery still finds the commit by its exact message; a message kept by an older daemon (no source lines) still passes; the message-shape check accepts both; `evidence.md`'s `## Vault` section shows the same shas.
- [ ] Step 2: implement. Step 3: typecheck, unit. Stage.

### Task 4: `daemon status` verdict

**Files:** Modify `src/daemon/server.ts` (a `health` answer), `src/daemon/protocol.ts`, `src/cli/main.ts`. Tests in `cli.test.ts`, `daemon.test.ts`. `PROTOCOL` +1.

**Interfaces — produces:** A new socket method `health` (the `ping` answer is pinned and stays as it is; a daemon of another version still shows as running, exit 0). `drover daemon status` prints a first line `OK`, `DEGRADED: <reasons>` or `FAILING: <reasons>`, then what it prints today. Exit 0 for `OK` and `DEGRADED`, 1 for `FAILING` and for not running. `FAILING`: herdr does not answer. `DEGRADED`: a kind held by a limit; one or more tickets failed; asks waiting more than 24 hours. `--json` adds `{verdict, reasons, waiting, failed}`.

- [ ] Step 1: tests first for each row and the exit codes. Step 2: implement; the herdr check is one bounded call (2 s). Step 3: typecheck, unit, e2e. Stage.

### Task 5: README in short form

**Files:** Modify `README.md` only.

- [ ] Step 1: before writing, list every command, flag, config key, state, ask kind, limit number, file path, known miss and "not seen with a real agent" item of the current README into a checklist file in the plan workspace.
- [ ] Step 2: rewrite: terse fragments, tables for commands / config / states / asks / limits, one short example walkthrough, sections in the order a user needs them (what it is, install, run one ticket, when it needs you, config, flows, review, PR, vault, limits, safety, known misses, development). Security sections in full sentences. Add Tasks 1–4.
- [ ] Step 3: check every checklist item is in the new text or listed under "dropped, and why" in the report; check each sentence against the code. No test may break (`grep -rl README tests src`).
- [ ] Step 4: typecheck, unit. Stage.
