# drover: addendum on six borrowed ideas

Amended 2026-11-22 after the plan's second pre-flight scan (D2, D4, D12, D16).
Section 9 (two ideas borrowed from EGM, for plan 5) added 2026-11-23.

Date: 2026-11-22. Amends `2026-11-18-engine-and-inbox-design.md` ("the spec"; "spec 10" is its
section 10) and `../plans/2026-11-22-review-and-loops.md` ("plan 4"; "Task 7" is its task 7).
Sources: `.superpowers/swarm-forge-review.md`, `.superpowers/hark-orca-review.md`.

The product owner decided that the six items are added, where (items 1 to 5 in plan 4, item 6 in
plan 5), and the behaviour in each item's first paragraph. Lines marked **(call)** were decided by
the author of this addendum and are open to correction.

## 1. Intent and why

Small tickets should not pay for the full flow (item 1). Review should bounce less, and a rejected
round should leave a record (items 2, 3). The money rule (spec 4) has a hole: a closed subscription
window burns rounds, and a lost pane throws away a paid-for context (items 4, 5). Someone outside
the run should be able to read what was checked and who approved it (item 6).

Every rule of the spec and of plan 4's Global Constraints holds unchanged: deny by default; only
trusted, fixed text is typed into a pane; daemon-only files stay out of every sandbox write list;
agent-written files are data (`lstat`, regular file, real path inside its directory, size cap);
agents never commit or push; the never-auto list cannot be shortened; state changes go through
`transitions.ts`; `src/engine/engine.ts` stays under 700 lines, so each item lives in a new file
with one call from the engine. Nothing here is copied from the other tools' code. Not taken:
permission bypass, agent-made commits, `git reset --hard` on reject, polling a provider's usage
endpoint with the user's login, an agent choosing its own route.

**Fit with plan 4. (call)** Plan 4 looks unbuilt (no `src/pr`, no `src/engine/seats.ts`). Schema
parts go into Task 1 (the store stays at `user_version` 4); each item is a task of its own, A1 to
A5, after Task 12 and before Task 13, whose e2e gains one case per item. Seats, `PrDriver` and the
synthesised `loop` and `review` tickets keep their design.

## 2. Named flows (plan 4)

**Behaviour.** `drover.yaml` may hold several flows; each ticket runs one.

```yaml
flows:                 # instead of top-level `stages`
  feature: [ ...stages as in spec 8... ]
  bug:     [ {id: build, ...}, {id: review, ...}, {id: pr, ...}, {id: watch, ...} ]
default_flow: feature  # required when `flows` has more than one entry
```

- `drover ticket add <key> --flow <name>`; `drover ticket start <key> --flow <name>` may change it
  while the ticket is `new`. No `--flow`: `default_flow`. After start the flow is fixed.
- A config with top-level `stages` and no `flows` is one flow named `default` and loads as today.
  Both keys set: refused (`stages and flows are both set`). **(call)**
- `ProjectConfig` gains `flows: Record<string, Stage[]>` and `defaultFlow`. The ticket's snapshot
  keeps only the chosen flow as `config.stages`, so the engine reads one flow as it does now.
  `tickets.flow` records the name. **(call)**
- Every rule of spec 8 and Task 1 is checked per flow: `on_reject` names a stage of the same flow;
  the ids `spec`, `pr` and `watch` keep their meaning in every flow; `watch` needs a `pr` before it.
- `drover loop` and `drover review` stay synthesised configs (Tasks 10, 11) and the top-level
  `review:` block stays; they are not rebuilt on `flows`. **(call)**
- Board: columns are the default flow's; a ticket of another flow is shown in a row per flow with
  its own stage name, as the review row is. **(call)**

**Enforced by the daemon.** Only the human chooses a flow (CLI and board, over the socket). The
agent channel has no method for it; ticket text, intake results and the supervisor cannot pick or
change one (spec 12, untrusted text). Intake suggesting a flow is not built. **(call)**

**Safety.** A flow without `spec` declares nothing: the fence is the repos and every ask-first edit
asks (spec 8). A flow without `pr` never pushes. A short flow shortens ceremony, never a limit.

**Failure.** Unknown flow name: usage error listing the names. A flow removed from the project
after `ticket add`: `ticket start` refuses and names the flows that exist.
**Touches.** Task 1 (`src/config/project.ts`, `src/types.ts`, `tickets.flow`), `Engine.startTicket`
(snapshot), Task 12 (board, `src/cli/main.ts`, template with `feature` and `bug`, README).
**Left to the builder:** the exact board layout; whether the template ships a third flow.

