# drover engine and inbox: design (pieces A + B)

Date: 2026-11-18. Status: awaiting approval. Product context: `../overview.md`.

Lines marked **(call)** were decided by the design author, not by the product owner, and are open
to correction.

## 1. Intent

Build the part of drover that takes a ticket, moves it through a stage board, runs a persona in
each stage inside herdr, and brings every question that needs a human to one inbox. Jira is not
part of this piece: tickets are entered by hand. Everything here must keep working unchanged when
Jira (piece C) later becomes the source of tickets.

The product owner runs several coding agents at once and is the relay between them. The measure
of this piece is how rarely they have to act, and that nothing risky happens without them.

## 2. Goals

1. Run 5 to 10 tickets at once, each in its own worktrees, with a board that shows where each is.
2. A flow declared in one file per project: stages, owners, proofs, reject targets.
3. Personas the user writes: prompt, agent kind, model, powers.
4. One supervisor persona that drafts answers to agent blocks.
5. One inbox for four kinds of ask, answerable inside herdr.
6. Hard limits enforced by the daemon, not by agent behaviour: never-auto list, ask-first list, scope fence, budget, gates.
7. Survive a restart of the daemon, of herdr, or of the machine.
8. A dry run with fake agents that spends no tokens.

## 3. Non-goals

- Jira, test scenarios, reading the vault for context, web dashboard, Tolaria as a control surface (pieces C to G).
- More than one human user, or more than one machine.
- One agent per repo coordinating on a ticket.
- Merging or deploying, ever.
- Detecting file conflicts between tickets.

## 4. Anti-goals

The piece has failed, even if it runs, when any of these is true:

- An agent pushed, merged, deployed, deleted outside its worktree, or touched secrets without a human saying yes to that action.
- Tokens were spent with no way to see which ticket spent them, or past a budget without a human being asked.
- A new project needs more than one command and one config file before its first ticket runs.
- The inbox fills with asks the ticket, the flow or the repo already answered.

## 5. Constraints

- herdr 0.9 or later, macOS and Linux. herdr is used through its CLI for commands and its socket for event subscriptions. drover never modifies herdr state it did not create.
- herdr events are not durable. After `events_lost` or a reconnect, drover reads `session.snapshot` and reconciles.
- herdr's `blocked`, `done` and `idle` states are screen heuristics. They are hints, never proof.
- Agents stay in visible herdr panes. No headless runs.
- Ticket text is untrusted input (section 12).
- The product owner's own rules for agents apply to the default flow: no commit without approval is satisfied by drover committing inside the ticket branch only; nothing is pushed without a gate.

## 6. Approaches

Three ways to build this on herdr were considered.

1. **Daemon plus a thin herdr plugin.** A long-running process owns the store and the board engine, subscribes to herdr events, and enforces limits. The plugin adds the pane and keybindings and makes sure the daemon is running.
2. **Plugin only.** Every herdr event fires a short command that reads state files and decides. Lightest install. Rejected: missed events, one-shot hooks and no long-lived process make budgets, timeouts, the supervisor and parallel tickets into races over files.
3. **Supervisor agent as the engine.** No engine code; a persona reads the flow file and drives herdr. Smallest build. Rejected: order, cost and "acts without me" would depend on an agent behaving well.

**Chosen: 1**, by the product owner. It is the only one where gates, budget and the never-auto list are enforced by code.

On existing work, the product owner chose to build an own engine and borrow ideas:

- herdr-board: a stage as a column with prompt, trigger, timeout, success and failure routes; agents report outcome through a CLI. It has no licence file, so no code may be copied.
- herdr-plugin-odysseus (MIT): policy checked through agent hooks and again on the diff; failures fed back to the same live agent; panes closed on success and kept on failure; fake agents; restart recovery. Its docs on herdr integration and recovery are worth reading before planning.
- OpenAI Symphony (Apache-2.0): the flow as a file in the repo; the agent never holds the tracker credential; a block must never stall a run forever.

## 7. Parts

```
 drover CLI  ----+
 board pane  ----+--> daemon --+--> store (SQLite)
 agent hooks ----+             +--> herdr (CLI + event socket)
                               +--> supervisor pane
```

