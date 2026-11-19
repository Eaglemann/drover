# drover: product overview

Working name. Status: discovery finished 2026-11-18, nothing built.

## What it is

An open-source layer on top of [herdr](https://github.com/herdrdev/herdr). You hand it Jira
tickets. It moves each ticket through a stage board using personas you define, and calls you only
for work that needs a human.

## Why

Running several coding agents today makes the human the message bus: spotting the stuck agent,
creating and cleaning worktrees, carrying output from one agent to the next, and driving the same
spec, build, review, test, PR sequence by hand. drover does the relaying.

The engine is not new. herdr-board, herdr-plugin-odysseus and OpenAI Symphony each build parts of
it. What none of them combine, and what drover is for:

- work driven by Jira tickets
- personas the user writes, with declared powers
- a supervisor that drafts answers to agent blocks
- one inbox with four kinds of ask
- stages owned by a human, not only approval gates
- one ticket spanning several repos
- a review panel of personas (security, correctness, standards, tests) on every ticket, and on a colleague's PR by link, ending in a brief with questions for the author

## Shape

```
        Jira <-----------> +---------------------------+ <--> web dashboard (F)
   (owns ticket + status)  |       drover daemon       | <--> herdr pane: board + inbox (B)
                           |  store, board engine,     | <--> CLI (humans and agents)
   project config -------> |  policy, budget, inbox    |
   flow, personas,         +-------------+-------------+
   scenarios (in repo)                   | socket / CLI
                                       herdr
                        worktrees, panes, agent state
                        Claude Code, Codex, (OpenCode, Cursor)
                                         |
                        vault (knowledge only, via agent stages)
```

## Pieces, in build order

| # | Piece | Delivers |
|---|---|---|
| A | Engine | Daemon, store, stage board, personas, supervisor, policy, budget, herdr driver, CLI, review panel, review of a PR by link, loops, drift guards, vault keeping. Tickets entered by hand. |
| B | Board + inbox pane | See every ticket and answer asks inside herdr. Optional Telegram ping. |
| C | Jira | Ticket in (text and images), status sync, comments and screenshots out, screenshot to ticket. |
| D | Test stage | Scenario files in the repo; an agent drafts them, an agent runs them with evidence, a human runs them from the inbox. |
| E | Knowledge: reading | A "gather context" stage that reads the vault before the spec. Writing to the vault (decisions, project status, learnings, review briefs) is in piece A, at the end of every ticket. |
| F | Web dashboard | Board and inbox with diffs and images. |
| G | Tolaria surface | A read-only note per ticket first; steering from notes last. |

A + B + C is version 1: many tickets in parallel, a board showing where each is, one inbox.
Each piece gets its own design document. A + B: `specs/2026-11-18-engine-and-inbox-design.md`.

## Vocabulary

- **Project**: a named set of repos with one flow, a set of personas and limits.
- **Ticket**: the unit of work. Can touch several repos: one worktree per repo, one agent sees all of them.
- **Stage**: a column on the board. Has an owner (persona or human), an entry action (prompt, skill or script), a proof of completion, and a reject target.
- **Persona**: a prompt written by the user, plus agent kind, model and declared powers.
- **Supervisor**: the one standing persona. Watches all tickets and proposes answers to blocks. Acts alone only in autonomous mode.
- **Ask**: something an agent needs from a human. Four types: approve, question, task, choice.
- **Ticket folder**: the handoff between stages. Each stage starts a fresh agent that reads it.

## Rules

These come from the four outcomes that would make drover a failure even if it works.

| Failure | Rule |
|---|---|
| Acts without me | A built-in never-auto list (push, merge, deploy, delete, secrets) always goes to a human. Agents never hold tracker credentials; the daemon does ticket writes. PRs are drafts. |
| Changes something big without me | Ask-first list per project (data model, dependencies, contracts, infra, architecture). Declared in the spec and approved there, or blocked mid-build until a human approves. Against drift: a scope fence per ticket, a guarded `ARCHITECTURE.md` per repo, dependency-rule linters in the stage check, and a decision record for every approved change. |
| Burns money | Cap on active tickets, token budget per ticket, over budget goes to the inbox. Tokens shown per ticket. |
| Heavy setup | One install command, one config file per project, a default flow that works unedited. |
| Still babysitting | The supervisor drafts every answer; the human confirms with one key, or turns on autonomous mode. |

Two more, from what other tools got wrong:

- A stage passes on proof (a reported result plus a check command), not on the agent going quiet.
- Nothing stalls forever: every block is answered, escalated, or failed by a timeout.

## Sources of truth

- Jira owns the ticket and its status.
- drover owns run state: stage, attempts, asks, decisions.
- The vault owns knowledge only: decisions, project status, learnings, review briefs. Never ticket bodies, secrets or client data.
- Test scenarios live in the repo, versioned with the code.

## Not doing

- Replacing herdr or wrapping agents: agents stay in real, visible herdr panes.
- Merging or deploying.
- Separate agents per repo coordinating on one ticket.
- A built-in memory system.
- A hosted service.

## Named for later

- Warning when two tickets edit the same files, then ordering.
- Several humans sharing one board. Version 1 has one user.
- Agents on remote machines. Version 1 runs on one machine.

## Open

- Final name.
- Licence (Apache-2.0 would match herdr).