## 3. Self-audit before `done` (plan 4)

**Behaviour.** Stage key `self_audit: true | false`. Default `true` when the stage's `owner` is a
persona holding `edit_code`, else `false`. Refused on `owners`, `human` and script-only stages.

- The agent runs `drover done --status pass`. The daemon snapshots each worktree's tree (the form
  `trees` in `src/engine/stage-diff.ts` gives) and the hash of the trace file, keeps them on the
  run, and refuses with code `audit_required` and a fixed checklist: re-read `ticket.md` and the
  approved spec; map every acceptance criterion to evidence in `trace.json`; look at boundaries and
  failure paths; fix what is missing; run `drover done` again. The text is a constant; it quotes
  nothing from the ticket or the agent.
- A later `done --status pass` is accepted only when the trees are exactly as at the last refused
  one, and the trace is valid. The comparison is on the trees alone (the trace's hash is kept on
  the run but not compared); the trace is checked when the trees match, so an agent that writes
  it after the first refusal is refused once, not twice. A tree changed: it is a first `done`
  again. So one rule covers every round: after a failed `check` the tree changes and the audit
  repeats. **(call)**
- `--status reject` is never audited. Refusals are not rounds; the stage timeout and the token
  budget bound them (no extra counter). **(call)**
- **Trace file.** `trace.json` in the stage-run directory, JSON like findings and verdicts
  **(call)**: `{ "criteria": [ { "id": "AC-1", "evidence": [ { "kind": "file" | "test" | "output",
  "repo": "api", "path": "src/cart.ts", "line": 12, "note": "..." } ] } ] }`. `output` cites a
  file the agent saved in its run directory.
- **Criteria ids. (call)** The `spec` stage's result gains `criteria: [{ id, text }]`, shown at the
  spec gate and kept with the scope. With an approved list, the trace must hold each id exactly
  once with at least one evidence entry. Without one (a flow with no `spec`, a one-off loop) the
  trace needs at least one criterion, written by the agent from `ticket.md` or the goal.

**Daemon checks, agent does the rest.** The daemon checks shape (at most 256 KiB, 200 criteria, 20
evidence entries each, notes of 1 to 500 characters), that every cited path is a regular file by
real path inside a worktree of the ticket or the run directory, and that `line` exists. It does not
judge whether the evidence proves anything. A bad trace refuses `done` with `bad_trace` and a fixed
text. The proof level (spec 13) is unchanged by an audit: it is the same agent grading itself. The
daemon keeps a checked copy (`keepFile`) in a place no agent can write, and Task 7 names that
path to the Coverage reviewer, as data.

**Failure.** Daemon restarted between the two calls: the kept snapshot is on the run, so the second
call still compares. Snapshot fails: `done` refused with the diff check's error, nothing kept.
**Touches.** Task 1 (`self_audit` in `STAGE_KEYS`, run columns), new `src/engine/audit.ts` with one
call in `Engine.agentDone` beside `holdPr` (Task 4), `src/agents/fake.ts` (the fake agent answers
`audit_required`; no test-only switch: fixtures not about audits set `self_audit: false`), default
prompts, Task 7, Task 12 (README). **Left to the builder:** checklist wording.

## 4. Kept rejected rounds and anchored reject notes (plan 4)

**Behaviour.**

- **Kept.** Each round that did not hold is kept per repo as `refs/drover/<key>/<NN-stage>/<round>`
  in the project repo: a failed `check` or refused commit (`failedRound`, `src/engine/rounds.ts`),
  a judge's "not met" (Task 8), a panel reject (Task 7), a human reject at a gate. The ref names
  the stage's own commit when the daemon had made one, else a commit the daemon makes from the
  judged tree with `git commit-tree` (parent: the branch head), on no branch. **(call)** on the name.
- **Never seen pushed.** `PrDriver.push` sends exactly `refs/heads/<b>` (Task 3), and plain
  `git push` and `--all` do not send `refs/drover/*`; `git push --mirror` by the human would, and
  the README says so. Pruned (`update-ref -d`) when the ticket becomes `done`, `cancelled` or
  `failed`, with Task 5's worktree removal. drover never runs `gc`, `reset` or `checkout` for this.
