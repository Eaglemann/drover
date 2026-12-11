# drover

Daemon on [herdr](https://github.com/herdrdev/herdr). Add ticket → drover moves it through stages in herdr panes → calls you only for human work:
gates, questions, manual tests. Agents: Claude Code, Codex (sandboxed, every tool call judged by daemon), fake (no tokens, `--dry`).
One ticket may span repos. Stage may be yours.

## Need

| Need | Note |
|---|---|
| Bun 1.3+, herdr 0.9+ (running), git 2.34+ | macOS or Linux (Linux unobserved) |
| Claude Code 2.1.295+, Codex CLI 0.145.0+ | logged in; not for `--dry` |
| `gh` 2.x, logged in | `pr`/`watch`, `drover review`; not for `--dry` |
| zsh | any Codex stage or seat |
| each repo | ≥1 commit; `user.name`, `user.email` |

## Install

```
cd drover && bun install
alias drover='bun --no-env-file --config=/dev/null /path/to/drover/src/cli/main.ts'
drover plugin link      # once: herdr starts daemon, adds board pane
```

Start `herdr` first.

## Dry run

```
drover init my-shop                  # --template luumo: luumo process
$EDITOR my-shop/drover.yaml          # repos: {api: ~/work/shop-api}
drover project add my-shop           # starts daemon
drover ticket add DEMO-1 --project my-shop --title "First ticket"
drover ticket start DEMO-1 --dry     # no --dry: real agents, tokens spent
drover inbox                         # ^ #1  DEMO-1  approve  spec ready
drover accept 1                      # then: test task → answer <id> pass; pr gate → accept
drover ticket list                   # DEMO-1  done  watch
```

## Daily

| Command | Does |
|---|---|
| `drover board --open` | board + inbox pane |
| `drover inbox [--for product\|design\|engineering]` | what waits on you; `--for`: with bodies, to pass on |
| `drover ticket show <key>` / `drover log <key>` | detail / events |
| `drover answer <id> <answer> [--note <t>] [--why <t>] [--remember]` | answer ask |
| `drover accept <id>` | approve / pass / take proposal |
| `drover ticket pause\|resume\|cancel\|move\|close <key>` | steer |
| `drover daemon status\|stop\|ensure` | daemon; after update: `stop`, then any command |

In herdr: workspace `KEY repo`, pane `KEY stage persona`. Notification on ask and on done; off with `notifications: false`.

Asks: `approve`, `question`, `task`, `choice`. Tag `[product] ` / `[design] ` = not for engineering.

## Rules

- No push without your `pr` gate approval. PR always draft. Never merge, comment, force push.
- Agents never commit: daemon commits stage after check + gate, as repo's git user.
- Never automatic: push, merge, deploy, publish, `git reset --hard`, writes outside worktrees, secret files, deleting tests.
- Important change (data model, deps, contracts, infra, architecture): approved in spec, else asked mid-build.
- Token cap per ticket; over → ask. Plan limit → ticket waits, nothing lost.
- Stage passes on proof (check, judge, panel), not on agent going quiet.

## Real agents

drover's own homes (`<state>/claude-home`, `codex-home`): your settings, hooks, plugins, MCP servers, skills not loaded. Log in once per
kind, trust each repo once. Preflight lists every problem with fix.

## This is not a sandbox

Limits = daemon rules + agent's own sandbox (no network; writes only run dir + worktrees). Not containment.
`check`, `setup`, git, your commit hooks, dependency linter, stage `script`: run as you, outside sandbox, on code agent edited.
A `HOME` and `PATH` stay in that environment: network and file-kept logins are in reach.

## The vault

Optional. `vault: {path: ...}` + `remember` stage → Keeper writes notes after ticket; drover commits (as `drover <drover@localhost>`,
never pushed), scans commit, reverts on secret hit. Scan = tripwire, not guarantee.

## Develop

```
bun run typecheck
bun test                         # unit; in-memory herdr
caffeinate -i bun run test:e2e   # real herdr, session drover-test; fails if machine sleeps
bun run test:smoke               # real agents; spends prompts
```

State: `$DROVER_STATE_DIR` > `$XDG_STATE_HOME/drover` > `~/.local/state/drover`. Schema 7, protocol 16.