- **Daemon.** One per user. Owns everything below. Started on demand by the CLI, the pane or the plugin's startup hook, and keeps running independently of herdr. **(call)**
- **Store.** SQLite in drover's state directory. **(call)**
- **CLI `drover`.** Used by the human and by agents. Every command has `--json`.
- **herdr plugin.** Manifest with a startup hook (ensure daemon), a pane (board + inbox), and actions for keybindings.
- **Language.** TypeScript on Bun, for daemon, CLI and pane. **(call)** Reason: script stages get a typed API in the same language, and the later web dashboard shares code.

## 8. Project config

A project is a folder containing `drover.yaml`, registered with `drover project add <path>`. For
a single repo it can be `.drover/` inside that repo; for several repos it is its own folder.
`drover init` writes a working default. **(call)**

The daemon reads the flow, personas, prompts and scripts only from the registered project path,
and takes a snapshot of them when a ticket starts. It never reads the copies that appear inside a
ticket's worktrees, so a ticket branch cannot change its own flow. **(call)**

```yaml
name: shop
repos:
  api: ~/work/shop-api
  web: ~/work/shop-web
branch: "feat/{key}-{slug}"
limits:
  max_active_tickets: 5
  max_agents: 8                      # agents running at once in this project
  tokens_per_ticket: 2000000
setup: scripts/setup-worktree.sh     # runs once per new worktree: env, deps, port
never_auto: []                       # adds to the built-in list; cannot remove from it
ask_first:                           # important changes; see section 12. Editable per project.
  data_model:   ["**/migrations/**", "**/schema.*", "**/models/**", "**/entities/**"]
  dependencies: ["**/package.json", "**/Cargo.toml", "**/go.mod", "**/pyproject.toml"]
  contracts:    ["**/openapi.*", "**/*.proto", "**/contracts/**"]
  infra:        [".github/**", "**/Dockerfile*", "**/infra/**", "**/auth/**"]
  architecture: ["ARCHITECTURE.md", "docs/decisions/**", ".dependency-cruiser.*", ".importlinter"]
supervisor: dispatcher
stages:
  - id: intake
    owner: planner
    prompt: prompts/intake.md
  - id: spec
    owner: planner
    prompt: prompts/spec.md
    gate: human
  - id: build
    owner: minimalist
    prompt: prompts/build.md
    check: {api: "just test", web: "pnpm test"}
    max_attempts: 3
  - id: review
    owners: [security, skeptic, standards, coverage]   # review panel, run in parallel
    prompt: prompts/review.md
    on_reject: build
  - id: test
    owner: human
    instructions: prompts/manual-test.md
    on_reject: build
  - id: pr
    owner: scribe
    prompt: prompts/pr.md
    gate: human
    script: scripts/open-draft-pr.ts
  - id: remember                     # skipped when no vault is configured
    owner: keeper
    prompt: prompts/remember.md
  - id: watch
    script: scripts/watch-pr.ts
    on_reject: build
review:                              # flow for `drover review <pr-url>`; see section 10
  owners: [security, skeptic, standards, coverage]
  prompt: prompts/review.md
  brief: scribe
  brief_prompt: prompts/review-brief.md
  remember: keeper
vault:                               # optional; see "Vault keeping" in section 10
  path: ~/Documents/vault
  mcp: tolaria
```

Stage fields:

| Field | Meaning |
|---|---|
| `id` | Name of the column. |
| `owner` | A persona name, or `human`. Omitted for script-only stages. |
| `owners` | Instead of `owner`: a list of personas run in parallel as a review panel. All must be read-only (`read_code`, `comment`, `reject_stage`). |
| `prompt` / `instructions` | What the owner is told. For `human`, the text of the inbox task. |
| `script` | A TypeScript file run by the daemon with a typed API (ticket, worktrees, ask, herdr). Runs after the owner passes and any gate is approved, or alone. |
| `check` | Command per repo, run by the daemon in the worktree. Must exit 0 for the stage to pass. |
| `goal` / `judge` | For goals no command can express: `goal` is the text, `judge` a read-only persona that decides after each round whether it is met and must cite files or output as evidence. Used with or instead of `check`; when both are set, both must hold. |
| `gate: human` | After the stage passes, an approve ask must be accepted before the ticket moves. |
| `on_reject` | Stage the ticket returns to. Default: stay and retry. |
| `max_attempts` | Default 3. Exceeded: ticket pauses and a `choice` ask is raised (more rounds, take over, cancel). |
| `timeout` | Default 60 minutes of agent work per round. Exceeded: supervisor is told; then an ask. |