- **Diff.** Human: `drover ticket diff <key> [--stage <id>] [--rounds a..b]`, default the last two
  kept rounds. **(call)** Agent: before a new round's prompt the daemon writes the diff from the
  previous kept round to the judged tree as a file in the ticket folder (per repo, cut at 256 KiB
  with a line saying so); the prompt names its path beside the failure note. Agents get the file,
  not the ref name. **(call)**
- **No progress.** Added to spec 10's rule: two consecutive kept rounds of the same stage with the
  same tree in every repo stop the stage (`stopStage`, cause `no progress`), whatever the output.
  It also holds across runs: a build sent back by review whose next judged tree equals the last
  rejected one stops before the panel runs again. Both rules apply only to a run whose persona
  holds `edit_code`: a stage that cannot change a tree (a `spec` or `pr` stage, a judged stage
  whose work is in its run directory) has the same tree by construction, and is judged by the
  output rule alone.
- **Human reject notes.** `drover answer <ask-id> reject --notes-file <f>`. Lines of
  `<repo>:<path>:<line> <text>` are anchored; other lines are general notes. **(call)** The daemon
  cleans the text (`plain`), writes `reject.human.json` in the `Finding` shape (severity
  `blocking`) into the ticket folder, and names that one path in the next prompt. Nothing of it is
  typed. A note whose file or line does not exist is kept as a general note and counted, not
  dropped: the human is trusted, the anchor is a convenience. **(call)** The next gate's ask lists
  which anchored notes' files the new diff touched.

**Enforced by the daemon.** Refs are written by the daemon only, with the stripped environment and
no hooks (`commit-tree` runs none). An agent must not be able to write them: the repository's git
directory is outside every sandbox write list, and the policy must deny `git update-ref` (V12).
Diff files are agent-authored content: data, handed by path.

