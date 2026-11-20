# drover

This version runs scripted fake agents only. They spend no tokens. Real coding agents are refused until the policy layer exists, so a flow whose personas are real agents, like the one `drover init` writes, runs only with `--dry`, which puts the fake agent in every stage.

drover is a daemon that sits on top of [herdr](https://github.com/herdrdev/herdr). You enter a ticket by hand. drover moves it through a flow of stages you declare, in herdr terminal panes, and calls you only for work that needs a human: a gate to approve, a question to answer, a manual test to run.

Running several coding agents today makes you the message bus. You spot the stuck agent, create and clean worktrees, carry output from one agent to the next, and drive the same spec, build, review, test, PR sequence by hand. drover does that relaying. One ticket can span several repos, and a stage can be owned by you instead of an agent.

## Requirements

- Bun 1.3 or later
- herdr 0.9 or later
- macOS or Linux
- git
- A POSIX shell (`sh`, `bash`, `zsh`) as the shell of your herdr panes. drover starts the fake agent by typing a command line with `VAR=value` in front and single-quoted paths. fish and other shells that read this differently do not work.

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

Start herdr in a terminal and leave it running. drover creates its panes and worktrees there. If herdr is not running, the first command that needs the daemon fails and says why:

```
$ drover project add my-shop
error: could not start the drover daemon: error: herdr is not running (start it with: herdr) (see <state directory>/daemon.log)
```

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

Edit `my-shop/drover.yaml` and replace `repos: {}` with your repos. Paths are relative to the project folder, or absolute, or start with `~`. Each repo must be a git repository with at least one commit, and git must know who commits there (`user.name` and `user.email`).

```yaml
repos:
  api: ~/work/shop-api
```

Register the project. This starts the daemon if it is not running.

```
$ drover project add my-shop
project my-shop added
```

The project's name is the `name:` in its `drover.yaml`. `init` takes it from the folder name; for a folder named `.drover` inside a repo it takes the name of the folder above. Two projects cannot share a name: `project add` refuses a second folder with a name that is already registered. Change `name:` in one of them.

Add a ticket and start it with `--dry`. The template's personas are real agents (`agent: claude`, `agent: codex`), so without `--dry` the start is refused.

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

### Clean up after the walkthrough

A done ticket keeps what it made in your repo: one git worktree per repo, the ticket's branch, and an open herdr workspace for each worktree. A done ticket cannot be cancelled. To remove the worktrees, close the ticket:

```
$ drover ticket close DEMO-1
DEMO-1 closed
  api  removed
```

`ticket close` removes each worktree that is clean, through herdr, which also closes its workspace. A worktree with uncommitted changes is kept and named in the output; commit or discard the changes and close again. The branch is never deleted: delete it with git when you no longer want it. The ticket stays `done`, and its folder and log stay in the state directory.

## When a ticket needs you

`drover inbox` lists what waits for you: open asks first, then failed tickets.

```
$ drover inbox
#4  DEMO-2  choice  build stopped: rounds used up
#5  DEMO-3  approve  worktree for api is missing
!  DEMO-4  failed  cannot prompt run 9: its pane w3:p2 is gone
```

**A stopped stage.** A stage stops when its check has failed `max_attempts` times, when a failing check gives the same output twice in a row, when a round runs past twice its `timeout`, or when its agent sits idle after being nudged. The ask is a choice with three answers:

- `more rounds`: the same agent gets `max_attempts` more rounds.
- `take over`: the ticket is paused and its pane stays open for you. `drover ticket resume <key>` hands it back to the agent.
- `cancel`: the ticket is cancelled.

```
$ drover answer 4 "more rounds"
```

**A missing worktree.** When a worktree's herdr workspace is gone (you closed it, or herdr lost it), drover starts no agent for that ticket and asks `worktree for <repo> is missing`. `approve` opens the checkout again if its folder is still there, or creates the worktree again on the ticket's branch if not; then the ticket goes on where it was. `reject` cancels the ticket. Until you answer, every other answer for that ticket, `ticket resume` and `ticket move` are refused with `answer the missing worktree ask for <key> first`. `ticket cancel` always works.

**A failed ticket.** A ticket fails when herdr cannot do what a stage needs, for example when a pane cannot be created or prompted. A failed ticket raises no ask. It shows in `drover inbox` on a line that starts with `!`, with the reason, and as `failed` in `drover ticket list`. There are two ways out: `drover ticket move <key> <stage>` starts that stage again on a fresh run, and `drover ticket cancel <key>` ends the ticket.

**A closed pane.** If the pane of a working agent disappears, drover ends that run as `interrupted` and starts the stage again in a new pane, telling the agent the previous attempt was interrupted. If the stage has no rounds left, you get the stopped-stage choice instead. The same happens when herdr restarts: herdr restores its panes, but the agents in them are gone.

**`drover has not finished starting; herdr could not be read yet`.** The daemon is up but could not read herdr's state when it started, so it does not know which panes exist. Until it can, it starts no agent: `ticket start`, `ticket resume` and `ticket move` are refused with this message, and answers that would start an agent wait. It tries again every five seconds. Make sure herdr is running, then repeat the command.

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
| `drover ticket start <key> [--dry]` | Start a ticket. `--dry` runs the fake agent in every stage; it is required when any persona of the flow is a real agent. |
| `drover ticket list` | List tickets with state and stage. |
| `drover ticket show <key>` | Show runs, asks (with the body of each open ask) and worktrees. |
| `drover ticket pause <key>` | Pause a ticket. |
| `drover ticket resume <key>` | Resume a paused ticket. |
| `drover ticket cancel <key>` | Cancel a ticket and remove its clean worktrees. Not for a ticket that is done. |
| `drover ticket move <key> <stage>` | Move a ticket to a stage, on a fresh run. Also the way out of `failed`. |
| `drover ticket close <key>` | For a done or cancelled ticket: remove its clean worktrees, keep and name the dirty ones. Branches and the ticket's state stay. |
| `drover inbox` | List open asks, then failed tickets (lines starting with `!`). With `--json`: `{"asks": [...], "failed": [...]}`. |
| `drover answer <ask-id> <answer> [--note <text>]` | Answer an ask. Valid answers: `approve` or `reject` (approve), `pass` or `fail` (task), one of the options (choice), any text (question). |
| `drover accept <ask-id>` | Answer `approve` on an approve ask, or `pass` on a task ask. |
| `drover log <ticket>` | Show the ticket's event log. |
| `drover done --status pass\|reject --summary <text> [--artifact <path>] [--run <id>]` | Used by agents: finish the current stage. |
| `drover ask --type approve\|question\|task\|choice --title <t> [--body-file <f>] [--option <o>]... [--run <id>]` | Used by agents: raise an ask. |

All commands also accept `--json`. `done` and `ask` find their run from the herdr pane they run in, or from `--run`. Exit codes: 0 success, 1 failure, 2 usage error.

## How it works

One daemon per state directory holds the store, runs the flow and talks to herdr. The CLI connects to it over a Unix socket and starts it if needed.

The state directory is `$DROVER_STATE_DIR`, else `$XDG_STATE_HOME/drover`, else `~/.local/state/drover`. It holds the database, the socket, the daemon lock, `daemon.log` (look here when the daemon will not start) and one folder per ticket under `tickets/<key>/`. The ticket folder holds `ticket.md` and a directory for each stage run, where agents write their outputs. Next to those, the daemon keeps what it writes for agents and about runs, which no agent can change: `results/<run>.json` and `feedback/<run>.md` for each stage run, `notes/` (check, setup and commit output, and lists of changes to revert, that an agent is pointed to), `worktrees.txt` (the ticket's worktrees), `repos.json` (the repos intake kept) and `diffs/` (what each stage run's changes are compared against).

The daemon takes a snapshot of the project's flow, personas, prompts and `setup` script when a ticket starts. Editing `drover.yaml`, a persona, a prompt or the setup script later does not change tickets already started; the setup script a ticket runs is the copy in its ticket folder (`setup.sh`).

Stage ids and repo names in `drover.yaml` may use letters, digits, `_` and `-` (at most 64 characters, starting with a letter or digit); the project name may also contain dots. `setup` and every `prompt` and `instructions` file must be a file inside the project folder. A persona file cannot be named `human.md`: `human` is the owner name for stages you do yourself.

To use a named herdr session instead of the default one, set `DROVER_HERDR_SESSION` before the daemon starts. A state directory belongs to the herdr session of its first start, because it records that session's pane and workspace ids. Started against another session, the daemon refuses with `this drover state belongs to herdr session <socket>; current session is <socket> (set DROVER_HERDR_SESSION, or use another DROVER_STATE_DIR)`.

To stop the daemon, run `drover daemon stop`. A check command that is running is killed and runs again after the restart. Restarting the daemon picks up where it left off.

## Things to know

- drover creates one git worktree per repo per ticket, through herdr. herdr places them under its own worktree directory, by default `~/.herdr/worktrees/<repo>/<branch>`.
- herdr also opens a workspace for the repo's main checkout. drover leaves it open.
- A done ticket keeps its worktrees, its branch and its herdr workspaces until you run `drover ticket close <key>`. Cancel removes the worktrees that are clean. Neither deletes a branch.
- drover closes, prompts and removes only panes and worktrees that herdr still shows in the ticket's own workspaces. herdr reuses ids after a restart, so drover does not trust a recorded id alone.
- This is a pre-release. A state directory written by an earlier build may not work with this one: discard it (`rm -rf` the state directory) rather than carry it over.
- `check` and `setup` commands run with an environment reduced to `PATH`, `HOME`, `LANG`, `TERM`, `TMPDIR`, `SHELL`, `USER`.
- Agents do not commit. When a stage whose persona has the power `commit` has passed its check and its gate, the daemon commits that stage's changes on the ticket branch, in each worktree that changed, with the message `<ticket key>: <stage id>`. It commits as the git user configured for the repository, so each repo needs `user.name` and `user.email` (in the repo or in your own git config; an identity kept only in `$XDG_CONFIG_HOME/git/config` is found too: that variable is passed to the commit, and to nothing else). The commit is made on the ticket's branch only: a worktree that is on another branch, or on no branch, is not committed. A dry run commits too. A stage that is rejected, stopped or cancelled commits nothing; its changes stay in the worktree, uncommitted. A persona without `commit` commits nothing either.
- Your commit hooks run at that commit (drover never passes `--no-verify`), in the daemon, with the reduced environment above. A commit that is refused (a hook says no, no git user, signing fails, it takes more than two minutes) does not pass the stage: git's output goes to the agent as a file, and the stage stops for you when the same refusal comes twice or the rounds are used up.
- Before a stage passes, the daemon compares what the stage changed in each worktree with the ticket's scope and the never-auto list: files outside the scope fence, important changes nobody approved, deleted or skipped tests, secrets, agent instruction files, a file git or a hook manager reads at a commit (`.gitattributes`, `.gitmodules`, `.husky/`, `.pre-commit-config.yaml`, `lefthook.yml`, the folder `core.hooksPath` names), a symlink that leads somewhere it may not, a commit or merge by the agent. Anything found is one ask (`<stage>: <n> change(s) need your approval`). Approve lets those changes through for the rest of the ticket; a finding about the worktree as a whole is approved for that stage run only, and a file read at a commit is approved for what it holds at that moment, in that stage run. Reject sends the agent back to revert them.
- Some findings cannot be approved, and the ask then offers reject and cancel only: a repository inside the worktree (any new or changed `.git`, also in a submodule's folder: git would run what its config names), a left ticket branch, a symlink that leads out of the worktree or to a file the agent may not write, and changes drover could not read, count (more than 2000 files) or look through. Nothing that was not checked is committed.
- That comparison does not look inside a submodule's checkout or any other repository inside the worktree, nor at changes to files git ignores, apart from new ignored files outside the fence, and secrets, agent files and hook files anywhere outside dependency and build folders (`node_modules`, `vendor`, `target` and the like). It reads at most 5000 such files and 64 MiB of them. In a repository with a clean filter (git-lfs), a filtered file may be reported as changed when it was only touched.
- If you stage something by hand in a ticket's worktree, the stage's commit is refused rather than drop it: commit or unstage it yourself.
- Nothing is pushed and no pull request is opened in this version.

## This is not a sandbox

drover's limits are rules the daemon enforces. They are not containment.

In this version the daemon enforces flow rules: gates, limits, bounded rounds, the reduced environment for check commands, and the refusal of real agents. Persona powers (`can:`) are read and validated but not yet enforced, because no real agent runs. Containment for real agents is not built. When they run, they will run in their own sandbox modes. Check commands run code an agent has edited, on your machine, with your user's rights.

The stage's commit has the same exposure as a check. Your repository's commit hooks run in the daemon, outside any sandbox, on code an agent edited, and what a hook goes on to run (`npm test`, a `lint-staged` entry in `package.json`, a script of the project) is that code. What a hook adds to the commit is committed by git as usual; drover logs that the commit differs from what it judged (`commit.differs`) and judges the difference at the next stage. drover asks you before the commit when a stage changed a hook file itself, but it cannot tell what your hooks execute. While it compares a stage's changes, before any commit, the daemon runs git so that nothing the repository's config or the worktree names is started: no hook, no filter, no file-system monitor, no external diff.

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

The unit tests run the daemon on an in-memory stand-in for herdr, chosen with `DROVER_HERDR=mock`. It is honoured only together with `DROVER_TEST=1`; without that the daemon prints a warning and uses herdr.
