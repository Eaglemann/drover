# drover

This version runs flows with `--dry` only. It uses scripted fake agents that spend no tokens. Real coding agents are refused until the policy layer exists.

drover is a daemon that sits on top of [herdr](https://github.com/herdrdev/herdr). You enter a ticket by hand. drover moves it through a flow of stages you declare, in herdr terminal panes, and calls you only for work that needs a human: a gate to approve, a question to answer, a manual test to run.

Running several coding agents today makes you the message bus. You spot the stuck agent, create and clean worktrees, carry output from one agent to the next, and drive the same spec, build, review, test, PR sequence by hand. drover does that relaying. One ticket can span several repos, and a stage can be owned by you instead of an agent.

## Requirements

- Bun 1.3 or later
- herdr 0.9 or later
- macOS or Linux
- git

## Install from source

```
cd drover        # your clone of this repository
bun install
```

Run the CLI with `bun /path/to/drover/src/cli/main.ts <command>`. To get a `drover` command, add an alias to your shell profile:

```
alias drover='bun /path/to/drover/src/cli/main.ts'
```

A small wrapper script on your PATH that runs the same line works too.

## Walkthrough: one ticket, dry run

Start herdr in a terminal and leave it running. drover creates its panes and worktrees there.

Create a project folder. `init` writes a flow, three personas and the stage prompts. It does not contact the daemon.

```
$ drover init my-shop
drover project initialised in my-shop
next:
  1. edit my-shop/drover.yaml and list your repos under `repos:`
  2. drover project add my-shop
  3. drover ticket add DEMO-1 --project my-shop --title "First ticket"
  4. drover ticket start DEMO-1 --dry
```

Edit `my-shop/drover.yaml` and replace `repos: {}` with your repos. Paths are relative to the project folder, or absolute, or start with `~`. Each repo must be a git repository with at least one commit.

```yaml
repos:
  api: ~/work/shop-api
```

Register the project. This starts the daemon if it is not running.

```
$ drover project add my-shop
project my-shop added
```

Add a ticket and start it with `--dry`.

```
$ drover ticket add DEMO-1 --project my-shop --title "First ticket"
DEMO-1 added
$ drover ticket start DEMO-1 --dry
DEMO-1 started
$ drover ticket list
DEMO-1  active  intake
```

The fake agents run in herdr panes. Intake and spec finish by themselves. At the spec gate the ticket waits for you:

```
$ drover ticket list
DEMO-1  waiting_human  spec
$ drover inbox
#1  DEMO-1  approve  spec ready
$ drover accept 1
ask 1 answered
```

Build and review run next. Then the test stage, which is owned by a human, raises a task. `drover inbox` shows only titles. `drover ticket show DEMO-1` shows what a task or question asks, under its line in the `asks:` list.

```
$ drover inbox
#2  DEMO-1  task  test to do
$ drover answer 2 pass
ask 2 answered
```

Answer `pass` when the manual test works, or `fail` to send the ticket back to `build` (the `test` stage declares `on_reject: build`). `drover accept 2` is the same as answering `pass`.

Valid answers depend on the ask type:

| Ask type | Valid answers |
|---|---|
| `approve` | `approve` or `reject` |
| `task` | `pass` or `fail` |
| `choice` | one of the ask's options |
| `question` | any text |

`accept` is the shortcut for `approve` on an approve ask and `pass` on a task ask.

The `pr` stage ends in a second gate:

```
$ drover inbox
#3  DEMO-1  approve  pr ready
$ drover answer 3 approve --note "looks good"
ask 3 answered
$ drover ticket list
DEMO-1  done  pr
```

Look at what happened:

```
$ drover ticket show DEMO-1
DEMO-1  done  pr
runs:
  01 intake  passed  reported  round 1
  02 spec  passed  reported  round 1
  03 build  passed  reported  round 1
  04 review  passed  reported  round 1
  05 test  passed  verified  round 1
  06 pr  passed  reported  round 1
worktrees:
  api  <path of the worktree>
$ drover log DEMO-1
<timestamp>  human  ticket.add
<timestamp>  human  ticket.start
...
```

Every command takes `--json` and then prints one JSON document: the result, or `{"ok":false,"error":{"code":...,"message":...}}`.

## Commands

| Command | What it does |
|---|---|
| `drover init [dir]` | Write the template project into `dir` (default: the current directory). Refuses if `drover.yaml` or any template file exists. |
| `drover project add <path>` | Register a project folder. |
| `drover project list` | List registered projects. |
| `drover daemon ensure` | Start the daemon if it is not running; print its status. |
| `drover daemon status` | Print `running (pid N)` or `not running` (exit 1). |
| `drover daemon stop` | Stop the daemon. |
| `drover ticket add <key> --project <p> --title <t> [--body-file <f>]` | Add a ticket. `--body-file -` reads the body from stdin. |
| `drover ticket start <key> [--dry]` | Start a ticket. `--dry` is required in this version. |
| `drover ticket list` | List tickets with state and stage. |
| `drover ticket show <key>` | Show runs, asks (with the body of each open ask) and worktrees. |
| `drover ticket pause <key>` | Pause a ticket. |
| `drover ticket resume <key>` | Resume a paused ticket. |
| `drover ticket cancel <key>` | Cancel a ticket and remove its clean worktrees. |
| `drover ticket move <key> <stage>` | Move a ticket to a stage. |
| `drover inbox` | List open asks. |
| `drover answer <ask-id> <answer> [--note <text>]` | Answer an ask. Valid answers: `approve` or `reject` (approve), `pass` or `fail` (task), one of the options (choice), any text (question). |
| `drover accept <ask-id>` | Answer `approve` on an approve ask, or `pass` on a task ask. |
| `drover log <ticket>` | Show the ticket's event log. |
| `drover done --status pass\|reject --summary <text> [--artifact <path>] [--run <id>]` | Used by agents: finish the current stage. |
| `drover ask --type approve\|question\|task\|choice --title <t> [--body-file <f>] [--option <o>]... [--run <id>]` | Used by agents: raise an ask. |

All commands also accept `--json`. `done` and `ask` find their run from the herdr pane they run in, or from `--run`. Exit codes: 0 success, 1 failure, 2 usage error.

## How it works

One daemon per state directory holds the store, runs the flow and talks to herdr. The CLI connects to it over a Unix socket and starts it if needed.

The state directory is `$DROVER_STATE_DIR`, else `$XDG_STATE_HOME/drover`, else `~/.local/state/drover`. It holds the database, the socket, the daemon lock, `daemon.log` (look here when the daemon will not start) and one folder per ticket under `tickets/<key>/`. The ticket folder holds `ticket.md` and a directory for each stage run, where agents write their outputs.

The daemon takes a snapshot of the project's flow, personas and prompts when a ticket starts. Editing `drover.yaml` later does not change tickets already started.

To use a named herdr session instead of the default one, set `DROVER_HERDR_SESSION` before the daemon starts.

To stop the daemon, run `drover daemon stop`. Restarting it picks up where it left off.

## Things to know

- drover creates one git worktree per repo per ticket, through herdr. herdr places them under its own worktree directory, by default `~/.herdr/worktrees/<repo>/<branch>`.
- herdr also opens a workspace for the repo's main checkout. drover leaves it open.
- A finished ticket keeps its worktrees. They are removed on cancel when they are clean.
- `check` and `setup` commands run with an environment reduced to `PATH`, `HOME`, `LANG`, `TERM`, `TMPDIR`, `SHELL`, `USER`.
- Nothing is pushed and no pull request is opened in this version.

## This is not a sandbox

drover's limits are rules the daemon enforces. They are not containment.

In this version the daemon enforces flow rules: gates, limits, bounded rounds, the reduced environment for check commands, and the refusal of real agents. Persona powers (`can:`) are read and validated but not yet enforced, because no real agent runs. Containment for real agents is not built. When they run, they will run in their own sandbox modes. Check commands run code an agent has edited, on your machine, with your user's rights.

## Not built yet

- Real agents and the policy layer
- The board and inbox pane inside herdr
- Pull requests and the review panel
- Loops
- Drift guards
- Vault keeping

## Development

```
bun test              # unit tests
bun run test:e2e      # needs herdr 0.9 or later; uses a separate herdr session named drover-test
bun run typecheck
```
