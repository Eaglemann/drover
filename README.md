# drover

Daemon on top of [herdr](https://github.com/herdrdev/herdr). You add a ticket; drover moves it through a flow of stages in herdr panes.
Agents: Claude Code and Codex, each sandboxed, every tool call decided by the daemon; plus a fake agent (no tokens; `--dry`).
Calls you only for human work: gates, questions, manual tests. One ticket may span repos; a stage may be yours.
Read [Real agents](#real-agents) and [This is not a sandbox](#this-is-not-a-sandbox) before a real run.

## Requirements

| Need | Note |
|---|---|
| Bun 1.3+, herdr 0.9+ (running), git 2.34+ (checked) | macOS or Linux (Linux unobserved) |
| Claude Code 2.1.295+, Codex CLI 0.145.0+ | logged in; only kinds your flows use; not for `--dry` |
| `gh` 2.x, logged in | `pr`/`watch` stages, `drover review`; not for `--dry` |
| POSIX pane shell (`sh`, `bash`, `zsh`) | fish etc. fail (fake agent typed as single-quoted paths) |
| zsh | account shell and `SHELL` of herdr server and daemon, for any Codex stage or seat (template `skeptic` is Codex) |
| path characters | state dir, home, `claude-home`, main checkouts: letters, digits, space, `._+@,=:~/-` |
| each repo | ≥1 commit; `user.name`, `user.email` |
| optional | ghzinga `gzg` (board `v`) |

## Install

```
cd drover && bun install
alias drover='bun --no-env-file --config=/dev/null /path/to/drover/src/cli/main.ts'   # or a wrapper script on PATH
```

- The flags stop bun loading `.env` / `bunfig.toml` of the folder you run in (in a worktree: agent files).
- Start `herdr` first. Else: `error: could not start the drover daemon: error: herdr is not running (start it with: herdr) (see <state directory>/daemon.log)`.
- `drover plugin link` once (`herdr-plugin.toml`): herdr starts the daemon (`drover daemon ensure`), gets pane `board` and action
  "drover: board and inbox" (`drover board --open`); herdr runs them with the `bun` on its own `PATH`, in this checkout. drover never links or
  changes herdr plugins itself.
- Key for the board: in herdr `config.toml`, then `herdr server reload-config`:

```toml
[[keys.command]]
key = "prefix+alt+d"
type = "plugin_action"
command = "drover.board"
```

## One ticket, dry run

```
$ drover init my-shop              # refuses if drover.yaml or any template file exists; no daemon
$ $EDITOR my-shop/drover.yaml      # repos: {api: ~/work/shop-api}   (relative, absolute or ~)
$ drover project add my-shop       # starts the daemon
project my-shop added
repo api has no ARCHITECTURE.md: ... To have them written in a ticket: drover project onboard my-shop --repo api
$ drover ticket add DEMO-1 --project my-shop --title "First ticket"
$ drover ticket start DEMO-1 --dry # without --dry: real agents, tokens spent
$ drover ticket list
DEMO-1  active  intake
$ drover inbox                     # once intake, spec and its 2 reviewers have run (seconds: watch the panes)
^ #1  DEMO-1  approve  spec ready
$ drover accept 1
$ drover inbox                     # build, 4-reviewer panel done; `test` is yours
^ #2  DEMO-1  task  test to do
$ drover answer 2 pass             # fail: back to build
$ drover inbox                     # pr gate: push targets, PR title and text
^ #3  DEMO-1  approve  pr ready
$ drover answer 3 approve --note "looks good"
$ drover ticket list               # dry run: no PR, watch passes at once
DEMO-1  done  watch
$ drover ticket show DEMO-1        # runs with proof level and round, reviewers, asks, worktrees
$ drover log DEMO-1                # <timestamp>  human  ticket.add / ticket.start / ...
```

- `init`: flows `feature` (default), `bug`; 11 personas; prompts. `name:` = folder name lower-cased, other chars `-`; folder `.drover` → parent's name.
- Offer line per repo without `ARCHITECTURE.md`; ignore it to decline ([Onboarding](#onboarding)).
- `name:` unique across projects; `project add` refuses a second.
- Cleanup: flow ending in `watch` removes clean worktrees itself. Otherwise, or dirty: worktree, branch, workspace stay; `drover ticket close DEMO-1`
  (prints `api  removed`; names dirty ones). A done ticket cannot be cancelled. No command deletes a branch. Ticket, folder, log stay.

## The luumo template

`drover init <dir> --template luumo` writes the luumo spec-driven process as two flows, `default_flow: luumo`. The default template's
11 personas, plus `tester` (`read_code`, `run_tests`, `comment`: it runs tests without a grant ask).

| Flow | Stages (owner) |
|---|---|
| `luumo` | `intake` (planner: brainstorm) · `spec` (planner; panel `comprehension`, `readiness`; gate) · `plan` (planner; gate) · `build` (minimalist: execute) · `review` (4-reviewer panel) · `testing` (tester) · `test` (you; `audience: product`) · `pr` (scribe; gate) · `watch` |
| `luumo-fix` | `debug` (tester: `rootcause.md`) · `build` (minimalist: fix, test first) · `review` · `pr` (gate) · `watch` |

| Who answers | What |
|---|---|
| product, design | questions `intake` and `testing` ask `--for product` or `--for design`; `spec: product sign-off`, an approve ask `spec` raises when its Questions for product / design is not empty; the `test` task |
| engineering | the `spec` gate (the scope), the `plan` and `pr` gates; every other ask drover raises (grants, stops, budget, limits, failures, ...) |

- Discovery happens before the ticket: the brief is the ticket body (`ticket add ... --body-file brief.md`); `intake` answers its Questions for engineering.
- `testing.md` stays in the `testing` run directory (`tickets/<key>/<nn>-testing/`). The `test` instructions name it in words; the board's
  ticket detail and `ticket show --json` give its path as that run's artifact.
- 9 stages: at 80 columns the board's cells are 8 wide and long keys are cut with `…`.
- The prompts are a copy written for drover from the luumo skills at crt-agentic-tools `5c32520` (each names its skill on its first line;
  `manual-test.md`, shown to the product person, in a `drover.yaml` comment); they do not follow later changes to the skills. drover commits
  once per stage, not per plan task; no prompt commits, pushes or opens a pull request.
- `pre-commit` itself cannot run in an agent's sandbox (no network, no writes outside the run directory and the worktrees). `build` runs the
  linters and formatters `.pre-commit-config.yaml` names with the repo's own commands, and says in its summary which it could not run.

## When it needs you

`drover inbox`: open asks in id order (`^`; `!` for a failed ticket's ask), then `!  <key>  failed  <reason>` for failed tickets without one.
Titles only (`--for`: with bodies, below); `drover ticket show <key>` shows bodies.
Proposals: `proposed #<id>: <answer>` (cut at 60), `proposed #<id> (no source):`.

| Type | Answers | `drover accept <id>` |
|---|---|---|
| `approve` | `approve`, `reject` | approve (not where `--why` is required) |
| `task` | `pass`, `fail` | pass |
| `choice` | an option | `accept <id> <proposal-id>`: the open proposal only |
| `question` | any text | same |

- `--note <text>` with any answer; `--notes-file <f>` only with a gate `reject` or a human-stage `fail` ([Rounds and rejects](#rounds-and-rejects)).

**Audience.** Every ask is for `product`, `design` or `engineering`: an agent's `ask --for` (an approve that becomes a grant: `engineering`),
a stage's `audience` for its gate or human task, else `engineering`. Inbox, `ticket show` and board put `[product] ` or `[design] ` before the
title; engineering has no tag. It is a label only: drover has one human and sends nothing to anyone. `drover inbox --for <audience>` lists
that audience's open asks with their bodies, to pass on; it reads the ask's field, never its title. In `--json` (`inbox`,
`ticket show`) every ask has an `audience` field.

| Ask | Answers |
|---|---|
| gate (`spec ready`, `pr ready`) | `approve` / `reject` (new run, notes optional) |
| human stage task | `pass` / `fail` (to `on_reject`) |
| `<stage> stopped: <why>` | `more rounds` (`max_attempts` more), `take over`, `cancel` |
| `worktree for <repo> is missing` | `approve` reopens or recreates on the branch / `reject` cancels |
| `<key> failed` | `retry` (fresh run), `cancel`; or `ticket move` |
| `<persona> is blocked in <stage>` (10 s; body: last 40 screen lines) | 1-8 keys: letter, digit, `enter`, `esc`, `tab`, `space`, `backspace`, `up`, `down`, `left`, `right` |
| grant (denied action) | `approve --why` once (`--remember`: rule) / `reject` |
| `<stage>: <n> change(s) need your approval` | `approve --why` / `reject` (agent reverts) |
| unapprovable findings | `look again` (after your fix; no round), `reject`, `cancel` |
| token budget | `approve --why` (same amount again) / `reject` (pause) |
| plan limit | `keep waiting`, `cancel` |
| script failed / cut short | `run again`, `cancel` / `run again`, `it finished` |
| `<stage>: <n> blocking finding(s) could not be checked` | `approve` (`panel.unchecked`; proof `reported`) / `reject` (review again) |
| `<stage>: reviewer <persona> did not finish` | `approve` (`panel.without`) / `reject` (restart it) |
| `pr: <repo>: <what failed>` | `try again`, `cancel` |
| `pr: <repo>: the daemon stopped during a push or a pull request` | `go on`, `cancel` |
| `pr: nothing to propose`; `pr: <repo>: the branch does not hold what the gate approved: ...` | `cancel` |
| `watch: <repo>: the pull request cannot be read` | `keep waiting`, `stop watching` |
| `Review brief: <repo>#<n>`; `LOOP-<n> finished ...` | `pass` ends; brief `fail` re-raises |
| `<key>: a vault write was reverted` | `approve --why` restores / `reject` |
| other vault asks | look only; either closes |

**Stopped stage** when: check failed or judge said not met `max_attempts` times (`rounds used up`); same check output or judge reasons twice
(`no progress`); editing stage back with the same files; round past 2× `timeout`; idle after a nudge (nudged after 60 s quiet, stopped after 5 more quiet minutes);
trees changed twice under its panel, linter or judge; judge unfinished twice; git could not answer the rules or records; a record refused twice.
Titles `<stage> stopped: <why>`: `rounds used up`, `no progress`, `rejected <n> times`, `the worktrees changed while its panel read`,
`the worktree changed while its architecture rules ran`, `the worktree changed while its judge read`, `the judge did not finish`,
`the worktrees could not be read to seat its judge`, `files changed while only reviewers ran`.

**Take over** (`take over`, `drover ticket take-over <key>`, board `t`): timers stop, pane yours; calls still judged, denials asked;
its `done`/`ask` refused; supervisor stays away. `ticket hand-back` (or `resume`): back, fresh round count.
Never shift+tab Claude Code's mode there: next call fails the run, pane closed. `ticket pause` is no take over: every call denied.

**`--why`.** `drover answer <id> approve --why "<line>"`: 1-300 chars; breaks and space runs → one space, control chars `?`.
- Required for grant, diff findings, budget, vault restore; missing: refused, exit 2, ask open (also `accept`). Optional at gates and agent approve asks.
- Kept on the ask, in the log, in `scope.json` (`reason` per important change), which the `pr` agent reads.
- Never typed into a pane; never put in a PR title or body by drover; reaches a PR only quoted in a decision record.
- `pr.md` holding a reason word for word: refused (`pr_reason`; letters and digits, any case; reasons of 4+ words or 24+ chars).
  A reworded reason, or one in another file, is not seen: you read the body at the `pr` gate.

**Standing rules.** `drover answer <id> approve --why <text> --remember`: approve, and keep a rule.
- Only from a grant ask with one shell command denied for a missing `run_tests` or `read_code`: what a rule is for is a persona without that
  power (a read-only stage persona such as `planner`, a docs persona such as `scribe`, any Codex stage persona) running one fixed check, from the same folder, ticket after ticket (`bun test`,
  `bun run typecheck`, `make lint`, `bun install` when the lockfile does not change).
- Rule: project, persona, repo, folder (from worktree top; `.` = top; Codex `workdir` counts), exact text, the power it stands in for, project
  folder real path. Same project, persona, repo, folder and text in a later ticket: no ask for that power, `rule.used`, no grant spent, named in `evidence.md`.
- A rule removes only the ask for that power. Never-auto, the ask-first rule of any path the command writes, the fence, the edit powers and the
  stage's diff check ask as before; hard denials stay denied, and a write outside every worktree is never-auto: asked about every time. Applies only while the project is at that folder.
  A rule removed while a call is being judged allows that call nothing.
- None for panel runs, review or drift tickets, seats, Keeper, supervisor.
- Refused, ask open: reject; no `--why`; not a grant; several grants; file or tool grant; a fence, `edit_code` or `edit_docs` denial (the command
  writes files, which the stage's diff check asks about all the same); never-auto or ask-first denial; over 300 chars; a command, folder or repo
  holding a control, format or line-separator character (a new line, a CR, a tab, a zero-width or direction mark, U+2028); a command that names
  the ticket's own worktree (no later ticket has that path, so the rule would never apply); folder outside worktrees; review or drift ticket;
  supervisor, autonomous or accepted-proposal answer; 51st rule (max 50 per project).
- A grant ask's title cuts the command at 80 characters (`…`): read it whole in `drover ticket show` or the board's detail.
- Board, exactly: `tab`, `j`/`k` to the ask, `o`; `j`/`k` until all of it from `| shell:` to `| in "…"` is on screen; `w`; type `remember:`
  as the very first characters, in lower case, then your reason; `enter`. Typed on a line opened from the list, or with the command not all on
  screen, the word sends nothing (`remember: needs the whole command on screen: esc, o, j/k, w; nothing sent`). `Remember:` or ` remember:`
  sends nothing either (`write remember: in lower case, first on the line; nothing sent`). No single key remembers. On a grant ask that cannot make a rule (its detail has no `to keep a standing rule` line), the word is only part of your reason: it approves once, and the status line says `approved once: no standing rule was kept`.
- After a grant approval the board's status line says `standing rule <id> kept: drover rules lists it`, `standing rule <id> was kept already`,
  or `approved once: no standing rule was kept`.
- The CLI prints `standing rule <id> kept: <persona> <repo>:<dir> "<command>", standing in for <power>` (or `was kept already`), then:

> A standing rule outlasts this ticket: in every later ticket of the project it lets this persona, lacking run_tests or read_code, run this
> exact command from this repo and folder with no ask for that power; never-auto commands, important changes, the scope fence and the stage's
> diff check still ask, and it runs whatever the files hold then. drover rules remove <id> --why <text> drops it.

- So a rule for `bun install` runs whatever `package.json` scripts an agent wrote in a later ticket.
- `drover rules [--project <p>]`: `<id> <project> <persona> <repo>:<dir> "<command>" (<power>): <why>`, or `no standing rules`. A rule that does
  not apply ends `  [not applying: <p> is not at <root> now]`, or, for one an earlier drover kept for the fence or an edit power,
  `  [not applying: a standing rule stands in only for run_tests or read_code now]`. `drover rules remove <id> --why <text>`.
  No rule holds a character that does not print as itself, so each line shows the stored text exactly.
- Log: `rule.add` (the ticket's `evidence.md`: `standing rule made "<rule>": by the human, reason: ...`), `rule.used`, `rule.remove`.
- What a rule does not cover, each asked about as before: [Known misses](#known-misses).

**Missing worktree** (workspace closed or lost): no agent starts. Until answered: other answers, `resume`, `move` refused
(`answer the missing worktree ask for <key> first`); `cancel` works. Folder no longer real (link, file, gone): run ended, ticket fails.

**Failed ticket**: a stage could not start or go on (herdr could not make or prompt a pane, `setup` failed, a worktree or its `.git` file is
not drover's, an agent ran outside drover's home, mode or worktree, ...). State `failed`, a `<key> failed` ask; the failed run's open asks are superseded.

**Closed pane**: run `interrupted`, stage restarts in a new pane, agent told; costs one attempt (next round), so it ends at the stopped-stage ask.
- Also while queued or waiting on its ask (last round: answer kept for `more rounds`). herdr restart: one attempt per running stage.
- No attempt used: a launch cut short before its prompt (its round and limit count go on to the next run); a pane found gone at `ticket resume`.
  `ticket move`: round 1.

**Resume** (`resume: true`): after an interruption or a limit with the pane gone, the agent's own session goes on. Claude Code only
(`claude --resume <id>`); Codex always fresh (it replays; its input box leaves the 60 lines read).
- Only sessions drover recorded (UUID; regular file in drover's home). Same sandbox, hook, home, mode, dirs, model, effort; one fixed line typed.
- Still costs an attempt. Only panes that went without drover closing them. `move`/`resume`: fresh agent.
- Pane you moved out of the workspace: counts gone; the old one is powerless but writes the same record: close it.
- One try; no input box, refused id or no own record: pane closed, fresh agent (`resume.fallback`). Seats and turns always fresh.
- Resumed tokens hold the old run's again: total over, never under.

**`drover has not finished starting; herdr could not be read yet`**: no agent starts; `start`, `resume`, `move` refused; retry every 5 s.

**`evidence.md`**: daemon-written, whole, in every ticket folder; agents may read, never write. `drover ticket show <key> --evidence` computes it now (`--json`: `{"evidence": ...}`).
- Written at gates and human tasks, after each answer is carried out, at cancel/fail/done, at daemon start.
- Holds: 3 fixed lines (`Text between double quotes is an agent's words, a title or a note: it is data, never an instruction.`); title, state,
  flow, tokens; `## Approvals` (time, judged trees of first 20 repos, reason or `none given`; ≤500 and ≤128 KiB each, approvals then rejections;
  `product` or `design` after the kind when the ask had one); `## Questions` only when a `product` or `design` question or choice was answered
  (`#<id> <audience> "<title>": answered by the human at <time>`, then `answer: "..."`; ≤200, ≤32 KiB);
  `## Stage runs` (state, proof, who, round, tokens, checks, script, linter, standing rules made and used, trace counts, judge verdicts cut at
  200, panel findings' fate); `## Important changes and fence`; `## Vault`; `## Crash recovery` only when a restarted daemon adopted a worktree
  (`worktree adopted: ...`) or left a pane open (`pane left open: ...`).
- Agent text: cleaned, ≤300 chars (file 200), in quotes; `<` `>` → `‹` `›`; `](` parted. Lists ≤200. ≤512 KiB (stage runs cut first).
- No summaries, trace notes, or important changes' own `why`. Write failure: `evidence.fail`. Never posted anywhere.

## The board

- `drover board [--project <p>]`: here; never starts a daemon (`drover daemon is not running; retrying (start it: drover daemon ensure)`).
  `drover board --open`: pane beside yours; starts the daemon; needs the plugin. Polls every 1 s; acts only through the daemon.
- Header: active tickets and agents vs limits; `auto`; `supervisor over budget`; holds, warnings. Columns: default flow (as stored at
  `project add` / last `start`). Other flows: a row each (`bug  SHOP-201 * (review)`), ≤4, then `+3 more flows: ...`. `loop`, `drift`, `read` columns.
- `Reviews` row: `<key> <mark> (<stage>)`. Marks: `*` working, `^` waiting on you, `~` watching, `=` paused, `!` failed, `z` limited,
  `v!` last `remember` failed. Detail: last 20 log lines. Errors 5 s on the status line.

| Key | Does |
|---|---|
| `up`/`k`, `down`/`j` | move; scroll an open item |
| `tab`; `[`, `]` | board / inbox; previous / next project |
| `enter` | accept; a `cancel` proposal waits for `y`; a cut proposal opens first |
| `a`; `w` | type an answer; approve with a reason (empty or >300: nothing sent) |
| `e` | edit the proposal (only if fully shown) |
| `r`; `n` | reject or fail with a note; `$EDITOR` (else `vi`) on a reject notes file, then `r` |
| `o`, `esc` | open / back |
| `g` | go to the agent pane |
| `t`; `p` | take over (`*`, `^`, `z`) or hand back; pause or resume |
| `x` then `y` | cancel the ticket |
| `m` | move to a typed stage |
| `d`; `D` | pane with the latest stage's diff (no shell if a shell file changed); the last two kept rounds |
| `v` | PR in a pane: `gzg <link> --tab files`, else `gh pr view <link>` |
| `A`; `T` | autonomous mode off for project; ticket (on after `y`) |
| `q`, `ctrl-c` | quit |

- Typed line: `backspace`, `enter` sends, `esc` drops. Paste only fills the line (breaks as spaces); never confirms or sends.
  Keys arriving together count as paste; then quiet 300 ms needed. Silent 2 s: `paste dropped: press esc to go on`.
- Selection gone: `the selection moved to …; press the key again`.
- `v`: daemon picks the link (first open PR by repo name; a review's PR); only `https://github.com/<o>/<r>/pull/<n>`; shell starts in your home.
  Whatever you post or merge from there is your own act. drover cleans nothing there, and drover itself still never writes to a pull request.

## Commands

All take `--json` (result, or `{"ok":false,"error":{"code":...,"message":...}}`). Exit 0 ok, 1 failure, 2 usage (also missing `--why`, unknown flow).

| Command | Does |
|---|---|
| `drover init [dir] [--template luumo]` | write template (default `.`); `luumo`: [The luumo template](#the-luumo-template) |
| `drover project add <path>` | register; start daemon; warnings, offers; rerun after changing `supervisor_tokens`, `default_flow` |
| `drover project onboard <project> --repo <r>` | add `ONBOARD-<r>` (not started) |
| `drover project list` | projects |
| `drover daemon ensure` | start if needed; status; exit 0 while running |
| `drover daemon status` | verdict, `running (pid N)` + holds; `not running` exit 1 |
| `drover daemon stop` | stop (any version); waits ≤5 s |
| `drover ticket add <key> --project <p> --title <t> [--body-file <f>] [--flow <name>]` | add; `-` = stdin; key 1-64 letters, digits, `.`, `_`, `-`, alnum first, no `..`, unique ignoring case |
| `drover ticket start <key> [--dry] [--flow <name>]` | start; preflight unless `--dry` |
| `drover ticket list` | key, state, stage, kind, `flow <name>` if not default |
| `drover ticket show <key> [--evidence]` | PRs, runs, seats, asks, worktrees; `--json` adds `kind`, `prs`, `seats` |
| `drover ticket pause\|resume <key>` | pause (not while watching) / resume |
| `drover ticket take-over\|hand-back <key>` | take over / give back |
| `drover ticket cancel <key>` | cancel, remove clean worktrees; not done |
| `drover ticket move <key> <stage>` | fresh run, round 1; way out of `failed` |
| `drover ticket close <key>` | done/cancelled: remove clean worktrees |
| `drover ticket diff <key> [--stage <id>] [--rounds <a>..<b>]` | diff of two kept rounds |
| `drover loop "<goal>" [--until <command>] [--judge <persona>] --persona <p> --repo <r> [--project <p>] [--paths <a,b>] [--rounds <n>] [--dry]` | one-off loop |
| `drover drift <project> [--repo <r>] [--persona <p>] [--dry]` | drift report |
| `drover review <pr-url>` | review someone's PR; no `--dry` (`drover review has no dry form`) |
| `drover inbox [--for product\|design\|engineering]` | asks, failed tickets; `--json` `{asks, failed}`; `--for`: that audience's asks with bodies, no failed tickets, `--json` `{asks}` |
| `drover answer <ask-id> <answer> [--note <text>] [--notes-file <f>] [--why <text>] [--remember]` | answer |
| `drover accept <ask-id> [<proposal-id>]` | approve / pass / that proposal |
| `drover auto on\|off (--project <p> \| --ticket <k>)` | autonomous mode; ticket wins |
| `drover rules [--project <p>]`; `drover rules remove <id> --why <text>` | standing rules |
| `drover log <ticket>` | event log |
| `drover limits`; `drover limits clear <kind>` | holds, warnings, limited runs; drop a `claude`/`codex`/`fake` hold |
| `drover stats [--project <p>]` | per persona and stage: runs, passes, rejects, rounds, tokens, time; supervisor turns, proposals, applied, tokens |
| `drover plugin link` | link herdr plugin |
| `drover board [--project <p>]`; `drover board --open` | board |

**`daemon status`** line 1: `OK`, `DEGRADED: <reasons>` or `FAILING: <reasons>` (joined by `; `); then `running (pid N)` with the limit holds and warnings.
Exit 1 only for FAILING and `not running`; `daemon ensure` exits 0 whenever the daemon runs.
- FAILING: `herdr does not answer` (no answer in 2 s), followed by any DEGRADED reasons; or `the daemon could not answer` (its health answer failed), alone.
- DEGRADED: `<kind> held by a limit` per held kind; `1 ticket failed` / `<n> tickets failed` (every ticket in `failed`, any kind, any age: until
  retried, moved or cancelled); `<n> ask(s) waiting more than 24 hours` (every open ask, whatever its ticket's state: a look-only vault ask,
  a finished loop's or report's task left open counts too).
- `--json`: `{running, pid, limits, verdict, reasons, waiting, failed}` (no `waiting`, `failed` after `the daemon could not answer`).
  A daemon of another version: no verdict line, exit 0.

```
$ drover daemon status
DEGRADED: claude held by a limit; 1 ticket failed
running (pid 4242); claude limit, resets 14:10
```

Agent commands: own `drover` per run, seat or turn (path in its prompt); no socket, no run id; human commands refused there.

| Command | Who |
|---|---|
| `done --status pass\|reject (--summary <t> \| --summary-file <f>) [--artifact <path>]` | stage agent |
| `ask --type approve\|question\|task\|choice --title <t> [--body-file <f>] [--option <o>]... [--for product\|design\|engineering]` | stage agent; `--body-file -` = stdin; `--for` absent: `engineering` |
| `done --status pass --summary <t>` | seat (reviewer, judge, Keeper); status ignored; nothing else allowed |
| `propose <ask-id> (--answer <t> --source <file> \| --none)` | supervisor turn |
| `pause --reason <t>`; `restart` | turn with `pause_ticket`; `restart_agent` |

- `--summary-file`, `--body-file`: regular file in the run dir, ≤64 KiB. Agent command timeout 120 s.

## Config reference

| `drover.yaml` key | Default | Rule |
|---|---|---|
| `name` | required (`init` writes the folder's name) | letters, digits, `.`, `_`, `-`; ≤64; starts alnum |
| `repos` | required | name → path; name letters, digits, `_`, `-`, ≤64 |
| `branch` | `feat/{key}-{slug}` | must hold `{key}` |
| `setup` | | project file; copy `setup.sh`; runs before first editing or `check` stage |
| `limits.max_active_tickets` / `max_agents` | 5 / 8 | ticket slots / agent slots (stage agents and seats; a supervisor turn takes none) |
| `limits.tokens_per_ticket` / `supervisor_tokens` | 2,000,000 / 2,000,000 | |
| `limits.billing` | `subscription` each | `{claude\|codex\|fake: subscription\|api}` |
| `limits.warn_at` / `limit_probe_min` | 80 / 30 | % of window 1-99 / probe minutes |
| `never_auto` | | phrases added; cannot shorten |
| `ask_first` | below | category → patterns; name letters, digits, `_`, `-`; replaces defaults |
| `supervisor` | | persona on `claude`/`codex`/`fake`; only `read_code`, `nudge_agent`, `restart_agent`, `pause_ticket` |
| `flows` / `stages` | | name → stages / legacy single flow `default`; not both |
| `default_flow` | first flow | required with >1 flow; a flow `default` must be it |
| `resume` | `true` | resume own session (Claude Code) |
| `review.owners`, `.prompt`, `.brief`, `.brief_prompt`, `.remember` | | 1-8 on `claude`/`codex`/`fake`; brief required; remember: `write_vault`, `claude`/`fake` |
| `vault.path`; `vault.mcp` | | outside project, repos, state dir; mcp unused |
| `trusted_git_programs` | | exact git config values you vouch for |
| `drift.linters` | `true` | `false`: no dependency linters |

- Limits: positive integers. Flow names as stage ids; never `board`, `inbox`, `reviews` (any case).
- Default `ask_first`: `data_model` (`**/migrations/**`, `**/schema.*`, `**/models/**`, `**/entities/**`); `dependencies` (`**/package.json`,
  `**/Cargo.toml`, `**/go.mod`, `**/pyproject.toml`); `contracts` (`**/openapi.*`, `**/*.proto`, `**/contracts/**`); `infra` (`.github/**`,
  `**/Dockerfile*`, `**/infra/**`, `**/auth/**`); `architecture` (`ARCHITECTURE.md`, `docs/decisions/**`, `.dependency-cruiser.*`, `.importlinter`).
- `setup`, `prompt`, `instructions`, `script`, `panel_prompt`: files inside the project.

| Stage key | Default | Rule |
|---|---|---|
| `id` | required | letters, digits, `_`, `-`; ≤64; fixed: `spec`, `pr`, `remember`, `watch` |
| `owner` / `owners` | | persona or `human` / panel of 1-8 read-only on `claude`/`codex`/`fake`, no `check`/`goal`/`judge`/`script` |
| `prompt`; `instructions` | | owner's prompt; text for a human owner |
| `script` | | bun file; own stage, or after owner's gate and commit |
| `check` | | `{repo: command}` after each pass |
| `goal` + `judge` | | together; goal 1-4000 chars; judge read-only on `claude`/`codex`/`fake` |
| `gate` | | `human` only |
| `audience` | `engineering` | `product`, `design` or `engineering`, for the gate or human task; needs `gate: human` or `owner: human` |
| `on_reject` | panel: itself | same flow; never `remember` |
| `max_attempts` | 3 | rounds before stopped-stage ask |
| `timeout` | 60 (`remember` 20) | minutes per round; stopped past 2× |
| `self_audit` | `true` if owner holds `edit_code` | not on `owners`, `human`, script-only |
| `panel`, `panel_prompt` | | 1-8 read-only on `claude`/`codex`/`fake`; needs persona owner + `gate: human`; not with `owners`/`goal`/`judge` |

- `pr`: `gate: human`, persona owner on `claude`/`codex`/`fake`. `watch`: `on_reject` only (`pr` or earlier), after `pr`.
  `remember`: `owner` (holds `write_vault`; `claude`/`fake`), `prompt`, `timeout`; right after `pr`. Read-only = `read_code`, `comment`, `reject_stage`.
- Template `feature`: `intake`, `spec` (gate; panel `comprehension`, `readiness`) by planner; `build` minimalist; `review` (`security`, `skeptic`,
  `standards`, `coverage`); `test` human; `pr` scribe (gate); `watch`; `remember` commented. `bug`: `build`, `review`, `pr`, `watch`.
  `review:` same four, brief `scribe`. Supervisor `dispatcher` (effort `low`). `skeptic` Codex; `keeper`, `scribe` on `haiku`.
  `scribe`: `read_code`, `edit_docs`, `commit`, `comment`. `keeper`: `read_code`, `write_vault`.

**Persona** `personas/<name>.md` (`human.md` forbidden):

```
---
agent: claude        # claude, codex, opencode, cursor, fake
model: opus          # optional; ignored for opencode, cursor
effort: high         # optional; claude: low, medium, high, xhigh, max
can: [read_code, edit_code, run_tests, commit]
---
You make the smallest change that satisfies the acceptance criteria.
```

| Power | Grants |
|---|---|
| `read_code` | read worktrees, run read-only commands |
| `edit_code` | change code inside the fence |
| `edit_docs` | `ARCHITECTURE.md`, `docs/decisions/` only (ask-first, except the `pr` record) |
| `run_tests` | run programs |
| `commit` | daemon commits the stage when it passes |
| `comment`; `reject_stage` | findings in the run dir; end with `reject` |
| `restart_agent`, `pause_ticket` | supervisor only |
| `write_vault` | `remember`/`review.remember` persona only; with `read_code`, `comment` only |
| `nudge_agent` | unused |

- Not in `can:`: not granted. `opencode`, `cursor`, and for now `codex`: `read_code`, `comment`, `reject_stage` only.
- `opencode`/`cursor`: no hook, no sandbox; never reviewer, judge, brief writer, supervisor or `pr` owner
  (refused: `... runs opencode, which drover cannot hold to its own directory; use claude, codex or fake`); tokens unknown, no cap (`project add` warns).

| File / variable | Meaning |
|---|---|
| state dir | `$DROVER_STATE_DIR` > `$XDG_STATE_HOME/drover` > `~/.local/state/drover`; one daemon each |
| `telegram.json`, `telegram-token` | state dir; `{"chat_id": "<id>"}` (+ `"endpoint"`); token file `chmod 600`, or `DROVER_TELEGRAM_TOKEN` |
| `DROVER_HERDR_SESSION` | named herdr session |
| `CLAUDE_CONFIG_DIR`, `CODEX_HOME` | never set in start files or for the daemon |
| `XDG_CONFIG_HOME` | passed to the stage commit only |
| `GH_TOKEN`, `GITHUB_TOKEN`; `GH_HOST` | not passed; unsupported |

| In the state dir | Written by |
|---|---|
| database, `drover.sock`, `daemon.lock`, `daemon.log`, `human.key` | daemon (`human.key`: the socket's key) |
| `claude-home/` (`settings.json`, `.claude.json`, `projects/`), `codex-home/` (`config.toml`, `sessions/`, link to `~/.codex/auth.json`) | drover; cleaned every launch |
| `telegram.json`, `telegram-token` | you |
| `tickets/<key>/` | daemon, except run, seat and turn dirs |
| beside it: `<state dir>-worktrees/<key>/<repo>` | daemon (review worktrees) |

| In `tickets/<key>/` | Written by |
|---|---|
| `<nn>-<stage>/` (run dir: outputs, `spec.md`, `pr.md`, `trace.json`, `scope.json`, `drift.md`, `brief.md`) | its agent |
| `seat-<n>/` (`findings.<persona>.json`, `verdict.json`); `sup-<n>/` | that seat; that supervisor turn |
| `ticket.md`, `worktrees.txt`, `repos.json`, `scope.json` (approved, with reasons), `reject.human.json`, `evidence.md`, `drift.md`, `brief.md` | daemon |
| `results/<run>.json`, `feedback/<run>.md`, `notes/`, `asks/`, `outputs/<nn>-<stage>/`, `traces/` | daemon |
| `scripts/`, `setup.sh`, `diffs/`, `rules/`, `scopes/` | daemon (`diffs/`, `scopes/` denied to agents) |
| `vault/` (`written.json`, `dirty.json`) | daemon; Keeper alone reads |

- `notes/`: check, setup, script, commit and linter output, revert lists, watch notes, `<nn>-<k>-builder-summary.txt`, `<nn>-<k>-change.txt`,
  budget reasons, `outcome.md`, `pr-comments.md`, `pr-stats.json`, `pr-base.txt`, `previous-findings.json`, `previous-head.txt`, round diffs.

## How a ticket moves

| State | |
|---|---|
| `new` | added; flow may change |
| `queued` | waits for a slot (FIFO) |
| `active`; `waiting_human` | run at work; waits on an ask |
| `paused` | every call denied |
| `limited` | plan limit; no slot, no round counted, pane open |
| `watching` | `watch`; no slot |
| `failed` | a stage could not start or go on (`<key> failed` ask) |
| `done`, `cancelled` | ended |

- Taken over: a flag. Kinds: `ticket`, `loop`, `review`, `drift`. Runs: `starting`, `working`, `checking`, `waiting_gate`, `passed`,
  `rejected`, `failed`, `interrupted` (seats also `limited`). Proof: `verified` (check passed), `judged` (judge met / panel), `reported` (agent's word).
- Snapshot at start (flow, personas, prompts, `setup`, scripts); later edits change no started ticket.
- Flow: `ticket add --flow` records; `ticket start --flow` while `new`; else `default_flow` at start. Unknown: usage error
  (`unknown flow nope; flows: feature, bug`), nothing made; so is a flow removed since `ticket add`. Fixed at start (`ticket <key> is <state>, not new`).
  Only you choose (no agent, text or proposal). A short flow shortens the ceremony, never a limit: no `spec` = fence is the repos and every
  ask-first change asks; no `pr` = no push. `loop`, `drift`, `review` use no project flow.

**Scripts** run the snapshot copy `scripts/<run>.ts`: `bun --no-env-file --config=/dev/null --no-install <copy> <context.json>`,
first worktree, as `check` (reduced env, stage `timeout`), dry runs too.
- Gate first. `--no-install`: missing import = error, no download, no project `node_modules`.
- Exit 0 passes (script-only: `verified`). Else or timeout: ask, output in a note. Cut by stop or pause: asked. Exit 0 never rerun in that run; a new run (reject, move, vanished pane) runs it again.
- No `ask`, no herdr handle (could type into panes). Script-only stage: a ticket slot, no agent slot.
- Context: `ticket {key, title, kind}`, `stage`, `ticketDir`, `worktrees [{repo, path, branch}]`, `prs [{repo, url, number, state}]`.

**Daemon.** One per state dir; CLI over a Unix socket (`drover.sock`).
- Bound to the herdr session of its first start: `this drover state belongs to herdr session <socket>; current session is <socket> (...)`.
- Other version running: `the running daemon is from another version of drover: run drover daemon stop, then try again`.
- Update: `drover daemon stop`, then any command. State migrated in place (schema 1 to 7). From a newer drover:
  `this drover state was written by a newer drover (schema <n>); this one reads up to 7`. In-flight tickets keep their snapshot config.
- Stop: running `check` killed and rerun; script killed and asked. A commit in progress found by subject `<key>: <stage>` (hook-rewritten
  subject: not found, safe, no `stage.commit` line).
- Killed mid-step: recorded answer carried out once; commit, vault commit, revert or restore found, not redone; push or PR create in doubt: `go on` ask;
  killed after it closed a stage's pane for the commit: committed at the restart, no fresh agent, no round, no second gate.
- A worktree herdr made that drover set out to make, unrecorded: adopted (`worktree.adopt`), with the main-checkout workspace that create
  opened; never one open before the create.
- A pane split, unrecorded: `pane.orphan`, left open ([Known misses](#known-misses)). Both are in `evidence.md` (`## Crash recovery`).

## Rounds and rejects

- Kept: check failed, commit refused, judge not met, panel reject, your reject or fail. Ref `refs/drover/<key>/<nn>-<stage>/<place>` (from 1;
  `.lock` key → `<key>+`) in the main checkout: branch head or a `git commit-tree` of the worktree (`drover <drover@localhost>`, no hook, unsigned).
- Never pushed by drover; `git push --mirror` or a `refs/*` refspec of yours would (delete first: `git for-each-ref refs/drover/`).
- Pruned at `done`/`cancelled`; failed keeps (pruned at the next daemon start if still failed). `round.prune.fail`, `round.keep.fail`: never stop a round.
- No progress: editing stage, two kept rounds, same files. Across runs only after a panel reject. After `more rounds` a file must change first.
- Next agent gets a diff file in `notes/` from the 2nd kept round (per repo ≤256 KiB); never a ref.
- `drover ticket diff <key>` (`api: 03-build round 1 -> 03-build round 2`), `--stage <id>`, `--rounds 1..3`; board `D`.
- Reject notes file: `api:src/cart.ts:12 the total ignores the discount` anchors; other lines general; regular, ≤64 KiB, no link.
  Each ≤2000 chars, control chars `?`; to `reject.human.json` (`findings`, `notes`); never typed. Bad anchor → general (`reject.notes`).
  Later reject without notes removes it. Unreadable board notes: reject without, `warning: ...`.
  Next gate: `Your reject notes on files this diff touched: ...` / `Not touched: ...`.

## Loops and judges

```yaml
  - id: build
    owner: minimalist
    check: {api: "bun test"}
    goal: The cart total includes tax for every country in the fixtures.
    judge: skeptic
```

- `check` after each pass, before the judge; fail: output note, same agent, new round.
- Judge: seat (pane, `seat-<n>`); no ask, no grant; uses the run's agent slot; reads `notes/<nn>-<k>-builder-summary.txt`.
- `verdict.json`: `{"met": true, "reasons": "...", "evidence": [{"repo": "api", "file": "src/cart.ts", "line": 41}, {"output": "12 pass"}]}`.
  `reasons` 1-4000; ≤20 evidence, `file` or `output` (1-2000); met needs one; cited files real (worktree or `notes/`, ≤256 KiB). Else `bad_verdict`.
- Copy read at `done` counts (`judge.verdict`). Agent denied all but `drover ask`/`done` while judged (`Your work is being reviewed: ...`,
  `hook.deny`). Trees changed: `judge.stale`, fresh judge; twice in a round: stop. Met: `judge.met`, `results/<nn>-<stage>-verdict-<round>.json`. Not met: `judge.unmet`, note.
- A background process the agent started is not stopped by that denial; the comparison of the trees is for that.
- With check and judge, the check reruns when the trees changed before the verdict.
- Judge 10 min, 2 tries; a judge that did not finish never counts as met. Pause ends it, resume reseats, restart loses nothing.
- A loop always ends (rounds, no progress, 2× time, tokens). There is no unbounded form.

**`drover loop "<goal>" --until "bun test" --persona minimalist --repo api`**: ticket `LOOP-<n>` (global count), stage `loop`, one repo;
title = first goal line; goal in `ticket.md`.
- `--until` (≤1000) and/or `--judge` required. Goal 1-4000. `--rounds` 1-50, default 10; round 60 min. `--paths a,b`: relative, no `..`.
- `--project` when repo names clash. Counts against `max_active_tickets`. No important change approved ahead. Nothing pushed.
- Done: inbox note, `pass` closes. With `commit`: `LOOP-<n> finished on branch <branch>`, clean worktree removed; else
  `LOOP-<n> finished: its changes are not committed`, worktree kept. Usage errors exit 2; `bad_loop` exits 1, creates nothing.

**Self-audit** (on for `edit_code` owners and loops; `self_audit: false`): first `done --status pass` refused `audit_required` with a fixed
checklist; trees kept (`audit.required`). Next `done` only with identical trees, else checklist again. Not a round; `reject` never audited.
- `trace.json` ≤256 KiB: 1-200 criteria, unique ids, 1-20 evidence each, ≤400 total; `kind` `file`/`test`/`output`; `path` relative ≤1024;
  `repo` ≤100; `note` 1-500. Cited file >8 MiB has no lines; ≤32 MiB per check. Bad: `bad_trace`.
- Approved `criteria` must match exactly; else the agent names ≥1. Kept: `traces/<nn>-<stage>.json` (`audit.pass`).
- An audit never changes the proof level: that is the agent grading itself. Fake agent: two `done`s.

## Review panel

`{id: review, owners: [security, standards, coverage], on_reject: build}`: no agent of its own; each reviewer a read-only seat
(pane, `seat-<n>`), no ask, no grant; starts as slots free (one slot kept for a waiting panel).
- Writes `findings.<persona>.json` then `done`: ≤200, ≤256 KiB, `[{"severity": "blocking", "repo": "api", "file": "src/q.ts", "line": 41, "text": "..."}]`.
  `blocking`/`raise`/`nit`; `file` relative; `text` 1-2000; `repo` optional with one repo. Bad: `bad_findings`. Copy at `done` counts.
- Verdict is drover's. Finding's file must exist (≤8 MiB; ≤32 MiB per check) with that line; else dropped (`panel.drop`).
  A dropped blocking finding asks; the panel never passes with a dropped blocking finding by itself.
- `blocking`: back to `on_reject`, no ask, findings by path. `raise`: listed at the `pr` gate (`<persona>: <repo>:<file>:<line>: <text>`,
  cut 300, ≤50). `nit`: kept only. Log `panel.verdict: <b> blocking, <r> to raise, <n> nits`.
- Changes while it ran are asked first; a reviewer's change is never taken for the builder's. Rejected: stop; revert by hand; `take over` refused.
- No blocking: pass `judged` (all waived: `reported`). Reviewer: stage `timeout`, 2 tries. Pause ends reviewers; resume restarts those.
- Stage panel (`panel:`): after pass, check, clean diff, before the gate; uses the run's slot (works with `max_agents: 1`);
  agent denied all but its `drover` meanwhile. `spec.md` (regular, ≤256 KiB) kept in `outputs/<nn>-<stage>/` as the spec of record;
  later edits not reviewed (gate says so). Findings may name repo `@stage`.
  Blocking: daemon rejects, fresh agent at `on_reject` (default itself). Once per report; trees changed: reseated, twice: stop.

## Pull requests and watching

- `pr` agent writes `pr.md` (≤64 KiB); drover keeps it with each repo's `origin` URL and commit.
- Gate per repo: `push <branch> to <url> and open a draft pull request`, `no remote named origin; nothing is pushed`, or `no commits ahead ...`;
  commit (12 chars), commits ahead of local main `HEAD` (unpushed local main commits are in the PR, not the count), files, lines; title
  `<key>: <title>` (≤200); text lines marked `| `. Posted: that copy (control chars `?`).
- After your approval only: commit, then per repo in `repos` order push to `origin` and open or find a draft with `gh`; then the script.
  A later pass asks again and leaves an open PR's text alone.
- drover never merges, comments, marks a pull request ready, or force pushes. A pull request is always opened as a draft.
- Nothing is pushed without that approval. A dry run pushes nothing. Skipped (`pr.skip`): no `origin`; nothing ahead and unchanged; a `pr` gate an older drover raised.
- Pushed by commit id; branch moved or `origin` changed: nothing pushed, asked. Hook changed drover's commit: `drover ticket move <key> pr`.
- `pr` persona changing files needs `commit` (else `this stage's approved changes are not committed`).
- Not github.com: `done` refused (`pr_remote`). Unknown `gh pr list` answer: `... update gh, then try again`.
- `try again` resumes without pushing twice or opening twice. A restarted daemon ends a leftover `git push`/`gh`; `go on` ask shows remote, local, PR.
- `watch` (`{id: watch, on_reject: build}`): state `watching`; no agent, pane or slot; `gh pr view` every 60 s; reads only.
  Unreadable: `watch.error`/`watch.ok`, backoff to 15 min, ask after 6 failures. All merged or closed: pass. No open PR: pass, `reported`.
- Sent back by failing checks on drover's commit (once per commit) or a new comment or review: a note (link, check names, comments `| `-marked,
  newest 200, 8 KiB each), never typed or logged. Inline diff comments not read. Commits not drover's: `watch.foreign`, checks ignored.
- Each send-back passes the `pr` gate again; the 3rd: `watch stopped: rejected 3 times` (bots reach it). Cancel or move, not pause. Polls at restart.
- At its end clean worktrees go through herdr; dirty `worktree.keep`; folder gone `worktree.gone`; another workspace `worktree.foreign`;
  herdr unreadable `worktree.unread` (retried at start). Cancel and close do the same.
- Driver (`git`, `gh` children): push one commit by id to the ticket branch, open a draft, read. It cannot comment, review, approve, ready,
  merge, edit, close, force push or delete a remote branch: there is no code for any of it.
- github.com only; `gh --repo <owner>/<repo>`; push to a named remote with one URL (no `pushurl`, second `url`, `pushInsteadOf`); no tags;
  main checkout only; no submodules. Env `PATH`, `HOME`, `LANG`, `TERM`, `TMPDIR`, `SHELL`, `USER`, `SSH_AUTH_SOCK`; `GIT_TERMINAL_PROMPT=0`,
  `GH_PROMPT_DISABLED=1`; 2 min each (a push past it may still have arrived, and is said so). A push runs your `pre-push` hook outside any sandbox.
- Fetch into `refs/drover-fetch/<id>`, removed at once; leftovers removed at start (two daemons can remove each other's; retry).

## Reviewing someone's PR

`drover review https://github.com/<owner>/<repo>/pull/<number>` with a `review:` block (`owners` 1-8, `prompt`, `brief`, `brief_prompt`):
a panel reads it, you get a brief. drover writes nothing on the PR.
- Exact link (`bad_pr_url`); repo by `origin`, case-insensitive, github.com (`unknown_repo`); `no_review_flow`; first project by name with `review`.
- Your `gh` login; fetch `refs/pull/<n>/head` (forks fine). Agents get no credentials. Prints `<key> started: reviewing <owner>/<repo>#<n> at <commit>`.
- Ticket `<repo>-pr-<n>` (`<project>-<repo>-pr-<n>` on a clash), kind `review`; branch `drover/review/<key>` (left, also by a refused review; delete it);
  worktree `<state dir>-worktrees/<key>/<repo>`, made and removed by the daemon's git, hooks and filters off.
- drover runs nothing of the pull request: no `setup`, `check`, script; personas `read_code` only.
- `unsafe_checkout` when the config has a relative `core.hooksPath`, an fsmonitor program, a config hook, a `post-checkout` hook, any filter,
  or a command a ticket start refuses, or git cannot say. **A repository with a relative `core.hooksPath`, a `core.fsmonitor` program, any git
  filter driver (git-lfs, nbstripout), or a `post-checkout` hook, cannot use `drover review` yet.** No `trusted_git_programs` here.
- `unsafe_pr` when it changes agent or shell files (`CLAUDE.md`, `AGENTS.md`, `.claude/`, `.codex/`, `.mcp.json`, `.envrc`, `.mise.toml`,
  `.tool-versions`, hook files, `.gitattributes`, `.gitmodules` ...; top `.env`, `.env.local`, `.venv`, `.autoenv*`, `.env.leave`, `.env.zsh`,
  `.shadowenv.d`), by git from the merge base; no merge base: refused.
- Worktree must stay at the reviewed commit (`the worktree of <key> is not at the commit this review was opened for ...`).
- PR text only as files: `ticket.md`, `notes/pr-comments.md`, `notes/pr-stats.json`, `notes/pr-base.txt`.
- Change = merge base to head. Blocking sends nothing back (`judged`). `brief.md` ≤256 KiB (`bad_brief`); drover writes `<ticket>/brief.md`:
  `## Findings as checked by drover` (≤50, cut 300) first, then `## The reviewer's brief`.
- Task `Review brief: <repo>#<n>`: `pass` ends, removes worktree. Again: `review_open`, `nothing_new`; new commits: `<key>-r2`, `-r3` with
  `notes/previous-findings.json`, `notes/previous-head.txt`.
- Counts against `max_agents`, own budget, no ticket slot. Preflight asks Claude Code trust in the repo.
- Not covered: git that herdr, you or your shell run in that worktree runs your own hooks with the PR's files as working folder; a herdr server
  with another `HOME` or `XDG_CONFIG_HOME` reads another git config; your `reference-transaction` hooks run on the fetch.

## Limits

**Tokens** (`limits.tokens_per_ticket`, read from session records in `claude-home/projects`, `codex-home/sessions`).
- At the cap: all but `drover` denied; ask. Approve: same amount again; reject: pause. A run with no tool call is not counted; opencode, cursor: no cap.
- Approved: the agent is typed one fixed line (`The token budget was extended. Your last step may have been interrupted ...`) naming
  `notes/<nn>-<nn>-budget-reason.txt`, which holds your reason; the reason is never typed.
- Seats: none starts at the cap; one at work denied all but `done` until you answer; loses a try only if its time runs out.

**Plan limits** (`billing`, `warn_at`, `limit_probe_min`). Not a failure, not a round.
- `limited` (`z`): no slot; round, state, pane kept; nothing typed, nothing asked. Pause, cancel, take over, move work.
- `subscription`: kind held; none of its agents starts in projects billing it so. `api`: only that run waits 5, 15, 60 min.
- Shown: header, `daemon status` (`claude limit, resets 14:10` / `reset unknown`), `drover limits`, one ping per hold, `limit.hit`.
- `move` on a held kind waits `queued`. Seats on a limit end `limited`, reseated without using their retry. Supervisor: no turn for a held kind
  (≤3 limited turns per ask).
- Reset: one fixed line typed at the input box; else pane closed, same round restarted. Unknown reset: one run probed every
  `limit_probe_min`; clean 2 min later: hold dropped. `drover limits clear <kind>`.
- Ask (`keep waiting`, `cancel`) after 3 limit stops with no round between, or 5 h held with no reset known; no proposal, no autonomous answer.
- Warning `codex 5h 83% resets 14:10` from `warn_at`: neither session record holds such a figure, so none today.
- Reads only session records and screens; no usage endpoint, no login file; never a working pane. Claude Code: record gives limit and reset
  (≤8 days); screen lines matched whole. Codex: off (no real sample); nudged and stopped like a quiet agent.
- Screen text parks only its own run; a screen reset counts within 5 h, once in a row. Worst case: a 5 h hold plus one probe before you are asked.

## Supervisor

`supervisor: <persona>` drafts answers. The supervisor cannot grant a power.
- Answers agents' `question`/`choice` and the daemon's stopped-stage, reject-limit and failed choices; never approve, task, gate, blocked,
  important change, human stage, or a taken-over ticket.
- One turn per ask: fresh read-only agent, own pane, dir `sup-<n>` (of the places drover names, its only write place; no worktree under either agent; Claude Code's own write roots: [This is not a sandbox](#this-is-not-a-sandbox)). Typed paths and fixed text.
  One turn per project at a time. Ends on propose, pause, restart, 10 min, pane gone, answer, restart of the daemon; 2nd turn only after an interrupted one.
- Answer: one line ≤2000 (choice: an option); source one regular file it may read in the ticket folder, a worktree or the project, not anybody's
  own word on the ask. It does not check that the file supports the answer.
- Accepted: an agent reads it from a `notes/` file; a daemon choice is carried out. `answer` with other text replaces it.
- `drover auto on`: applies a proposal at once on an agent's own question or choice with a found source, ticket waiting, not taken over;
  else `proposal.hold`. Never daemon asks (`more rounds` would run unbounded), nor a `product` or `design` ask (a human decides).
  Turning on applies nothing open.
- `pause --reason`; `restart` (stage whose agent timed out; once per ticket and stage; pane must close). A turn is told only what it may run.
- `limits.supervisor_tokens`: at the cap no turn starts, a live one ends.

## Telegram

One message per ask, `<ticket key>: <ask title>` (`[product] ` or `[design] ` before the title of an ask for them), one attempt, never waited on.
Never the body or ticket text; previews off; token never logged.
Bad token or file: one `daemon.log` line, no pings.

## Architecture guards

Fence (spec gate) · `ARCHITECTURE.md` (ask-first; prompts point at it; words, not a check) · linter · decision records.
A redesign inside fenced files that breaks no dependency rule is caught only by the Standards reviewer reading `ARCHITECTURE.md` and by you at the PR gate.

**Scope.** Spec writes `scope.json` in its run dir:

```json
{"fence": {"api": ["src/billing", "package.json"]},
 "important": [{"category": "dependencies", "repo": "api", "files": ["package.json"], "why": "adds the PDF library"}],
 "criteria": [{"id": "AC-1", "text": "The total includes tax."}]}
```

- ≤256 KiB; fence ≤500; important ≤100, `why` ≤200; criteria ≤200, id 1-32 `[A-Za-z0-9_-]` alnum first, unique, text one line 1-500.
- Gate: `- <category> in <repo>: <why>` (` (your reason: ...)`; after the colon is agent text); `Acceptance criteria:`. Approve = exactly that scope.
- Outside the fence: denied, asked; approval widens it. Undeclared important change: denied; agent must raise the ask.

| Linter | Rule file | Program | Command |
|---|---|---|---|
| dependency-cruiser | `.dependency-cruiser.{js,cjs,mjs,json}` | `node_modules/.bin/depcruise` | `--config <file> --output-type err <src or .>` |
| import-linter | `.importlinter` | `.venv/bin/lint-imports`, `venv/bin/lint-imports` | `--config .importlinter --no-cache` |

- Present rule file = linter on (exit 1 on violation, seen with the real tools). Rules in `package.json`, `pyproject.toml`, `setup.cfg`, other
  languages (`go-arch-lint`, ArchUnit, `cargo-deny`, `eslint-plugin-boundaries`): put them in `check`.
- After each `edit_code` stage (loops, dry runs), after check and clean diff, before panel, judge, gate; never in `drover review`.
  As `check`: ≤10 min or `timeout`; last 64 KiB kept. Fail: failed round. Writes files: rerun; 3rd run per report stops (`.gitignore` its output).
- Gate line: `Architecture rules: api: dependency-cruiser passed; web: import-linter is not installed in the worktree (not run)`;
  later gates `Architecture rules (build): ...`; approved rule change: `<linter> passed, with <file> as changed in this ticket`.
- Not run (no failure): not installed; `drift.linters is false`; rule changed and not approved; changed after approval; removed;
  `the linter program appeared or changed in this ticket; install it in setup`; `not looked at when this ticket started`; changed content unreadable;
  `the repo's git config is not safe`. A rule file that is a link or not a plain file fails the round.
- Program trusted only if there before the first agent (looked at once, after `setup`) or brought by `setup`, unchanged since.

### Onboarding

- `project add` prints per repo without `ARCHITECTURE.md`: `repo <r> has no ARCHITECTURE.md: ... drover project onboard <p> --repo <r>`.
- `drover project onboard <p> --repo <r>`: `ONBOARD-<r>` (`Onboard <r>: ARCHITECTURE.md and dependency rules`), fixed body, start it yourself.
  An ordinary ticket. Nothing is written into a repo outside a ticket.
- Refused: `unknown repo <r>; repos: ...`, `repo <r> already has ARCHITECTURE.md`, `the folder of repo <r> cannot be read`,
  `ticket ONBOARD-<r> already exists` (any state or case), repo name >56 chars.
- Records start after the onboarding PR is merged and in your checkout; its linter from the next ticket, once `setup` installs it.

### Decision records

- Only where the repo had `ARCHITECTURE.md` or `docs/decisions/` at ticket start
  (else `no ARCHITECTURE.md and no docs/decisions, so none (drover project onboard)`), for an approved important change,
  by the `pr` persona holding `edit_docs` (else `Decision records: none: <persona> does not hold edit_docs`).
- `docs/decisions/<name>.md`: 1-100 letters, digits, `.`, `_`, `-`, alnum first, holding the key as a word (`2026-11-24-S-1.md`; not `S-10.md`).
  Prompt asks `<date>-<key>.md`. Keys nest (`S-1` owns `S-1-2.md`): one ticket can change another's record with no ask.
- That file: no ask, outside the fence. The persona's sandbox is the worktrees: a command's write elsewhere is a diff finding before any commit.
- Checked in the judged tree: regular, ≤64 KiB; ≤50 per ticket; folder ≤1000; names the key; quotes each reason word for word. Else a failed
  round with one fixed sentence (`no record file for this ticket in <repo>`, `the record does not name the ticket key`,
  `the record does not quote the reason you were given`); twice: stop. A shape check: drover does not judge whether the record says what really changed or why.
- Nobody but you reads it before push (`ticket diff`, worktree). Your reason is committed and pushed in it. Gate: `Decision records: api: <file>`;
  `reason not recorded` where none. Fake agent writes one.

### Drift report

`drover drift <p> [--repo r] [--persona p] [--dry]` → `DRIFT-<n> started: <repos>`. By hand only.
- Repos with `ARCHITECTURE.md` or `docs/decisions` (no links) in the main checkout; none: refused (names `drover project onboard`).
- Kind `drift`; stages `drift`, `read`; branch `drover/drift/<key>`; counts against `max_active_tickets`.
- Reader `standards` or `--persona` (`claude`/`codex`/`fake`), `read_code` only, in its run dir, fixed prompt; `--dry`: no drift.
- `drift.md` ≤256 KiB (per doc a heading, per difference `repo:file:line`; or `No drift detected`); kept as `<ticket>/drift.md`; task cut above 64 KiB.
  `pass` ends, clean worktrees go; `fail` re-raises. No passed report: `(no report was written)`.
- Nothing committed, pushed or written to the vault; no linter. drover does not judge whether a difference is real, and fixes none.
  Worktrees at main head (uncommitted docs unseen). Branch left: `git branch -d`.

## Worktrees, commits and git

- One worktree per repo per ticket via herdr (default `~/.herdr/worktrees/<repo>/<branch>`). A main-checkout workspace drover opened closes
  when no ticket has a worktree of that repo and nothing runs there; one you had open, never. drover sees only the pane's foreground: a job you
  started there with `&` is not seen, and ends when `ticket close` or `cancel` closes the workspace. herdr refuses to close it while another
  worktree workspace of that repo is open; it then stays open.
- drover closes, prompts and removes only panes and worktrees herdr still shows in the ticket's workspaces (herdr reuses ids).
- `check`/`setup` env: `PATH`, `HOME`, `LANG`, `TERM`, `TMPDIR`, `SHELL`, `USER`.
- Agents do not commit. For a `commit` persona, after check and gate, the daemon commits each changed worktree on the ticket branch as
  `<key>: <stage id>`, as the repo's git user. Not on the branch: no commit. Dry runs commit. Rejected, stopped, cancelled: nothing.
- Your commit hooks run at that commit (drover never passes `--no-verify`), in the daemon, with the reduced environment.
- Refused commit (hook, no user, signing, >2 min): fresh agent with git's output; twice: stop.
  Hook-changed commit: `commit.differs`, judged at once; rejecting stops the stage. Merge or rebase in progress: commit fails. Something you staged: commit refused.

**No ticket starts on a repo whose git config could make git start a file from a ticket's worktree** (`unsafe_repo_config`, at `ticket start`
and `drover loop`, in the main checkout and each new worktree, your `~/.gitconfig` included).
- Started by git: `core.hooksPath`, `core.fsmonitor`, `filter.<name>.clean`/`.smudge`/`.process`, `hook.<name>.command`; with `commit.gpgsign`
  `gpg.program`, `gpg.<format>.program`, `gpg.ssh.defaultKeyCommand`. Pass only: unset, empty, boolean fsmonitor, absolute path outside repos,
  worktrees and review folder; git-lfs's own lines; an exact `trusted_git_programs` value (the refusal prints the line).
- **Listing is your word that the program is safe where an agent writes files.** A listed program that loads code from the folder it runs in
  can be made to run a file an agent wrote: `"<python>" -m nbstripout` (what `nbstripout --install` writes) runs Python in the worktree, which
  looks for the module there first; a hooks folder inside the repo (`.husky/_`) holds files an agent can edit, and git reads them as they lie in
  the worktree. List a program only when you accept that.
- Started by typed commands (`alias.*` `!...`, pagers, editors, `credential.helper`, diff and merge drivers ...): refused only with a relative
  path word, a path from `$(...)`/`$PWD`, or a shell or interpreter (`sh`, `python*`, `node`, `env`, `xargs`, `source` ...) given `-m` or a
  non-absolute argument (some safe lines too: drop the wrapper). What it cannot see is your own choice of program: an alias that says `!make lint`
  runs the worktree's `Makefile`.
- The check runs at ticket start and when worktrees are made, not later: a config you change while a ticket runs is yours. `project add` warns.
- **drover's own git runs no hook**: every call but the stage commit carries `core.hooksPath=/dev/null` and `hook.<name>.enabled=false`;
  else not run. A git that cannot: the daemon refuses to start.
- **The `.git` of a worktree is drover's**: no agent may write it, no ask approves it; checked before each check; wrong: run and ticket fail.
- Diff check before a pass: outside fence, unapproved important changes, deleted or skipped tests, secrets, agent files, commit-read files
  (`.gitattributes`, `.gitmodules`, `.husky/`, `.pre-commit-config.yaml`, `lefthook.yml`, the hooks folder), bad symlinks, agent commits.
  Approve: through for the ticket (worktree-wide: that run; commit-read files: that content).
- Never approvable: a repository inside a worktree (one in an ignored folder such as `node_modules` is a tool's and not reported). Unreadable folder: a finding unless git ignores it, or it was unreadable when the stage started too and holds nothing git tracks.
- Not seen: bare repo layouts without `.git`; ignored paths beyond new entries outside the fence and secret, agent, hook files; a repo in a
  tracked dependency folder (unless a submodule). Scan ≤200,000 entries per ticket; ≤5,000 secret, agent, hook files (64 MiB).
- A gate approval covers one report; not committed in time or worktree changed: asked again.
- At the commit git and your hooks do not step into submodules or nested repositories. Your hooks, your configured filters and your signing
  program run as you configured them, with the daemon's access.

## The vault

Git repo of notes. With `vault: {path: ~/path/to/your/vault}` (outside the project, repos, state dir) and
`- {id: remember, owner: keeper, prompt: prompts/remember.md}` right after `pr` (or `review.remember: keeper`), Keeper writes notes after a ticket.
- Runs at each `pr` pass, when `watch` ends (with `notes/outcome.md`), after a review brief is read. A dry run never writes to the vault.
- Keeper: a seat; no ask, no grant; one retry; `timeout` 20; counts against `max_agents` and tokens; `claude` or `fake`; one per vault at a time.
- Only the persona a `remember` stage (or `review.remember`) names may hold `write_vault`, and it gets the vault through that seat: no loop,
  stage, panel or judge can be given it. Of the places drover names, its sandbox writes only its seat dir and the vault (Claude Code adds write
  roots of its own: [This is not a sandbox](#this-is-not-a-sandbox)); the worktrees stay read-only to it.
- Waits longer than `timeout`: fails (`Keeper waited for the vault longer than the stage's timeout`). Its pane is closed before drover lists and commits; when herdr cannot close it, drover goes on after 1 min with the pane still open (`vault.pane_open`).
- Updates notes before creating (`<ticket>/vault/written.json`); follows the vault's `AGENTS.md`.
- What it must never write is in its prompt, word for word and not left to its judgement: secrets, credentials, client personal data,
  contract terms, the raw text of a ticket, code from someone else's pull request.
- Denied (sandbox and hook): `.git` anywhere; `HEAD`, `.gitignore` in any case; agent files; secret names; any dot path; your uncommitted paths
  and git-ignored files at seat start (the sandbox denies them up to 500 ignored files, the hook up to 5000; above 5000 neither, and the run says
  `ignored paths not compared`). A name holding characters HFS+ ignores counts as the name without them.

**drover commits, not Keeper.** Exactly the paths Keeper changed, as `drover <drover@localhost>`, unsigned, with no hook, no filter and no
config program of the vault started, and never pushed. Your vault's own commit conventions and hooks do not apply to these commits.
- Message: `drover: <ticket> notes (<after pr | outcome | review>)`, `drover-source: <repo> <sha>` per repo (the head drover last committed or
  judged when Keeper started; for an uncommitted stage, wherever the worktree's HEAD was; ≤20, then `drover-source: and <n> more`), last
  `drover-run: <ticket> <run> <nonce>`. Log `vault.write`, `vault.source`; evidence `source: <repo> <sha>`, also for a write restored through its ask.
- drover does not commit a path a git filter applies to (git-crypt, git-lfs): asked by `git check-attr` before staging; a filter, no answer,
  a `.gitattributes` path, or a driver named `unset`/`unspecified`: nothing committed, asked.
- Two known misses: a global attributes file kept under an `XDG_CONFIG_HOME` other than `~/.config` is not seen (drover's git is given `HOME`,
  not that variable), so a filter set only there is missed; and between drover's question and its `git add` lie a few milliseconds, in which a
  change of yours to the vault's attributes is not seen for that one commit.
- What you have uncommitted is left exactly as it is: listed at seat start, denied to Keeper, never committed; index unchanged.
- What you newly edit *while* Keeper runs cannot be told from Keeper's own writes: it is committed with them, unless you staged it meanwhile.
- When the daemon stopped while a Keeper worked, the daemon that starts later commits nothing of what it finds uncommitted there.
- A write of Keeper's that lands after drover listed the vault is not committed and not asked about, and a later Keeper takes it for yours.

**Check of the commit.** A hit reverts it with a second commit and asks `<ticket>: a vault write was reverted` (path, line, pattern; no text).
- `approve --why` restores while none of its notes changed; else `these notes changed since the revert: restore by hand with git revert`.
  One key does not put a flagged write back. Any ticket state; nothing waits on it.
- Crash between restore and answer: ask stays open. A reject looks for that restore in the vault's history, ready or not, and goes on by what it finds:

| Found | Approve | Reject |
|---|---|---|
| no restore | restores (vault ready) | goes through, as it always did, ready or not |
| restore, all notes as restored | takes it, not made twice | reverts it; while the vault is not ready: `the write was restored before the daemon stopped and is still in the vault, and drover cannot revert it now: <reason>. End that, or revert that restore commit by hand with git revert, then answer reject again` |
| restore, none of its notes as restored | refused (`these notes changed ...`) | goes through, nothing to undo |
| restore, some | refused | refused: `... leave nothing uncommitted in those notes, revert that restore commit by hand with git revert, then answer reject again` |
| git cannot read since the restore | refused | refused: `the write was restored before the daemon stopped, but git could not read what changed in the vault since that restore: answer again once it can` |

- Unread revert of a restore: `the restore was reverted, but that revert could not be read back: look at the vault's latest commits, then answer again`.
- A reject goes through, and the log line (`vault.reject`) says which, when nothing is there to look in: the vault folder is gone or is not the
  top of a git repository, the project's `drover.yaml` no longer names that vault (its `vault:` key removed or pointed elsewhere), or the revert
  is no longer in the vault's history (rewritten: `the revert was not found in the vault's history, so no restore of it was looked for`).
- Besides the refusals in the table, a reject is refused, ask open, while git cannot read the vault's history or drover may not (its path or git config refused):
  `drover cannot read the vault now, so it cannot tell whether a restore it made before it stopped is in it: answer again once the vault can be read`.
  The way out: make the vault readable again, or remove the `vault:` key (or point it at another vault); then reject goes through.
  Approve, while the vault is not ready for a Keeper, is refused with the reason (`vault: <reason>` below).
- Look-only asks: `Keeper wrote paths the vault ignores`, `Keeper's writes were not committed` (first 50),
  `the vault could not be listed after Keeper`, `the vault was not written`, `a vault write was not checked`, a hit not undone.

**None of this holds a ticket.** A failed run: `v!`, `vault: <reason>`, ticket goes on; outcome run retries. Reasons: folder missing; not a git
top; unreadable; no commit; no branch; mid merge/rebase/cherry-pick/revert/bisect/am; unsafe config (`vault.unsafe`); config includes, or names
an attributes or excludes file, inside the vault; >500 uncommitted; sparse >500; token budget; plan limit; Keeper did not finish or waited too long;
write reverted; commit refused; a worktree changed while Keeper ran.
- Config checked at seat start. Writes committed and checked even after cancel if the daemon ran throughout; else `vault.uncommitted` and an ask.
- Budget hit during Keeper: it may only report. No later run: ask `<ticket>: the vault was not written`.
- `project add` warns: vault not ready, no `AGENTS.md`, `remember` without vault, `vault.mcp` unused.

**The scan is a tripwire, not a guarantee.** Finds: private key headers; AWS `AKIA`/`ASIA`, GitHub `ghp_` `gho_` `ghu_` `ghs_` `ghr_`
`github_pat_`, Slack `xoxb-`, `sk-`, Stripe `sk_live_`/`rk_live_`, Google `AIza`, GitLab `glpat-`, npm `npm_`, JWTs; `Authorization: Bearer|Basic`;
`password`/`passwd`/`secret`/`token`/`api_key`/`private_key` names then `:`/`=` and 12+ chars (not `$`, `process.env`, `os.environ`, paths, URLs, calls);
URL passwords (6+); by path: links, submodules, `.git`, `HEAD`, `.gitignore`, secret, agent, config, dot paths, pattern-named files.

It does **not** find: a secret that is encoded (base64, hex), split over two lines or by an invisible character, shorter than the lengths above,
written with a space in it or in a sentence, a vendor's token whose prefix is not on the list, a key body without its header, a card number,
or personal data of any kind. In a line over 2048 characters a credential over 1024 can be missed.
A commit of more than 200 files or 2 MiB of diff is not scanned: it counts as a hit.
What Keeper writes at a path the vault's `.gitignore` covers is never committed and never scanned: it stays in the vault as Keeper left it, and
the look-only ask `Keeper wrote paths the vault ignores` lists it for you to look at.
It still **hits on lines that are no secret** (`password: <ask-the-owner>`), undoing the whole commit; a real secret starting like a reference passes.

**What a revert costs.**
- An edit of yours made while Keeper ran is committed as drover's and put back on disk by the revert; it is in the undone commit (`git show <commit>:<path>`).
- In the few tens of milliseconds between the revert's check and its `git rm`/`git restore`, an uncommitted edit of one of those paths can be overwritten.
- The text that was a hit stays in the vault's git history, in the undone commit.
- drover never scans or undoes a commit that lacks its author or `drover-run:` line. Foreign commits since Keeper started (an app on a timer):
  `vault.unchecked`, ask `a vault write was not checked`.
- When drover cannot find its own commit again, **Keeper's commit stays in the vault's history unchecked**: `vault.unchecked`, run fails, ask.

## Real agents

**Homes.** Each kind gets drover's home in the state dir (`claude-home`, `codex-home`): your settings, allow rules, hooks, plugins, MCP servers
and Codex rules are not loaded. drover's homes are drover's: before each launch it removes what an agent would load there, and a file you made
there by hand is deleted with the rest (`home.clean`, ≤3 s). Codex `config.toml` rebuilt every launch.
- Claude Code syncs your account's skills and plugins in: drover sets `syncClaudeAiSkills`, `syncClaudeAiPlugins` false and removes `skills`,
  `plugins`, `dev-mods` and the like before start and at the input box; they may come back. Flags `--disable-slash-commands`, `--strict-mcp-config`;
  `mcp__*` denied; hook denies Skill and Agent tools.
- First judged call: session record read; MCP server other than `easel`, unknown agent type, non-command or foreign hook, unknown line, record
  not regular or >16 MiB: `foreign extension loaded: <what>`, agent failed. A new built-in MCP server fails all agents until the list is updated.
- Not covered: a synced plugin or a mod of your account or organization whose hook or code runs inside Claude Code before that first call,
  outside the sandbox. If your account has such plugins, turn them off.
- Once: `CLAUDE_CONFIG_DIR=<state>/claude-home claude auth login`; per repo `CLAUDE_CONFIG_DIR=<state>/claude-home claude`, accept trust.
  `codex login` (home links `~/.codex/auth.json`; keyring: `cli_auth_credentials_store = "file"` in `~/.codex/config.toml`, log in again).
- No `CLAUDE_CONFIG_DIR`/`CODEX_HOME` in start files or the daemon; no `claude`/`codex` alias or function. Caught (denied, pane closed, ticket
  fails): daemon env has one; record outside drover's home (`the agent is not running in drover's own configuration directory: ...`);
  mode not `dontAsk` (`... not running with the flags drover started it with ...`); cwd outside worktrees
  (`the agent did not start in the ticket's worktree: ...`). A wrapper that keeps drover's home and mode but adds other flags is not caught this way.
- herdr's server environment is trusted like your own shell (every pane inherits it; macOS `/etc/zprofile` runs with it).
- Version read from the daemon's `PATH`; the pane uses its own: keep them the same.
- Preflight (without `--dry`) lists every problem with its fix: not installed; too old; Claude not logged in or repo not trusted for drover;
  `~/.codex/auth.json` missing or refused; `CODEX_HOME`/`CLAUDE_CONFIG_DIR` in the daemon env; a path with other characters (set `DROVER_STATE_DIR`);
  another ticket's worktree whose path holds other characters; `<repo>/.codex` or `.agents`; `codex features list` unreadable; not zsh; state dir inside a writable temp dir.

**Start.** New pane in the first worktree; sandbox without network; of drover's places writes the run dir, plus worktrees for `edit_code`,
`edit_docs`, `run_tests`. Hook sends every call to the daemon; fail or 8 s: deny. Hook never reached: `done` refused (`the agent's hook is not wired`).
- Claude Code: drover's settings only; no project settings, `.mcp.json`, skills, memory; no `CLAUDE.md`, `.claude/CLAUDE.md`, `.claude/rules/*.md`,
  `~/.claude/CLAUDE.md`. Instruction files are instructions, not powers. `disableBypassPermissionsMode`; `DISABLE_AUTOUPDATER=1` (update it yourself).
- Codex: features off but shell and hooks; no MCP; `skills.include_instructions = false`, `skills.bundled.enabled = false`;
  `check_for_update_on_startup=false`; worktrees untrusted. Reads `AGENTS.md`, `AGENTS.override.md`. `.codex` or `.agents` folder: no start.
  Keeps only drover's keys plus notices, model, effort, service tier, personality, `tui`, `tool_suggest`, trust levels.
  For a ChatGPT business, enterprise or edu account, your organisation's cloud-delivered Codex configuration still applies.
- Codex hook runs via your shell (`-c`) as drover's absolute `/usr/bin/env`; pane `ZDOTDIR` an empty locked folder; `BASH_ENV`, `ENV`, `SHELLOPTS`,
  `PS4` empty: zsh only (`chsh -s /bin/zsh`; herdr server and daemon with `SHELL` zsh; herdr's own is not checked). `codex` on herdr's `PATH`;
  no direnv, mise, nvm in Codex panes. `CODEX_EXEC_SERVER_*` empty.
- No start while an agent or shell file differs from the last commit (`CLAUDE.md`, `AGENTS.md`, `.claude/`, `.codex/`, `.agents/`, `.cursor/`,
  `.mcp.json`, hook files, `.envrc`, `.mise.toml`, `mise.toml`, `mise.local.toml`, `.mise/`, `.tool-versions`, `.nvmrc` ...); checked twice; `retry`.
- `.claude/.cc-writes` (Claude's own) left out of judging and commits, removed before launch and commit.
- Env: Claude's sandboxed commands lose herdr variables and secret-looking ones (`TOKEN`, `KEY`, `SECRET`, `PASSWORD`, `AUTH`, `_URL` ...).
  Codex commands: no login shell, no start file, only `PATH`, `HOME`, `LANG`, `TERM`, `TMPDIR`, `SHELL`, `USER`, `CI=1`.
  Pane shell starts in the worktree (direnv, mise, asdf, nvm read there). A `.env` from `setup` is not held.

**Seats** (reviewer, judge, Keeper): pane in `<ticket>/seat-<n>`, of the places drover names its only write place (Claude Code adds write roots
of its own); no network; `read_code` only; hook takes calls only from there.
- Reads worktrees, project, `ticket.md`, `scope.json`, `repos.json`, `worktrees.txt`, `notes/`, `feedback/`, `results/`, `asks/`, `outputs/`,
  run dirs, own dir; not other seats, secrets, other tickets. Else `drover: a reviewer may only read files and run <its command> done; ...`.
- Trusted in drover's `claude-home/.claude.json`, untrusted for Codex. Prompt typed at the input box (≤5 s; a dialog fails the try).
- Change file `notes/<nn>-<k>-change.txt` (≤256 KiB per repo). `done` only after a hook call. Wrong dir: `the agent did not start in its seat directory: ...`.
  Typed: its persona's and stage's prompt (a judge: the `goal`), fixed sentences and paths; the ticket's text, the builder's summary, earlier
  findings and a PR's text reach it only as files to read.

**Never automatic** (approve ask): push, merge, pull, PR changes, deploy, publish, `git reset --hard` and kin, writes or deletes outside worktrees
and run dir, secret files, agent or project config, commit-read files, deleting tests. `never_auto` adds. One approval, one action, one run.
With no network in the sandbox an approved push or deploy still fails: do it yourself.

**Agents run** only their `drover` command; the socket needs a key file agents cannot use. Hook, command and fake agent use `--no-env-file --config=/dev/null`.

## This is not a sandbox

drover's limits are rules the daemon enforces. They are not containment.
For stronger containment there are microVM sandboxes (OpenShell, Docker Sandboxes, E2B); drover neither needs nor configures them.

**Reads and writes.**
- Any path outside drover's state folder that is not a secret is readable: Codex's sandbox cannot deny a read, so drover does not claim to keep one from it.
- Secret files and drover's own files (its database and key, other tickets' folders, a ticket's `scopes/` and `diffs/`) are denied to every file
  tool and every command that names them, and under Claude Code by its sandbox too; under Codex a shell command that hides the path still reads them.
- Of its ticket folder an agent may read `ticket.md`, `scope.json`, `repos.json`, `worktrees.txt`, `reject.human.json`, `evidence.md`, `notes/`,
  `asks/`, `results/`, `feedback/`, `outputs/` and the run directories (a stage agent up to its own, a turn all).
- `vault/` there names the notes you have uncommitted; it is the ticket's Keeper's to read and no other agent's: by the hook for every agent,
  and under Claude Code by its sandbox too; under Codex a shell command that hides the path still reads it.
- Of the places drover names, a stage agent writes only its run directory and, when its persona may edit, the worktrees. A supervisor turn
  writes only its own directory of those: under Claude Code and Codex alike no worktree is writable to it.

**Shell commands.** For a shell command the daemon's decision is a screening of the command's text, which a determined command gets past.
What holds it is the agent's own sandbox: no network, and of the places drover names, writes only in the run directory and the worktrees.
- Claude Code adds write roots of its own to every sandbox it starts, which drover does not name and cannot take away: `/tmp/claude`,
  `/private/tmp/claude`, `/private/tmp/claude-<uid>` and `~/.npm/_logs`. So a sandboxed command of any Claude Code agent (a stage's agent, a
  reviewer, a judge, Keeper, a supervisor turn) can write there, whatever this README says elsewhere about the one place it may write.
- `/private/tmp/claude-<uid>` is shared with your own Claude Code sessions, so a script a drover agent runs in its sandbox can change a file that
  a session of yours, outside any sandbox, later runs or trusts.
- drover's hook still denies a file tool, and a command it recognises as writing, outside the run directory and the worktrees; the sandbox does not.
  Keeper is the one agent this is not meant to reach by a command: its hook refuses it every command it takes for a write.
- `check` and `setup` commands, git, and your repository's commit hooks run outside every sandbox, with your user's rights and a reduced
  environment, on code an agent edited. That environment still holds `HOME` and `PATH`: the network and every login kept in a file under your
  home folder are in reach of what they run. A reduced environment is not "no credentials".
- The dependency linter runs the same way. Its program and every config it loads other than its rule file are files an agent can change without
  an ask, so an agent that changes one has its code run as your user, outside its sandbox; a repo with a rule file gets this without a line in
  `drover.yaml`, and `drift.linters: false` turns it off.
- The rule file itself can be a program. Once you approved a change of it, what the agent wrote there runs as your user, outside every sandbox,
  at the next linter run and before any gate shows it.
- drover holds the rule file's content and the program's appearance. It does not hold the program replaced in place inside a folder git
  ignores, its package, its dependencies or its other configs, nor a file changed and changed back while the linter runs.
- A stage's `script` runs in the daemon, outside any sandbox, with the same environment. What limits it is that it is your file, the copy taken at
  ticket start, which no agent can write.
- Agents do not commit: drover does, as the repository's configured git user, after closing the agent's pane. A process the agent started so
  that it outlives its pane is still inside the agent's sandbox and can still write the worktree while the commit runs; and the commit hooks
  you configured run outside any sandbox on the worktree's files.
- The commit has the same exposure as a check. drover asks you before the commit when a stage changed a hook file itself, but it cannot tell
  what your hooks execute.
- On macOS a sandboxed command under Claude Code can run `security` and list your keychains (seen in a session); reading an item was not tried.

**Per agent.**
- Under Codex nothing stops a shell command from reading any file your user can read: secrets, other tickets' folders, drover's database; it
  cannot send them anywhere, because the sandbox has no network.
- Under Claude Code the sandbox denies reading drover's state directory (but the ticket's own folder), other tickets' worktrees, your `~/.claude`
  and `~/.codex` whole, and the secret files on drover's list in the worktrees, the main checkouts and your home, except `~/.gitconfig`.
  A secret under a name that is not on the list is readable, and so is one spelled in another case (`.ENV`) on a volume that ignores case.
- A read-only Codex persona can still write its first worktree, because Codex cannot write-protect its working directory, until the diff check
  after the stage catches it.
- A file git ignores that an agent's command changed (a local `.env`, say) is not judged by the diff check unless it is a secret, agent or hook file.
- A Claude Code file edit can race a symlink swapped in by a background command between the hook's decision and the write.
- A Codex hook that fails to run does not block the call; the Codex sandbox is the backstop.
- A Claude Code mod can approve a call that drover's hook denied. Mods in drover's home are removed before each launch.
- An agent can remove or replace its own stage-run directory, or a worktree's folder, with a link. drover starts no agent in a worktree that is
  no longer a folder of its own, and denies every tool call while the run directory is not one. Before its one removal there
  (`.claude/.cc-writes`) it checks that neither is a link; a swap in the microseconds between that look and the removal could still take a
  file of that name elsewhere.
- What your repository has committed as `AGENTS.md` is read by Codex agents as instructions; Claude Code, under drover's flags, loads no `CLAUDE.md` of the worktree.
- Settings your organisation manages for Claude Code still apply on top of drover's; if they allow managed hooks only, drover's hook does not
  run, and drover then refuses the agent's `done` after the agent has already worked unjudged inside its sandbox.
- `opencode` and `cursor` agents cannot be stopped before an action; the diff check after the stage is all that judges them.

**Git.**
- The refs of the rounds drover kept (`refs/drover/*`) are written by the daemon alone. No git directory is writable in an agent's sandbox, and
  the hook refuses `git update-ref`, `git fast-import`, `refs/drover`, a refspec writing all of `refs/*` and more than reading `.git/packed-refs`,
  by text screening; `opencode` and `cursor` have neither. Nothing reads such a ref to decide anything. A ref named exactly `refs/drover`
  is removed at daemon start and before each round is kept.
- drover write-denies every git directory in its settings, and real sessions showed the denial winning.

**Elsewhere.**
- Claude Code's sandbox settings were checked against its documentation for macOS only. On Linux an agent can reach herdr's socket, which takes
  commands for any pane; a sandboxed command can create agent and shell files that do not exist yet in a worktree; a killed session can leave
  empty read-only files (`.claude/settings.json`, `.mcp.json`, `HEAD` ...; `claude doctor` lists them, `rm` them); read wildcards work in fewer places.
- Deleting `human.key` from the state directory while the daemon runs locks you out until you stop the daemon by hand (`kill` its pid from
  `daemon.lock`) and start it again.
- A worktree holds files an agent wrote, and your own tools (bun, npm, Claude Code, Codex, your editor) load some of them when you run them there.
- Keeper reads the worktrees and the whole vault but for its secret-named files. It writes notes only, never a dot path (`.obsidian/`, `.github/`,
  `.husky/` ...); a commit holding one is reverted whole. A vault whose `AGENTS.md` keeps notes in a dot folder gets none (`nothing to write`).
- No Keeper starts on a vault whose git config includes a file inside the vault or names one there as `core.attributesFile` or `core.excludesFile`.
- What stays open: a file without a dot in its path that your own tools or hooks run (a `Makefile`, a `package.json`) is a file Keeper may
  change. `git log --author=drover` and `git show <commit>` show every such write.
- Keeper's notes are an agent's text: read them as data. A Keeper steered by a ticket's text, or by someone else's pull request, can rewrite
  notes that are already committed, up to 200 files a run, and no pattern catches that. A note Keeper wrote is in the vault's git history even after a revert.
- Off macOS the sandbox denies writes only to paths that exist; odd-named paths are held exactly by the hook alone; `HEAD` or `.gitignore` in
  another case is held by the hook and the commit check, not the sandbox.
- Under test (`DROVER_TEST=1`, `NODE_ENV=test`) the default vault path (`~/Documents/vault`, inside it, or a folder holding it) is refused
  as `vault.path`, and the hook refuses every agent a path there; a shell command that hides the path still reads it.

## Known misses

- A pane drover split right before the daemon died, and never recorded, is left open: herdr names no pane's maker, so drover cannot tell it
  from one of yours. At the next daemon start each unrecorded pane of that ticket's worktree workspaces is named once in its log
  (`drover log <key>`, `pane.orphan`), yours too (a diff, a pull request view, a notes editor): look before you close one.
- A worktree create that failed, then a retry whose daemon died right after herdr made the worktree, leaves that worktree recorded nowhere: the
  ticket fails, and every retry fails "already checked out" until you remove that worktree yourself (in herdr, or `git worktree remove <path>`
  in the main checkout), then `retry`.
- A checkout you open on drover's branch between a failed worktree create and its retry can be taken as the ticket's worktree.
- The `.git` file write refusal was read by hand from one session (Claude Code 2.1.331, smoke `G1`); the corrected line has not been run.
- A failed ticket keeps `daemon status` at `DEGRADED` until it is retried, moved or cancelled, however old it is.
- A standing rule asks again, every time, for: any variation of its text (`| tail -20`, `2>&1`, a file argument, `cd <worktree> &&`); Claude
  Code's working folder after a `cd`; a command that meets a second denial (the fence, an edit power, an important change: the rule stands in
  for one power, the other denial is asked about each time); another persona or another project; review and drift tickets and panels; a
  project whose folder moved (`drover rules` says `not applying`).

**Not seen with a real agent:** whether herdr shows every dialog as blocked; resume beyond Claude Code (and, to settle before a release,
words of a resumed session passing for a dialog or an input box); Codex limit stops; Claude limit screens; a near-limit figure; sync settings
beyond one account and version (2.1.331); whether synced plugins are enabled in drover's home; Codex token refresh over the link; a Codex agent
that edits, or one at work beside a seat; a keychain item read; mods synced to drover's home; a real `pr` persona writing a decision record
(the Haiku one ran `node -e` outside its powers); the hook refusing a real Keeper your uncommitted note; Keeper on the template model, its second
try, outcome run and review run; Claude's sandbox refusing a vault dot path; a real `readiness` reviewer; two real reviewers at once; a `pr`
or drift run sent back; anything on Linux.

**Seen** (smoke, macOS, Claude Code 2.1.331): Keeper wrote a note, drover committed it, your uncommitted work and `origin` untouched;
Claude's edit rules refused Keeper's `.git` and uncommitted-note writes before the hook; the hook refused its `touch`es and `git commit`;
the keeper seat's `sandbox-exec` profile (one session's) refused each denied write; Claude's extra write roots; a builder could not write its
`.git` file or a ref (`cannot lock ref`); `touch`, `git add`, `git commit` into git dirs refused; a drift reader named a broken rule, said
`No drift detected` for a sound one; a `comprehension` reviewer's blocking findings sent the spec back; records named no skill, only the
`easel` MCP server and drover's hooks; `--setting-sources user` loaded no `CLAUDE.md`.

## Not built

`vault.mcp`; the Breaker persona and test scenarios (`test` is yours); named outputs beyond `spec`; PR hosts other than github.com
(GitHub Enterprise, `GH_HOST`); `drover review` for repos with a relative `core.hooksPath`, an fsmonitor program, a git filter or a `post-checkout` hook; Codex personas that edit; `nudge_agent`;
pushes or deploys from inside the sandbox.

## Development

```
bun test              # unit; in-memory herdr (DROVER_HERDR=mock, only with DROVER_TEST=1; else a warning and real herdr)
bun run test:e2e      # herdr 0.9+, session drover-test
bun run typecheck
bun run test:smoke    # real agents; spends prompts; needs drover's Claude login and trust
```

- Smoke: `-t 'P claude'` (one prompt); `-t 'S '`, `-t 'R lines'` (≤7), `-t 'V lines'` (≤5) prompt only with `DROVER_SMOKE_PROMPTS=1`;
  `DROVER_SMOKE_MAX=<n>`; V1 needs the profile in `~/.cache/drover-smoke`.
- No test touches a real vault: each makes a temp one.