**Failure.** Keeping a round fails (git error, disk): logged `round.keep.fail`, the round goes on,
and the tree rule falls back to the output rule for that round. Keeping is a record, never a gate.
Pruning fails: logged, retried at the next daemon start. A dry run keeps and prunes too.
**Touches.** Task 1 (`lastTrees` on runs), `src/engine/git.ts` (`GitDriver`: keep a ref, drop a
ticket's refs, diff two trees), `src/engine/rounds.ts`, Tasks 5, 7, 8, 10, `src/engine/asks.ts`
(reject with a notes file), Task 12 (CLI, board key, README). **Left to the builder:** how the
board collects notes (an editor on a temp file is enough); reading the export of `herdr-reviewr`
or `herdr-annotate` if one exists.

## 5. Plan-limit awareness (plan 4)

**Config.** `limits.billing: {claude: subscription, codex: api}`, per agent kind, because the
login is per kind (one drover home each, `agentHomes`). Default `subscription` for both, the
stricter behaviour. **(call)** `limits.warn_at: 80` (percent, 1 to 99). `limits.limit_probe_min:
30`. **(call)** `tokens_per_ticket` keeps applying to every kind; for `api` kinds it is the only
money control.

**Behaviour.**

- **Its own stop cause.** A run, seat or supervisor turn whose agent stopped on a rate limit or
  usage limit is *limited*: timers dropped, round not advanced, `countStop` not called, a seat's
  one retry not used. The ticket goes to a new state `limited` **(call)** (no slot, own board
  mark; may be paused, cancelled or taken over). The pane stays open and visible.
- **Wait and tell.** No ask per ticket: the inbox must not fill (spec 4). **(call)** The board
  header and `drover daemon status` show `claude limit, resets 14:10` (or `reset unknown`); one
  Telegram ping per hold when pings are on; one decision-log line per limited run. `drover limits`
  lists holds; `drover limits clear <kind>` tries now. **(call)**
- **At the reset.** The daemon sends one fixed, trusted line to the same pane when it is at its
  input box (`notReady`); a pane that is gone or not ready is resumed (section 6), else replaced
  by a fresh agent. Reset unknown: one limited run of that kind is tried every `limit_probe_min`
  minutes as a probe; the rest wait for it.
- **Subscription kinds.** While a hold is in effect the scheduler starts no agent of that kind
  (stage runs, seats, supervisor turns) in any project that bills it as `subscription`; their
  tickets queue with the reason shown. Other kinds go on.
- **API kinds.** The limited run waits 5, then 15, then 60 minutes; no hold on the kind. **(call)**
- **Near the limit.** Only where a reliable local figure exists (below): at `warn_at` the header
  shows `codex 5h 83% resets 14:10` and one ping is sent per window. Warn only; starts are not
  held before the limit is hit. **(call)**
- **Bounded.** A run limited three times without a completed round in between, or a hold older
  than 5 hours with no reset time, raises one `choice` ask of kind `limit` on the affected ticket
  (`keep waiting`, `cancel`). **(call)** The supervisor does not propose on it and autonomous mode
  does not answer it.

**Detection, in order of trust.** No signal is ever read as an instruction, typed anywhere, or
shown uncleaned.

1. The agent's own session record, read by `UsageReader` (`src/agents/usage.ts`) with its existing
   care: a limit or rate-limit error record, and any window figures (used share, reset time).
2. The agent process ended (exit status or the pane back at a shell): a hint that selects which
   runs to look at, never proof.
3. The pane's text matched against a fixed list of known banner phrases per kind and version
   (`LIMIT_BANNERS`), as a match only. A reset time read from a screen alone is taken only by a
   strict pattern and only when it lies within the next 5 hours; later, or unparseable: `unknown`
   (the probe and the 5-hour ask apply). A reset time from the session record (1) is used up to
   8 days.

A banner alone is enough to park a run **(call)**: an agent that fakes one gains waiting, no round,
power or grant, and the bounds above end it. Its reset time counts only within 5 hours, so a line
an agent printed cannot hold a kind for days. Never built: polling the provider's usage endpoint,
reading `auth.json` or any credential to learn the plan.
**Touches.** Task 1 (ticket state `limited` in `transitions.ts`, a holds table, config keys),
`src/agents/usage.ts` (`Usage` gains limit and window fields), `src/engine/budget.ts`
(`budgetReader` reports them), `src/engine/schedule.ts` (the hold), `src/engine/loop.ts` and
`rounds.ts` (look before a quiet stop or a timeout is counted), Tasks 6 and 9 (seats), Tasks 8 and
10 (rounds), `src/agents/fake.ts` (a scripted `limit` step), Task 12 (header, `drover limits`,
README). **Left to the builder:** the phrase list, and fixtures cut from real records.

## 6. Session resume (plan 4)

**Config.** Top-level `resume: true` (default). `false`: every interruption gets a fresh agent, as
today. **(call)**

**Behaviour.** Where spec 14 says "agent gone mid-stage: mark the attempt interrupted and start a
new one", and in section 5 when a limited pane is gone, the new attempt resumes the same session
(`claude --resume <id>`, `codex resume <id>`) when all of these hold:

- the session id was recorded for that run by a judged hook call (`session_id` beside
  `transcript_path`, `src/daemon/agents.ts`) and is stored on the run;
- its record is a regular file under drover's own home for that kind, by real path;
- the id is a UUID by pattern, passed as one `argv` entry.

The launch is `prepareLaunch`'s own output (same sandbox mode, hook settings, `CLAUDE_CONFIG_DIR`
or `CODEX_HOME`, additional directories, model and effort) plus the resume argument; nothing is
taken from the session about permissions. When the agent is ready the daemon types one fixed line
(interrupted; continue the stage; end with `drover done`). The self-audit state and the kept rounds
carry over.

- **Counting. (call)** An interruption counts against `max_attempts` exactly as today, resumed or
  not. Only limit stops are free.
- **Fallback.** One try. Not ready within the launch wait, the CLI refuses the id, or the first
  hook call names a path under drover's home that is not the session's own regular record: the
  pane is closed and a fresh agent starts as today, logged `resume.fallback` with the reason. A
  record outside drover's home is not a fallback: it fails the run, as for any agent (an agent
  outside drover's home is not under drover's settings, and a fresh one would not be either). A
  changed session id on resume is accepted when its record is under the home, and stored.
- **Not for parking. (call)** "Agents stay in visible panes" (spec 5) holds: a waiting agent's
  pane stays open, and drover never closes a pane in order to resume it later. Resume is for
  interruptions only. The owner can change this; it would need its own rule for what is visible.
- **Seats and supervisor turns are not resumed. (call)** They are short and read-only; plan 4's
  one retry and a superseded turn stay as designed.

