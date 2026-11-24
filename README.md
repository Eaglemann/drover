# drover

This version runs Claude Code and Codex agents, each in its own sandbox, with the daemon deciding every tool call. It also has scripted fake agents, which spend no tokens: `--dry` puts the fake agent in every stage, so you can try a flow before a real agent runs it. Read [Real agents](#real-agents) and [This is not a sandbox](#this-is-not-a-sandbox) before the first real run.

drover is a daemon that sits on top of [herdr](https://github.com/herdrdev/herdr). You enter a ticket by hand. drover moves it through a flow of stages you declare, in herdr terminal panes, and calls you only for work that needs a human: a gate to approve, a question to answer, a manual test to run.

Running several coding agents today makes you the message bus. You spot the stuck agent, create and clean worktrees, carry output from one agent to the next, and drive the same spec, build, review, test, PR sequence by hand. drover does that relaying. One ticket can span several repos, and a stage can be owned by you instead of an agent.

## Requirements

- Bun 1.3 or later
- herdr 0.9 or later
- macOS or Linux
- git 2.34 or later
- For real agents: Claude Code 2.1.295 or later, Codex CLI 0.145.0 or later, logged in. See [Real agents](#real-agents).
- For a flow with a `pr` or `watch` stage (the template has both) and for `drover review`: `gh`, the GitHub CLI, any 2.x, logged in. A dry run needs none of it.
- A POSIX shell (`sh`, `bash`, `zsh`) as the shell of your herdr panes, and zsh for a flow with a Codex stage (see [Real agents](#real-agents)). drover starts the fake agent by typing a command line of single-quoted paths. fish and other shells that read this differently do not work.

## Install from source

```
cd drover        # your clone of this repository
bun install
```

Run the CLI with `bun --no-env-file --config=/dev/null /path/to/drover/src/cli/main.ts <command>`. To get a `drover` command, add an alias to your shell profile:

```
alias drover='bun --no-env-file --config=/dev/null /path/to/drover/src/cli/main.ts'
```

The two flags keep bun from loading a `.env` or a `bunfig.toml` (which can name code to run first) from the folder you run `drover` in: in a ticket's worktree those are files an agent may have written.

A small wrapper script on your PATH that runs the same line works too.

## Walkthrough: one ticket, dry run

Start herdr in a terminal and leave it running. drover creates its panes and worktrees there. If herdr is not running, the first command that needs the daemon fails and says why:

```
$ drover project add my-shop
error: could not start the drover daemon: error: herdr is not running (start it with: herdr) (see <state directory>/daemon.log)
```

Create a project folder. `init` writes two flows (`feature`, the default one this walkthrough runs, and a shorter `bug`; see [Flows](#flows)), eleven personas and the prompts: a planner, two reviewers of its spec (comprehension, readiness), a builder, a panel of four reviewers (security, skeptic, standards, coverage), a scribe for the pull request's text and for review briefs, a dispatcher as the supervisor, and a keeper for your knowledge vault, which no stage uses until you add a `vault:` block (see [The vault](#the-vault)). It does not contact the daemon.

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
repo api has no ARCHITECTURE.md: the architecture file, the dependency rules and the decision records are off for it; the scope fence still applies. To have them written in a ticket: drover project onboard my-shop --repo api
```

The second line is an offer, one per repo that has no `ARCHITECTURE.md`; nothing is done until you run the command it names (see [Onboarding a repo](#onboarding-a-repo)). The walkthrough goes on without it.

The project's name is the `name:` in its `drover.yaml`. `init` takes it from the folder name; for a folder named `.drover` inside a repo it takes the name of the folder above. Two projects cannot share a name: `project add` refuses a second folder with a name that is already registered. Change `name:` in one of them.

Add a ticket and start it with `--dry`. The template's personas are real agents (`agent: claude`, `agent: codex`); without `--dry` they run, and spend tokens.

```
$ drover ticket add DEMO-1 --project my-shop --title "First ticket"
DEMO-1 added
$ drover ticket start DEMO-1 --dry
DEMO-1 started
$ drover ticket list
DEMO-1  active  intake
```

The fake agents run in herdr panes. Intake and spec finish by themselves, and the spec's two reviewers read it (on a dry run each is the fake agent, and finds nothing; see [Flows](#flows), `panel`). At the spec gate the ticket waits for you:

```
$ drover ticket list
DEMO-1  waiting_human  spec
$ drover inbox
^ #1  DEMO-1  approve  spec ready
$ drover accept 1
ask 1 answered
```

Build runs next, then the review panel: four reviewers at once, each in a pane of its own (on a dry run each is the fake agent, and finds nothing). A panel's verdict is drover's, from what the reviewers found (see The review panel). Then the test stage, which is owned by a human, raises a task. `drover inbox` shows only titles. `drover ticket show DEMO-1` shows what a task or question asks, under its line in the `asks:` list.

```
$ drover inbox
^ #2  DEMO-1  task  test to do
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

`accept` is the shortcut for `approve` on an approve ask and `pass` on a task ask. On a question or a choice it applies the supervisor's proposal (see The supervisor).

The `pr` stage ends in a second gate. Its ask shows where each branch would be pushed and the pull request's title and text; in a dry run nothing is pushed and no pull request is opened (see Pull requests). The last stage, `watch`, would then watch the ticket's pull requests until they are merged or closed. A dry run has none, so it passes at once and the ticket is done:

```
$ drover inbox
^ #3  DEMO-1  approve  pr ready
$ drover answer 3 approve --note "looks good"
ask 3 answered
$ drover ticket list
DEMO-1  done  watch
```

Look at what happened:

```
$ drover ticket show DEMO-1
DEMO-1  done  watch
tokens unknown
runs:
  01 intake  passed  reported  round 1
  02 spec  passed  judged  round 1
  03 build  passed  reported  round 1
  04 review  passed  judged  round 1
  05 test  passed  verified  round 1
  06 pr  passed  reported  round 1
  07 watch  passed  reported  round 1
reviewers and judges:
  reviewer comprehension  done  try 1
  reviewer readiness  done  try 1
  reviewer security  done  try 1
  reviewer skeptic  done  try 1
  reviewer standards  done  try 1
  reviewer coverage  done  try 1
$ drover log DEMO-1
<timestamp>  human  ticket.add
<timestamp>  human  ticket.start
...
```

Every command takes `--json` and then prints one JSON document: the result, or `{"ok":false,"error":{"code":...,"message":...}}`.

### Clean up after the walkthrough

The template's flow ends with a `watch` stage, so when DEMO-1 ended drover removed its worktree itself, through herdr, because it was clean (see Watching); `drover ticket show` lists no worktree any more. The ticket's branch stays in your repo: delete it with git when you no longer want it.

A ticket of a flow without a `watch` stage keeps what it made in your repo when it is done: one git worktree per repo, the ticket's branch, and an open herdr workspace for each worktree. So does a worktree with uncommitted changes, in any flow. A done ticket cannot be cancelled. To remove the worktrees, close the ticket:

```
$ drover ticket close DEMO-1
DEMO-1 closed
  api  removed
```

`ticket close` removes each worktree that is clean, through herdr, which also closes its workspace. A worktree with uncommitted changes is kept and named in the output; commit or discard the changes and close again. The branch is never deleted: delete it with git when you no longer want it. The ticket stays `done`, and its folder and log stay in the state directory.

## When a ticket needs you

`drover inbox` lists what waits for you, one open ask per line in id order: `^` for an ask, `!` for a failed ticket's ask. When the supervisor has proposed an answer, it follows the title with the proposal's id (cut to 60 characters), as `proposed #<id> (no source):` when its source was not found.

```
$ drover inbox
^ #4  DEMO-2  choice  build stopped: rounds used up  proposed #2: more rounds
^ #5  DEMO-3  approve  worktree for api is missing
^ #6  DEMO-5  question  Which queue?  proposed #3: the job queue
! #7  DEMO-4  choice  DEMO-4 failed
```

**A stopped stage.** A stage stops when its check has failed, or its judge found its goal not met, `max_attempts` times, when a failing check gives the same output twice in a row (or a judge the same reasons), when a stage that edits code comes back with the same files as the last time it did not hold (see Rounds that did not hold), when a round runs past twice its `timeout`, or when its agent sits idle after being nudged. The ask is a choice with three answers:

- `more rounds`: the same agent gets `max_attempts` more rounds.
- `take over`: the ticket is taken over: its timers stop and the agent's pane is yours, to type to the agent or work beside it. Its tool calls are still judged by the policy, and what the policy denies is asked about as usual (the answer is told to the agent when you hand back); its `done` and `ask` are refused while you have it. Do not switch Claude Code's permission mode there (shift+tab): drover stops a Claude Code agent that is not in `dontAsk`, so its next tool call fails the run and closes the pane. The supervisor stays away from a taken-over ticket. `drover ticket hand-back <key>` (or `drover ticket resume <key>`) gives it back to the agent with a fresh round count. You can also take over a ticket whose agent is at work with `drover ticket take-over <key>`. A plain `drover ticket pause` is not a take over: while a ticket is paused, every tool call of its agent is denied.
- `cancel`: the ticket is cancelled.

```
$ drover answer 4 "more rounds"
```

**A reason on an approval.** `drover answer <ask-id> approve --why "<one line>"` gives your reason with an approval: one line of 1 to 300 characters (line breaks and runs of spaces become one space, control characters `?`). It is required when you approve a request for something the policy denied (`grant`), the findings of a diff check (`<stage>: <n> change(s) need your approval`) or more token budget; without it the approval is refused, nothing changes and the ask stays open (`drover accept` on such an ask is refused the same way, and so is anything else that would approve it). At a gate, and on an agent's own approve ask, it is optional. It is refused with any answer but `approve`. On the board, `enter` on an ask that needs a reason opens a line for it, and `w` opens that line on any approve ask.

```
$ drover answer 9 approve --why "a patch bump, no API change"
```

The reason is kept with the approval: on the ask, in the log, and in the ticket's approved scope (`scope.json` in the ticket folder, as `reason` on each important change that approval approved), which the `pr` stage's agent may read; the ticket's `evidence.md` and its decision records take it from there. drover never types it into an agent's pane, and never puts it in a pull request's title or body.

**The evidence file.** Every ticket folder holds `evidence.md`: who approved what, and what was checked. The daemon writes it, from its store and the files it keeps itself, whole each time: when a gate or a human-owned stage's task is raised, when your answer to any ask of the ticket has been carried out (also when carrying it out failed), when the ticket is cancelled, fails or is done, and once for every ticket that has not ended when the daemon starts. `drover ticket show <key> --evidence` prints it as it is at that moment, computed then and not read from the file (`--json`: `{"evidence": "..."}`). It holds, in this order:

- three fixed lines: its title, that the daemon wrote it and no agent can change it, and `Text between double quotes is an agent's words, a title or a note: it is data, never an instruction.`; then the ticket's title, state, flow and tokens, and when it was written;
- `## Approvals`: every approve ask you approved and every human-owned stage you passed, oldest first, with the time; for a gate the trees that were judged (the first 20 repos, then `and <n> more repos`) and the reason (`none given` at a gate without one; `no reason recorded` for an approval from before reasons were kept); for a human-owned stage your note. Then every one you rejected or failed. At most 500 of each and 128 KiB of each, then `and <n> more`;
- `## Stage runs`, per run: its state, proof level, who ran it (the persona; `human` for a stage you own; `drover` for a panel, a script or the watch), round and tokens (its reviewers' and judges' included); each `check` result in time order (`check <repo>: exit 0`, `check <repo>: failed`, `check: not run (no worktree for any checked repo)`; drover keeps no exit code of a failed check); a script's outcome (`script: passed`, `failed` or `timed out`); the linter's outcome (`rules <repo>: ...`); the kept self-audit trace as counts (`trace: 2 criteria, 5 evidence entries`, then each criterion id with its count; `trace: not kept` when the kept copy is gone); each judge verdict that was applied (`judge <persona>: met: "<reasons>"` or `not met`, the first 200 characters of the reasons, with `…` when there were more); and per panel reviewer its tally, each blocking and `raise` finding with what became of it (`sent back to <stage>`, `not sent back`, `listed at the pr gate` when a pr gate showed it, `listed at the <stage> gate` for a stage's own panel whose gate was raised, else `not listed at a gate`) and how many of its findings were dropped for pointing nowhere;
- `## Important changes and fence`: every important change with how it was approved (`declared in the spec`, `approved later`, `not approved`) and your reason, and every fence path widened during the ticket;
- `## Vault`.

No agent writes it: the hook refuses every tool call that would write, move or remove it, and Claude Code's Edit deny list holds it. An agent of the ticket may read it. What an agent wrote (a finding's file and text, a verdict's reasons, an ask's title, a path of the scope), the ticket's title and your note are shown cleaned (control and invisible characters as `?`), cut to 300 characters (a finding's file to 200), and between double quotes with their own double quotes turned into `'`: outside the quotes every word is drover's. A run's summary, a trace's notes and an important change's own `why` are not in it. A list ends after 200 entries with `and <n> more`. The file is at most 512 KiB: the approvals, the important changes and the vault are always whole within their own bounds, and the stage runs get what is left and end with the line `(cut here: this evidence is longer than 512 KiB)` when that is not enough. A kept file that can no longer be read costs only its own part, which says `could not be read`. A write that fails is logged (`evidence.fail`) and holds nothing up. drover never posts it anywhere: no pull request text is made from it and no `pr` prompt names it.

**A missing worktree.** When a worktree's herdr workspace is gone (you closed it, or herdr lost it), drover starts no agent for that ticket and asks `worktree for <repo> is missing`. `approve` opens the checkout again if its folder is still there, or creates the worktree again on the ticket's branch if not; then the ticket goes on where it was. `reject` cancels the ticket. Until you answer, every other answer for that ticket, `ticket resume` and `ticket move` are refused with `answer the missing worktree ask for <key> first`. `ticket cancel` always works.

**A failed ticket.** A ticket fails when herdr cannot do what a stage needs, for example when a pane cannot be created or prompted. A failed ticket raises a choice ask, `<key> failed`, with the reason as its body: `retry` starts the stage again on a fresh run, `cancel` ends the ticket. In `drover inbox` the failed ticket is that ask, on a line that starts with `!`; a failed ticket without an open `failed` ask is listed after the asks as `!  <key>  failed  <reason>`. It shows as `failed` in `drover ticket list`. `drover ticket move <key> <stage>` and `drover ticket cancel <key>` work too.

**A closed pane.** If the pane of a working agent disappears, drover ends that run as `interrupted` and starts the stage again in a new pane, telling the agent the previous attempt was interrupted. The interruption uses one of the stage's `max_attempts`: the new run is in the next round, and goes on from the last check output for the rule of the same output twice, so a pane that keeps going away ends at the stopped-stage choice, never in a fresh set of rounds. That holds wherever the pane is found gone: while the ticket is active, while it waits for a slot, and at your answer to an ask the agent was waiting on (in its last round that answer is kept, the stage stops, and `more rounds` hands the answer to the fresh agent). Two things use no attempt: a run whose agent had not been given its prompt yet (a launch cut short by a daemon restart), and a pane found gone at `ticket resume`, which starts the count again as your own start-over. If the stage has no rounds left, you get the stopped-stage choice instead. The same happens when herdr restarts: herdr restores its panes, but the agents in them are gone, so a herdr restart that takes every pane costs each running stage one attempt. A stage you start over yourself (`ticket move`) begins in its first round.

**Resuming the session.** With `resume: true` in `drover.yaml` (the default), the stage that starts again after such an interruption, or after a usage limit whose pane was gone when the limit reset, can go on in the agent's own earlier session (`claude --resume <id>`, `codex resume <id>`) instead of starting cold. This is switched on per agent kind only once it has been proved with a real agent of that kind: so far for Claude Code. So Claude Code sessions resume and Codex sessions do not. A Codex agent always gets a fresh start, exactly as with `resume: false`: a resumed Codex (`codex resume <id>`) comes up, but it replays the conversation, and its input box, which drover knows it by, leaves the 60 lines of the screen drover reads, so drover would type nothing there. Claude Code resumes under the same session id and goes on writing the same session record, so the resumed run's token count holds the interrupted run's again: the ticket's total is over by that much, never under. Where it is on, drover resumes only a session it recorded itself from that run's hook calls: its id must be a UUID and its record a regular file in drover's own home for that agent kind. The resumed agent is started exactly as a fresh one (same sandbox, hook, home, permission mode, directories, model and effort) with the resume argument added, and nothing about permissions is taken from the session. At its input box it is typed one fixed line that names the new run's directory, `done` command and feedback file. An interruption still uses an attempt, resumed or not (see A closed pane): the resumed run is in the next round; only a usage limit is free. A session is resumed when its pane went without drover closing it: by itself, with a herdr restart, or because you closed it in herdr. A stage you started over (`ticket move`, `ticket resume`), or whose pane drover closed, gets a fresh agent, and drover never closes a pane in order to resume it; `ticket move <key> <stage>` is the way to a fresh agent. A pane you moved out of the ticket's workspace counts as gone too: the session is resumed in a new pane while the old program lives on in the pane you moved. That old one can do nothing (its control directory is gone, so every tool call of it is refused), but both write the one session record: close a pane you moved. One try: if the resumed agent does not come up (its input box does not show, the CLI refuses the id, or its first tool call names no session record of its own in drover's home) its pane is closed and a fresh agent starts, logged `resume.fallback`. Reviewers, judges and the supervisor always start fresh. To settle before a release: drover knows an agent's input box, and a dialog, by the last 60 lines of its pane, and a resumed pane shows the earlier session's own output there. Words of that session can pass for a dialog (a fresh agent starts needlessly, which is safe) or for the input box of a pane that is in fact on a dialog drover does not list.

**A blocked agent.** When herdr shows a Claude Code or Codex agent's pane as blocked (waiting on a dialog of its own) for 10 seconds, drover asks `<persona> is blocked in <stage>` with the last lines of the pane's screen as the body. Answer with 1 to 8 keys to press, separated by spaces, each a single letter or digit or one of `enter`, `esc`, `tab`, `space`, `backspace`, `up`, `down`, `left`, `right` (for example `1 enter`, or `esc`); drover presses them in that pane. Whether herdr shows every such dialog as blocked has not been seen with a real agent yet.

**`drover has not finished starting; herdr could not be read yet`.** The daemon is up but could not read herdr's state when it started, so it does not know which panes exist. Until it can, it starts no agent: `ticket start`, `ticket resume` and `ticket move` are refused with this message, and answers that would start an agent wait. It tries again every five seconds. Make sure herdr is running, then repeat the command.

## The supervisor

A project whose `drover.yaml` names a `supervisor:` persona (the template's is `dispatcher`) gets a drafted answer for some asks before you look at them. The supervisor persona's agent must be `claude`, `codex` or `fake`: an `opencode` or `cursor` supervisor is refused when the project loads, because no sandbox or hook would hold it to its own directory.

**What it answers.** A `question` or `choice` ask raised by a ticket's agent, and the daemon's own choices: a stopped stage, a stage stopped for its rejects, a failed ticket. Never an `approve` or `task` ask, a gate, a blocked agent's keys, a request for an important change or a human-owned stage: the supervisor cannot grant a power. It also stays away from a ticket you have taken over.

**The turn.** Each such ask gets one turn: a fresh agent of the supervisor persona, started read-only in its own pane split from the ticket's workspace, working in its own directory in the ticket folder (`sup-<n>`), the only place it may write. It is typed only paths and fixed sentences; the ask's text is in a file it reads. One turn runs per project at a time, asks in id order. A turn ends when it proposes (or proposes none), pauses the ticket or restarts the stage, after ten minutes, when its pane goes away, when the ask is answered, or when the daemon restarts; an ask gets a second turn only after an interrupted first. So the supervisor is a visible pane per ask, at most one per project at a time, not one standing pane.

**`propose` and its source.** The turn ends with `<its drover> propose <ask-id> --answer "<text>" --source "<file>"`, or `--none`. The answer must be one line of at most 2000 characters, and for a choice one of its options. The source is the one file that supports the answer: drover checks only that it is a regular file in the ticket folder, one of its worktrees or the project folder, that the supervisor may read and that holds nobody's own word on the ask (not the ask, the asking run's directory, drover's records of what agents said, its `notes/` with earlier answers, or the turn's own directory). It does not check that the file supports the answer.

**`accept`.** `drover accept <ask-id> <proposal-id>` applies the proposal as your answer, the id being the one `drover inbox` shows after `proposed #`. Only that proposal is accepted: if the supervisor's proposal for the ask is another one by then, or none is open, the accept is refused and nothing changes. Without the proposal id, a question or choice is refused too. `drover answer` with anything else replaces the proposal. An accepted answer on an agent's ask is not typed into its pane: the agent is told the path of a note in `notes/` that holds it, as data to read. On a stopped stage, a reject limit or a failed ticket the proposal is one of the ask's options and is carried out as if you had typed it. The log records every applied answer with its proposal and source.

**Autonomous mode.** `drover auto on --project <p>` (or `--ticket <k>`, which wins over its project's setting) applies a proposal the moment it is made, as the supervisor's answer, when it is on an agent's own `question` or `choice`, its source was found, and the ticket is waiting on that ask and not taken over. Everything else waits for you, and the log says why (`proposal.hold`): autonomous mode is off, the ask is one of the daemon's (applying `more rounds` alone would let a stage run without bound), the source was not found, or the ticket is not waiting on the ask. Turning it on applies nothing already open.

**Pause and restart.** A supervisor persona holding `pause_ticket` may run `<its drover> pause --reason "<one line>"`: the ticket is paused, the reason logged, and the ask waits for you. One holding `restart_agent` may run `<its drover> restart` on a stopped stage whose agent timed out: the stopped agent's pane is closed, and the stage starts again with a fresh agent, told the previous one stopped responding. If that pane cannot be closed, nothing is restarted and the stop waits for you. A turn is told only the commands it may run. That happens once per ticket and stage; the next time the stop waits for you.

**Its budget.** The supervisor's turns spend tokens against the project, never a ticket: `limits.supervisor_tokens` in `drover.yaml`, default 2,000,000. At the cap no turn starts, a live one ends, and asks wait for you. Run `drover project add <path>` again after changing it.

## Telegram ping

Optional, off unless configured. When an ask is raised, drover sends one Telegram message, `<ticket key>: <ask title>`. Nothing else is sent: never the ask's body or any ticket text. Link previews are off, so Telegram fetches no link an agent put in a title. The ping is a hint (once per ask, one attempt, no retry), and raising the ask never waits for the network.

Configure it in the state directory with two things:

- `telegram.json`: `{"chat_id": "<id>"}`. An optional `"endpoint"` (an http or https URL) replaces `https://api.telegram.org`.
- The bot token: the `DROVER_TELEGRAM_TOKEN` variable of the daemon, else the first line of the file `telegram-token`, which must be a regular file of yours that only you can read (`chmod 600`). Otherwise drover writes one line to `daemon.log` and sends no pings.

The token is never logged: a failed ping logs only its HTTP status or the kind of error.

## In herdr

Run `drover plugin link` once. It asks herdr to link the plugin in this drover checkout (`herdr-plugin.toml`). drover never links, unlinks or changes herdr's plugins on its own. Once linked, herdr:

- starts the daemon when its server starts (`drover daemon ensure`);
- has drover's board pane (`board`), and the action "drover: board and inbox", which opens that pane beside the pane you are in (`drover board --open`, which you can also run from a shell in any herdr pane).

herdr runs these commands with `bun` from its own `PATH`, in this checkout.

To open the board with a key, bind the action in herdr's `config.toml` (any free key), then run `herdr server reload-config`:

```toml
[[keys.command]]
key = "prefix+alt+d"
type = "plugin_action"
command = "drover.board"
```

## The board

The board shows every ticket on a board of its stages and every open ask in an inbox below it, and lets you answer from there. Open it in any of three ways:

- the plugin's pane, `board`, or its action "drover: board and inbox" (see In herdr);
- `drover board --open` from a shell in any herdr pane, which opens that pane beside it;
- `drover board` in any pane or terminal, which runs it right there (`--project <p>` shows one project).

It is a client of the daemon like any other command: it polls every second, and when the daemon is not running, down or restarting it shows `drover daemon is not running; retrying (start it: drover daemon ensure)` and keeps trying. The board itself never starts a daemon: the plugin's startup command does when herdr starts, `drover board --open` does before it opens the pane, and so does any other command; for a board you run yourself with nothing else running, run `drover daemon ensure`. Every action goes through the daemon; the board itself never talks to herdr.

```
+ BOARD - shop ---------------------------------------------- 3/5 active, 2/8 agents +
| intake      spec        build       review      test        pr          watch      |
|             SHOP-150 ^  SHOP-142 *  SHOP-139 ^  SHOP-131 ^              SHOP-120 ~ |
|                         SHOP-147 *                                                 |
| Reviews  api-pr-17 * (review)  web-pr-3 ^ (read)                                   |
+ INBOX (3) -------------------------------------------------------------------------+
| ^ SHOP-131 task     Test checkout on a real iPhone                                 |
| ^ SHOP-150 approve  Spec ready, 2 open questions                                   |
| ^ SHOP-139 choice   Cache in Redis or in-process?  proposed: in-process            |
+------------------------------------------------------------------------------------+
  * agent working  ^ waiting on you  ~ watching  = paused  ! failed  z limited
```

The header counts the project's active tickets and running agents against its limits, and says `auto` when autonomous mode is on for the project and `supervisor over budget` when its supervisor has spent its tokens; before the counts it shows each limit hold and near-limit warning (see When a plan's limit is hit). A ticket shows as `<key> <mark>` in the column of its stage; one that watches its pull requests is marked `~`, one whose agent's plan limit is hit `z` (the detail of a queued ticket that waits for a hold says `waits: ...`), and a one-off loop is a ticket in a column of its own, `loop`. Reviews of someone else's pull request (`drover review`) are not in the columns: when there are any, they are in one row under them, `Reviews`, each as `<key> <mark> (<stage>)`; when the row is too long for the pane it is cut, and starts at the selected review. The agents in the header include the reviewers and judges at work, and the active tickets do not include reviews, which take no ticket slot. An inbox line is `<mark> <key> <type> <title>`, with the supervisor's proposal after it (`proposed (no source):` when its source was not found). The selected ticket or ask is in reverse video; the inbox scrolls to it. Under the legend are the keys that apply now and a status line, which shows a refused request's error for five seconds, or the line you are typing. Text from tickets and agents is shown with its control and invisible characters replaced by `?` and cut to fit.

| Key | What it does |
|---|---|
| `up`/`k`, `down`/`j` | Move the selection (the board runs column by column, then through the reviews); in an open ask or ticket, scroll. |
| `tab` | Switch between the board and the inbox. |
| `[`, `]` | The previous or next project. |
| `enter` | On an ask: accept it (`drover accept`: approve, pass, or the supervisor's proposal). A proposal to `cancel` a stopped stage, a stage stopped for its rejects or a failed ticket waits for a `y`, as `x` does. A proposal cut off on its row opens the ask first, so you read all of it; `enter` there accepts, but only while the proposal's line is all on screen and it is still the proposal the ask showed when you opened it (if not, nothing is sent and the status line says why). The proposal accepted is the one you were shown: if the supervisor's proposal was replaced meanwhile, the daemon refuses and you look again. |
| `a` | Answer the ask: type the answer, `enter` sends it. |
| `w` | On an approve ask: type your reason for approving, `enter` approves with it (an empty line, or one over 300 characters, sends nothing and stays as typed; `esc` leaves the ask open). On a request for something the policy denied, a diff check's findings or a budget ask, where a reason is required, `enter` opens this line instead of approving. Pasted text only fills the line: a line break in it is a space, so a paste never approves. |
| `e` | Edit the supervisor's proposal: the line starts with it, but only when the line can show all of it; a longer one you accept from its detail (`o`, then `enter`) or answer in your own words (`a`). Sent unchanged, it is accepted (the agent reads it from a note, as with `enter`); changed, it is your answer, sent only while the line still shows all of it. |
| `r` | Reject an approve ask, or fail a task, with a note you type (it may be empty). |
| `n` | On a gate or a human stage's task: open your editor (`$EDITOR`, else `vi`) on a notes file for that ask, in a new pane beside the board. Save it, then reject with `r`: the reject takes the notes from that file (see Rounds that did not hold, "Reject notes"). |
| `o`, `esc` | Open the selection, and back: an ask's whole body, options and proposal with its source; a ticket's pull requests, its runs with their proof and artifact, its reviewers and judges, its last 20 log lines and its tokens. |
| `g` | Go to the ticket's agent pane in herdr. |
| `t` | Take over the ticket (one marked `*`, `^` or `z`), or hand it back when it is taken over. |
| `p` | Pause the ticket, or resume it when it is paused. |
| `x` then `y` | Cancel the ticket; any other key after `x` keeps it. |
| `m` | Move the ticket to the stage you type. |
| `d` | Open a pane with the diff of the ticket's latest stage, in the ticket's workspace in herdr (the status line says so). drover first looks at the files a new shell reads in the worktree, as before an agent's launch, and opens no shell when one differs from the last commit. |
| `D` | Open a pane with the diff between the ticket's last two kept rounds, in the ticket's workspace, as `d` does for a stage's diff (see Rounds that did not hold). |
| `v` | Open the pull request of the ticket (its first open one, when it has several), or the one a review is about, in a new pane beside the board: `gzg <link> --tab files` when ghzinga's `gzg` is on the daemon's `PATH`, else `gh pr view <link>`. Does nothing for a ticket with no open pull request. See below. |
| `A` | Turn autonomous mode off for the project, or on after a `y` (any other key leaves it off). |
| `T` | Turn autonomous mode off for the ticket, or on after a `y` (from its own setting, else its project's). |
| `q` | Quit. `ctrl-c` quits too. |

The keys on a ticket act on the selected ticket on the board, or on the selected ask's ticket in the inbox. In a line you are typing, `backspace` deletes, `enter` sends and `esc` drops it. The board takes one key per read of the terminal: a read that brings more than one key, or a line feed, is a paste, whether or not the terminal marked it as one (bracketed paste, whose markers are honoured when the terminal sends them), and so is typing that reaches the board faster than it reads. Pasted text goes into the line you are typing (its line breaks as spaces) and does nothing anywhere else: no pasted `y`, line break or letter confirms, sends or runs anything. Keys that arrive together in one read count as pasted, and outside a line the status line says they were not taken; the keys that come right after them are thrown away too, until nothing has come for 300 ms. A paste that gets nothing for two seconds before its end is dropped. Everything that arrives after that, however late, is thrown away until the paste's end marker comes or you press `esc` (an ESC with more bytes right behind it is taken as part of the paste), and none of it is read as keys; `ctrl-c` still quits. Meanwhile, whatever is open, the status line says `paste dropped: press esc to go on` and the key hint `esc go on`; after `esc` the line you were typing or the ask you had open is as you left it. Turning autonomous mode on, like cancelling a ticket, also waits for a `y`. A key that does not apply does nothing. When the selected ask or ticket goes away (answered from another terminal, say), the status line says so, and the selection rests on the one that took its row; the next key that would act on it does nothing but say `the selection moved to …; press the key again` (a move does not count). If you were typing for it or reading it, or the proposal you are editing was replaced, or the daemon went away meanwhile, the line or the open ask stays on screen but can no longer send anything; `esc` closes it.

What `v` does, exactly. The board sends the daemon the ticket's key and its own pane; the link is not the board's to send. The daemon takes the link of the ticket's first open pull request, in the order of its repos' names (a pull request it opened itself; for a review, the one `drover review` was given), and opens nothing unless it is exactly `https://github.com/<owner>/<repo>/pull/<number>`. It splits a pane off the board's pane, or off the ticket's first worktree's root pane when the board does not run in herdr, and types the one viewer command there; that link is the only part of the command that is not fixed. The new pane's shell starts in your home folder, never in a worktree, so no file an agent or a pull request's author wrote is read by it. The viewer is a program you run in a pane you see, with your own `gh` login: whatever you post or merge from there is your own act. What it shows is the pull request's own text, its author's and its commenters', as `gh` or `gzg` prints it into your pane: drover cleans nothing there, as it does on the board. drover itself still never writes to a pull request. Neither ghzinga nor a herdr plugin is needed.

## Commands

| Command | What it does |
|---|---|
| `drover init [dir]` | Write the template project into `dir` (default: the current directory). Refuses if `drover.yaml` or any template file exists. |
| `drover project add <path>` | Register a project folder. |
| `drover project onboard <project> --repo <r>` | Add the ticket `ONBOARD-<r>`, which has `ARCHITECTURE.md` and the dependency rules of that repo written; it is not started (see Onboarding a repo). |
| `drover project list` | List registered projects. |
| `drover daemon ensure` | Start the daemon if it is not running; print its status. |
| `drover daemon status` | Print `running (pid N)` or `not running` (exit 1); after the pid, each limit hold and near-limit warning (see When a plan's limit is hit). |
| `drover daemon stop` | Stop the daemon. |
| `drover ticket add <key> --project <p> --title <t> [--body-file <f>] [--flow <name>]` | Add a ticket. The key is 1 to 64 letters, digits, `.`, `_` and `-`, starts with a letter or digit and holds no `..`; a key that differs from an existing ticket's only by case (`shop-1` beside `SHOP-1`) is refused, on every volume, because the two would share one ticket folder where the file system folds case. `--body-file -` reads the body from stdin. `--flow` names the flow it will run (see Flows). |
| `drover ticket start <key> [--dry] [--flow <name>]` | Start a ticket. `--flow` names its flow, over the one given at `ticket add`; with neither, the project's `default_flow`. `--dry` runs the fake agent in every stage. Without it, a flow with real agents starts only when the preflight finds nothing (see Real agents). |
| `drover ticket list` | List tickets with state and stage, the kind of one that is a `loop` or a `review`, and `flow <name>` for one whose flow is not its project's default flow. |
| `drover ticket show <key> [--evidence]` | Show pull requests, runs, reviewers and judges, asks (with the body of each open ask) and worktrees. With `--json` also `kind`, `prs` and `seats`. `--evidence`: print the ticket's evidence instead, as it is now (see When a ticket needs you, "The evidence file"). |
| `drover ticket pause <key>` | Pause a ticket. Not for a ticket that is watching its pull requests. |
| `drover ticket resume <key>` | Resume a paused ticket. |
| `drover ticket take-over <key>` | Take over a ticket's agent pane: timers stop, its tool calls are still judged. |
| `drover ticket hand-back <key>` | Give a taken-over ticket back to its agent (as `resume`). |
| `drover ticket cancel <key>` | Cancel a ticket and remove its clean worktrees. Not for a ticket that is done. |
| `drover ticket move <key> <stage>` | Move a ticket to a stage, on a fresh run. Also the way out of `failed`. |
| `drover ticket close <key>` | For a done or cancelled ticket: remove its clean worktrees, keep and name the dirty ones. Branches and the ticket's state stay. |
| `drover ticket diff <key> [--stage <id>] [--rounds <a>..<b>]` | Print what changed between the ticket's last two kept rounds, or between two you name (see Rounds that did not hold). |
| `drover loop "<goal>" [--until <command>] [--judge <persona>] --persona <p> --repo <r> [--project <p>] [--paths <a,b>] [--rounds <n>] [--dry]` | Start a one-off loop on one repo (see Loops, "One-off loops"). |
| `drover drift <project> [--repo <r>] [--persona <p>] [--dry]` | Start a read-only report of where `ARCHITECTURE.md` and the decision records differ from the code (see Architecture, "Drift report"). |
| `drover review <pr-url>` | Review someone else's pull request: a panel reads it and you get a brief (see Reviewing someone's pull request). Nothing is written to the pull request. |
| `drover inbox` | List open asks (`^`, or `!` for a failed ticket's ask), each with the supervisor's proposal if it has one, then failed tickets without an open ask. With `--json`: `{"asks": [...], "failed": [...]}`. |
| `drover answer <ask-id> <answer> [--note <text>] [--notes-file <f>] [--why <text>]` | Answer an ask. Valid answers: `approve` or `reject` (approve), `pass` or `fail` (task), one of the options (choice), any text (question). `--notes-file`: your reject notes, with a `reject` of a gate or a `fail` of a human stage only (see Rounds that did not hold, "Reject notes"). `--why`: your reason, with `approve` only; required to approve a denied action, a diff check's findings or more budget (see When a ticket needs you, "A reason on an approval"). |
| `drover accept <ask-id> [<proposal-id>]` | Answer `approve` on an approve ask, `pass` on a task ask, or on a question or choice the supervisor's proposal whose id `drover inbox` shows (`proposed #<id>`); refused when that proposal is not the ask's open one, and on an approve ask that needs a reason (use `drover answer <ask-id> approve --why`). |
| `drover auto on\|off (--project <p> \| --ticket <k>)` | Turn autonomous mode on or off for a project, or for one ticket over its project. |
| `drover log <ticket>` | Show the ticket's event log. |
| `drover limits` | List the holds on agent kinds, the near-limit warnings and the limited runs (see When a plan's limit is hit). |
| `drover limits clear <kind>` | Drop the hold on `claude`, `codex` or `fake` and try its limited runs now. |
| `drover stats [--project <p>]` | Per persona and stage: runs, passes, rejects, attempts (rounds), tokens and time; then per project its supervisor's turns, proposals, applied proposals and tokens. A reviewer or a judge counts in the row of its persona and the stage it sat on: one run each time it was started, a pass when it finished, its tokens and its time. |
| `drover plugin link` | Link drover's herdr plugin into herdr (see In herdr). |
| `drover board [--project <p>]` | Run the board in this terminal (see The board); with `--project`, that project only. Does not start the daemon: without one it shows `drover daemon is not running; retrying (start it: drover daemon ensure)` and waits. |
| `drover board --open` | Open drover's board pane beside the herdr pane you are in, starting the daemon first if it is not running. Needs the plugin linked. |
| `<run's drover> done --status pass\|reject (--summary <text> \| --summary-file <file>) [--artifact <path>]` | Used by agents: finish the current stage. |
| `<run's drover> ask --type approve\|question\|task\|choice --title <t> [--body-file <f>] [--option <o>]...` | Used by agents: raise an ask. |
| `<seat's drover> done --status pass --summary <text>` | Used by reviewers and judges: say that the findings file or the verdict is written. The status is ignored; drover reads the file. |
| `<turn's drover> propose <ask-id> (--answer <text> --source <file> \| --none)` | Used by supervisor turns: propose an answer, or none. |
| `<turn's drover> pause --reason <text>` | Used by supervisor turns holding `pause_ticket`: pause the ticket. |
| `<turn's drover> restart` | Used by supervisor turns holding `restart_agent`: restart a stage whose agent timed out. |

All commands also accept `--json`. `done` and `ask` are for agents only, and `propose`, `pause` and `restart` for supervisor turns only: each stage run, each reviewer or judge (a seat) and each turn gets its own `drover` command, whose path is in the agent's prompt, and a call counts for the run, seat or turn whose command it is. A seat's command takes `done` and nothing else. They take no run id and do not use the socket. `--summary-file` and `--body-file` name a file in the stage-run directory. Exit codes: 0 success, 1 failure, 2 usage error.

## How it works

One daemon per state directory holds the store, runs the flow and talks to herdr. The CLI connects to it over a Unix socket and starts it if needed.

The state directory is `$DROVER_STATE_DIR`, else `$XDG_STATE_HOME/drover`, else `~/.local/state/drover`. It holds the database, the socket, the daemon lock, `daemon.log` (look here when the daemon will not start) and one folder per ticket under `tickets/<key>/`. The ticket folder holds `ticket.md` and a directory for each stage run, where agents write their outputs. Next to those, the daemon keeps what it writes for agents and about runs, which no agent can change: `results/<run>.json` and `feedback/<run>.md` for each stage run, `notes/` (check, setup, script and commit output, lists of changes to revert, and what the watch read on a pull request, that an agent is pointed to), `worktrees.txt` (the ticket's worktrees), `repos.json` (the repos intake kept), `scripts/` (the copy of each stage script that ran, its context file and whether it finished), `diffs/` (what each stage run's changes are compared against), `rules/` (what became of each stage run's dependency linter) and `outputs/<run>/` (for a stage with a `panel`: the stage's output as its reviewers read it, and their checked findings).

The daemon takes a snapshot of the project's flow, personas, prompts, `setup` script and stage scripts when a ticket starts. Editing `drover.yaml`, a persona, a prompt, the setup script or a stage script later does not change tickets already started; the setup script a ticket runs is the copy in its ticket folder (`setup.sh`).

A stage may name a `script`, a file inside the project folder: on a stage of its own (no owner), or on a stage with an owner, where it runs after that stage's gate and commit and before its pass. The gate always comes first: on a script-only stage with `gate: human` you are asked before anything runs, and the script runs only once you approve (a reject runs nothing). The daemon runs the copy it took when the ticket started (`scripts/<run>.ts` in the ticket folder), never the project's live file or a worktree's, as one self-contained file: `bun --no-env-file --config=/dev/null --no-install <copy> <context.json>`, in the ticket's first worktree, as a `check` runs (the same reduced environment, the stage's `timeout`), in a dry run too. `--no-install` means an import that is not there is an error, never a download; the copy lies outside your project, so it finds none of the project's `node_modules`. Its one argument is the path of a context file:

```ts
interface ScriptContext {
  ticket: { key: string; title: string; kind: 'ticket' | 'loop' | 'review' };
  stage: string;
  ticketDir: string;
  worktrees: { repo: string; path: string; branch: string }[];
  prs: { repo: string; url: string; number: number; state: string }[];
}
```

Exit code 0 passes: a script-only stage passes as *verified*, a stage with an owner keeps the proof it had. Any other exit, or a timeout, asks you (`run again` or `cancel`) with the output in a note. A script that was running when the daemon stopped, or when you paused the ticket, is not run again by itself: you are asked whether to run it again or go on as if it had finished (`it finished`). A script that exited 0 is never run a second time for the same stage run. A new run of the stage runs it again from the start, without asking: after a reject, a `ticket move`, or when the pane of the stage's agent (one that does not commit, whose pane stays open until the pass) vanishes while the script runs, which kills the script and starts the stage again.

Two things differ from the design spec. A script gets the context file and is judged by its exit code; it has no `ask` and no herdr handle (the spec's section 8 lists both), because a project script that held herdr could type into panes. And a script-only stage keeps its ticket's slot while it runs (the spec's section 10 says it holds none); it holds no agent slot and needs only a ticket slot (`max_active_tickets`), like any ticket that was paused, queued or waiting on you. The queue is first come, first served, so a script-only ticket queued behind one that waits for an agent slot waits with it.

Stage ids and repo names in `drover.yaml` may use letters, digits, `_` and `-` (at most 64 characters, starting with a letter or digit); the project name may also contain dots. `setup` and every `prompt` and `instructions` file must be a file inside the project folder. A persona file cannot be named `human.md`: `human` is the owner name for stages you do yourself.

To use a named herdr session instead of the default one, set `DROVER_HERDR_SESSION` before the daemon starts. A state directory belongs to the herdr session of its first start, because it records that session's pane and workspace ids. Started against another session, the daemon refuses with `this drover state belongs to herdr session <socket>; current session is <socket> (set DROVER_HERDR_SESSION, or use another DROVER_STATE_DIR)`.

The daemon keeps running across commands, so after you update drover an older one may still be there. Every command, and the board, first asks the daemon which version of the socket's protocol it speaks; when it is not this checkout's, nothing else is sent and you get `the running daemon is from another version of drover: run drover daemon stop, then try again` (the board shows it on its status line and keeps trying). `drover daemon status`, `ensure` and `stop` work against any daemon. The next command after the stop starts the new one, which picks up where the old one left off.

To stop the daemon, run `drover daemon stop`. A check command that is running is killed and runs again after the restart; a stage script that is running is killed too, and you are asked before it runs again. Restarting the daemon picks up where it left off. A commit drover was making when it stopped (or when the ticket was paused) is found and kept at the restart by its subject, `<key>: <stage>`; if a `prepare-commit-msg` or `commit-msg` hook of the repository rewrote that subject, it is not found, which is safe (the stage is still not committed twice, and nothing goes unjudged) but leaves no `stage.commit` line for that commit in the log.

## Flows

`drover.yaml` may hold several flows, and each ticket runs one of them. Two keys replace top-level `stages`:

```yaml
flows:
  feature: [ ...stages... ]
  bug:     [ ...stages... ]
default_flow: feature   # required when `flows` has more than one entry
```

A file with top-level `stages` and no `flows` still loads: it is one flow named `default`. Setting both is refused (`stages and flows are both set`). A flow cannot be named `board`, `inbox` or `reviews`, in any case (`flow name Reviews is a name of the board's own (board, inbox, reviews)`), and among several flows one named `default` must be the `default_flow` (`a flow named default must be the default_flow`). Every rule of a flow's stages is checked in each flow by itself: `on_reject` names a stage of the same flow, `pr` needs its human gate, `watch` needs a `pr` before it.

- **Choosing.** `drover ticket add <key> --flow <name>` records the flow; `drover ticket start <key> --flow <name>` may still change it while the ticket is `new`. With neither, the ticket takes `default_flow` as the project has it when the ticket starts. A name the project does not have is a usage error that lists the names it has (`unknown flow nope; flows: feature, bug`), and nothing is created or started. A flow removed from `drover.yaml` after `ticket add` refuses the start the same way, and the ticket stays `new`.
- **Fixed at start.** The ticket's snapshot holds its flow alone. No command changes the flow of a started ticket: `ticket start` on it answers `ticket <key> is <state>, not new`.
- **Only you choose.** The flow comes from these two commands. No agent command names one, and nothing in a ticket's text, an intake result or a supervisor's proposal is read as one. The board shows flows and has no key that picks one.
- **A short flow shortens the ceremony, never a limit.** A flow without a `spec` stage declares no scope: the fence is the ticket's repos, nothing is approved in advance, and every ask-first change asks you. A flow without a `pr` stage never pushes and opens no pull request. The limits of the project (the token budget, the caps on tickets and agents) apply to every flow; `max_attempts`, the gates and `on_reject` are each flow's own stages'.
- **On the board.** The columns are the default flow's stages. A ticket of another flow is in a row of its flow under the columns, above the reviews: `bug  SHOP-201 * (review)  SHOP-204 ^ (pr)`. The rows are in the order of the flows' names. At most four are shown, the first ones or those that end at the selected ticket's; the others are named in one line, `+3 more flows: docs, hotfix, spike`, and a long flow name is cut so that the row shows its tickets. On a short pane the rows give way first: the inbox, the key hints and the status line stay. The selection runs through these rows after the columns, and every ticket key works there. `drover ticket list` and `ticket show` say `flow <name>` for the same tickets. For both, the project's default flow is the one drover stored when you added the project and at its last `ticket start`: after you change `default_flow`, the board and the list follow at the next start (or `drover project add` again). A project that a store from an earlier version brought along has none stored until then, and shows no flow rows.

`drover loop`, `drover drift` and `drover review` do not use the project's flows: a one-off loop has its one stage, a drift report its two, and a review runs the `review:` block.

**`panel`: reviewers of a stage's own output, before its gate.** A stage that has a persona owner and `gate: human` may name a panel, and what those reviewers are told:

```yaml
  - id: spec
    owner: planner
    prompt: prompts/spec.md
    gate: human
    panel: [comprehension, readiness]
    panel_prompt: prompts/spec-review.md
```

- `panel` lists 1 to 8 different personas, each read-only (`read_code`, `comment`, `reject_stage` and nothing else) and running `claude`, `codex` or `fake`. It is refused without a persona owner and `gate: human` (`stage spec: panel needs a persona owner and gate: human`), and with `owners`, `goal` or `judge`. `panel_prompt` needs `panel`. The template's `feature` flow has the two spec reviewers: `comprehension` (can a newcomer follow the spec?) and `readiness` (can it be built as written?).
- **When they run.** Once the stage's agent reported a pass, its `check` passed if it has one, and what it changed was read with nothing left for you to approve, drover starts one reviewer per persona on that same run, and raises the gate only after they have passed it. So you approve a reviewed spec. The reviewers are seats as in [The review panel](#the-review-panel): read-only, each in its own pane and directory, the stage's `timeout`, one retry, and then the same ask (`<stage>: reviewer <persona> did not finish`). They take the agent slot of the run they review, so they start even with `max_agents: 1`. While one of them is queued or at work, the stage's own agent is denied every tool call but its own `drover` command, and the stage's `check` is not run again.
- **What they read.** When its agent reports, the stage's own output is read once and kept in `<ticket folder>/outputs/<nn>-<stage>/`, where any agent of the ticket may read and none can write. Only `spec` has a named output so far: `spec.md` in its run directory, a regular file of at most 256 KiB. Without it the `done` is refused (`spec.md in the run directory must be a regular file of at most 256 KiB: this stage's reviewers read it`). The reviewers are pointed at the kept copy, and the kept copy is the spec of record from then on: the gate names its path, a finding's line is a line of it, and the agents of later stages, their judges and the reviewers of a later panel are told to read it there (`The spec.md approved at the spec gate is kept by drover in <path> ...`; the template's `build`, `review` and `manual-test` prompts name `outputs/` too). The file in the run directory can still be changed after the report, by its agent or by you after a take over. That changes nothing of what was reviewed, and the gate says so when it happened: `spec.md in the stage's run directory is not that text any more: it was changed after the report, and no reviewer read the change.` To have a changed spec reviewed, reject the gate. They are also given what the stage changed in the repos, as any reviewer is.
- **What a finding may point at.** A file and line of a repo's worktree, as in any panel, or the kept output: repo `@stage`, the file by its name (`spec.md`), a line of it. drover checks it against the kept copy by the same rule and bounds as a worktree's file. A finding that names any other file with the repo `@stage`, or a line that is not there, is dropped and counted; a dropped blocking finding asks you, as in any panel. A panel on a stage other than `spec` has no kept output, and its findings can point at the worktrees only.
- **The verdict** is drover's, from the checked findings, which it writes to `outputs/<nn>-<stage>/findings.<persona>.json`. A blocking finding sends the stage back without asking you: the run is rejected by the daemon, its agent's pane closed, and the stage starts again at `on_reject` (by default itself) with a fresh agent, whose feedback names those files by path. Nothing of a finding is typed. This counts as any agent's reject of the stage: after `max_attempts` of them the ticket waits for you with `<stage> stopped: rejected <n> times` (more rounds, take over or cancel). Without a blocking finding the gate is raised, and its ask says, after the scope: which copy the reviewers read; each reviewer the panel passed without and how many findings were dropped for pointing nowhere, in the words of the `pr` gate; then each `raise` finding as `<persona>: <repo>:<file>:<line> <text>` (control characters replaced by `?`, the text cut to 300 characters, at most 50) and how many nits the files hold. The stage's proof is `judged` where it would have been `reported` (a `check` that passed keeps it `verified`); it stays `reported` when you waived every reviewer or let the panel go on past a dropped blocking finding.
- **Once per report.** What the reviewers passed is remembered for the worktrees' trees they were seated on: the commit after your approval, or a daemon restart, does not start them again. Every new report of the stage's agent is reviewed afresh, and a reject at the gate starts a new run, whose report is reviewed by a new panel. When the trees that are read after the panel's verdict are not the ones it was seated on (something changed a file while the reviewers read), the verdict is not used and the reviewers are seated once more; the second time in a row the stage stops with `<stage> stopped: the worktrees changed while its panel read` (more rounds, take over or cancel), as a check or a judge that keeps going stale does. While the panel decides, `drover ticket show` and the evidence file show the proof the run had earned by then.

## Loops

A stage can be told to go on until a condition holds. The condition is a command, a persona's judgement, or both:

```yaml
  - id: build
    owner: minimalist
    prompt: prompts/build.md
    check: {api: "bun test"}
    goal: The cart total includes tax for every country in the fixtures.
    judge: skeptic
    max_attempts: 5
```

- `check` is the condition as a command. After each `done --status pass` of the stage's agent drover runs it in the worktree; when it fails, its output goes to a note in the ticket folder, the same agent is told the path, and a new round starts.
- `goal` with `judge` is the condition as a judgement; the two are set together. `goal` is 1 to 4000 characters. `judge` names a persona that must be read-only (`read_code`, `comment`, `reject_stage` and nothing else) and run `claude`, `codex` or `fake`. A Claude Code or Codex judge is started as Real agents, "Reviewers and judges", says; on a dry run every judge is drover's fake agent.
- With both, the check runs first and must pass: a failing check never reaches the judge.
- The judge is a seat, as a panel's reviewer is: its own pane, and its own directory `seat-<n>` in the ticket folder, the only place it may write. It raises no ask and is granted nothing. It takes the agent slot of the run it judges, so it starts even with `max_agents: 1`. What the stage's agent said in its `done` is in a note in the ticket folder (`notes/<nn>-<k>-builder-summary.txt`), as data.
- The judge ends by writing `verdict.json` in its seat directory and running its `done`:

  ```json
  {
    "met": true,
    "reasons": "total() adds the tax of the order's country; the fixture for every country passes.",
    "evidence": [
      { "repo": "api", "file": "src/cart.ts", "line": 41 },
      { "output": "12 pass, 0 fail" }
    ]
  }
  ```

  `met` is `true` or `false`. `reasons` is 1 to 4000 characters. `evidence` has at most 20 entries, each either a file (`file`, with an optional `repo` and `line`) or quoted output (`output`, 1 to 2000 characters), never both. `reasons` and `output` hold no control character other than a line feed (so no tab), `file` and `repo` none. A verdict of met needs at least one entry, and every file it cites must exist: a regular file, by its real path, in that repo's worktree (in any of the ticket's worktrees when `repo` is left out) or in the ticket's `notes/`, with at least `line` lines. A file that is missing, a link, larger than 256 KiB, not of this shape, or met without evidence that exists refuses the `done` with a fixed text (`bad_verdict`) that names the field and nothing the file holds; the judge goes on and can report again.
- What drover read at the `done` is kept where no agent can write, and only that copy is used. A `verdict.json` changed or removed afterwards changes nothing.
- The log says `judge.verdict` (`met` or `not met`) when a verdict is taken. Before it does anything, drover reads what changed in the worktrees, as after any stage: a change that needs your approval is asked about first, whether the verdict is met or not.
- A verdict is about the trees the judge was seated on, with or without a check. drover takes the worktrees' trees when the judge's seat starts and keeps them with the seat. A verdict, met or not, is applied only when the trees the diff read accepted are those trees. The stage's agent is still alive while the judge reads, so from the moment its judge is queued until the verdict is in, every tool call of that agent is denied (`Your work is being reviewed: ...`, logged `hook.deny`) except its own `drover ask` and `drover done`: it cannot swap a file in and back under the judge. That holds for an agent whose tool calls reach drover's hook; a background process it started earlier is not stopped by it, and is what the comparison of the trees is for. If the stage's agent or anything else changed a file meanwhile, the verdict is dropped (`judge.stale`), nothing of it is told to anybody, and a fresh judge is seated on the worktree as it is now. The second dropped verdict in a row in one round stops the stage: `<stage> stopped: the worktree changed while its judge read`.
  - **met**, applied: the log says `judge.met`, the verdict is kept in `<ticket folder>/results/<nn>-<stage>-verdict-<round>.json`, and the stage goes to its gate, if it has one, and passes.
  - **not met**, applied: the log says `judge.unmet`, the reasons go to a note, the same agent is told its path (as data to read, not as instructions) and a new round starts. Nothing of a verdict is typed into a pane.
- A judge has 10 minutes. One that times out, loses its pane or is interrupted by a daemon restart is started once more. If the second try gives no verdict either, the stage stops with `<stage> stopped: the judge did not finish`: a judge that did not finish never counts as met. If drover cannot take the worktrees' trees when it is about to start the judge, no judge is started; twice in a row stops the stage with `<stage> stopped: the worktrees could not be read to seat its judge`.
- A loop always ends. It ends in one of four ways other than its condition holding, each with the ask `<stage> stopped: ...` (`more rounds`, `take over`, `cancel`) or the budget ask:
  1. **Rounds.** `max_attempts` rounds were used (`rounds used up`).
  2. **No progress.** Two rounds in a row gave the same failing check output, or the same judge reasons, once timestamps and durations are taken out (`no progress`).
  3. **Time.** A round ran past twice the stage's `timeout`, or the judge did not finish in its two tries. A worktree that keeps changing under the judge (above) or under the check stops the stage at the second time in a round.
  4. **Tokens.** The ticket reached `limits.tokens_per_ticket`. A judge's tokens count against it, and no judge starts while the ticket is at its cap: you are asked first.
- The proof a passed stage is recorded with says what stood behind the pass: `verified` when a check passed (with or without a judge), `judged` when a judge's verdict of met alone did, `reported` when only the agent said so. With a check and a judge, the check vouches for the trees it ran on: if the worktree is no longer that when the verdict comes, the check runs again and a fresh judge decides.
- Each report is judged by a judge of its own, started after it. Pausing a ticket ends its judge; resuming seats a fresh one. What the stage's agent reported, the judge's two tries and the count of dropped verdicts are kept on disk, so a daemon restart loses none of them: a judge at work is interrupted and started once more, its verdict is used, and a second try that does not finish stops the stage however often the daemon restarts.

### One-off loops

`drover loop` starts a loop from the command line, without a ticket of yours and without the project's flow:

```
drover loop "The cart total includes tax for every country in the fixtures" --until "bun test" --persona minimalist --repo api
```

- It makes a ticket `LOOP-<n>` of one stage, `loop`, owned by `--persona`, on the one repo `--repo`, and starts it. The number counts up over all projects. The ticket's title is the goal's first line that is not blank, and the goal is its `ticket.md`: the agent reads it there, and is typed only a fixed sentence. Board, inbox, budget, ask-first rules, take over and cancel work as for any ticket, and it counts against `max_active_tickets`.
- The condition is `--until` (a command run in the repo's worktree after each `done`, as a stage's `check`), `--judge` (a persona that judges the goal, as a stage's `judge`: read-only, running `claude`, `codex` or `fake`), or both. One of them is required.
- The goal is 1 to 4000 characters, not all blank, with no control character other than a line feed. `--until` is 1 to 1000 characters with no control character.
- `--rounds` is 1 to 50, by default 10. A round has the stage's usual 60 minutes. The loop ends as any loop does: at its rounds, on no progress, on time or at the token budget, each time with an ask. There is no unbounded form.
- The agent may change the whole repo, or with `--paths src/cart,test` only those paths (relative, no `..`). No important change is approved in advance: each one is asked about.
- `--project` names the project, by the name `drover project list` shows, when two registered projects have a repo of that name. Without it every registered project is read to find the repo, and one whose `drover.yaml` cannot be read refuses the loop by name; `--project` leaves the others out.
- `--dry` runs it with the fake agent. Without it, a loop with a real agent starts only when the preflight finds nothing (see Real agents), asked about the loop's own repo, persona and judge.
- When the condition holds, the ticket is done and the inbox gets a note; answer it (`pass`) to close it. Nothing is pushed and no pull request is opened. If the persona holds `commit`, drover has committed what it changed on the ticket's branch, the note is `LOOP-<n> finished on branch <branch>`, and the clean worktree is removed. If it holds no `commit`, the note is `LOOP-<n> finished: its changes are not committed` and names the worktree, which is kept while it has uncommitted changes.
- What the command itself refuses (no goal, no `--persona`, no `--repo`, `--rounds` that is no number) is a usage error, exit 2; what the daemon refuses (`bad_loop`: a bound out of range, an unknown persona or repo, a judge that may write) exits 1 and creates nothing.

## Rounds that did not hold

Each time a round does not hold, drover keeps what the worktrees held at that moment, so that two attempts can be compared: by you, by the next agent, and by drover itself.

- **What is kept.** A round is kept when its check failed, when the stage's commit was refused, when its judge found the goal not met, when the review panel rejected it, and when you rejected it at a gate or failed a human stage. Per repo, drover makes a git ref of its own in the project's main checkout, `refs/drover/<ticket key>/<nn>-<stage>/<place>`, where `<place>` counts the rounds kept for that stage run from 1 (round numbers start again after `more rounds` and after a resume, the place does not). The ref names the branch head when the worktree is exactly that commit, else a commit drover makes of the worktree's files on no branch, its parent the branch head. That commit is made with `git commit-tree`: no hook runs, nothing is signed, and its author is `drover <drover@localhost>`, so a repository with no git user, or with commit signing on, keeps rounds all the same. No branch moves, nothing is checked out, and drover runs no `gc`, `reset` or `checkout` for any of this. A ticket key that ends in `.lock` is kept under `<key>+`, since git takes no such name.
- **Never pushed.** drover's own push sends exactly `refs/heads/<branch>`, and `git push` and `git push --all` do not send `refs/drover/*` either. A `git push --mirror` by you would, and so would a push refspec of `refs/*` that you set: leave those out for a repository drover works in, or delete the refs first (`git for-each-ref refs/drover/`).
- **Pruned.** When a ticket becomes `done` or `cancelled`, drover deletes its refs in every repo of the project, with its own list of them. A ticket that fails keeps them, so a retry goes on from its kept rounds; one that is still failed when the daemon next starts is pruned then. If git cannot delete them, the ticket's log says `round.prune.fail` and the daemon tries again when it next starts. A dry run keeps and prunes like any other.
- **Keeping never stops a round.** If a round cannot be kept (git fails, the disk is full), the log says `round.keep.fail` and the round goes on as it would have without it.
- **No progress.** A stage whose persona may edit code is stopped for `no progress` when two rounds kept in a row for one run have the same files in every repo, whatever the check printed or the judge said. The same holds across runs, for the review panel's reject only: a stage the panel sent back whose next reported pass leaves the worktrees exactly as the panel rejected them stops before its gate and before the panel runs again. Your own reject at a gate holds the next run to nothing, since what you rejected may lie outside the files. The ways on from that stop, which its ask names too: answer `more rounds`, and the agent must change a file before it reports again (the answer alone does not lift the rule); `take over` and change a file yourself; or start a stage of your choice with `drover ticket move <key> <stage>`. A stage whose persona cannot edit code (a `spec` or `pr` stage, a judged stage that writes only in its run directory) has the same files by construction, and is held only to the rule of the same output twice.
- **For the next agent.** From the second kept round on, the prompt of a new round and the feedback of a reject name one more file in the ticket's `notes/`: the diff from the round kept before to this one, repo by repo, each cut at 256 KiB with a line that says so. The agent gets that file, never a ref's name, and is told it is data to read.
- **For you.** `drover ticket diff <key>` prints the diff between the ticket's last two kept rounds, each repo under a line such as `api: 03-build round 1 -> 03-build round 2`, with control characters shown as `?`. `--stage <id>` takes the last two of that stage; `--rounds <a>..<b>` takes two by their place in that list, counted from 1 (`--rounds 1..3`). With fewer than two kept rounds it says so. On the board, `D` opens the same comparison for the first repo in a pane.

**Reject notes.** A reject can carry notes that point at lines:

```
$ cat notes.txt
api:src/cart.ts:12 the total ignores the discount
api:src/cart.test.ts:40 this test asserts nothing
the naming is off throughout
$ drover answer 7 reject --note "see my notes" --notes-file notes.txt
```

- A line of the form `<repo>:<path>:<line> <text>` is anchored to that line of that file in the ticket's worktree of `<repo>`; any other line is a general note. Blank lines are skipped. The file is a regular file of at most 64 KiB (a link is not followed).
- Notes go with a `reject` of a gate or a `fail` of a human stage, and with nothing else.
- drover replaces every control character with `?`, cuts each note to 2000 characters, and writes them to `reject.human.json` in the ticket folder: `findings` (each with `repo`, `file`, `line`, `text`, like a reviewer's) and `notes`. The feedback of the reject names that one path. Nothing of your notes is typed into a pane; agents may read the file and none can write it.
- An anchor that points at no file and line of the worktree (a typo, a file that is gone, a line past the end, a line that only looks like an anchor such as `C:\x:1 y`) is not dropped: it becomes a general note with its whole line, and the log's `reject.notes` line counts how many did.
- A later reject without notes removes the file, so no stale notes are handed on.
- If the notes file the board's editor left cannot be taken (over 64 KiB, or no regular file), the reject still goes through, without notes: the answer says so (`warning: ...` from `drover answer`, the board's status line), and the log has `reject.notes` with `the notes file could not be read`.
- The next gate of the ticket says which of your anchored notes are on files changed since, as `Your reject notes on files this diff touched: api:src/cart.ts:12` and `Not touched: ...`. That is by file, not by line, and says nothing about whether the note was answered.
- From the board: `n` on the gate or task opens your editor on a notes file for that ask; save it and reject with `r`.

## When a plan's limit is hit

An agent that stops because its plan's usage limit or a rate limit is reached has not failed, and has not used a round. drover treats that stop as a cause of its own.

```yaml
limits:
  billing: {claude: subscription, codex: api}   # per agent kind; default: subscription for each
  warn_at: 80                                    # percent of a plan window, 1 to 99; default 80
  limit_probe_min: 30                            # minutes between probes when the reset time is unknown; default 30
```

- **`limited`.** The ticket goes to the state `limited`, marked `z` on the board. It holds no slot. The run keeps its round and its state, no stop and no timeout is counted for it, and its pane stays open. Nothing is typed into it and you are not asked anything. You may pause it, cancel it or take it over (`t`); resumed, it is active again, and drover parks it again when it next looks and the limit still shows, which counts as one more limit stop of the three.
- **A kind billed by `subscription`** is held: while the hold lasts no agent of that kind starts (a stage's agent, a reviewer, a judge, a supervisor turn) in any project that bills it by subscription. Tickets whose next agent is of that kind stay queued. Other kinds, and projects that bill the kind as `api`, go on.
- **A kind billed as `api`** holds nothing: only the limited run waits, 5 minutes, then 15, then 60 when it is limited again with no round completed in between. `limits.tokens_per_ticket` is the only money control for such a kind.
- **Where you see it.** The board's header and `drover daemon status` say `claude limit, resets 14:10`, or `claude limit, reset unknown` (local time). `drover limits` lists the holds and the limited runs. One Telegram ping is sent per hold when pings are on, and each limited run has one `limit.hit` line in its ticket's log.
- **While it is limited** a ticket can be paused, cancelled or moved: `drover ticket move <key> <stage>` ends its run and starts that stage with a fresh agent in its first round: at once for a kind that is not held (if the limit still shows, it is parked again), and for a held kind when the hold ends, the ticket waiting `queued` until then. A panel stage whose reviewers are all of a held kind is not started while the hold lasts; with one reviewer of another kind it starts, and the held reviewer's seat waits. A reviewer or judge whose session record says its agent stopped on a limit is ended `limited` at drover's next look, not at its timeout. The supervisor gets no turn while its own kind is held, also on a ticket whose run is being tried.
- **At the reset** drover types one fixed line into the same pane, when its agent is at its input box, and the run goes on in its round. When the pane is gone or not at its input box, a pane that is there is closed and the stage starts again in the same round: with a fresh agent, or, when the pane had gone by itself and the session can be resumed (see Resuming the session), in the agent's own session. With no reset time known, one limited run of the kind is tried every `limit_probe_min` minutes as a probe and the others wait; when the probed run is not limited again two minutes later, the hold is dropped and the others are tried. `drover limits clear <kind>` drops a hold and tries now.
- **A reviewer or judge** that is limited ends, is seated again without using its one retry, and its ticket waits as above. A supervisor turn that is limited ends and is not counted against its ask while its kind is held; an ask gets at most three such turns.
- **You are asked in two cases**, with one `choice` ask (`keep waiting`, `cancel`): a run was limited three times with no round completed in between, or a kind has been held for 5 hours with no reset time known. The supervisor does not propose on that ask and autonomous mode does not answer it.
- **Near the limit.** Where an agent's own files give a reliable figure for its plan window, the header shows `codex 5h 83% resets 14:10` from `warn_at` percent on, with one ping per window. It only warns: nothing is held before a limit is hit. Neither Claude Code's nor Codex's session record was found to hold such a figure, so today no warning is shown for either.

How drover knows: it reads only the agent's own session record and its screen, and takes what it finds as a match, never as text. It does not call a provider's usage endpoint and reads no login file to learn your plan. A pane shown as working is never read. Limit detection is for Claude Code: its session record says a limit stopped it and, for a usage limit, when the limit resets (believed up to 8 days ahead), and its limit messages are matched on the screen as whole lines. For Codex it is off until a sample of a real Codex limit stop exists: a Codex agent stopped by its limit is nudged and stopped like any quiet agent. The Claude Code messages were taken from its session records and have not been checked against a real screen.

What is on a screen can be printed by the agent itself, so drover trusts it little. A limit message on the screen parks only that agent's own run, which gains waiting and nothing else. It holds its kind only where you bill it by subscription, and each hold is said in the header and by one ping. A reset time read from a screen counts only within the next 5 hours, and only the first time in a row for one run (drover's fake agent is the only kind whose screen gives one; for Claude Code a screen alone always means `reset unknown` and a probe). The third limit stop in a row asks you. So between two rounds an agent completes, a line it prints can hold its kind for at most 5 hours and one probe interval before you are asked; the rounds themselves are bounded by `max_attempts`.

## Self-audit

A stage whose agent edits code has the agent look at its own work once more before the stage's condition is checked. The stage key is `self_audit: true | false`. It is on by default for a stage whose `owner` is a persona holding `edit_code`, and off for every other; it cannot be set on a panel (`owners`), a `human` stage or a script-only stage. A one-off loop follows the same default for its `--persona`. Tickets started before this version are not audited.

```yaml
  - id: build
    owner: minimalist
    prompt: prompts/build.md
    self_audit: false   # this stage reports done without an audit
```

- **The first `done`.** When the agent of an audited stage runs `done --status pass`, drover takes the tree of each worktree, keeps them on the run, and refuses the `done` with the code `audit_required` and a fixed checklist: read `ticket.md` and the approved spec again; write `trace.json`; look at boundaries and failure paths; fix what is missing; run the same `done` again. The checklist is one constant text. Nothing of the ticket, the spec or the agent's summary is in it. The log says `audit.required`.
- **The next `done`** is taken only when every worktree's tree is exactly as it was at that refusal, and then the trace is checked. An agent that writes its trace after the refusal, as the checklist says, is refused once. If any file of a worktree changed since the refusal, the `done` is a first one again: the new trees are kept and the checklist comes back. So the same rule covers every round: after a failed `check` or a judge's "not met" the agent edits, and audits again.
- **Not a round.** A refusal counts nowhere: no round, no reject. The round's time limit (twice the stage's `timeout`), which a refusal does not start again, and the ticket's token budget end a stage whose agent never gets past its audit. `done --status reject` is never audited.
- **The trace** is `trace.json` in the stage's run directory, at most 256 KiB:

  ```json
  {
    "criteria": [
      { "id": "AC-1", "evidence": [
        { "kind": "file", "repo": "api", "path": "src/cart.ts", "line": 41, "note": "total() adds the tax of the order's country" },
        { "kind": "test", "repo": "api", "path": "test/cart.test.ts", "line": 12 },
        { "kind": "output", "path": "test-output.txt", "note": "12 pass, 0 fail" }
      ] }
    ]
  }
  ```

  It has 1 to 200 criteria, no id twice, each with 1 to 20 evidence entries, at most 400 in all. `kind` is `file`, `test` or `output`. `path` is relative, with no `..`. For `file` and `test` it is a file in the worktree of `repo` (which may be left out when the ticket has one worktree), and `line`, when given, is a line that file has. For `output` it is a file the agent saved in its run directory. `note` is optional, 1 to 500 characters. `path` is at most 1024 characters and `repo` at most 100, and no string holds a control or format character or a line or paragraph separator (a `note` may hold line feeds).
- **Criteria in `scope.json`.** The spec stage may list the acceptance criteria in its `scope.json`: `"criteria": [{"id": "AC-1", "text": "The total includes tax."}]`, at most 200, each `id` 1 to 32 letters, digits, `_` or `-` (starting with a letter or digit, none twice), each `text` one line of 1 to 500 characters. The spec gate shows them under `Acceptance criteria:` and approving the gate keeps them with the scope, in the ticket's `scope.json`, which the builder can read. A later spec's list replaces it. With an approved list, a trace must hold exactly those ids, each once. Without one (a flow with no `spec` stage, a spec that listed none, a one-off loop) the agent names the criteria itself, from the ticket, and needs at least one.
- **What drover checks, and what it does not.** drover reads the trace as data: a regular file in the run's own directory, not a link, of bounded size and of this shape, with every cited path a regular file by its real path inside a worktree of the ticket or the run directory, and every cited line present. Each cited file is read once, a file over 8 MiB has no lines, and one check reads at most 32 MiB of cited files in all. A `done` with the trees unchanged and no `trace.json` at all gets the checklist again. A trace that fails refuses the `done` with the code `bad_trace` and a fixed text that names the place by number and field (`criterion 2, evidence 1: line`) and nothing the file holds; the agent mends it and runs `done` again. drover does not judge whether the evidence proves the criterion. That is the agent grading itself, so an audit never changes the proof level: a stage passes as `reported`, `judged` or `verified` exactly as it would without one.
- **The kept copy.** A trace that passed is kept as checked in `<ticket folder>/traces/<nn>-<stage>.json` (the log says `audit.pass`). Agents may read that folder and none can write it. Every panel reviewer's prompt names it as data to read; the template's `coverage` reviewer checks each criterion's evidence against the change.
- **A restart** between the two calls loses nothing: the trees of the refusal are in the store. If drover cannot take a worktree's tree, the `done` is refused with a text that says to run it again, and nothing is kept. A worktree that is no longer a folder of its own fails the ticket at that `done`, as on any stage.
- **Dry runs.** drover's fake agent answers `audit_required` by writing a trace (one saved output per approved criterion) and reporting again, so a dry run passes an audited stage with two `done` calls.

## Architecture

A change of architecture often matches no path pattern: a new layer, a module that starts to import another, a pattern replaced in place. drover holds it in four layers.

1. **The fence.** The spec lists, per repo, the files and folders the ticket may touch; you approve it at the spec gate. An edit outside it asks you first, and each stage's changes are compared with it before the stage passes (see "The fence and important changes").
2. **`ARCHITECTURE.md`**, at the top of a repo: its layers and modules, which may depend on which, and what is never done. It is on the ask-first list (`ask_first.architecture`), so a change to it needs your approval, in the spec or when an agent tries it. The default prompts name it: the spec says, per repo, that the change fits it or how it departs from it (a departure is an important change, listed with the repo's rule file when it has one); the builder edits it, with the rule file, only for a departure the approved spec declares; each reviewer checks the change against it and against the records in `docs/decisions/`. These are sentences in `prompts/` of your project: yours to edit, and words to an agent, not a check.
3. **The linter.** Where the repo has a rule file of a dependency linter drover knows, the daemon runs that linter itself after every stage that edits code. The rest of this section is about it.
4. **The records.** For each repo in which you approved an important change, the `pr` stage's persona writes a decision record in `docs/decisions/`, in the same pull request. See "Decision records" below.

**What is looked for.** Nothing is added to `drover.yaml`: a repo that has the rule file gets the linter.

| Linter | Rule file, at the repo's top | Program, in the ticket's worktree | Command, run in the worktree |
|---|---|---|---|
| dependency-cruiser (TypeScript, JavaScript) | the first of `.dependency-cruiser.js`, `.dependency-cruiser.cjs`, `.dependency-cruiser.mjs`, `.dependency-cruiser.json` | `node_modules/.bin/depcruise` | `<worktree>/node_modules/.bin/depcruise --config <rule file> --output-type err <target>`, where `<target>` is `src` when the repo had `src` at its top when the ticket started and `.` when it had not |
| import-linter (Python) | `.importlinter` | the first of `.venv/bin/lint-imports`, `venv/bin/lint-imports` | `<worktree>/<program> --config .importlinter --no-cache` (without `--no-cache` import-linter writes `.import_linter_cache/` into the worktree) |

Both command lines were run against the real tools (dependency-cruiser from npm, import-linter from PyPI): each exits 1 on a violation.

A repo that has both rule files gets both linters, dependency-cruiser first. Rules kept in `package.json`, `pyproject.toml` or `setup.cfg`, a linter installed somewhere else, and sources that are neither in `src` nor meant to be read from the top are not covered: add your own command to the stage's `check`.

**When it runs.** After every stage whose persona holds `edit_code`, on a ticket and on a loop, a dry run included: once the stage's `check` passed and its changes were read with nothing in them left for you to approve, and before the review panel's verdict, a judge's verdict and the gate. It never runs in `drover review` (the rule file and the linter there are the pull request author's), nor after a stage whose persona cannot edit code. It runs as `check` runs: in the worktree, with the same reduced environment, stopped with everything it started after 10 minutes or the stage's `timeout`, whichever is less, its last 64 KiB of output kept.

**What follows.** A linter that passes changes nothing but the gate's text, and no proof level: a stage is `verified` by its `check`, not by the linter. A linter that fails, or runs out of time, is a failed round like a failed `check`: its output goes to a file under `notes/`, the agent is told where it is, and the same output twice, or a failure in the last round, stops the stage for you. A linter that writes into the worktree has its files read like an agent's (the fence, the ask-first list) and is run once more on the result; for one report of the agent the linters are started twice at most, and a third start stops the stage (`the worktree changed while its architecture rules ran`): add what the linter writes to `.gitignore`. Every gate of such a stage has one line, and `evidence.md` has the same per run:

```
Architecture rules: api: dependency-cruiser passed; web: import-linter is not installed in the worktree (not run)
```

A repo with both linters has a part for each. A linter that ran with a rule file you approved a change of says `<linter> passed, with <file> as changed in this ticket`: your approval named the file, not its content, so look at it.

**A linter that is not run.** Each of these is said in that line and is no failure:

- `<linter> is not installed in the worktree (not run)`: the program is not there or is not executable. drover installs nothing; your `setup` script can.
- `<file> found, not run: drift.linters is false in drover.yaml`: you switched the linters off for the project:

  ```yaml
  drift:
    linters: false   # default true
  ```

  The switch is part of the snapshot a ticket takes when it starts.
- `<file> found, not run: it was changed in this ticket and that change is not approved`: the rule file differs from what the ticket started with, and no approved important change names it. With the default `ask_first` list a change to the rule file asks you before this point; a project that removed those patterns gets no ask and no run. Approve the change (in the spec, or at the ask) and the linter runs with the content the stage's changes were then accepted with.
- `<linter> not run: its rule file changed after it was approved`: your approval names the file, and drover holds it to the content it was first accepted with. The same file rewritten later in the ticket, by the same stage or another, is not run; nothing asks you again. Look at the file at the gate.
- `<linter> not run: its rule file was removed in this ticket`: the repo had the rule file when the ticket started and has it no longer (removed, or renamed: the new name counts as a changed rule file).
- `<linter> not run: the linter program appeared or changed in this ticket; install it in setup`: the program is not one drover saw in the worktree before the ticket's first agent started, nor one your `setup` script brought (setup runs before the first stage that edits code or has a `check`; a program that was already there when setup started, and that drover had not seen at the ticket's start, stays untrusted whatever setup does to it); or the program's file, or the file its link leads to inside the worktree, is among the files the ticket changed. There is no approval for this: install the linter in `setup`.
- `<linter> not run: the linter programs were not looked at when this ticket started`: the ticket was started by an older drover, which kept no such look; none is taken later. Start a new ticket.
- `<linter> not run: its rule file was changed and its content could not be read`: the change is approved, but git gave no content for the file (a link or a submodule entry in its place).
- `<file> found, not run: the repo's git config is not safe`: read again in the worktree right before the linter, the git config names a program drover would refuse a ticket for (see `unsafe_repo_config` under "Things to know").

A rule file that is a link or anything but a plain file fails the round without anything being run.

**Other languages.** drover runs no other linter by itself. Add one to the stage's `check`: `go-arch-lint` for Go, ArchUnit for Java and Kotlin (as a test), `cargo-deny` for Rust (which crates may be depended on), `eslint-plugin-boundaries` where ESLint already runs.

**What stays uncaught.** A redesign inside fenced files that breaks no dependency rule. The reviewer persona and you at the PR gate are the last checks.

### Onboarding a repo

Layers 2 to 4 need files a repo may not have yet. `drover project add` prints one line for each repo of the project whose folder has no `ARCHITECTURE.md` at its top (a link or a folder of that name counts as none), after its warnings and every time you run it:

```
repo web has no ARCHITECTURE.md: the architecture file, the dependency rules and the decision records are off for it; the scope fence still applies. To have them written in a ticket: drover project onboard shop --repo web
```

Doing nothing is declining: the project is added all the same, and that repo keeps the fence only.

`drover project onboard <project> --repo <r>` adds a ticket with the key `ONBOARD-<r>` and the title `Onboard <r>: ARCHITECTURE.md and dependency rules`. It is added, not started: `drover ticket start ONBOARD-<r>` starts it, in the project's default flow unless you give `--flow`. Its body is a fixed text of drover's with the repo's name in it, and nothing read from the repo: write `ARCHITECTURE.md` from the code as it is (layers and modules, which may depend on which, the main entities, the patterns in use, a "never do" list); for TypeScript or JavaScript add dependency-cruiser as a dev dependency and a `.dependency-cruiser.cjs`, for Python import-linter and a `.importlinter`; describe what is, with a rule the code breaks today listed as a known exception; declare each of these files in the spec.

It is a ticket like any other, with no power of its own. `ARCHITECTURE.md`, the rule file and the dependency manifest are on the ask-first list: the planner declares them in the spec as important changes, you approve them at the spec gate (or at the ask an agent raises when it tries one that was not declared), you read and correct the result at the gates, and, when the flow it runs has a `pr` stage, it arrives as a draft pull request. Nothing is written into a repo outside a ticket.

- The command is refused when the project has no such repo (`unknown repo <r>; repos: ...`), when the repo's folder already has the file (`repo <r> already has ARCHITECTURE.md`), when the repo's folder cannot be looked into (`the folder of repo <r> cannot be read`), and when a ticket `ONBOARD-<r>` exists in any state, a closed or cancelled one too (`ticket ONBOARD-<r> already exists`; a key that differs only by case, such as a ticket `onboard-<r>` of yours, counts): for a second attempt, add an ordinary ticket under a key of your own. A repo whose name is longer than 56 characters makes a key longer than a ticket's may be, and is refused as an invalid key.
- The offer looks at the repo's folder as it is on disk. The decision records look at the commit a ticket's worktree starts from: they begin with the first ticket started after the onboarding's pull request is merged and your checkout has it.
- A linter the onboarding ticket adds is not run in that same ticket: its program appeared in the ticket (`<linter> not run: the linter program appeared or changed in this ticket; install it in setup`). It runs from the next ticket on, once your `setup` script installs it in the worktree.

### Decision records

When you approved an important change in a ticket (in the spec, or later in an ask), the `pr` stage's persona writes a short record of it in that repo: what changed, why, and the ticket key. It lands in the same pull request as the change.

- **Only in a repo that had `ARCHITECTURE.md` or `docs/decisions/` when the ticket started.** What counts is the repo as the ticket found it, not what a stage made there since. In a repo that had neither (you declined the onboarding, or never ran it) this layer is off: no record is asked for, the default prompt tells the persona to write none, and a write under `docs/decisions/` there is judged like any other write of that persona (it asks you first). The gate says `no ARCHITECTURE.md and no docs/decisions, so none (drover project onboard)` for that repo. Everything below is about the other repos.
- **Who writes it.** The persona that owns the `pr` stage, when it holds `edit_docs` (the template's `scribe` holds `read_code`, `edit_docs`, `commit` and `comment`). The default `prompts/pr.md` tells it to. drover does not write the record. A `pr` persona without `edit_docs` writes none, and the gate says so: `Decision records: none: <persona> does not hold edit_docs`.
- **The file name.** `docs/decisions/<name>.md`, directly in that folder, where `<name>` is 1 to 100 letters, digits, `.`, `_` or `-`, starts with a letter or digit, and holds the ticket key as a word of its own: no letter or digit right before or after it (`2026-11-24-S-1.md` is S-1's; `S-10.md` is not). The prompt asks for `<today's date>-<ticket key>.md`. The limit of that rule: `.`, `_` and `-` end a word and are also characters of a key, so S-1 also owns `S-1-2.md` and `S-1.2.md`, and a ticket whose key is a bare number or one letter (`24`, `S`) owns `2026-11-24-S-1.md`. Where keys nest like that, one ticket can change another's record with no ask; the change is still in the diff you are shown.
- **What needs no ask, and what still does.** Creating or changing a file of that name, by the `pr` stage's persona, in such a repo that has an important change you approved in this ticket, needs no ask and is outside the scope fence: it records what you already approved. Everything else that persona writes is judged as before. `ARCHITECTURE.md`, a record under another name, a file in a subfolder of `docs/decisions/`, a record in a repo with no approved change, and deleting a record all ask you first; any other file of a repo is outside the powers of a persona that holds `edit_docs` without `edit_code`. A path is taken by where it really leads, so a link named like a record is judged as the file it points at. A `docs` folder that is new with the record is no finding for the record itself; any other file in it still is.
- **How the persona is held to that.** Its file tools by the hook, as above. Its sandbox is not narrower than the worktrees: a command it runs can write elsewhere in a worktree during the stage. The check of the stage's changes judges every changed path by the same rule, so such a write is a finding you are asked about before anything is committed, and nothing reaches a branch that is pushed without your answer.
- **What drover checks before the `pr` gate.** For each such repo with an approved important change, in the tree that was judged and will be committed (not the worktree's folder: a record git ignores is no record): that the ticket has a record in `docs/decisions` (a regular file, not a link, of at most 64 KiB; at most 50 records of one ticket, in a folder of at most 1000 entries; a `docs` or `docs/decisions` that is a link holds none), that one of its records names the ticket key as a word of its own, and that its records together hold each reason you gave with an approval, word for word: the same characters in the same case, as words of their own, where any run of spaces and line breaks counts as one space (so a quote wrapped over two lines is still the quote). A record that fails is a failed round: the agent is sent one fixed sentence that says what to write, and which of three things is wrong (`no record file for this ticket in <repo>`, `the record does not name the ticket key`, `the record does not quote the reason you were given`); nothing of the record and no reason is sent. The stage stops for you when the same thing is wrong twice in a row or its rounds are used up, and that ask names the repo. This is a check of shape. drover does not judge whether the record says what really changed or why: it is an agent's text.
- **Where you read the record.** Not at the gate: the gate's line names the file and shows nothing of it, and the review panel ran before `pr`, so nobody but you reads a record before it is pushed. Read it with `drover ticket diff <key>` or in the worktree before you approve the `pr` gate, and in the draft pull request after.
- **Your reason is part of the diff.** A reason you give with `--why` is kept with the approved change, in the ticket's `scope.json`, where the `pr` persona reads it. The record quotes it, so your words are committed to the repo and pushed with the pull request. That is the only way a reason reaches a pull request: a `pr.md` that holds a reason of the ticket is refused (`pr_reason`), so it is never in a body drover posts. Only a reason of at least 4 words or 24 characters is looked for there, as words of its own, whatever its case; a shorter one (`ok`, `needed`, `looks good`) cannot be told from ordinary prose and is not looked for. The title drover posts is the ticket's key and title and is not checked. An important change approved at the spec gate with no reason, or by a drover from before reasons were kept, has none to quote: the record then needs the key alone, and the gate says `reason not recorded` for it.
- **Approvals that need no record.** Only an important change does. Widening the fence, a one-time grant of an action and a raised token budget are approvals with no important change, and no record is asked for them.
- **At the gate.** After the important changes: `Decision records: api: docs/decisions/2026-11-24-S-1.md; web: no ARCHITECTURE.md and no docs/decisions, so none (drover project onboard)`.
- **Dry runs.** drover's fake agent writes a record of that shape (the key and each stored reason) where one is asked for, so a dry run passes `pr`.
- **Later readers.** A record is read later by people and by agents (a reviewer's prompt points at `docs/decisions/`). It is text an agent wrote, to be read as data like any file of the repo.

### Drift report

`ARCHITECTURE.md` and the decision records are only worth reading while they are true. `drover drift` has an agent compare them with the code and tells you where they differ:

```sh
drover drift shop                     # every repo of shop that has ARCHITECTURE.md or docs/decisions
drover drift shop --repo api --persona skeptic --dry
```

It prints `DRIFT-<n> started: <repos>`. You run it by hand; nothing schedules it.

- **The ticket.** `DRIFT-<n>` (the first free number), of kind `drift`, with two stages: `drift`, the reader, and `read`, yours. It does not use the project's flows. It has one worktree per repo, on the branch `drover/drift/<key>`, and counts against `max_active_tickets` like any ticket; board, inbox, budget, pause and cancel work as for any ticket.
- **Which repos.** Those whose main checkout has a regular file `ARCHITECTURE.md` at its top or a folder `docs/decisions` (a link counts as neither). `--repo` takes one of them. When none has either, the command is refused before any ticket is made and names `drover project onboard`.
- **The reader.** The persona `standards` unless `--persona` names another; it must run `claude`, `codex` or `fake`. Whatever its file says, it holds `read_code` alone on this ticket, and it is started in its run directory, the only place it can write, like the writer of a review's brief. Its prompt is drover's own fixed text. With a real agent the start is preflighted as any ticket's is; `--dry` runs the fake agent, which writes a report that says nothing differs.
- **The report.** The reader writes `drift.md` in its run directory: one heading per document it read, under it one bullet per difference (what the document says, what the code does, and `repo:file:line` where the code shows it), or the one line `No drift detected`. When it reports, drover keeps a copy as `<ticket folder>/drift.md`; a `drift.md` that is missing, empty, a link or larger than 256 KiB refuses its `done` with a fixed text. That copy is your `read` task, with control characters replaced; above 64 KiB the task is cut and names the file. `pass` ends the ticket, and its worktrees are removed when they are clean.
- **Nothing is changed.** The ticket has no `pr`, `watch` or `remember` stage, no `setup` and no `check`: nothing is committed, pushed or written to the vault, and no linter runs. A file the reader changed in a worktree all the same is held by the diff check, as for any stage whose persona may not edit.
- **What it is not.** The report is an agent's text: data, never typed to an agent and never read as an instruction. drover does not judge whether a difference is real, and fixes none: start an ordinary ticket from what you read. The worktrees are made at the main checkout's head, so a document you have not committed there is not what the reader sees. The branch `drover/drift/<key>` is left in the repo when the worktree goes; `git branch -d` removes it.

## The review panel

A stage with `owners` instead of `owner` is a review panel: several reviewers read the ticket's work at the same time, and drover computes the verdict from what they found.

```yaml
  - id: review
    owners: [security, standards, coverage]
    on_reject: build
    max_attempts: 3
```

- `owners` lists 1 to 8 different personas. Each must be read-only (it may hold `read_code`, `comment`, `reject_stage` and nothing else) and must run `claude`, `codex` or `fake`: no sandbox and no hook hold an OpenCode or Cursor agent to its own directory. A panel stage takes no `check`, `goal`, `judge` or `script`.
- A reviewer that runs Claude Code or Codex is started as Real agents, "Reviewers and judges", says. On a dry run (`drover ticket start <key> --dry`) every reviewer is drover's fake agent.
- The stage's run has no agent and no pane of its own. Each reviewer is a seat: its own pane, and its own directory `seat-<n>` in the ticket folder, the only place it may write. It is launched read-only whatever its persona file says, raises no ask and is granted nothing. Reviewers start together, each as an agent slot of `max_agents` is free; the rest wait. While a panel has reviewers waiting and none at work, one agent slot is kept for it: other tickets' agents do not take it.
- A reviewer ends by writing `findings.<persona>.json` in its seat directory and running its `done`. The file is a JSON array of at most 200 findings (256 KiB):

  ```json
  [
    { "severity": "blocking", "repo": "api", "file": "src/queue.ts", "line": 41, "text": "the retry loop never ends when the queue is closed" },
    { "severity": "raise", "repo": "api", "file": "src/queue.ts", "line": 12, "text": "worth a test for the empty queue" },
    { "severity": "nit", "file": "README.md", "line": 3, "text": "typo" }
  ]
  ```

  `severity` is `blocking`, `raise` or `nit`; `file` is a path relative to that repo's worktree, with no `..`; `line` counts from 1; `text` is 1 to 2000 characters; `repo` is one of the ticket's repos and may be left out only when the ticket has one. `file` holds no control character, and `text` none but a line feed, so the files handed to the next agent are clean. A file that is missing, a link, too large or not of this shape refuses the `done` with a fixed text (`bad_findings`) that names the entry and the field and nothing the file holds; the reviewer goes on and can report again.
- What drover read at the `done` is kept where no agent can write, and the verdict uses only that copy. A findings file changed or removed afterwards changes nothing.
- The verdict is drover's, computed once every reviewer has reported. A reviewer's `--status` is ignored: it only says the reviewer finished. First each finding is checked: its file must be a regular file inside that repo's worktree (by its real path, at most 8 MiB) with at least that many lines. One that points nowhere is dropped and counted in the log (`panel.drop`). A dropped finding that was blocking is not passed over in silence, since the stage's own agent can cause the drop (it deleted the file, or made it larger than 8 MiB): drover asks you `<stage>: <n> blocking finding(s) could not be checked`, naming each as `<reviewer>: <repo>:<file>:<line>: <why>` (`no such file in the worktree`, `the file is larger than 8 MiB`, `the file has no such line`, `not a regular file`, `more than 32 MiB to read in one check`). `approve` lets the panel go on without exactly the findings that ask named (`panel.unchecked` in the log; one more dropped by the time the answer is carried out asks again), and the stage's proof is then `reported`, not `judged`: nobody judged those findings. `reject` has those reviewers review again. The panel never passes with a dropped blocking finding by itself. The checked findings are written to the panel's run directory, `<ticket folder>/<nn>-<stage>/findings.<persona>.json`, and the log says `panel.verdict: <b> blocking, <r> to raise, <n> nits`.
  - **blocking**: any one rejects the stage, once its diff was read (below). The ticket goes to `on_reject` without asking you, and the agent there is told the path of the findings files, as data to read, not as instructions. Nothing of a finding is typed into a pane. At the `max_attempts`-th such reject since you last answered that ask (a pass in between does not reset the count), no new attempt starts: you get the ask `<stage> stopped: rejected <n> times` (`more rounds`, `take over`, `cancel`).
  - **raise**: does not stop the stage. The raise findings of the ticket's latest passed panel are listed in the `pr` gate's ask, after the important changes: one line each, `<persona>: <repo>:<file>:<line>: <text>`, control characters replaced by `?`, the text cut to 300 characters, at most 50 lines and then how many more the run directory holds.
  - **nit**: kept in the findings files, shown nowhere.
- Before any verdict is applied, blocking or not, drover reads what changed in the worktrees while the panel ran. No agent of a panel may write, so any change is asked about first (`<stage>: <n> change(s) need your approval`, each line `power`; the ask says that no agent of this stage is allowed to write). A blocking verdict sends the ticket back only on an unchanged tree, or after you approved what changed: a reviewer's change is never taken for the builder's. If you reject that ask, nobody is told to revert (there is no agent to tell) and no reviewer runs again: the stage stops with `<stage> stopped: files changed while only reviewers ran` and the list. Revert the files by hand and answer `more rounds`, which reads the changes again, or `cancel`; `take over` is refused, since a panel has no agent pane.
- Without a blocking finding the stage then goes to its gate, if it has one, and passes with proof `judged`. A panel whose reviewers were all waived (below) passes as `reported`: nobody judged anything.
- A reviewer has the stage's `timeout`. One that times out, loses its pane or is interrupted by a daemon restart is started once more. If the second try does not finish either, the panel does not pass without it: you get an approve ask, `<stage>: reviewer <persona> did not finish`. `approve` computes the verdict without that reviewer (logged as `panel.without`); `reject` starts it again from a first try. Several such reviewers are asked about one at a time.
- The `pr` gate's ask also says, above the raise findings, each reviewer the latest panel passed without, and for each reviewer how many of its findings were dropped for pointing at no file and line, and how many of those were blocking.
- Pausing a ticket ends its reviewers; resuming starts again those the pause ended, and keeps what the others had already reported. A reviewer's tokens count against the ticket's budget, and no reviewer starts while the ticket is at its cap: you are asked first. A reviewer already at work is not stopped by that ask: every tool call of it but its own `done` is denied until you approve, and it can still run into its timeout while you decide, which uses up one of its two tries.

## Pull requests

The stage with the id `pr` pushes the ticket's branches and opens draft pull requests. It needs `gate: human` and a persona as its owner that runs `claude`, `codex` or `fake`: nothing holds an OpenCode or Cursor agent off the branch that is pushed.

- The stage's agent writes the pull request's text to `pr.md` in its run directory (at most 64 KiB) and reports. drover keeps a copy at that moment, with where each repo's branch would go (the URL of the remote named `origin` in that repo's main checkout) and the commit the branch is at. A report without `pr.md` is refused, and so is one made while `origin` or the branch cannot be read.
- The gate ask shows exactly that: per repo one of `push <branch> to <url> and open a draft pull request`, `no remote named origin; nothing is pushed`, `no commits ahead of the main checkout; nothing is pushed and no pull request is opened` (the branch has nothing the main checkout's `HEAD` has not, and this stage changed no file in that repo), or, for such a repo whose pull request from an earlier pass is still open, `no commits ahead of the main checkout; nothing is pushed; its pull request stays open and is still watched`, or, for a repo this stage changed with a persona that holds no `commit`, `this stage changed files and its persona holds no commit: nothing of this repo can be pushed` (approving such a gate pushes nothing of that repo: the ask that follows, `pr: <repo>: the branch does not hold what the gate approved: this stage's approved changes are not committed`, offers `cancel` alone and names `drover ticket move <key> <stage>`); under a repo that is pushed, the commit its branch is at (12 characters), how many commits that is ahead of the main checkout's `HEAD`, and how many files and lines they change, all read by drover itself and counted from your local main checkout's `HEAD`, not from `origin`: commits you have on local main and never pushed are in the branch and in the pull request, and not in that count (for a repo this stage changed, with a persona that holds `commit`, the line adds that the change is committed on top of that commit before the push); then the title (`<key>: <ticket title>`, at most 200 characters) and the text, each of its lines marked `| ` because an agent wrote it. What is posted is the kept copy, with control and format characters replaced by `?` when it is kept (a tab stays a tab, a CR/LF line end becomes a line feed, a carriage return alone is replaced), so the pull request gets exactly the text the gate's ask holds (a terminal shows a tab in it as `?`, as it shows every control character; `--json` gives the bytes); a `pr.md` changed after the report is not read again. Before each `gh` call drover reads `origin` again and opens no pull request when it is no longer the URL the gate showed (`pr: <repo>: origin is not the remote the gate showed`). A `gh` whose `pr list` answer drover does not know is said as that (`gh pr list gave an answer drover does not know ...: update gh, then try again`), never taken for "no pull request yet".
- Only after you approve that ask does the daemon act, each time the ticket passes through `pr`: it makes the stage's commit (for a persona that holds `commit`), then per repo that has something to propose, in the order of `repos`, pushes the branch to `origin` and opens a draft pull request with `gh`, or finds the open one the branch already has (one from a fork that uses the same branch name is not taken for it). Then the stage's script runs, if it has one, and the stage passes. A later pass through `pr` (the ticket was moved back) asks you again, pushes again, and leaves the text of a pull request that is already open alone.
- drover never merges, comments, marks a pull request ready, or force pushes. A pull request is always opened as a draft.
- Nothing is pushed without that approval. A dry run pushes nothing. A repo without a remote named `origin` is skipped, and so is one with no commits ahead that this stage did not change (`pr.skip` in the log): a hosting service refuses a pull request with no commits. A ticket whose `pr` gate was raised by an older drover (it showed no branch, remote or text), or whose flow has a `pr` stage without a gate, is not pushed either, and the log says why (`pr.skip`): move it back with `drover ticket move <key> pr` so the gate is shown again.
- What is pushed is what that ask showed and you approved. The branch must still be at the commit shown, or, for a persona that holds `commit`, at the very commit drover made for this stage on top of it, and that commit must hold exactly the files the stage's diff check judged. It is sent by its id, so a branch that moves after that look changes nothing. If the branch moved, or `origin` is no longer the URL shown, nothing is pushed and you are asked.
- If a commit hook of the repository changed drover's commit (a formatter in `pre-commit`, say), what would be pushed is no longer what the gate showed: the ask says `the worktrees are not what the gate approved`, and `try again` cannot change that. Run `drover ticket move <key> pr`: the stage runs again and its gate shows the commit as it now is.
- The template's `scribe` holds `read_code` and `comment` only: it writes `pr.md` in its run directory and changes nothing in a worktree, so there is nothing of its to commit.
- A `pr`-stage persona that changes files in the worktree needs `commit`, so that drover commits what you approved before it pushes. Without it those changes are in no commit: drover asks (`this stage's approved changes are not committed`) and pushes nothing of that repo, also when its branch has no commit ahead. Give the persona `commit`, or have it change nothing, and move the ticket back to `pr`.

Three asks can come from this stage, all choices that only you answer:

- `pr: <repo>: <what failed>` with `try again` and `cancel`: a push the remote refused (its output is the body), no `gh`, `gh` not logged in, an `origin` that changed. drover retries nothing by itself. `try again` goes on from where it stopped and first looks for what is already there: a branch that was pushed is not pushed twice, and a pull request that `gh` did create before it failed or ran out of time is found, not created again.
- `pr: <repo>: the daemon stopped during a push or a pull request` (or `git push to origin did not end in time`) with `go on` and `cancel`: drover cannot say whether its last push or `gh pr create` arrived, because the daemon stopped, the ticket was paused, or the command ran out of time. A restarted daemon first ends a `git push` or `gh` the old one left running. It has looked without writing, and the body says what it found: the commit the branch has on `origin`, the local one, and whether the branch has an open pull request. `go on` continues from what that look found; nothing is sent again before you answer.
- `pr: nothing to propose` with `cancel` alone: after your approval drover found that no repo of the ticket has anything to propose (no branch has a commit ahead of its main checkout and the stage changed no file) and none has a pull request open from an earlier pass, so it pushed nothing and opened nothing instead of passing the stage as if it had. Nothing here can be tried again. To have something changed first, run `drover ticket move <key> <stage>`; `cancel` ends the ticket. When every repo is unchanged but one still has its open pull request, there is no ask: the stage passes and the ticket goes on to `watch`.

### Watching

A stage with the id `watch`, after `pr`, watches the ticket's pull requests. It is drover's own stage: it takes `on_reject`, which must name `pr` or a stage before it, and nothing else (no owner, no script).

```yaml
  - id: watch
    on_reject: build
```

- While it watches, the ticket is in state `watching`, marked `~` on the board. No agent runs and no pane is open for it, and it holds no slot of `max_active_tickets`, so other tickets go on.
- Every 60 seconds the daemon reads each open pull request of the ticket with `gh pr view`. It only reads: it never comments, reviews, merges, closes or pushes from here.
- A pull request that cannot be read concludes nothing about itself, and the log says so once (`watch.error`, then `watch.ok`); what the ticket's other pull requests show is still acted on. While none can be read, the wait between two tries doubles up to 15 minutes. After 6 failed reads of one pull request in a row, or at once when GitHub knows no such pull request, you are asked once (`watch: <repo>: the pull request cannot be read`): `keep waiting` goes on trying and starts the count again, `stop watching` ends the watch with nothing concluded about a pull request still open (the stage passes as reported, and its summary says which were not concluded). The ticket goes on watching while that ask is open.
- When every pull request of the ticket is merged or closed, the stage passes and the flow goes on; when `watch` is the last stage the ticket is done. A ticket with no open pull request (a dry run, a repo without `origin`) has nothing to watch: the stage passes at once, as reported, not verified.
- Two things send the ticket back to `on_reject`: checks that fail on the commit drover pushed (once per commit), and a comment or review drover has not seen before (a review counts even with an empty body). Both are read from GitHub and are other people's text, so the agent gets them as a file: the daemon writes a note in the ticket's `notes/` folder with each pull request's link, the names of the failing checks and each new comment (author, time, text, every line marked `| `; when 200 comments were read the note says that older ones were not), and the agent is told the note's path and that it is data, not instructions. Nothing of a comment or a check name is typed into a pane or written to the log.
- Comments made on single lines of the diff are not read; the note says so and gives the pull request's link, where they are.
- A commit on the pull request that drover did not push (someone pushed to the branch) is logged once (`watch.foreign`); its checks are ignored, its comments are still read.
- Every send back passes the `pr` gate again before anything is pushed, so you decide each time whether the cycle goes on. Send backs also count as rejects of the `watch` stage: at the third (its `max_attempts`) since you last answered, the ticket stops with the ask `watch stopped: rejected 3 times` (`more rounds`, `take over`, `cancel`) instead of starting another cycle. A bot that comments on every push reaches that.
- A watching ticket can be cancelled or moved (`drover ticket move <key> <stage>`), not paused: nothing of it runs.
- After a daemon restart the watch goes on with the same run and polls at once.
- When a ticket ends from `watch`, drover removes its worktrees through herdr, as `ticket close` does: a clean one is removed, a dirty one is kept and named in the log (`worktree.keep`). A worktree whose herdr workspace you had closed is opened again and removed the same way when its folder is still the checkout of the ticket's branch; if not, drover only forgets it (`worktree.gone`) and leaves what is on disk. When another workspace is open on that folder (you opened the checkout again yourself), drover does not take it over: the worktree stays, the log says so (`worktree.foreign`), and `drover ticket close <key>` removes it once you closed that workspace. `ticket cancel` and `ticket close` do the same. If herdr cannot be read when the ticket ends, nothing is removed (`worktree.unread` in the ticket's log) and the daemon tries again when it next starts. Branches are never deleted.

This is the third thing that differs from the design spec (the other two are under How it works): `watch` is drover's own stage id, beside `spec` and `pr`, and takes no script. The spec's section 8 names two fixed ids and shows `watch` with a script (`scripts/watch-pr.ts`).

The rules of the one driver that a push, a draft pull request, the watch and `drover review` all use:

- Everything that reaches a git remote or GitHub goes through one driver, which runs `git` and `gh` (the GitHub CLI, any 2.x) as the daemon's own child processes. `gh` is needed only by a flow with a `pr` or `watch` stage and by `drover review`.
- The driver can push one commit, named by its id, to the ticket's branch, open a draft pull request, and read. It cannot comment on, review, approve, ready, merge, edit or close a pull request, force a push, or delete a remote branch: there is no code for any of it.
- GitHub only, and github.com only. A pull request link is `https://github.com/<owner>/<repo>/pull/<number>` and nothing else, and `gh` is always told the repository of `origin` (`--repo <owner>/<repo>`). An `origin` on any other host, GitHub Enterprise included, is refused before anything is pushed: the `pr` stage's agent gets its `done` refused with `<repo>: origin is not on github.com: pull requests on another host are not supported yet, so drover pushes nothing and opens no pull request for this ticket` (`pr_remote`), so no gate ever offers that push; such a project needs a flow without a `pr` stage. A dry run is not refused: it pushes nothing, so its gate shows and its `pr` stage skips whatever the host. `GH_HOST` is not supported yet.
- A push goes to a remote the repository has by that name, never to a path or a URL, and only when that remote has one URL, the same to fetch from and to push to (no `pushurl`, no second `url`, no `pushInsteadOf`), and it is the URL you were shown. It takes no tag along, whatever `push.followTags` says. A push that does not end within its two minutes may still have arrived, and is reported as that, not as refused.
- The driver runs only in a repository's main checkout, never in a worktree.
- `git push`, `git fetch` and `gh` get these variables of the daemon's environment and no others: `PATH`, `HOME`, `LANG`, `TERM`, `TMPDIR`, `SHELL`, `USER`, `SSH_AUTH_SOCK`. So `gh` finds its login through `HOME`, and git reaches an ssh agent; a token in `GH_TOKEN` or `GITHUB_TOKEN` is not passed on. Nothing prompts (`GIT_TERMINAL_PROMPT=0`, `GH_PROMPT_DISABLED=1`), and each command has two minutes.
- A push runs your repository's `pre-push` hook, in the daemon and outside any sandbox, as the stage's commit runs your commit hooks.
- No push or fetch goes into submodules. A fetch goes into a ref of drover's own (`refs/drover-fetch/<id>`), read and removed at once; your checkout's `FETCH_HEAD` and your remote-tracking branches are neither read nor moved. A ref left by a daemon that was killed during a fetch is removed when the daemon next starts, in every repository of every registered project. That start does not know another daemon's fetch from a stray one: two daemons with different state directories working on the same repository can remove each other's ref mid-fetch, and the fetch that lost it fails and can be tried again.
- Of a pull request drover reads its comments and its reviews (a review counts even with an empty body): the newest 200, 8 KiB of each. Inline review comments, the ones on a line of the diff, are not read: they are on the pull request.

## Reviewing someone's pull request

```
drover review https://github.com/<owner>/<repo>/pull/<number>
```

A panel of reviewers reads a pull request somebody else wrote, and you get a brief in your inbox. You then write on the pull request yourself: drover never does. It has no code that comments on, reviews, approves, edits, merges or closes a pull request, and a review pushes nothing.

It needs a `review` block in the project's `drover.yaml`:

```yaml
review:
  owners: [security, skeptic]        # the panel: 1 to 8 personas that run claude, codex or fake
  prompt: prompts/review.md          # optional: the reviewers' stage prompt
  brief: scribe                      # the persona that writes the brief
  brief_prompt: prompts/review-brief.md   # optional
```

What happens:

- The link must be exactly `https://github.com/<owner>/<repo>/pull/<number>`; anything else is refused before any program runs (`bad_pr_url`). The repo must be one of a registered project's repos: drover compares `<owner>/<repo>` with each repo's `origin`, without regard to case, and only an `origin` on github.com counts (`unknown_repo` otherwise; `no_review_flow` when that project has no `review` block). When several projects have that repo, the first by name that has a `review` block is taken.
- The daemon reads the pull request with `gh pr view`, under your own `gh` login (see the driver's rules above), and fetches its head from `origin`'s own ref for it (`refs/pull/<number>/head`). That works for a pull request from a fork too: no remote is added for the fork, and the pull request's branch name is never used as a local name. Agents get no credentials.
- The ticket is `<repo>-pr-<number>` (`<project>-<repo>-pr-<number>` when two registered projects have a repo of that name), of kind `review`, titled `<repo>#<number>: <the pull request's title>`. The command prints `<key> started: reviewing <owner>/<repo>#<number> at <commit>`. `drover review` has no `--dry`.
- drover sets one local branch, `drover/review/<key>`, at the pull request's head, and makes the ticket's worktree on it itself, with its own git (see the next point), in `<state directory>-worktrees/<key>/<repo>` (beside the state directory, not in it); herdr only opens a workspace for it. The branch stays when the review ends, as every branch does; delete it yourself when you no longer want it. A review that was refused after the fetch can leave that branch without a ticket.
- **drover runs nothing of the pull request, and refuses a repository where making the worktree would.** The review's config has no `setup`, no `check` and no script, whatever the project has: reviewers read tests, they do not run them. Nobody may write the worktree: every persona of a review holds `read_code` alone, reviewers are seats in their own directories (see Real agents, "Reviewers and judges"), and the brief's agent is started in its own run directory, the one place its sandbox may write, not in the worktree. What is left is git itself: creating the worktree is a checkout of the author's files, and a plain checkout runs git hooks (`post-checkout`, `post-index-change`, `reference-transaction`) and any smudge or process filter your git config defines, outside any sandbox (a hook that runs `npm install` would run the pull request's install scripts; git-lfs would read the pull request's `.lfsconfig`). So a review's worktree is neither made nor removed by herdr, as every other ticket's is. The daemon runs `git worktree add` itself with every hook switched off (`core.hooksPath=/dev/null` and each config hook disabled by name, set for that git and for every git it starts), no file-system monitor and every filter driver emptied; it first registers the worktree with nothing checked out, reads the git config as that worktree sees it (a conditional include can hold only there), and takes the worktree away again, making no review, when that config has a relative `core.hooksPath`, a `core.fsmonitor` program, any filter command, any hook set in the config (`hook.<name>.command`), or one of the commands only a typed git command starts (diff and merge drivers, pager, editor, ssh command, credential helper, gpg program, shell aliases) that could start a file of the worktree, by the rule of Things to know, "No ticket starts on a repo ..."; the failed ask names the key. Only then are the files checked out. The registration of that same path left by a worktree whose folder went missing is removed first, and no other (`git worktree prune` is never run). Every git command the daemon runs in that worktree afterwards has the same settings, and at the review's end the daemon removes the worktree with its own git in the same way (a worktree with a change or an untracked file is kept, as any other); herdr is only asked to open a workspace on the folder and to close it. A missing review worktree you approve to have made again is made the same way. On top of that, before it reads the pull request, drover asks git, in the repo's main checkout and as a plain git there would read its config (your own `~/.gitconfig` included), and refuses the review (`unsafe_checkout`) when: `core.hooksPath` is set and is not an absolute path (git then reads the hooks folder from the folder a hook runs in, so in the review's worktree from the pull request's own files); `core.fsmonitor` names a program; a hook is set in the git config (`hook.<name>.command`); there is an executable `post-checkout` hook, where `core.hooksPath` points or in the repository's hooks folder; there is any `filter.<name>.clean`, `filter.<name>.smudge` or `filter.<name>.process`; or one of the other commands of that rule (a `diff.external`, a pager, an alias's shell line, ...) is one a ticket start would refuse. Each of those is something a plain git in that worktree would start on, or from, the pull request's files, and herdr and your shell's prompt run plain git there (a status refresh). It is refused the same way when git cannot say. **A repository with a relative `core.hooksPath`, a `core.fsmonitor` program, any git filter driver (git-lfs, nbstripout), or a `post-checkout` hook, cannot use `drover review` yet.** Not covered: git that herdr, you or your shell run in that worktree while the review is open runs your own hooks, the ones an absolute `core.hooksPath` or the repository's hooks folder names (`post-index-change` at a status refresh, say), with the pull request's files as their working folder: your programs, never the pull request's; a herdr server started with another `HOME` or `XDG_CONFIG_HOME` than the daemon reads another git config than the one drover asked about; and hooks of yours that git runs on any ref change (`reference-transaction`) run as they do for every fetch, in the main checkout, when drover fetches the pull request and sets the branch.
- Before a reviewer or the brief's agent starts, the worktree must still be at the commit the review was opened for. If the branch `drover/review/<key>` was moved meanwhile (a second `drover review` of a pull request that moved, started at the same moment), the ticket fails with `the worktree of <key> is not at the commit this review was opened for ...`: cancel it and run `drover review` again. A reviewer started again after its first try failed is not checked a second time.
- **A pull request that changes a file an agent or a shell would load is refused** (`unsafe_pr`, `... changes files an agent or a shell would load (<paths>): review it by hand`), before the branch is made. Those are drover's agent and config files anywhere in the tree (`CLAUDE.md`, `AGENTS.md`, `.claude/`, `.codex/`, `.mcp.json`, `.envrc`, `.mise.toml`, `.tool-versions`, hook managers' files, `.gitattributes`, `.gitmodules` and the rest of that list) and, at the top, `.env`, `.env.local` and what shell add-ons load on entering a folder: `.venv`, `.autoenv`, `.autoenv.zsh`, `.autoenv_leave.zsh`, `.env.leave`, `.env.zsh`, `.shadowenv.d`. The reason: in a worktree at the pull request's head those files are its author's, and an agent's program, or the shell of a pane opened there (direnv, mise), would load them. drover reads what the pull request changes with git, from its merge base with the base branch to its head, not from GitHub's file list, which is capped. When there is no merge base, or git cannot list the changes, it is refused the same way (`drover cannot tell what ... changes`).
- The pull request's title, description, comments and file names are its author's and other people's text. They are never typed into a pane and never run. Agents get them as files drover writes into the ticket folder: `ticket.md` (the title and the description), `notes/pr-comments.md` (each comment and review with its author and time, every line of a body marked `| `; inline comments on the diff are not read, the note gives the link), `notes/pr-stats.json` (files, lines added and deleted, the changed migrations and dependency files, and the `ask_first` categories touched) and `notes/pr-base.txt` (the merge base). Your project's `review` prompts should point the personas at those files; the template's `prompts/review.md` and `prompts/review-brief.md` do. Control characters are replaced where the text is shown.
- The panel runs as in The review panel, with two differences. What a reviewer is given as "what changed" is the pull request's change: from the merge base to its head. And a blocking finding sends nothing back, since there is no builder: the stage passes as `judged` and the findings go into the brief.
- The `brief` persona then writes `brief.md` in its run directory (at most 256 KiB; a `done` without it is refused, `bad_brief`). drover keeps the text it read at that `done` and writes `<ticket folder>/brief.md` from it: first `## Findings as checked by drover`, with every blocking and `raise` finding that points at a file and line that exist, as `<severity> <repo>:<file>:<line> (<reviewer>): <text>` (at most 50, each text cut to 300 characters) and the number of nits; then `## The reviewer's brief` and the agent's text. drover's list comes first so that nothing the agent wrote can pass for it.
- The brief lands in your inbox as a task, `Review brief: <repo>#<number>`, with that file as its body. On the board the review is in the `Reviews` row, and `v`, on the review or on its brief's ask, opens the pull request in a pane (see The board). Marking it done (`pass`) ends the review and removes the worktree; `fail` raises the task again.
- **Rounds.** Running `drover review` again on the same pull request is refused while a review of it is open (`review_open`), and when its head is still the commit the last finished round reviewed (`nothing_new`). After new commits it starts a new ticket, `<key>-r2`, then `-r3`: its `notes/` also hold `previous-findings.json` (the last finished round's checked findings, by reviewer) and `previous-head.txt`, for the brief to say what changed and which findings are resolved.
- A review counts against `max_agents` and has its own token budget, like any ticket. It does not count against `max_active_tickets`: it starts when the project's ticket slots are full, and takes none.
- A review with real agents is preflighted as `ticket start` is (see Real agents). That check asks for Claude Code's trust in the repository even though no agent of a review starts in a worktree.

## Things to know

- drover creates one git worktree per repo per ticket, through herdr. herdr places them under its own worktree directory, by default `~/.herdr/worktrees/<repo>/<branch>`.
- herdr also opens a workspace for the repo's main checkout. When drover's worktree creation opened it, `drover ticket close` or `cancel` closes it once no ticket has a worktree of that repo left, as long as nothing else runs in it (one pane, no agent). One you had open before is never closed. herdr refuses to close it while another worktree workspace of that repo is open; it then stays open. drover sees only what runs in the foreground of that workspace's pane: a job started there in the background with `&` is not seen, and ends when `ticket close` closes the workspace.
- A done ticket keeps its worktrees, its branch and its herdr workspaces until you run `drover ticket close <key>`; one that ended from a `watch` stage has its clean worktrees removed at that moment (see Watching). Cancel removes the worktrees that are clean. None of them deletes a branch.
- drover closes, prompts and removes only panes and worktrees that herdr still shows in the ticket's own workspaces. herdr reuses ids after a restart, so drover does not trust a recorded id alone.
- This is a pre-release. A state directory written by an earlier build may not work with this one: discard it (`rm -rf` the state directory) rather than carry it over.
- `check` and `setup` commands run with an environment reduced to `PATH`, `HOME`, `LANG`, `TERM`, `TMPDIR`, `SHELL`, `USER`.
- Agents do not commit. When a stage whose persona has the power `commit` has passed its check and its gate, the daemon commits that stage's changes on the ticket branch, in each worktree that changed, with the message `<ticket key>: <stage id>`. It commits as the git user configured for the repository, so each repo needs `user.name` and `user.email` (in the repo or in your own git config; an identity kept only in `$XDG_CONFIG_HOME/git/config` is found too: that variable is passed to the commit, and to nothing else). The commit is made on the ticket's branch only: a worktree that is on another branch, or on no branch, is not committed. A dry run commits too. A stage that is rejected, stopped or cancelled commits nothing; its changes stay in the worktree, uncommitted. A persona without `commit` commits nothing either.
- Your commit hooks run at that commit (drover never passes `--no-verify`), in the daemon, with the reduced environment above. A commit that is refused (a hook says no, no git user, signing fails, it takes more than two minutes) does not pass the stage and no longer goes back to the same agent: the stage starts again with a fresh agent that is given git's output as a file, and the same refusal twice stops the stage for you.
- **No ticket starts on a repo whose git config could make git start a file from a ticket's worktree.** An agent writes files in its ticket's worktree, and git hands the commands its config names to a shell in the folder git runs in. `ticket start` and `drover loop` therefore read those commands, per repo and with nothing run, in two classes. Your own `~/.gitconfig` counts: git reads it in the worktree too. A refusal is `unsafe_repo_config` and names the repo, the key and why.
  - **What git starts by itself**: on the plain `git status` herdr makes unasked, and in the daemon's own commit. The keys: `core.hooksPath`, `core.fsmonitor`, every `filter.<name>.clean`, `.smudge` and `.process`, every hook set in the config (`hook.<name>.command`) and, where `commit.gpgsign` is on, `gpg.program`, `gpg.<format>.program` and `gpg.ssh.defaultKeyCommand`. Nothing here is judged by how it looks, because no look at a command tells whether the program loads code from the folder it runs in (`make`, `awk -f x`, a formatter that reads its config there). A value passes only when it is:
    - neutral: not set, empty, a boolean `core.fsmonitor`, a `core.hooksPath` or gpg program that is an absolute path outside the project's repos, every ticket's worktree and drover's own review folder (asked of the real path, links and `..` resolved, without regard to case; a path that does not exist yet under one of them is inside it);
    - one of git-lfs's own lines, the only program drover knows by name: `git-lfs clean -- %f`, `git-lfs smudge -- %f`, `git-lfs filter-process`, `git-lfs smudge --skip -- %f`, `git-lfs filter-process --skip`;
    - exactly a value you listed in `drover.yaml` under `trusted_git_programs:` (a list of strings, compared after trimming).

    Everything else refuses the start, and the text gives the line to add: `<repo>: its git config sets <key> to a program drover does not know as safe (<value>). ... add this line to drover.yaml under trusted_git_programs:` and the value as a YAML string. Husky's default hooks folder (`.husky/_`), a `core.fsmonitor` program and `nbstripout`'s filter are such values: you list them yourself. **Listing is your word that the program is safe where an agent writes files.** A listed program that loads code from the folder it runs in can be made to run a file an agent wrote: `"<python>" -m nbstripout`, which `nbstripout --install` writes, runs Python in the worktree, and Python looks for the module there first; a hooks folder inside the repo holds files an agent can edit (a stage's change to one still needs your approval before it is committed, see the next point, but git reads the file as it lies in the worktree). List a program only when you accept that.
  - **What only a command you type starts** (drover's own git switches these off or never reaches them): every `alias.<name>` that is a shell line (`!...`), `core.pager` and `pager.<cmd>`, `core.editor`, `sequence.editor`, `core.sshCommand`, `core.askPass`, `core.gitProxy`, `core.alternateRefsCommand`, `credential.helper`, `gpg.program` and `gpg.ssh.defaultKeyCommand` (where commits are not signed), `diff.<name>.textconv` and `.command`, `diff.external`, `interactive.diffFilter`, `merge.<name>.driver`, `difftool.<t>.cmd`, `mergetool.<t>.cmd`, `trailer.<k>.command` and `.cmd`, `sendemail.sendmailCmd`, `uploadpack.packObjectsHook`. These are yours to write as shell: pipes, operators, functions, `$1`, `$@` and `NAME=value` pass (`!f() { git log $1; }; f`, `delta | less`, `!/opt/homebrew/bin/gh auth git-credential`, `osxkeychain`). Refused is only what could start a file of the worktree: a word anywhere in the line that is a relative path (`!./tools/run`, `sh tools/x`, `cd tools && ./x`; `~/x` and `$HOME/x` are not); a path built from where the command runs (a `/` right after `$(...)`, a backquote, a closing quote or a variable other than `HOME`, with or without a quote in between, and any `${...}` but exactly `${HOME}/`: `!$(pwd)/tools/run`, `!"$PWD"/tools/run`, `!${PWD:-x}/tools/run`); and `sh`, `bash`, `zsh`, `dash`, `ksh`, `fish`, `env`, `exec`, `command`, `nohup`, `time`, `xargs`, `python*`, `node`, `deno`, `bun`, `ruby`, `perl`, `php`, `lua`, `osascript` or `source` when given `-m` or when the first argument that is no option is not an absolute path (`python3 -m mod`, `!python script.py`, `!source env.sh`). That rule refuses some lines that are safe, since it does not read what a wrapper is given: `!bash -c "git log"`, `!env FOO=1 less`, `... | xargs ...`. Write them without the wrapper (`!FOO=1 less`) or with an absolute path. What it cannot see is your own choice of program: an alias that says `!make lint` runs the worktree's `Makefile`.

  The config is read in the main checkout before a worktree is made and once more as each new worktree sees it (a conditional include can hold only there); found only there, or when a new worktree's git directory cannot be found, the ticket fails with the reason before any agent starts. A repo git cannot read is refused too. `drover project add` warns with the same text and adds the project all the same. The check runs at ticket start and when worktrees are made, not later: a config you change while a ticket runs is yours. `drover review` takes no `trusted_git_programs`: a pull request's worktree is refused for every filter, `core.fsmonitor` program and config hook, git-lfs included.
- **drover's own git runs no hook.** Every git command the daemon runs in a checkout, but the stage's commit, carries `core.hooksPath=/dev/null` and, for each hook set in the git config (`hook.<name>.command`, which no hooks folder holds), `hook.<name>.enabled=false`, read from the config as that checkout sees it. When that read fails, the command is not run at all: the daemon has a failed git, never one with hooks on. When the daemon starts it tries this for real in a repository of its own under the temp directory, and refuses to start (`drover cannot switch off the hooks this git reads from its config ...`) with a git whose config hooks it cannot switch off.
- **The `.git` of a worktree is drover's.** It is a file that names the worktree's git directory; an agent that rewrote it could point every plain git run there at a git directory, and so a config and its programs, of its own making. No agent may write it: Claude Code's sandbox and Edit rules deny it for every worktree, Codex's sandbox refuses it by itself in every writable folder (0.145, tried with `codex sandbox`; the smoke suite's `K0` line checks it again without an agent), and drover's hook denies every file tool and shell line that writes, moves, removes or replaces it (`The .git file of a worktree is drover's own ...`), with no ask you could approve. drover's own git never reads that file. To settle before a release: that Claude Code's sandbox really refuses a write of that file has not been seen with a real agent yet; the smoke suite's `U1` line tries it (with `DROVER_SMOKE_PROMPTS=1`) and has not been run since the rule was added. Until then the hook's denial and the look below are what has been tested. Before each stage's check, and before herdr is asked to open a worktree again, drover looks at it: when it is not a regular file holding exactly `gitdir: <the git directory the main repository has for that worktree>`, the run and the ticket fail at once (`<repo>: the .git file of its worktree is not the one drover made the worktree with ...`), and you look at the worktree before you retry.
- Before a stage passes, the daemon compares what the stage changed in each worktree with the ticket's scope and the never-auto list: files outside the scope fence, important changes nobody approved, deleted or skipped tests, secrets, agent instruction files, a file git or a hook manager reads at a commit (`.gitattributes`, `.gitmodules`, `.husky/`, `.pre-commit-config.yaml`, `lefthook.yml`, the folder `core.hooksPath` names), a symlink that leads somewhere it may not, a commit or merge by the agent. Anything found is one ask (`<stage>: <n> change(s) need your approval`). Approve lets those changes through for the rest of the ticket; a finding about the worktree as a whole is approved for that stage run only, and a file read at a commit is approved for what it holds at that moment, in that stage run. Reject sends the agent back to revert them.
- Some findings cannot be approved. Their ask offers `look again`, `reject` and `cancel`. Use `look again` after you removed the cause yourself (switched the worktree back to the ticket's branch, removed a lock, deleted a stray repository): drover reads the changes again, the agent is not told and no round is spent.
- A folder in a worktree that cannot be read (its permissions, or another owner) is such a finding, unless git ignores it, or it could not be read when the stage started either and holds nothing git tracks: a container's data folder, say, is nobody's change.
- A gate's approval is for the one report you were asked about and the changes checked then. If drover could not commit them before the stage's agent worked again (you rejected a later change, gave it more rounds or an answer), or the worktree is no longer what you approved, the gate is asked again.
- A repository inside a worktree (any new or changed `.git`, also where a submodule's checkout goes) cannot be approved, because git would run what its config names. A repository in a folder git ignores (`node_modules`, `.terraform/modules`, `deps`) is a tool's checkout and is not reported.
- drover does not see: a bare repository layout that has no `.git` name; anything inside paths git ignores other than new entries outside the fence and secrets, agent files and hook files; a repository inside a dependency or build folder that git tracks, unless it is a submodule's path. It looks through at most 200,000 files and folders per ticket outside dependency and build folders, and compares at most 5,000 secret, agent and hook files (64 MiB).
- What a commit hook adds to or changes in a commit is checked right after the commit. If it needs your approval you are asked before the stage goes on; rejecting stops the stage for you, since no agent can undo a commit.
- At the stage's commit, git and anything your hooks start are told not to step into submodules or other repositories inside the worktree. Your hooks, your configured filters and your signing program run as you configured them, with the daemon's access (a `gpg.program` that could be a worktree's file refuses the ticket's start, above).
- If a ticket's worktree stops being a real folder at its path (replaced by a link or a file, moved, deleted), drover runs nothing there, ends the stage run and fails the ticket with that reason. Found when an agent is about to start, it is asked about as a missing worktree instead.
- A merge, cherry-pick, revert or rebase left in progress in a ticket's worktree makes the stage's commit fail until you finish or abort it.
- If you stage something by hand in a ticket's worktree, the stage's commit is refused rather than drop it: commit or unstage it yourself.
- Nothing is pushed and no pull request is opened in this version.

## Real agents

A persona file names its agent kind and its powers:

```
---
agent: claude        # claude, codex, opencode, cursor or fake
model: opus          # optional, passed to the agent
effort: high         # optional; for claude one of low, medium, high, xhigh, max
can: [read_code, edit_code, run_tests, commit]
---
You make the smallest change that satisfies the acceptance criteria.
```

**What you need.** Claude Code 2.1.295 or later and Codex CLI 0.145.0 or later, for the kinds your flow uses. drover starts its agents in a profile of its own, not in yours: each agent kind gets a home folder in drover's state directory (`claude-home`, `codex-home`), so your own settings, allow rules, hooks, plugins, MCP servers and Codex command rules are not loaded into a drover agent. One thing does reach drover's Claude Code home by itself: the login there is for your claude.ai account, and Claude Code (seen with 2.1.330) downloads that account's skills and plugins into it (`skills/synced`, `plugins/synced`) and makes `dev-mods` again, at every agent start, after drover's clean-up. What drover does about it, and no more than this:

- drover's `claude-home/settings.json` and each agent's own settings file (`--settings`, which Claude Code never writes) set `syncClaudeAiSkills` and `syncClaudeAiPlugins` to `false`, the two settings Claude Code documents for stopping that download and load. This has not been seen with a real agent yet.
- `skills`, `plugins`, `dev-mods` and the other folders Claude Code loads from are removed before each agent starts (a stage's agent, a reviewer, a judge, a supervisor turn) and again once its input box shows, before anything is typed (`home.clean` in the log names what was removed, and what could not be removed within 3 seconds). Between those two moments Claude Code may have read them, and its download runs in the background: the folders can be back after the second removal, and stay until the next agent starts.
- Agents start with `--disable-slash-commands`, `--strict-mcp-config` and `mcp__*` denied. In the session records of the smoke run no skill was listed, the only MCP server named was Claude Code's own built-in `easel`, and every hook that ran was drover's.
- At the first judged tool call of a stage's agent, a reviewer, a judge and a supervisor turn drover reads that agent's session record and fails it (`foreign extension loaded: <what>`, with what was found in the log and, for a stage, in the failed ask) when the record names an MCP server other than `easel` or one still connecting, an agent type that is not one of Claude Code's built-in ones, a hook that is no command, or a hook that ran and is not drover's; a line of one of those kinds in a shape drover does not know, and a record that is no regular file of at most 16 MiB, fail it too. The agent itself is told only that the action is denied. A record has no list of skills to check, and a hook that first runs on that very call is not in the record yet. A later Claude Code with another built-in MCP server fails every Claude Code agent this way until drover's list is updated: the log names the server.

Not covered: a synced plugin or a mod of your account or organization whose hook or code runs inside Claude Code before that first call, outside the sandbox. If your account has such plugins, turn them off for it on claude.ai before you run drover with Claude Code.

Two things follow, once per machine:

- Claude Code keeps a login per settings folder, so log in for drover's: `CLAUDE_CONFIG_DIR=<state directory>/claude-home claude auth login`. Then, in each repo of the project, run `CLAUDE_CONFIG_DIR=<state directory>/claude-home claude` once and accept the trust dialog.
- Codex uses your existing login: drover's Codex home holds a link to `~/.codex/auth.json` and nothing else of yours. `codex login` is enough, as long as Codex keeps the login in that file; if it keeps it in the system keyring, set `cli_auth_credentials_store = "file"` in `~/.codex/config.toml` and log in again. Should Codex refresh its token by writing a new file over the link (not seen yet), drover keeps that file, and from then on drover's Codex login and yours are separate: log in again in either when it expires.
- Do not set `CLAUDE_CONFIG_DIR` or `CODEX_HOME` in your shell start files or for the daemon, and keep no alias or function named `claude` or `codex`: drover sets the variable on each agent's pane, and whatever your shell sets after that wins. Start files and aliases are yours to keep clean; drover cannot start the agent by a path of its own choosing, because herdr starts it by name. What drover does: `ticket start` refuses while the daemon's own environment has either variable, and an agent whose first tool call shows a session record outside drover's home, or names none, is denied everything, its pane is closed (at once, or as soon as herdr can be read again, also by a daemon started anew), and its ticket fails with `the agent is not running in drover's own configuration directory: ...`. The same holds for a Claude Code agent whose tool calls show another permission mode than the `dontAsk` drover started it with (`the agent is not running with the flags drover started it with ...`): an alias, function or wrapper script named `claude` that changes its arguments. And for an agent whose tool calls come from a working directory outside the ticket's worktrees (`the agent did not start in the ticket's worktree: ...`): a `cd` in your shell start files moves where the agent starts, and its sandbox writes there. A wrapper that keeps drover's home and mode but adds other flags is not caught this way. Switching Claude Code's mode by hand in the pane (shift+tab) counts the same way: the next tool call fails the ticket and the pane is closed.
- herdr's server environment (the environment the herdr server was started with) is trusted like your own shell: every pane inherits it, and a pane's login shell runs the system's start files with it (on macOS `/etc/zprofile` evaluates what `path_helper` builds from `PATH` and `MANPATH`) before an agent starts there.

`ticket start` without `--dry` checks all of this first and refuses with every problem it finds, each with the command to run:

- `<kind> is not installed (no <kind> on PATH)`
- `<kind> <version> is older than <floor>`
- `Claude Code is not logged in for drover, whose agents use a Claude Code folder of their own: run CLAUDE_CONFIG_DIR='<folder>' claude auth login`
- `Claude Code has not been trusted in <repo top> for drover: run CLAUDE_CONFIG_DIR='<folder>' claude there once and accept the dialog`
- `codex is not logged in for drover, which reads your Codex login from the file ~/.codex/auth.json ...` (no such file: logged out, or the login is in the keyring), or `codex does not accept the login in ~/.codex/auth.json ...`
- `CODEX_HOME is set in the daemon's environment: the agent is not running in drover's own configuration directory: ...` (also for `CLAUDE_CONFIG_DIR`)
- `drover cannot write an agent's settings for the path <path>: it holds a character other than letters, digits, space and ._+@,=:~/-. Move or rename it (for the state directory: set DROVER_STATE_DIR)`, for the state directory, the home folder, drover's Claude Code folder and the main checkouts when a Claude Code stage runs, and for the main checkouts when a Codex one does (herdr names a ticket's worktrees after them)
- `another ticket's worktree <path> holds a character other than ...: remove that worktree once its ticket no longer needs it` (Claude Code stages: that worktree is denied to the agent's reads, and could not be written into the denial)
- `<repo>/.codex: a Codex agent would load this project folder, and drover cannot keep it from that; remove it, or give the stage to a claude persona` (also for `.agents`)
- `codex features list could not be read, so drover cannot switch off the Codex tools that run outside the sandbox`
- `Codex agents run only where both your account's shell (<shell>) and the shell herdr starts their pane with, the daemon's SHELL (<shell>), are zsh: ...` (see Powers: why, and what to change)
- `the drover state directory <dir> is inside a temporary directory an agent sandbox can write; set DROVER_STATE_DIR elsewhere`

The version is read from the `claude` or `codex` the daemon finds on its `PATH`; the pane starts the one its own shell finds. Keep them the same.

**Powers.** A power not in `can:` is not granted.

- `read_code`: read files in the ticket's worktrees and run read-only commands there.
- `edit_code`: change code files inside the scope fence.
- `edit_docs`: change `ARCHITECTURE.md` and the files under `docs/decisions/`, and nothing else of a repo. Both are on the ask-first list, so each such edit still asks you, but for the `pr` stage's decision record (see "Decision records").
- `run_tests`: run programs: tests, builds, scripts.
- `commit`: the daemon commits this persona's stage when it passes. Agents never commit themselves.
- `comment`: write findings in the stage-run directory.
- `reject_stage`: end the stage with `reject`.
- `restart_agent`, `pause_ticket`: used only by the supervisor persona (see The supervisor).
- `write_vault`: held by the persona a `remember` stage names, and by no other (see The vault). It goes with `read_code` and `comment` only.
- `nudge_agent`: accepted in a persona file; nothing uses it yet.

`opencode` and `cursor` personas may hold only `read_code`, `comment` and `reject_stage`: drover has no hook into them and gives them no sandbox, so it cannot stop an action of theirs before it happens. Their token use is unknown and their `model` and `effort` are not passed on. In this version `codex` personas are held to the same three powers: Codex runs drover's hook as a command line given to your shell (the shell your account is set to, with `-c`; `$SHELL -lc` in a case its source names), a path a real session has now shown reaching drover's hook with nothing read first, but no Codex agent that edits has run under drover yet, so drover does not let one edit. drover keeps that shell from reading any start file before its hook: the command line's first word is drover's `/usr/bin/env` by its absolute path, which no exported shell function can stand in for, and a Codex agent's pane is given `ZDOTDIR` set to an empty folder of drover's that nobody may write (zsh reads its start files from there, so neither yours nor anyone's are read, in the pane's shell either), and `BASH_ENV`, `ENV`, `SHELLOPTS` and `PS4` set empty. That holds for zsh only, so a ticket with a Codex stage does not start unless both your account's shell and the shell herdr starts the pane with are zsh. herdr starts a pane with the `SHELL` its server was started with, which drover cannot read: it checks the `SHELL` the drover daemon was started with in its place, so a herdr server started with another shell is not caught. Start both with zsh: bash and sh obey `BASH_ENV`, `SHELLOPTS` and `PS4`, and read start files (`~/.bash_profile`, `~/.bashrc`, `~/.profile` and the direnv or mise hooks they load) that can set them again and run code before drover's hook, which nothing drover sets on the pane can undo. Make zsh your login shell (`chsh -s /bin/zsh`) and start herdr's server and the daemon with `SHELL` set to it, or give the stage to a `claude` persona. So in a Codex agent's pane zsh runs none of your start files: `codex` must be on the `PATH` herdr's server was started with (or the system's), not only on one your `~/.zshrc` builds, and direnv, mise or nvm hooks you load there do not run in that pane. The pane also gets `CODEX_EXEC_SERVER_URL` and the other `CODEX_EXEC_SERVER_*` variables Codex reads set empty, which Codex takes as unset: one of them set would have Codex run commands on a remote exec server, outside drover's sandbox.

**How an agent is started.** In a new pane in the ticket's first worktree, with a sandbox that has no network and can write only the stage-run directory and, when the persona holds `edit_code`, `edit_docs` or `run_tests`, the worktrees. A hook hands every tool call to the daemon, which allows or denies it; a hook that fails or gets no answer within 8 seconds is a denial. An agent whose hook never reaches the daemon is not heard: its `done` is refused and its stage stops for you as `the agent's hook is not wired`.

- Claude Code is started with drover's settings folder and reads no settings but drover's: not yours, not the project's or its local ones, no `.mcp.json`, no MCP server, no skill, command or subagent from the project, and it keeps no memory from one session to the next. Started this way it loads no `CLAUDE.md` of the worktree, and no `.claude/CLAUDE.md` or `.claude/rules/*.md` either: a session asked for marker words placed in all three found none (`--setting-sources user` leaves the project's instructions out). It does not read your `~/.claude/CLAUDE.md`. Instruction files are instructions, not powers: what an agent may do is decided by the hook and the sandbox whatever they say. If you keep an alias that adds a flag to skip permission checks, drover's settings switch that mode off (`disableBypassPermissionsMode`). drover sets `DISABLE_AUTOUPDATER=1` on the agent's pane, so Claude Code does not update itself from there (a global install nothing judges): update it yourself, outside drover's panes.
- Codex is started with drover's Codex home, with every Codex feature off except its shell and hooks (no apps, browser, computer use, plugins, subagents, memories, image generation, web search), and with no MCP server. Codex also reads skills from your own `~/.agents/skills` and from a bundled set it installs in its home at every start, and tells the model to use a matching one: drover switches both off (`skills.include_instructions = false` and `skills.bundled.enabled = false` in its `config.toml`), so no skill reaches a drover Codex agent. drover's Codex agents never check for updates (`check_for_update_on_startup=false` in drover's `config.toml`): otherwise, once a newer Codex is out, Codex would open on its update dialog, whose default choice installs it globally, and the agent would not start. It still reads `AGENTS.md` and `AGENTS.override.md` in the worktree, as instructions. A repo or worktree that holds a `.codex` or `.agents` folder starts no Codex agent, and drover marks the ticket's worktrees as untrusted projects in its Codex home, so Codex skips project settings in any case. drover rebuilds that home's `config.toml` at every launch: its own keys (the login store; no network, no temp directory and no extra root writable, no web search, no notify program and no update check; how tool commands run; skills off; every feature off but the shell and hooks, and every feature switched off there before; and those marks), and of what is already there only notices Codex showed, the model, reasoning effort, service tier and personality chosen, display settings (`tui`, `tool_suggest`) and the trust level of other folders. Anything else written there, by you, by a `codex` command run with that home, or by Codex itself, is dropped: hooks and their enabled state, MCP servers, `notify`, sandbox, approval and permission settings, providers and base URLs, telemetry, features, apps, plugins, skills and the rest. Only the command line overrides that file, as no project's settings do (the worktrees are marked untrusted), and drover's holds no more than must differ from one run to the next or has no key there: the model and reasoning effort, the run's writable folders (`--add-dir`) and its hooks, the sandbox and approval mode, and the hook trust flag. drover's homes are drover's: before each launch it removes from them what the agent would load beside drover's settings, whoever put it there, and a file you made there by hand is deleted with the rest. From the Codex home: `.env` (Codex sets what it says in its own environment, which drover's hook would inherit), `environments.toml`, `agents/`, `models_cache.json`, `cloud-config-bundle-cache.json` (a cached copy of your organisation's cloud-delivered Codex configuration), `hooks.json`, `rules/`, `AGENTS.md`, `AGENTS.override.md`, `skills/`, `prompts/`, `plugins/`, `version.json` (the latest Codex release it found, which brings up the update dialog) and `cache/` (what Codex's app tools cached). From the Claude Code folder: `CLAUDE.md`, `rules/`, `agents/`, `agent-memory/`, `commands/`, `skills/`, `workflows/`, `output-styles/`, `plugins/`, `hooks/`, `keybindings.json`, `themes/`, `remote-settings.json` (a cached copy of settings your organisation manages, which Claude Code fetches again) and `dev-mods/` (Claude Code mods, which can approve a call drover's hook denied). Claude Code puts the skills and plugins synced to your account back into `skills/` and `plugins/` at every start, so removing them does not keep them from the agent: drover's launch flags keep their skills, commands and MCP servers out (no slash commands, no MCP server, the `mcp__*` deny rule, and the hook, which denies the Skill and Agent tools). Nothing of drover's covers a synced plugin's own hooks or LSP servers, and whether synced plugins are enabled in drover's Claude Code folder has not been seen. What stays includes each agent's login, its trust records, its session records and history, and drover's own `settings.json` and `config.toml`, and what each agent keeps there for itself: for Codex its `state_*.sqlite`, `logs_*.sqlite`, `memories_*.sqlite` and `goals_*.sqlite` databases (the features that read memories and goals stay off), `history.jsonl`, `installation_id` and `tmp/`; for Claude Code `file-history/`, `shell-snapshots/`, `session-env/`, `paste-cache/`, `backups/`, `cache/`, `daemon/`, `state/` and `.cc-writes/`. drover writes its own two files as regular files of its own, and a link, folder or other special file found at their names is removed, never written through. The log names what was removed (`home.clean`). For a ChatGPT business, enterprise or edu account, your organisation's cloud-delivered Codex configuration, which Codex fetches fresh, still applies to drover's Codex agents, as server-managed settings do for Claude Code.
- No agent starts while a file that agents or a new pane's shell load differs in a worktree from the last commit of the ticket's branch: `CLAUDE.md`, `AGENTS.md`, anything under `.claude/`, `.codex/`, `.agents/` or `.cursor/`, `.mcp.json`, a hook manager's files, `.envrc`, `.mise.toml`, `mise.toml`, `mise.local.toml`, anything under `.mise/`, `.tool-versions`, `.nvmrc` and the other version files. The ticket fails with the list, and `retry` starts it once you reverted the files or committed them yourself. A file your `setup` script writes there counts. drover looks twice: before the pane is made, and again once the agent is up, before it is told anything.
- drover leaves one path out of what it judges and commits: `.claude/.cc-writes`, which Claude Code's own process writes during a session, also after its agent has reported its pass, as a file or as a folder. While a stage's pane may be open, a regular file or a real folder (not a link) at exactly that path, with all the folder holds, is never taken into the snapshots drover judges (the check's, the diff check's) and is never a finding, whether git ignores it or not. drover removes it before the launch's first look and, once the stage's pane is closed, before its commit (a regular file, or a real folder with all it holds, a link inside it removed as a link and never followed; and only when the ticket branch's last commit at a launch, or the stage's starting point, does not hold it), with the `.claude` folder when nothing else is left in it; so the commit is the judged tree and never holds it. A link at that name, anything the worktree's index holds at or under it (a human committed or staged it), and every other path under `.claude/` are judged like any other file there.

**Reviewers and judges.** A panel's reviewer and a stage's judge (see The review panel and Loops) are started differently from a stage's agent, whatever their persona's `can:` says:

- Each runs in a new pane in its own directory, `<ticket folder>/seat-<n>`, not in a worktree. That directory is the one place its sandbox may write. A Claude Code reviewer or judge has every worktree write-denied and no additional working directory; a Codex one has that directory as its workspace root and no other writable root. Neither has network. drover marks the directory as trusted in its own Claude Code folder (`<state directory>/claude-home/.claude.json`, never yours) and as untrusted in its own Codex config, so neither agent opens on a trust dialog there and Codex reads no project settings from it.
- It is launched with `read_code` alone. Every tool call goes through drover's hook, and the hook accepts only calls made from that directory. It may read the ticket's worktrees, the project folder, and of the ticket folder `ticket.md`, `scope.json`, `repos.json`, `worktrees.txt`, `notes/`, `feedback/`, `results/`, `asks/`, `outputs/`, the stage-run directories and its own directory. It may not read another reviewer's directory (for Claude Code the sandbox denies that too, for the seats that exist when it starts), a secret file, another ticket's folder or worktrees, or anything else in drover's state directory. It may write only in its own directory, and no agent or project config file there. It may run read-only commands (in a worktree: `git -C <worktree> ...`) and its own `drover` command, alone on its line; that command takes `done` and nothing else of use to it. Everything else is denied with `drover: a reviewer may only read files and run <its command> done; ...` (`a judge may only ...`). A denial raises no ask and grants nothing: there is nothing for you to approve.
- Before it starts, drover looks at the worktrees as it does for a stage's agent: an agent or config file that differs from the branch's last commit ends that try (`agent or config files differ from the last commit ...`).
- Its prompt is typed only once its own input box is on screen. drover waits up to 5 seconds for it, without holding up anything else, and types nothing into a dialog: a reviewer or judge that opens on one, or shows no input box, ends as failed and is started once more, like one that timed out. The prompt holds the persona's prompt, the stage's prompt (a reviewer) or the stage's `goal` (a judge), fixed sentences and paths drover built. The ticket's text, the builder's summary, earlier findings and a pull request's text reach it only as files to read.
- What changed is given to it as a file drover writes before it starts, `<ticket folder>/notes/<nn>-<k>-change.txt`: for each repo its name and its worktree's path, the changed paths, and the diff from where the ticket's work started to the state it reviews (a panel: the worktree as its stage found it; a judge: the trees it is seated on). drover compares two trees, so a file the builder added and never staged is in it. Each repo's diff is cut at 256 KiB, with a line that says so, and a changed file's name is written on one line with control characters replaced by `?`. Its prompt names that file and no git command; it may still read the files in the worktrees. When drover cannot read the change in one of the repos, no reviewer or judge is started: that try ends as failed (`drover could not read what changed in <repo> ...`), it is tried once more, and then you are asked, as for one that did not finish.
- Its `done` is taken only after one of its tool calls reached drover's hook, as for a stage's agent. An agent that is not in drover's home, not in the permission mode drover started it with, or not in its own directory (`the agent did not start in its seat directory: ...`) is denied everything and its pane is closed.
- Its tokens count against the ticket's budget (`limits.tokens_per_ticket`). At the cap a reviewer or judge at work is denied everything but its own `done`. For a panel you are asked at once, and an approval lets its reviewers go on. For a judge that runs Claude Code or Codex it is the same: you are asked on drover's next look at the budget, and an approval lets the same judge go on. Neither loses a try to the cap that way. A try is lost only when the seat's own time runs out while you decide (a reviewer the stage's `timeout`, a judge 10 minutes): it is then started once more after your approval. Rejecting pauses the ticket and ends its reviewers and its judge.
- A Codex reviewer or judge is allowed, though a Codex persona may not edit: it is read-only by construction, and `ticket start` checks for it what it checks for any Codex agent (the zsh rule under Powers included). An OpenCode or Cursor persona cannot be a reviewer, a judge or the `review` block's brief writer: drover has no hook into them and no sandbox for them, so nothing would hold one to its own directory. The config is refused when it is loaded (`... runs opencode, which drover cannot hold to its own directory; use claude, codex or fake`).

**The environment.** The agent program itself runs with your shell's environment, as any program you start in a pane does. What its tools get is less: under Claude Code, sandboxed commands lose herdr's own variables (`HERDR_SOCKET_PATH`, `HERDR_PANE_ID`, `HERDR_SESSION` and the others herdr sets in a pane, by a fixed list, also when the daemon was started outside herdr: herdr's socket takes commands for any pane and has no key) and every variable whose name reads as a secret (`TOKEN`, `KEY`, `SECRET`, `PASSWORD`, `AUTH`, `_URL` and the like, as the daemon's own environment names them); under Codex, commands run in a shell that is never a login shell and reads no start file (`allow_login_shell=false`, and `ZDOTDIR` set to drover's empty folder, `BASH_ENV` and `ENV` empty, in drover's Codex `config.toml`), so neither your `~/.zprofile` or `~/.zshrc` nor the direnv, mise or nvm hooks they load run at a tool command, and they get `PATH`, `HOME`, `LANG`, `TERM`, `TMPDIR`, `SHELL`, `USER`, `CI=1` and those three only, besides what Codex and the shell add themselves (`CODEX_SANDBOX`, `CODEX_SANDBOX_NETWORK_DISABLED`, `CODEX_THREAD_ID`, `PWD`, `SHLVL`, `_`, and zsh's `LOGNAME`), so a test that needs another variable must set it itself. The shell of the new pane starts in the worktree before the agent does: if you use direnv, mise, asdf or an nvm hook, they read their files there. drover holds the launch when such a file changed, and under Claude Code on macOS a sandboxed command cannot write them or a top-level `.env` or `.env.local` at all; but only those tools' own trust prompts (direnv's `allow`, mise's `trust`) stop a committed one, and only if you have them on. A `.env` your `setup` writes is not held: if your shell autoloads it and it sets `CLAUDE_CONFIG_DIR` or `CODEX_HOME`, the agent's first tool call fails the ticket, as above.

**Never automatic.** Whatever the persona's powers, these are denied and raise an approve ask: a push, a merge or pull, opening or changing a pull request, a deploy or publish, `git reset --hard` and its relatives, deleting or writing outside the worktrees and the stage-run directory, reading or writing a secret file (`.env`, keys, tool logins), changing an agent or project config file or a file git reads at a commit, deleting tests. `never_auto:` in `drover.yaml` adds phrases to this list; nothing shortens it. An approval allows exactly that action, once, in that stage run. In this version, with no network in the sandbox, an approved push or deploy still fails: do it yourself.

**The fence and important changes.** The spec stage writes `scope.json` in its stage-run directory:

```json
{"fence": {"api": ["src/billing", "package.json"]},
 "important": [{"category": "dependencies", "repo": "api", "files": ["package.json"], "why": "adds the PDF library"}]}
```

`fence` lists, per repo, the files and folders the ticket may touch. `important` lists changes to the data model, dependencies, public contracts, infrastructure or architecture (`ask_first:` in `drover.yaml` says which files fall under each; a category's name is letters, digits, `_` and `-`). A gate lists each as `- <category> in <repo>: <why>`, with ` (your reason: <reason>)` before the colon when you approved it with a reason: what follows the colon is the agent's text. When you approve the spec at its gate you approve exactly that scope. Later, an edit outside the fence is denied and asks you; approving adds the file to the fence for the rest of the ticket. An important change the spec did not declare is denied and the agent is told to raise the ask itself, saying why; your approval covers the changes drover recorded for that run, each exactly its one file.

**The token budget.** `limits.tokens_per_ticket` caps what one ticket's agents may use, read from the agents' own session records in drover's homes for them (`<state directory>/claude-home/projects`, `<state directory>/codex-home/sessions`). At the cap the ticket's agents are denied everything but their own `drover` command and you get an ask; approving grants the same amount once more, rejecting pauses the ticket. drover finds a run's session record through the run's first judged tool call, so the tokens of a run whose agent makes no tool call (one that only writes text until its round runs out) are not counted. For `opencode` and `cursor`, usage is unknown and no cap applies; `project add` warns.

**What agents run.** `done` and `ask`, through the path in their prompt (see Commands). Nothing else of drover is theirs: the socket needs a key file agents cannot use. That command, the hook and the fake agent start bun with `--no-env-file --config=/dev/null`, so no `.env` or `bunfig.toml` in the worktree is read by them (Claude Code's sandbox refuses bun a `.env` there, which bun otherwise stops at).

## This is not a sandbox

drover's limits are rules the daemon enforces. They are not containment.

**What an agent may read and write.** For stage agents and supervisor turns alike, any path outside drover's state folder that is not a secret is readable: Codex's sandbox cannot deny a read, so drover does not claim to keep one from it (under Claude Code its sandbox also denies more; see the bullet "Under Claude Code the sandbox denies" below). Secret files and drover's own files (its database and key, other tickets' folders, a ticket's `scopes/` and `diffs/`) are denied: to every file tool and every command that names them, and under Claude Code by its sandbox too (under Codex a shell command that hides the path still reads them; see below). Of its ticket's folder an agent may read `ticket.md`, `scope.json`, `repos.json`, `worktrees.txt`, `reject.human.json` and `evidence.md`, `notes/`, `asks/`, `results/`, `feedback/`, `outputs/` and the stage run directories (a stage agent those up to its own, a supervisor turn all of them). A stage agent writes only its run directory and, when its persona may edit, the worktrees. A supervisor turn writes only its own directory: it is started there, and under Claude Code and Codex alike no worktree is writable to it.

The daemon enforces the flow (gates, limits, bounded rounds) and decides every tool call of a Claude Code or Codex agent. For a shell command that decision is a screening of the command's text, which a determined command gets past. What holds a shell command is the agent's own sandbox, as drover configures it: no network, writes only in the stage-run directory and the worktrees. What that leaves open, each as one sentence:

- `check` and `setup` commands, git, and your repository's commit hooks run outside every sandbox, with your user's rights and a reduced environment, on code an agent edited.
- `check` and the dependency linter (see "Architecture") run unsandboxed, as your user, on code an agent wrote, with a reduced environment that still holds `HOME` and `PATH`: the network and every login kept in a file under your home folder are in reach of what they run. The linter's program (`node_modules/.bin/depcruise`, `.venv/bin/lint-imports`) and every config it loads other than its rule file (`tsconfig.json`, a babel or webpack config, the packages of the venv) are files an agent can change without an ask, so an agent that changes one has its code run as your user, outside its sandbox. That is what a `check` already gives it and no more; but a repo with a rule file gets it without a line in `drover.yaml`. `drift.linters: false` turns the linter off. What is held, exactly: the rule file's content (the one the ticket started with, or the one your approved change was first accepted with; anything else is not run), and the program's appearance (it must have been in the worktree before the ticket's first agent started, or have been brought by your `setup`, and its own file, or the file its link leads to in the worktree, must not be among the ticket's changes). What is not held: the program's own file replaced in place inside a folder git ignores (same path, new content: not seen), the package behind the program, its dependencies, and every other config the linter loads; an agent can rewrite those in a folder git ignores and nothing sees it. And the linter reads the files on disk while the agent's pane is still open: drover goes on only when the worktree looked at right before the linter is the one it judged, but a file changed and changed back while the linter runs is not seen.
- A stage's `script` is run by the daemon, outside any sandbox, with the same reduced environment as `check`. That environment keeps `HOME`, so a script can reach the network and any login kept in a file under your home folder, exactly as `check` can: a reduced environment is not "no credentials". What limits it is that it is your file: the copy taken when the ticket started, kept in a folder no agent can write.
- Agents do not commit: drover does, as the repository's configured git user. A commit that is refused starts the stage again with a fresh agent that is given git's output; the same refusal twice stops the stage for you.
- When drover commits a stage, the stage's agent is no longer running: its pane is closed first, and drover looks once more at the repositories and at the secret, agent and hook files in the worktree before git starts. What is left: a process the agent started so that it outlives its pane is still inside the agent's sandbox and can still write the worktree while the commit runs; and the commit hooks you configured run outside any sandbox on the worktree's files. The last look narrows that to the time between it and the start of your hook.
- On macOS a sandboxed command under Claude Code can run `security` and list your keychains (seen in a session); reading an item was not tried there, and macOS asks you in its own dialog before it hands an item's secret to a program that item does not already allow.
- Under Codex nothing stops a shell command from reading any file your user can read: secrets, other tickets' folders, drover's database; it cannot send them anywhere, because the sandbox has no network.
- Under Claude Code the sandbox denies reading drover's state directory (but the ticket's own folder), other tickets' worktrees, your own Claude Code and Codex folders whole (`~/.claude` and `~/.codex`: your prompt history, session records, settings and copies of files Claude Code edited elsewhere; drover's agents use drover's homes), and the secret files on drover's list in the worktrees, the main checkouts and your home folder, except `~/.gitconfig`, which git itself must read; a secret under a name that is not on the list is readable, and so is one spelled in another case (`.ENV`) on a volume that ignores case, because the sandbox's rules do not.
- A read-only Codex persona can still write its first worktree, because Codex cannot write-protect its working directory, until the diff check after the stage catches it. A supervisor turn is not: its working directory is its own directory.
- A file git ignores that an agent's command changed (a local `.env`, say) is not judged by the diff check unless it is a secret, agent or hook file: the change stays on your machine and out of the commit.
- A Claude Code file edit can race a symlink swapped in by a background command between the hook's decision and the write.
- A Codex hook that fails to run does not block the call; the Codex sandbox is the backstop.
- A Claude Code mod can approve a call that drover's hook denied. Mods found in drover's Claude home are removed before each launch (`dev-mods` is on the cleaning list); whether mods synced to your account reach drover's home at start has not been observed.
- An agent can remove or replace its own stage-run directory, or a worktree's folder, with a link; drover and its hook write nothing there and remove only a worktree's `.claude/.cc-writes` (with the `.claude` folder it leaves empty), after looking once more, right before the removal, that neither folder is a link (a swap in the microseconds between that look and the removal could still take a file of that one name elsewhere); they start no agent in a worktree that is no longer a folder of its own, and deny every tool call while the stage-run directory is not one.
- What your repository has committed as `AGENTS.md` is read by Codex agents as instructions, as in any session of yours; Claude Code, under drover's flags, loads no `CLAUDE.md` of the worktree.
- Settings your organisation manages for Claude Code still apply on top of drover's; if they allow managed hooks only, drover's hook does not run, and drover then refuses the agent's `done` and stops the stage as not wired, after the agent has already worked unjudged inside its sandbox.
- The refs of the rounds drover kept (`refs/drover/*`) are written by the daemon alone. Two things keep an agent from them: no git directory is writable in an agent's sandbox (run under `codex sandbox` with a builder's write list, and from a script run by a real Claude Code builder in its own sandbox, `git update-ref refs/drover/...` failed with `cannot lock ref`; it succeeded outside a sandbox), and drover's hook denies outright any command that runs `git update-ref` or `git fast-import`, names `refs/drover`, gives git a refspec that writes all of `refs/*`, or does more than read a `.git/packed-refs`. A ref named exactly `refs/drover`, which would keep git from making any ref under it, is removed when the daemon starts and before each round is kept. The second is a screening of the command's text, like every shell rule; an `opencode` or `cursor` agent has neither. Nothing reads such a ref to decide anything: the no-progress rule and the diffs read drover's own list in the ticket folder, which no agent can write.
- Under Claude Code a sandboxed command in a worktree would be let into the repository's shared git directory; drover write-denies every git directory in its settings, and real sessions showed the denial winning: `touch` in the main checkout's `.git`, `git add`, `git commit` and a write to the worktree's `commondir` were all refused.
- Claude Code's sandbox settings were checked against its documentation for macOS only; no session on Linux has been observed. On Linux: without the sandbox runtime's seccomp filter an agent can reach Unix sockets, and while the key file keeps it from drover's socket, nothing keeps it from herdr's, which takes commands for any pane; a sandboxed command can create the agent and shell-environment files that do not exist yet in a worktree (drover write-denies only those that exist there, so that its own list leaves no empty placeholder files behind), so the hook, the diff check and the launch's file check are what cover them; Claude Code itself still holds its own protected paths that way, and a session killed mid-command can leave empty read-only files in the first worktree at `.claude/settings.json`, `.claude/settings.local.json`, `.mcp.json`, `.bashrc`, `.zshrc`, `.gitconfig`, `HEAD`, `objects` or `refs` (`claude doctor` lists them; remove them with `rm`); the launch's file check ignores such an empty read-only file at Claude Code's own `.claude` settings paths and `.mcp.json` on Linux, but the stage's diff check and `git status` see them; and wildcards in read rules work in fewer places.
- Deleting `human.key` from the state directory while the daemon runs locks you out until you stop the daemon by hand (`kill` its pid from `daemon.lock`) and start it again.
- A worktree holds files an agent wrote, and your own tools (bun, npm, Claude Code, Codex, your editor) load some of them when you run them there; drover's own command does not, when run as shown under "Install from source", and the daemon it starts runs in the state directory.
- A redesign inside fenced files that breaks no dependency rule is caught only by the reviewer persona and by you at the PR gate.
- `opencode` and `cursor` agents cannot be stopped before an action; that is why they get read-only powers, and the diff check after the stage is all that judges them. For the same reason neither may be the supervisor, whose turns have no diff check.

For stronger containment there are microVM sandboxes (OpenShell, Docker Sandboxes, E2B). They are optional; drover neither needs nor configures them.

The stage's commit has the same exposure as a check. Your repository's commit hooks run in the daemon, outside any sandbox, on code an agent edited, and what a hook goes on to run (`npm test`, a `lint-staged` entry in `package.json`, a script of the project) is that code. What a hook adds to the commit is committed by git as usual; drover logs that the commit differs from what it judged (`commit.differs`) and judges the difference at once: you are asked when it needs your approval. drover asks you before the commit when a stage changed a hook file itself, but it cannot tell what your hooks execute. While it compares a stage's changes, before any commit, the daemon runs git so that nothing the repository's config or the worktree names is started: no hook, no filter, no file-system monitor, no external diff.

**Keeper and the vault.** Keeper can read the worktrees and the whole vault but for its secret-named files: one is refused by name, a search of a folder that holds one is refused whole, and under Claude Code the sandbox read-denies them. Keeper may write any other file in the vault, including editor and plugin config such as `.obsidian/plugins/*/main.js` and `.vscode/tasks.json`, which those programs may run: such a write is in drover's commit like any note, so `git log --author=drover` and `git show <commit>` show it. What it writes is checked after it is committed, by a fixed list of patterns: a note Keeper wrote is in the vault's git history even after a revert. What it writes at a path the vault ignores is not committed and not checked; you are asked to look at it. Off macOS, Claude Code's sandbox is given a write denial only for paths that exist (a denial of a missing path would leave an empty file there), and a path of yours whose name holds more than plain characters is denied to the sandbox by its folder and held exactly by the hook alone; a file named `HEAD` or `.gitignore` in another case than those two spellings is held by the hook and by the check of the commit, not by the sandbox. Under test (`DROVER_TEST=1`, `NODE_ENV=test`) the hook refuses every agent, Codex included, a path in the default vault folder; a shell command that hides the path still reads, as with every file.

## The vault

A knowledge vault is a folder of notes that is a git repository of its own. With a `vault:` block and a `remember` stage, a persona named Keeper writes down, after each ticket, what is worth knowing later: you read it afterwards, nothing waits for you.

```yaml
vault:
  path: ~/path/to/your/vault   # outside this project, its repos and drover's state folder

flows:
  feature:
    # ...
    - {id: pr, owner: scribe, prompt: prompts/pr.md, gate: human}
    - {id: remember, owner: keeper, prompt: prompts/remember.md}   # only right after pr
    - {id: watch, on_reject: build}

review:
  # ...
  remember: keeper   # after you have read a review's brief
```

**When it runs.** Each time the ticket passes its `pr` stage (so again after a round `watch` sent back), once more when `watch` ends the ticket (merged or closed: Keeper is then also given `notes/outcome.md`, drover's own line per pull request), and for a review of someone else's pull request once you marked the brief read. A dry run never writes to the vault, and a project without a `vault:` block skips the stage (`project add` says so).

**Who writes.** Keeper is a seat, like a reviewer: its own pane and directory, no ask, no grant, one retry, the stage's `timeout` (20 minutes unless you set one), counted against `max_agents` and the ticket's tokens. It may be `claude` or `fake`. Only the persona a `remember` stage (or `review.remember`) names may hold `write_vault`, and it gets the vault because of that seat, not because of the word in its file: no loop, stage, panel or judge can be given it. Its sandbox may write its seat directory and the vault, nothing else; the worktrees stay read-only to it. One Keeper works in a vault at a time, across tickets and projects of this daemon.

**What it may not write there,** in the sandbox and in the hook policy alike: any `.git` folder at any depth, a file named `HEAD` or `.gitignore` (any case, any depth: with the first a folder passes for a git directory, with the second files hide from the commit and its check), the names an agent's program loads (`AGENTS.md`, `CLAUDE.md`, `.claude/`, `.mcp.json` and the rest), secret-named files (`.env`, `*.pem`, `id_rsa*` and the rest), every path you have uncommitted when its seat starts, and every file git ignores there at that moment (no commit holds it, so an overwrite could not be undone; a new file at an ignored path can still be written, and is asked about). That holds up to 5000 git-ignored files in the vault: above that the ignored paths are not compared and this denial is off, and the run's summary says `ignored paths not compared`. A name with the characters HFS+ ignores in it (`.g<U+200C>it`) counts as the name without them. What it must never write is in its prompt, word for word and not left to its judgement: secrets, credentials, client personal data, contract terms, the raw text of a ticket, code from someone else's pull request. It follows your vault's own `AGENTS.md` for note types and names, and is told to update a note before it creates one (`<ticket>/vault/written.json` lists what it wrote for the ticket before).

**drover commits, not Keeper.** This departs from the spec, which has Keeper commit locally. An agent that can write a `.git` can leave a hook or a config program there that your own git later runs outside any sandbox; so Keeper writes note files and nothing of git, and the daemon commits them: exactly the paths Keeper changed, as `drover <drover@localhost>`, with the subject `drover: <ticket> notes (<after pr | outcome | review>)`, unsigned, with no hook, no filter and no config program of the vault started, and never pushed. Your vault's own commit conventions and hooks do not apply to these commits. `git log --author=drover` lists them, and each written note is in the ticket's log (`vault.write`, the path and the commit) and in its `evidence.md`.

**What you have uncommitted is left exactly as it is.** Your staged, changed, deleted and untracked files are listed when Keeper's seat starts (paths only), are write-denied to Keeper for that run, are never in drover's commit, and your index is as it was afterwards. Keeper is given the list as a file and writes a new note instead. What you newly edit *while* Keeper runs cannot be told from Keeper's own writes: it is committed with them, unless you staged it meanwhile (`git add`). drover commits nothing over your index, so the whole commit is then refused, and what Keeper wrote stays uncommitted and is asked about (below).

**Then drover checks that one commit** (what it finds is listed below). A hit undoes the commit with a second commit and asks you, beside the ticket: an approve ask titled `<ticket>: a vault write was reverted`, with path, line and the pattern's name, never the text. `approve` restores the write (the revert is reverted) while none of those notes changed since; after that it is refused and you restore by hand with `git revert`. `reject` leaves it reverted. No reason is asked for. The ask can be answered in any state of the ticket, even a cancelled one, and nothing waits on it: not the ticket, not its budget ask, not a missing-worktree ask. There are five more asks of this kind that only want you to look, and that either answer closes: `Keeper wrote paths the vault ignores` (not committed, not checked, not removed: they are in the vault as Keeper left them), `Keeper's writes were not committed` and `the vault was not written` (both below), `a vault write was not checked` (below), and a hit whose commit could not be undone (it names the commit that is still there).

**None of this holds a ticket.** A `remember` run that cannot go well ends `failed` with a fixed reason, the board marks the ticket `v!` and shows `vault: <reason>` in its detail, and the ticket goes on to its next stage; the outcome run tries again. The reasons: `the vault folder is not there`; `the vault is not the top of a git repository`; `git could not read the vault`; `the vault has no commit yet`; `the vault is on no branch`; `the vault is in the middle of a merge, a rebase, a cherry-pick, a revert, a bisect or an am` (finish it first); `the vault's git config names a program drover does not know as safe` (which setting is in the ticket's log, `vault.unsafe`; `trusted_git_programs` lifts it); `the vault has more than 500 uncommitted paths`; `the vault is a sparse checkout with more than 500 paths left out or uncommitted`; `vault.path is not an absolute path` (a ticket started before the path was checked); `the ticket is at its token budget`; `<kind> is at its plan limit`; `Keeper did not finish` (timed out twice, lost its pane, was paused or cancelled); `a vault write was reverted`; `the vault commit was refused` (git refused it, or you staged a file while Keeper worked); `a worktree changed while Keeper ran` (the daemon compares the worktrees' trees before and after the seat). The vault's git config is looked at when a Keeper seat starts, not when the ticket starts. Whatever Keeper wrote before it stopped is committed and checked all the same, also for a ticket you cancelled, as long as the vault can still take a commit then. When it cannot (the commit was refused; you started a merge or left the branch meanwhile; more than 500 paths are uncommitted, Keeper's own included), nothing of it is committed or checked: the paths are logged (`vault.uncommitted`) and you get one ask, `<ticket>: Keeper's writes were not committed`, that lists them (the first 50, then how many more). They stay in the vault as they are, and a later Keeper takes them for yours: it cannot write them and drover never commits them. When the vault cannot even be listed then (its git config turned unsafe while Keeper worked, or git cannot read it), the same ask and log line hold the one line `the vault could not be listed`. A ticket that goes over its token budget while Keeper works is not stopped for it: Keeper may only report from then on, the run ends, and the next stage that starts an agent is what waits for the budget. A `remember` run that fails after `pr` shows on the board; one that fails at the ticket's end, or after a review's brief, has no later run and no board row left, so you get an ask, `<ticket>: the vault was not written`, with the reason.

`project add` warns when the vault is not ready (with the reason), when it has no `AGENTS.md`, when a flow has a `remember` stage and the project no vault, and that `vault.mcp` is not used: Keeper reads the vault's files with its file tools, and no MCP server is started for it.

### What the check finds, and what a revert costs

**The scan is a tripwire, not a guarantee.** After the daemon commits what Keeper wrote, it reads the added lines of that one commit against a fixed list of patterns, and the commit's paths against a fixed list of names. It finds:

- a private key header (`-----BEGIN ... PRIVATE KEY-----`, a PGP private key block too);
- an AWS access key id (`AKIA...`, `ASIA...`), a GitHub token (`ghp_`, `gho_`, `ghu_`, `ghs_`, `ghr_`, `github_pat_`), a Slack token (`xoxb-` and its kin), a key that starts with `sk-`, a Stripe live key (`sk_live_`, `rk_live_`), a Google API key (`AIza...`), a GitLab token (`glpat-`), an npm token (`npm_`), a JWT;
- an `Authorization` line with `Bearer` or `Basic`;
- a name that is `password`, `passwd`, `secret`, `token`, `api_key` or `private_key`, also as the end of a longer name (`DB_PASSWORD`, `client_secret`), with one of the endings `_key`, `_access_key`, `_token`, `_secret`, `_password` after it (`secret_access_key`), and between quotes; followed by `:` or `=` and at least 12 characters with no space. Not when the value plainly points elsewhere: it starts with `$`, `process.env`, `os.environ`, `~/`, `/`, `./`, `../`, a URL's `scheme://`, or is a call (`bcrypt(...)`);
- a URL with a password in it (`scheme://user:password@`, the password at least 6 characters);
- by its path: a link, a submodule, anything inside a `.git` folder, a file named `HEAD` (a git directory may be forming), a `.gitignore` (it decides what this check sees), a secret-named file (`.env`, `id_rsa`, `*.pem` and the rest of the never-auto list), an agent or config file (`AGENTS.md`, `.claude/`, `.gitattributes` and the rest).

It does **not** find: a secret that is encoded (base64, hex), split over two lines or by an invisible character, shorter than the lengths above, written with a space in it or in a sentence ("the password is ..."), a vendor's token whose prefix is not on the list, a key body without its header, a card number, or personal data of any kind. In a line longer than 2048 characters a single credential longer than 1024 characters can be missed. A commit of more than 200 files or 2 MiB of diff is not scanned: it counts as a hit. What Keeper writes at a path the vault's `.gitignore` covers is never committed and never scanned; you are asked to look at it. (Which ignored files changed is told by their size and time: a tripwire too.)

It still **hits on lines that are no secret**, and each such hit undoes the whole commit and asks you: a placeholder of 12 or more characters (`password: <ask-the-owner>`), a value that is a name and not a secret (`secret: congratulations-everyone`, `token: see-the-vault-item-1234`). Approve restores the write. The other way round, a real secret whose text starts like a reference (a base64 value that begins with `/`, say) passes.

**What a revert costs.** A hit is undone by a new commit of the same paths. Three things to know:

- An edit you make to a file while Keeper runs cannot be told from Keeper's own: it is committed as drover's, and when that commit is undone the file goes back to its old text on disk. Your edit is not lost; it is in the undone commit (`git show <commit>:<path>`).
- The revert first looks whether any of the commit's paths changed since (in a later commit, in the index, on disk) and refuses when one did. Between that look and its own `git rm` and `git restore` nothing locks the vault: an uncommitted edit of one of those paths made in those few tens of milliseconds is overwritten.
- The text that was a hit stays in the vault's git history, in the undone commit.

drover knows its own vault commits by their author (`drover <drover@localhost>`) and a line in their message (`drover-run: <ticket> <run> <nonce>`); it never scans or undoes a commit that lacks either, so a commit of yours or of a note app that lands in the same moment is left alone. When drover cannot find its own commit again (you or an app amended or rebased it in that moment), **Keeper's commit stays in the vault's history unchecked**: it is logged (`vault.unchecked`), the run fails, and you are asked to look (`a vault write was not checked`). Paths you have uncommitted when Keeper starts are yours for that run: your staged, changed, deleted and untracked files, files marked skip-worktree or assume-unchanged, and everything inside a submodule. That holds because Keeper is denied writing them, in its sandbox and by the hook; drover's commit never holds them either.

## Not built yet

- `vault.mcp`: parsed and warned about, not started. Keeper searches the vault with its file tools.

## Development

```
bun test              # unit tests
bun run test:e2e      # needs herdr 0.9 or later; uses a separate herdr session named drover-test
bun run typecheck
bun run test:smoke    # real agents; spends prompts
```

`bun run test:smoke` runs real Claude Code and Codex agents in herdr's `drover-test` session on throwaway repositories; it spends a few prompts and needs drover's one-time Claude Code login and trust (see Real agents). A full run spends its prompts on the Codex lines first; `bun run test:smoke -t 'P claude'` runs the Claude Code builder ticket alone (one prompt), without the checks of parts A and B that gate every prompt in a full run. The supervisor lines (`bun run test:smoke -t 'S '`) send no prompt unless `DROVER_SMOKE_PROMPTS=1` is set: without it only S4, which starts each agent and gives it nothing, runs; with it a run may prompt one real supervisor turn. The reviewer, judge, audit and resume lines (`bun run test:smoke -t 'R lines'`) likewise send no prompt unless `DROVER_SMOKE_PROMPTS=1` is set: without it only R0 (each reviewer's agent started and given nothing) and K0 (a builder's sandbox cannot write `refs/drover/`) run; with it a run sends at most 7.

The unit tests run the daemon on an in-memory stand-in for herdr, chosen with `DROVER_HERDR=mock`. It is honoured only together with `DROVER_TEST=1`; without that the daemon prints a warning and uses herdr.

A shell that exports `NODE_ENV=test` or `DROVER_TEST=1` makes drover refuse the default vault path (`Documents/vault` in your home folder, anything in it and any folder that holds it) as `vault.path`, with a text about tests. That is by design: it is what keeps the test suites out of a real vault.
