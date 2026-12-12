# Names and pings in herdr

Part 1 of four that make drover easier to follow. The others are the board redesign, clearer CLI output, and a dry run that explains itself. Each gets its own spec.

## Why

During a first dry run the user could not tell where drover was working. The cause is in how drover uses herdr today:

- Each ticket gets one herdr workspace per repo, with no label.
- Every agent pane is split inside those workspaces with `--no-focus`, and its only name is `drover-<pane id>`.
- When an ask is raised or a ticket finishes, herdr shows nothing. The only signs are the `^` mark on the board and the inbox.
- `g` on the board jumps to the agent's pane, but it is refused whenever the ticket has no live run with a pane: at a gate, during a review panel, during a commit.

## Goal

Looking at herdr alone, the user can tell which workspace belongs to which ticket, which pane is which agent, and when drover needs them.

## Not in scope

- The board's layout and the CLI's output. Those are parts 2 and 3.
- Tabs. drover keeps using workspaces and splits as it does now.
- Moving panes, changing focus by itself, or changing where panes open.
- herdr's sidebar metadata (`report_metadata`). Labels and notifications are enough for this part.

## Anti-goals

- A label or notification must never carry text an agent wrote without cleaning it first.
- A failed rename or notification must never fail or delay a stage.
- drover must not rename anything it did not create.

## Approaches

1. **Labels and notifications through herdr's own requests.** Chosen. herdr 0.9.5 (protocol 22) has `worktree.create` with `label`, `workspace.rename`, `pane.rename` and `notification.show`. All four were checked in `herdr api schema --json`. It is a few calls at points where drover already talks to herdr.
2. **Sidebar metadata** (`pane.report_metadata`, `workspace.report_metadata`). Richer (state labels, tokens, a time to live), but it needs a refresh loop and its display was not checked. Left for later.
3. **Show pane and workspace ids on the board and let the user find them.** No herdr change, but ids like `w2:p3` mean nothing to a person. Rejected.

## Design

### Labels

| Thing | Label | Example |
|---|---|---|
| Worktree workspace of a ticket | `<KEY> <repo>` | `DEMO-1 api` |
| Stage run pane | `<KEY> <stage> <persona>` | `DEMO-1 build minimalist` |
| Reviewer, judge or keeper pane | `<KEY> <stage> <role> <persona>` | `DEMO-1 review reviewer security` |
| Supervisor turn pane | `<KEY> supervisor` | `DEMO-1 supervisor` |

- The workspace label is passed to `worktree create`. A review ticket's workspace, which herdr opens rather than creates, is renamed right after it is recorded.
- A pane is labelled right after its split, before anything is typed into it.
- The herdr agent name stays `drover-<pane id>`. drover addresses agents by it, so it is not touched.
- The main checkout workspace that herdr opens next to a worktree keeps herdr's own name.
- Keys, repo names, stage ids and persona names are already limited to letters, digits, `_` and `-` by the config and ticket rules. Each label still goes through `plain` and is cut to 60 cells, so a future loosening of those rules cannot put control characters into herdr.

### Notifications

| When | Title | Body | Sound |
|---|---|---|---|
| An ask is raised for a human | `<KEY> needs you` | `<type>: <ask title>` | `request` |
| A ticket is done | `<KEY> done` | none | `done` |
| A ticket fails | `<KEY> failed` | none | `request` |

- The ask title can come from an agent. It goes through `plain` and is cut to 80 cells. The ask body is never sent, the same rule the Telegram ping follows.
- The ask notification fires at the same point as the Telegram ping, so an ask the supervisor answers by itself in autonomous mode does not ping twice.
- On by default. `notifications: false` in `drover.yaml` turns them off for a project.

### `g` always goes somewhere

Today `g` needs a live run with a pane. New order:

1. The ticket's latest live run pane, as now.
2. Else the latest live reviewer, judge or keeper pane.
3. Else the ticket's first worktree workspace (`workspace.focus`).
4. Else the status line says the ticket has no workspace left.

The ownership checks that guard `pane.focus` today apply to each of these.

### Driver

`HerdrDriver` gains `renamePane(paneId, label)`, `renameWorkspace(workspaceId, label)`, `focusWorkspace(workspaceId)` and `notify(title, body, sound)`. `createWorktree` takes an optional label. The in-memory driver records each call so unit tests can assert them.

### Failure

A rename, focus or notification that herdr rejects is logged once as `herdr.error` with the request name. The run carries on.

## Tests

- Unit, with the in-memory driver: each launch path labels its pane, worktree creation carries the label, each of the three events sends one notification with cleaned text, `notifications: false` sends none, a rejected rename does not fail the run, `g` falls through the four steps.
- A hostile ask title (control characters, 300 cells) arrives cleaned and cut.
- e2e in the `drover-test` session: after a dry ticket starts, the snapshot shows the workspace label and a pane label.

## Left to the builder

- Where exactly in each launch path the rename call goes.
- Whether herdr's snapshot exposes pane labels, which decides how the e2e test reads them.