**Touches.** Task 1 (`session` on runs), `src/agents/launch.ts` (`prepareLaunch` takes a session
id), `src/engine/launching.ts`, `src/engine/recovery.ts` (`interrupt`), `src/engine/budget.ts`
(a resumed record must not be under-counted; over-counting is the safe error), README ("A closed
pane"). **Left to the builder:** the fixed line's wording.

## 7. Audit evidence (plan 5, described only)

- **Evidence file.** `evidence.md` in the ticket folder, written by the daemon from the store, by
  no agent; rewritten at each gate and at the ticket's end; `drover ticket show <key> --evidence`.
  Per stage run: what was checked (`check` commands with exit codes, judge verdicts, panel
  findings and what became of each, trace summary), by which stage and persona, proof level
  (spec 13), every ask-first change and fence widening, tokens. Per approval: who, when, the judged
  trees approved, and the reason.
- **Reason on approval.** `drover answer <id> approve --why "..."`, one cleaned line stored on the
  ask. Required for approve asks of kinds `grant`, `diff` and `budget`; optional at gates.
  **(call)** Plan 5's decision records quote it.
- **Where it lives.** The ticket folder, and the vault through Keeper as a source for its notes,
  under the "Never" list of spec 10. Never posted: `PrDriver` has no method that could, the `pr`
  prompt does not name the file, and the PR gate shows the PR text whole.

## 8. To verify with a real agent

Checked against Claude Code 2.1.295+ and Codex CLI 0.145.0+ before the code that depends on each;
an item that does not hold is reported, not worked around. Limits cannot be provoked in a test:
fixtures are cut from real records the owner supplies, with tokens and text removed.

| # | Unknown | If it does not hold |
|---|---|---|
| V1 | What each CLI writes to its session record when a usage or rate limit stops it, and whether a reset time is in it | banner match only; reset `unknown` |
| V2 | Codex's rollout `token_count` records carry window figures (used share, window length, reset) | no near-limit warning for Codex |
| V3 | Claude Code gives window figures locally without a network call by drover (status line input or session record), usable from drover's home | no near-limit warning for Claude Code |
| V4 | Banner wording for both kinds at the version floors; whether the CLI exits or stays at its box | adjust `LIMIT_BANNERS`; exit is a hint only |
| V5 | After a reset, one line typed at the same pane continues the session | resume (section 6), else fresh agent |
| V6 | `claude --resume <id>` and `codex resume <id>` work under drover's homes with every launch flag of `prepareLaunch` | BLOCKED for that kind: fresh agent only |
| V7 | A resumed session is under the hook and the sandbox from its first tool call, with the launch's permission mode, not the old session's | BLOCKED for that kind |
| V8 | Whether resume keeps the session id and record file or makes new ones, and what that does to `UsageReader` totals | store the new id; correct the count toward over-counting |
| V10 | A ticket key is always a valid ref path segment; `refs/drover/*` is shared by a herdr-made worktree and is not sent by `git push` or `--all` | escape the key; BLOCKED if a plain push sends it |
| V11 | An agent that receives `audit_required` writes the trace and calls `done` again without a nudge | reword the checklist; no change of rule |
| V12 | A sandboxed agent cannot write `refs/drover/*` (shell policy and sandbox both) | BLOCKED |

Smoke cost **(call)**: V6, V7 and V11 need real prompts; plan 4's cap of 4 (Task 14) becomes 7,
behind `DROVER_SMOKE_PROMPTS=1`.

## 9. Borrowed from EGM (plan 5)

Added 2026-11-23, after the product owner's review of google/elephant-goldfish-model ("EGM"). The
owner agreed to both items and to their size: small, in plan 5. Nothing is copied from EGM's code or
prompts. Every rule of section 1 holds. Lines marked **(call)** are the author's.

**Intent.** Layers 2 and 4 of spec 12 (`ARCHITECTURE.md`, decision records) are only as good as
they are true: a document nobody compares with the code drifts, and reviewers then judge against a
stale rule (item 1). And a spec is itself a document that can be reviewed before code is written:
by someone who knows nothing (can it be followed?) and by someone who must build it (can it be
built?) (item 2).

### 9.1 Drift report

**Behaviour.** `drover drift <project> [--repo <r>] [--persona <p>] [--dry]` creates and starts a
one-off, read-only ticket (`DRIFT-<n>`, kind `drift`), shaped like `drover loop`'s: a config the
daemon synthesises, one worktree per repo at the main checkout's head, board, inbox, budget and
recovery as for any ticket. It counts against `max_active_tickets`. **(call)**

- Two stages: `drift` (a reader persona) and `read` (the human). The reader compares, per repo,
  `ARCHITECTURE.md` and every file under `docs/decisions/` with the code, and writes `drift.md` in
  its run directory: one heading per document it read, and under it only the differences, each as
  what the document says, what the code does, and a `repo:file:line` where the code can be seen;
  or the one line `No drift detected`. No summary of what agrees, no advice, no rewrite.
- The reader is launched read-only (`read_code` alone, whatever its file says), in its run
  directory, like a review's brief writer. Default persona `standards`; it must be one a seat may
  run (`claude`, `codex`, `fake`). **(call)**
- The daemon keeps a checked copy (`<ticket folder>/drift.md`: a regular file of at most 256 KiB,
  taken when the agent reports; a missing or oversized file refuses `done` with a fixed text) and
  shows it, cleaned, as the `read` task. Marking the task done ends the ticket; the worktrees are
  removed when clean.
- A repo with neither document is left out; when no repo of the project has either, the command
  refuses before any ticket is made and names the onboarding ticket (spec 12).

**Enforced by the daemon.** Only the human starts one, over the socket. The ticket has no `pr`,
`watch` or `remember` stage and its persona holds no write power, so nothing is edited, committed
or pushed; a change found in a worktree after the stage is held against `read_code` by the diff
check, as for any read-only stage. The report is agent-written text: data, shown cleaned, never
typed, never read as an instruction. The daemon does not judge whether a difference is real.

**What is not built.** Fixing drift (the human starts an ordinary ticket from the report);
a schedule (`drover drift` is run by hand); comparing any document but these two kinds; a drift
check inside the ordinary flow (the Standards reviewer already reads both); a score.

### 9.2 Two document reviewers for the spec, before its gate

Changed 2026-11-23 by the product owner's ruling: the reviewers read the spec *before* the human's
gate, and a finding may point at the spec itself. That needs a small change to the panel; the first
draft of this section had none, and put the panel after the gate.

**Behaviour.** A stage that has a persona owner and `gate: human` may name a panel:

```yaml
- id: spec
  owner: planner
  prompt: prompts/spec.md
  gate: human
  panel: [comprehension, readiness]      # read-only reviewers of this stage's own output
  panel_prompt: prompts/spec-review.md
```

- When the stage's agent has reported and its changes were read and accepted, the daemon seats one
  reviewer per persona of `panel` on that run, and asks the gate only after the panel has passed.
  So the human approves a reviewed spec.
- The stage's own output is kept by the daemon when its agent reports (for `spec`: `spec.md`, a
  regular file of at most 256 KiB; missing: `done` is refused with a fixed text), where no agent
  can write. Reviewers read that copy.