Order of stages is the order in the file. A stage passes to the next one in the list.

Two stage ids have a fixed meaning. `spec`: its result carries the important-changes list and the
scope fence (section 12), and its gate is the spec gate. `pr`: its gate is the PR gate, after
which the daemon pushes and opens the PRs. A flow without a `spec` stage has nothing declared: the
fence is the project's repos and every ask-first edit asks. **(call)**

`max_agents` is per project, counts every agent drover starts except the supervisor, and is
served first come, first served. **(call)**

## 9. Personas

One Markdown file per persona in `personas/`. The body is the persona's prompt, prepended to
every stage prompt it owns.

```markdown
---
agent: codex            # claude | codex | opencode | cursor | fake
model: gpt-5.4
effort: medium
can: [edit_code, run_tests, commit]
---
You make the smallest change that satisfies the acceptance criteria.
You touch nothing the ticket does not require. Minimal change, not minimal effort:
tests still get written.
```

Powers in `can:` map to the agent's own permission settings at launch and to the policy check
(section 12). A power not listed is not granted. Known powers in this piece: `read_code`,
`edit_code`, `edit_docs`, `write_vault`, `run_tests`, `commit`, `comment`, `reject_stage`, `nudge_agent`, `restart_agent`,
`pause_ticket`. The last three are for the supervisor. `write_vault` includes committing inside
the vault. Scribe holds `read_code`, `edit_docs`, `commit` and `comment`. In the `review` flow
every persona is launched read-only, whatever its `can:` says. **(call)**

Ten default personas ship as editable files: Planner (spec, strongest model), Minimalist (build),
four reviewers, Breaker (test), Scribe (PR text and review briefs, cheap model), Keeper (vault),
Dispatcher (supervisor). The reviewers, chosen by the product owner, each look through one lens: Security
(auth, input handling, secrets, injection, data exposure, unsafe dependencies), Skeptic
(correctness: bugs, edge cases, error handling, races; a different agent kind from the builder),
Standards (repo conventions, fit with `ARCHITECTURE.md` and the decision records), Coverage (what
tests do and do not cover, tests that assert nothing, missing failure paths). The names of the
three new ones are a **(call)**.

Claude Code and Codex are first-class: launched with their permission settings and wired to
drover through their hooks. OpenCode and Cursor have no hook drover can use, so nothing can be
denied before it happens. In this piece they are allowed only for personas whose powers are
limited to `read_code`, `comment` and `reject_stage` (a reviewer or planner); the daemon refuses
to load a persona that gives them more. herdr's screen state is their only signal.

## 10. Life of a ticket

1. `drover ticket add SHOP-142 --title ... --body-file ...` creates the ticket and its folder. Nothing starts on its own.
2. `drover ticket start SHOP-142` queues it. If the project is at `max_active_tickets`, it waits. A ticket holds a slot only while an agent is working on it or about to; tickets waiting on a human, paused, or in a script-only stage such as watch hold none. **(call)**
3. The daemon creates one worktree per project repo through herdr (`worktree create`, which also gives a herdr workspace). **(call)**
4. **Intake** decides whether the ticket is clear enough and which repos it touches. Unclear: a question ask. The repo list is part of the intake result; worktrees of repos not on it are removed. `setup` runs in each remaining worktree before the first stage whose persona can edit code or that has a `check`.
5. For each stage with a persona owner, the daemon starts a fresh agent in a pane of the first repo's workspace, gives it the other worktrees as additional directories, and prompts it with: persona prompt, stage prompt, path of the ticket folder.
6. The agent works. Every agent, read-only ones included, can write to one extra place: the directory of its stage run in the ticket folder, where specs, findings and briefs go. **(call)** It ends the stage by running `drover done --status pass|reject --summary "..."`, optionally with `--artifact <path>`.
7. On `pass`, the daemon waits until herdr no longer reports the agent as working, then runs `check`. **(call)** Failure is fed back to the same live agent, up to `max_attempts`. Success plus `gate: human` raises an approve ask.
8. On pass, the agent's pane is closed and the ticket moves. On reject, the ticket moves to `on_reject` with the rejecter's notes in the ticket folder. A failed stage keeps its pane open for inspection.
9. **PR** stage: after the gate, the daemon (not the agent) pushes the branches and opens draft PRs.
10. **Watch** stage: polls the PRs through `gh`. Failing CI or new review comments send the ticket back to build with those as input. Merged or closed PR ends the ticket; worktrees are removed only when clean.