- A finding may point at a file and line of a worktree, as today, or at the kept output: repo
  `@stage`, file `spec.md`, a line of it. The daemon checks it against the kept copy with the same
  line counter and bounds as a worktree finding; a finding that names any other file of the ticket
  folder, or a line that does not exist, is dropped and counted.
- Everything else is plan 4's panel, unchanged: the findings file and its vetting, the verdict the
  daemon computes, the ask when a reviewer does not finish, the ask when a blocking finding was
  dropped. A blocking finding rejects the run: the stage starts again (at `on_reject`, by default
  itself) with the checked findings named to its agent as files, never typed. `raise` findings are
  listed on that stage's gate.
- `drover init` ships the two personas, both read-only (`read_code`, `comment`, `reject_stage`),
  as the `spec` stage's panel, and `prompts/spec-review.md`:
  - `comprehension`: can a newcomer with no prior context follow this spec? It flags terms used
    and never defined, steps that are missing, and references to things the reader cannot find.
  - `readiness`: can this be built as written? It flags interfaces that are named and not
    specified, acceptance criteria no test or command could check, and decisions the spec leaves
    to the builder without saying so.

**Enforced by the daemon.** The reviewers are seats: read-only, no ask, no grant. While one is
seated the stage's own agent is denied everything, so it cannot change what is being read. A panel
that keeps rejecting is bounded by the stage's `max_attempts`, after which the human chooses (the
`reject_limit` ask). A finding's text reaches the next agent only as the path of a daemon-written
file, and the human cleaned.

**What is not built. (call)** A named output for any stage but `spec` (a panel on another gated
stage can point at worktree files only); a panel on a stage without a gate or with a judge; a
finding that points at any other file of the ticket folder. A stage with `owners` (plan 4's panel
stage, after a build) is as it was.