Within a stage the same agent keeps its context across check failures. Across stages every agent
starts fresh and reads the ticket folder.

An agent that goes quiet without calling `drover done` has not passed. The supervisor nudges it
once; after that an ask is raised.

### Loops

Chosen by the product owner: work can be told to continue until a condition holds, on any stage
and as a one-off.

- **On a stage.** `check` is the condition as a command; `goal` with `judge` is the condition as a persona's judgement. After each `drover done --status pass` the daemon evaluates them. Not met: the command output or the judge's reasons go back to the same live agent and a new round starts. `check` and `until` are one mechanism, not two. **(call)**
- **One-off.** `drover loop "<goal>" [--until "<command>"] [--judge <persona>] --persona <p> --repo <r>` creates a ticket with a single stage and starts it. At least one of `--until` and `--judge` is required. Board, inbox, budget, scope fence and ask-first rules apply as to any ticket. The fence for a one-off is the repo unless `--paths` narrows it. **(call)**
- **Always bounded.** A loop ends at `max_attempts` rounds (`--rounds`, default 10 for a one-off), at the token budget, or when a round exceeds the stage timeout. There is no unbounded form.
- **No progress.** Two rounds in a row with the same failing output, or the same judge reasons, end the loop early. **(call)** on "same": identical after stripping timestamps and durations.
- **Stopped loops ask.** A loop that ends without meeting its condition pauses the ticket and raises a `choice` ask with the last failure and the rounds used: more rounds, take over, or cancel. Changing the goal means cancelling and starting a new loop.
- **A one-off that succeeds** commits on its branch through its persona, ends the ticket and leaves a note in the inbox naming the branch. Nothing is pushed and no PR is opened; the worktree is removed when clean. A one-off counts against `max_active_tickets`. **(call)**
- A stage that passed on a judge alone is recorded as *judged*, between *verified* and *reported* (section 13).

Whether to also pass the condition to an agent's own goal feature, where it has one, is left to
the builder; drover's loop does not depend on it.

### Vault keeping

Chosen by the product owner: an agent keeps the knowledge vault current at the end of every
ticket, writes without asking, and the human reviews afterwards.

- **Who.** One persona, Keeper, with the power `write_vault` and no other write power. No other persona can write to the vault. Its sandbox allows writes only inside `vault.path` and its stage-run directory; this is the one exception to the worktree-only rule in section 12. It writes note files directly. The vault's MCP server (`vault.mcp`), when set, is given to it for searching and reading only. **(call)**
- **When.** The `remember` stage runs each time the ticket passes the `pr` stage, so again after a round sent back by watch; later runs update the notes the first one wrote. When watch ends the ticket (merged or closed), the daemon runs the stage once more with the outcome. A review ticket runs it when the human marks the brief done. **(call)** on the repeat and outcome runs.
- **What.** Decisions (one note per important change the human approved, from the ticket's decision records), project status (what shipped, what is in flight, open questions), learnings (codebase gotchas, why a ticket bounced, what reviewers keep flagging), review briefs (intent, what was raised, how it resolved), and anything else Keeper judges worth keeping. It updates an existing note before creating a new one.
- **Never.** Secrets, credentials, client personal data, contract terms, raw ticket bodies, or code from someone else's PR. These limits are in the default prompt and are not left to judgement.
- **How.** Keeper follows the vault's own instructions file (`AGENTS.md` in the vault) for note types, naming and commits. It commits locally and never pushes.
- **Checked by the daemon.** After the stage, the daemon confirms that only files inside the vault changed and scans the vault diff for secret patterns. A hit reverts that commit and raises an ask. **(call)**
- **Reviewed after.** Every vault write is listed in the decision log with the note's path and the commit. The vault's git history is the undo.
- **Without a vault.** No `vault` block in the config: the stage is skipped and nothing else changes.

A failed `remember` stage never blocks the ticket: it is logged, shown on the board, and retried
with the outcome run. **(call)**

Reading the vault before the spec stage ("gather context") stays in the later knowledge piece.

### Review panel

A stage with `owners` starts one fresh agent per persona, each in its own pane, all at once
(subject to `max_agents`; the rest queue). Each ends with `drover done` and a file `findings.<persona>.json` in its stage-run
directory: a list of findings with severity (`blocking`, `raise`, `nit`), file, line and text. The daemon drops
any finding without a file and line that exist in the diff or the worktree. **(call)**

The verdict is computed by the daemon from the findings, not taken from the reviewers'
`--status`, which only says the reviewer finished. The stage rejects when any finding is `blocking`, and the ticket goes to `on_reject` with all
findings in the ticket folder; this happens without the human, up to `max_attempts`, as chosen by
the product owner. Otherwise it passes, and the `raise` findings are listed in the PR gate's
approve ask. A reviewer that fails or times out does not pass silently: the stage waits for a
retry of that reviewer, then raises an ask. **(call)**

### Reviewing someone else's PR

Chosen by the product owner: the human gives drover a PR link, the panel reviews it, and the
human receives a brief. drover never writes to that PR.

1. `drover review <pr-url>`. The repo must belong to a registered project; otherwise drover refuses and says so. **(call)** The daemon reads the PR through `gh` with the human's own login and creates a review ticket (`<repo>#<number>`). Agents get no credentials.
2. The daemon creates a worktree at the PR's head commit. Neither `setup` nor `check` is run: this is someone else's code and drover does not execute it. Reviewers read tests; they do not run them. **(call)**
3. The `review` flow from the project config runs: the panel, as above, with the PR's title, description and existing comments given to the reviewers as data, under the same rule as ticket text (section 12).
4. The `brief` persona writes `brief.md`. Findings come only from the findings files: it may merge, rank and reword them, not add one. Intent, size and risk come from the PR's title, description and diff statistics, which the daemon supplies. The brief contains:
   - **Intent**: what the PR is for, in two or three lines, and what it touches.
   - **Size and risk**: files, lines, migrations, new dependencies, ask-first categories touched.
   - **Findings**: blocking and `raise` findings with file and line; nits collapsed.
   - **Not covered**: what no reviewer could establish, such as paths with no tests.
   - **Questions for the author**: three to five, meant to show whether the author understands and owns the change: why this approach over the obvious alternative, what happens on failure, how it was tested, how it is rolled back.
5. The brief lands in the inbox as a `task` ask. The human reads it and writes on the PR by hand. From the brief they can open the PR in a viewer pane to look deeper (section 17). Marking the task done closes the review and removes the worktree.
6. Running `drover review` again on the same PR after new commits starts a new round; its brief says what changed since the last one and which earlier findings are resolved.

A review ticket counts against `max_agents` and has the same token budget as any ticket. It does
not count against `max_active_tickets`. **(call)** It appears on the board in its own row.

### Ticket folder

```
<state>/tickets/SHOP-142/
  ticket.md            # title and body as entered; treated as data
  repos.json           # from intake
  scope.json           # fence and important changes, as approved and later widened
  01-intake/   result.json  notes.md
  02-spec/     result.json  spec.md
  03-build/    result.json  summary.md
  04-review/   result.json  findings.security.json  findings.skeptic.json  ...
  05-build/    ...          # one directory per stage run, numbered by run
  log.jsonl            # decision log for this ticket
```

A review ticket has one directory per round, each with the findings files and `brief.md`.

## 11. Asks and the inbox

An agent raises an ask with `drover ask --type <t> --title "..." [--body-file f] [--option ...]`.
The command returns an id at once and tells the agent to stop and wait; it does not block. When
the ask is answered, the daemon prompts the agent with the answer. Asks survive restarts.

| Type | Raised by | Answer |
|---|---|---|
| `approve` | gates, never-auto actions, anything outside a persona's powers, ask-first changes, edits outside the scope fence, over budget, a failed reviewer, a secret found in a vault write | approve, or reject with a note |
| `question` | agent needs a fact or decision | free text |
| `task` | agent needs something done in the world; also every human-owned stage | pass or fail, with a note |
| `choice` | agent offers 2 to 4 options; a stage that ran out of rounds, stopped making progress or timed out | one option |

### Blocks

A block is an agent stopped on its own prompt (a permission dialog, a clarifying question) rather
than through `drover ask`.

- **Claude Code and Codex:** permission requests reach drover through the agent's hook. Granted by the persona's powers means allow. Anything else, never-auto or simply outside `can:`, means deny and raise an approve ask for the human. Because a hook cannot wait for hours, the hook denies with a message naming the ask, and after the human approves the daemon records a one-time grant for that exact action and prompts the agent to retry. Clarifying questions become question or choice asks.
- **Other agents:** herdr reports `blocked`; the daemon reads the pane and raises an ask containing the screen text. The answer is sent as keys.

### Supervisor

One standing persona in its own visible pane. For every `question` and `choice` ask, the daemon
gives it the ask and the ticket folder and it replies with
`drover propose <ask-id> --answer "..." --source "..."`. The proposal appears next to the ask.
It does not propose on `approve` or `task` asks: the supervisor can never grant a power, so one
agent cannot widen another's. **(call)**

- Default: the human accepts with one key, edits, or answers differently.
- **Autonomous mode**, turned on by the human per project or per ticket (`drover auto on`): a proposal is applied at once when its source is a file that exists in the ticket folder, the worktrees or the project config. A proposal with no such source is held for the human. The daemon checks that the source exists, not that it supports the answer. **(call)** Every `approve` and `task` ask, every gate and every human-owned stage still waits for the human.
- The supervisor can also nudge a quiet agent, restart a stage's agent and pause a ticket. It cannot move a ticket past a gate.
- Every proposal and every applied answer is written to the decision log with its source.

### Board and inbox pane

```
+ BOARD - shop ---------------------------------------------------- 3/5 active +
| Intake    Spec       Build        Review     Test        PR        Watch     |
|           SHOP-150 ^ SHOP-142 *   SHOP-139 * SHOP-131 ^            SHOP-120 ~|
|                      SHOP-147 *                                              |
+ INBOX (3) -------------------------------------------------------------------+
| ^ SHOP-131 task     Test checkout on a real iPhone                           |
| ^ SHOP-150 approve  Spec ready, 2 open questions                             |
| ^ SHOP-139 choice   Cache in Redis or in-process?   proposed: in-process     |
+------------------------------------------------------------------------------+
  * agent working   ^ waiting on you   ~ watching   = paused   ! failed
```

Review tickets appear in a row of their own (panel, brief). The header also shows agents running
against `max_agents`.

From the pane the human can: open a ticket (stage history, artifacts, log, tokens), jump to its
agent's pane, answer an ask, accept or edit a proposal, take over and hand back, pause, resume,
cancel, move a ticket to another stage by hand, toggle autonomous mode.

Optional Telegram ping when an ask is raised: ticket key and ask title only, never the body.

### Taking over

Explicit, not detected: herdr does not say who typed into a pane. **(call)** "Take over" on a
ticket stops its timers and keeps the supervisor away; the human works in the agent's pane; "hand
back" resumes the stage. Manual stage moves are written to the decision log.

## 12. Policy

Enforced in four places: the persona's launch permissions, the agent hook, a check of the diff
after each stage (code and vault), and the agent's own sandbox. The never-auto list, the ask-first
list and the scope fence are all checked at the hook and again in the diff. Claude Code and Codex are always launched in their
built-in sandbox modes, with writes limited to the ticket's worktrees and network off or
restricted. Chosen by the product owner over rules alone (bypassable: an agent allowed to run
tests can run a script that pushes) and over drover running its own OS sandbox (a major extra
workstream).

This is not full containment and the documentation must say so. In particular `check` and `setup`
commands are run by the daemon on code an agent has edited, outside the agent's sandbox. They run
with an environment stripped of credentials and tokens. **(call)**

**Built-in never-auto list.** Cannot be shortened by config, persona, autonomous mode or ticket
text:

- pushing, force pushing, merging, opening or readying a PR
- commenting on, approving or requesting changes on a PR
- deploy and infrastructure commands
- deleting or resetting outside the ticket's worktrees; `git reset --hard`
- reading or writing secret files such as `.env`
- editing anything in the project config folder (`drover.yaml`, personas, prompts, scripts), or agent instruction files (`CLAUDE.md`, `AGENTS.md`, `.claude/`)
- deleting or skipping tests

Pushing and PR creation are done by the daemon after a human gate, so no agent ever needs them.

**Ask-first changes.** Chosen by the product owner: the human must know about, and agree to,
changes to the data model, dependencies, public contracts, infrastructure and structure, and the
architecture, before they happen. `ask_first` in the project config names each category with path
patterns. `drover init` writes the five categories above as defaults. **(call)** on the patterns.

- **Declared in the spec.** The spec stage's result must contain an "Important changes" list:
  category, files, one line of why. It is shown at the top of the spec gate's approve ask.
  Approving the spec approves exactly those changes for this ticket.
- **During a stage.** An edit to a file matching an `ask_first` pattern that the approved spec did
  not declare is denied by the hook and raises an approve ask naming the category, the file and
  the agent's reason. The hook cannot know the reason, so its denial tells the agent to raise the
  ask itself with `drover ask --type approve`, stating why. The ticket waits; other tickets
  continue. Approval grants that file for the rest of the ticket, not one edit. **(call)**
- **After a stage.** The daemon compares the stage's diff with the patterns. An undeclared,
  unapproved match stops the ticket from moving and raises the same approve ask. On a reject the
  ticket stays in the stage and its agent is told to revert those files; the diff is checked again. This covers
  agents without a hook and edits made through shell commands.

Autonomous mode never answers these and the supervisor never proposes on them. The PR gate's
approve ask lists every important change in the ticket first, declared or approved later.

**Architecture drift.** A change of architecture often matches no path pattern (a new layer, a
different pattern, a module restructured in place). Four layers, all chosen by the product owner:

1. **Scope fence.** The spec's result must list the files and folders the ticket may touch, per
   repo. It is shown at the spec gate and approved with the spec. An edit outside the fence is
   denied by the hook and raises an approve ask; the daemon also checks each stage's diff against
   the fence. Approving adds that file or folder to the fence for the rest of that ticket. Creating a new top-level folder or
   package, or moving or renaming files in bulk, is treated as outside the fence unless the spec
   names it. A fence entry may be a folder. Thresholds for "bulk" are left to the builder.
2. **Architecture file.** `ARCHITECTURE.md` at the root of each repo: layers and modules, which
   may depend on which, the main entities, patterns in use, and a "never do" list. The default
   spec prompt requires the planner to read it and state, per repo, "fits" or "departs, and how";
   a departure is an important change. The default review prompt requires the reviewer to check
   the diff against it. The file is on the ask-first list. A departure declared in an approved spec
   is carried out in the build stage: the builder edits the file, and the rule file of layer 3,
   together with the code, so review and `check` see them agree. An undeclared one requires
   editing the file first, which is blocked until the human approves.
3. **Machine rules.** Where a dependency-rule linter exists for the repo's language, its rule
   file expresses the "may depend on" part of the architecture file. When a repo contains a rule
   file of a supported kind, the daemon runs that linter itself after every stage whose persona
   can edit code, in addition to `check`; nothing is added to `drover.yaml`. The rule file is on the ask-first list. Supported in this piece:
   dependency-cruiser for TypeScript and JavaScript, import-linter for Python. **(call)** Other
   languages get layers 1, 2 and 4 only, and the documentation lists linters the user can add to
   `check` by hand.
4. **Decision records.** When an important change was approved in a ticket, the `pr` stage's
   persona writes a short record in `docs/decisions/` (what changed, why, ticket key), in the
   same PR. That write needs no further ask and is outside the scope fence, because it records a
   change the human already approved; the persona needs the power `edit_docs`, which permits
   edits to `docs/decisions/` and `ARCHITECTURE.md` only. **(call)**

**Onboarding a repo.** `drover project add` offers an onboarding ticket per repo that goes through
the normal flow: the planner specifies and the builder writes `ARCHITECTURE.md` from the code and, where
supported, a linter rule file with the linter added as a dev dependency, all declared in the spec; the human corrects and approves at
the gates; the result arrives as a draft PR. Nothing is written into a repo outside a ticket.
Declining leaves layers 2 to 4 off for that repo, with a warning; the scope fence still applies. **(call)**

What remains uncaught: a redesign inside fenced files that breaks no dependency rule. The
reviewer with the architecture file, and the human at the PR gate, are the last checks. The
documentation must say so.

**Untrusted ticket text.** The ticket body, and later Jira comments and images, are stored as
`ticket.md` and presented to agents as data to read. Powers come only from the persona and the
project config. Nothing in a ticket can grant a power, change the flow, or shorten the never-auto
list.

**Budget.** Tokens are read per ticket from the agent's own local session records where the agent
provides them, and labelled unknown where it does not. Reaching `tokens_per_ticket` pauses the
ticket and raises an approve ask. `max_active_tickets` queues the rest.

Budget details, all **(call)**:

- The budget counts input plus output tokens. Cache reads are shown but not counted.
- Supervisor usage is tracked per project, not charged to tickets.
- Approving an over-budget ask grants one more `tokens_per_ticket`; it does not remove the cap.
- An agent kind whose usage is unknown runs without a token cap. Stage timeouts still apply, and `drover project add` warns about it.

## 13. Records

- **Decision log.** Append-only: time, ticket, actor (human, supervisor, persona, daemon), action, reason, source. `drover log <ticket>`.
- **Persona stats.** Per persona and stage: runs, passes, rejects, attempts, tokens, time. `drover stats`.
- **Proof level.** Each passed stage is recorded and shown as *verified* (a `check` ran and exited 0, or a human passed it) *judged* (a judge persona decided, with cited evidence), or *reported* (the agent said so and nothing checked). A review panel that passes is *judged*; a script-only stage whose script succeeds is *verified*. **(call)**

## 14. Recovery

On start the daemon reads its store and herdr's snapshot and reconciles each active ticket:

- agent still present: keep waiting;
- agent gone mid-stage: mark the attempt interrupted and start a new one, within `max_attempts`;
- anything ambiguous (a push or PR that may have half-happened): do not repeat it; raise an ask.

Open asks and proposals are restored as they were.

The daemon checks herdr's socket protocol version when it connects and refuses to run against one
it was not built for. **(call)**

## 15. Dry run

Agent kind `fake` runs a small script in a real herdr pane that calls `drover done` or
`drover ask` according to a scripted outcome. `drover ticket start <key> --dry` and `drover loop ... --dry` run the whole
flow with fake agents; fake reviewers write findings files. A dry run never pushes, opens a PR or
writes to the vault. `drover review` has no dry form. **(call)** This is also how the engine is tested end to end, against a separate named
herdr session, never the user's default one.

## 16. CLI

```
drover init | project add|list | daemon ensure|status|stop
drover ticket add|start|list|show|pause|resume|cancel|move
drover review <pr-url>
drover loop "<goal>" [--until cmd] [--judge persona] --persona p --repo r [--paths ...] [--rounds n]
drover inbox | answer <ask-id> | accept <ask-id>
drover auto on|off [--project p] [--ticket k]
drover log <ticket> | stats
# used by agents
drover done --status pass|reject --summary ... [--artifact path]
drover ask --type approve|question|task|choice ...
drover propose <ask-id> --answer ... --source ...
```

## 17. Left to the builder

- Store schema, and how CLI and pane talk to the daemon.
- Terminal UI library and exact keys.
- Exact hook wiring and sandbox flags for Claude Code and Codex, and how additional directories are passed to each. All must be checked against the agents' current documentation, not assumed.
- When to reset the supervisor's conversation.
- Whether the daemon binary is built at plugin install or downloaded as a release.
- Test layout, beyond: engine unit tests against a mock herdr, end-to-end with fake agents.
- Default `ask_first` patterns per language, beyond the set in section 8.
- Whether to show ticket key and stage in herdr's sidebar as pane metadata, if herdr's current API allows it.

Existing herdr plugins to use rather than rebuild, chosen by the product owner:

- Diff and document review at gates: drover builds no diff viewer. When `herdr-reviewr` or `herdr-annotate` is installed, the board pane offers to open it on the ticket's worktree; otherwise it opens the plain diff in a pane. Neither is a dependency.
- Looking deeper at a PR on GitHub: drover builds no PR viewer. When `ghzinga` is installed, a review brief and any ticket with an open PR offer a key that opens it on that PR in a pane beside the board (`gzg <pr-url> --tab files`); otherwise `gh pr view`. Whatever the human posts or merges from there is their own action; drover still never writes to a PR. Not a dependency.
- Stronger containment: the documentation points to the microVM sandbox plugins (OpenShell, Docker Sandboxes, E2B) as optional. drover does not require or configure them in this piece.

## 18. Success

Five hand-entered tickets across a two-repo project run at once from intake to draft PR. The
human acts only at gates, at the human test stage, on asks the supervisor could not source, and
on the approve asks listed in section 11.
Killing the daemon mid-run and starting it again loses nothing and repeats nothing. The same flow
completes in dry run with zero tokens.

A ticket whose build contains a planted flaw is sent back to build by the review panel without
the human. `drover review` on a real PR produces a brief in which every finding points at a real
file and line, and nothing is written to the PR.
