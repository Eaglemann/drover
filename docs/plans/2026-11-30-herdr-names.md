# Names and Pings in herdr Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** herdr shows which workspace and pane belongs to which ticket and agent, pings the user when an ask is raised or a ticket is done, and `g` on the board always lands somewhere.

**Architecture:** Four new `HerdrDriver` methods (rename pane, rename workspace, focus workspace, notify) and a label argument on `createWorktree`. A new engine module, `src/engine/names.ts`, builds the labels and wraps every call so a herdr refusal is logged and never thrown. The five places that split an agent pane and the one that makes a worktree call it. Notifications fire from `insertAsk` and from the point a ticket turns `done`.

**Tech Stack:** TypeScript, Bun, `bun:test`, herdr 0.9.5 (protocol 22).

**Spec:** `docs/specs/2026-11-30-herdr-names-design.md`

## Global Constraints

- Every label and notification text goes through `plain` (`src/cli/format.ts`) before it reaches herdr.
- A label is at most 60 cells, a notification body at most 80 cells, measured with `Bun.stringWidth`, a cut ending in `…`.
- A rename, focus or notification that herdr rejects is logged as `herdr.error` and never thrown. No stage waits on it.
- The herdr agent name stays `drover-<pane id>`.
- The main checkout workspace herdr opens beside a worktree is never renamed.
- An ask's body is never sent in a notification.
- `src/engine/engine.ts` stays under 700 lines (it is 610 now).
- herdr is reached only through `HerdrDriver`. The board never opens herdr's socket.
- No real herdr, agent or network in unit tests. e2e tests run only in the `drover-test` session.
- No colour, no new escape sequences anywhere.

## Review Focus

1. An ask title with control characters and 300 cells: the notification body arrives cleaned and cut to 80 cells. Test in Task 4.
2. herdr rejects `pane.rename` while a stage starts: the run still reaches `working`, and one `herdr.error` is logged. Test in Task 3.
3. A ticket snapshot stored before this change has no `notifications` field: it reads as on. Test in Task 2.
4. A ticket at a gate with no live pane: `g` focuses its workspace instead of failing. Test in Task 5.
5. A review ticket, whose workspace herdr opens rather than creates: it is renamed after it is recorded, and only that workspace. Test in Task 3.

## Ruling

The spec lists a separate `<KEY> failed` notification. A failed ticket already raises a `failed` choice ask titled `<KEY> failed` (`src/engine/control.ts:231`), which pings through the ask path. A second notification would duplicate it, so this plan sends none.

---

### Task 1: Driver methods

**Files:**
- Modify: `src/herdr/driver.ts`, `src/herdr/real.ts`, `src/herdr/mock.ts`
- Test: `tests/unit/mock-herdr.test.ts`, `tests/unit/herdr-real.test.ts`

**Interfaces:**
- Produces, on `HerdrDriver`:
  - `createWorktree(repoPath: string, branch: string, label?: string): Promise<WorktreeInfo>`
  - `renamePane(paneId: string, label: string): Promise<void>`
  - `renameWorkspace(workspaceId: string, label: string): Promise<void>`
  - `focusWorkspace(workspaceId: string): Promise<void>`
  - `notify(title: string, body: string | null, sound: 'none' | 'done' | 'request'): Promise<void>`

- [ ] **Step 1: Write the failing tests**

In `tests/unit/mock-herdr.test.ts`:

```ts
test('the mock records labels, renames, a workspace focus and a notification', async () => {
  const herdr = new MockHerdr();
  const wt = await herdr.createWorktree('/repo', 'feat/x', 'S-1 api');
  await herdr.renamePane(wt.rootPaneId, 'S-1 build minimalist');
  await herdr.renameWorkspace(wt.workspaceId, 'S-1 api');
  await herdr.focusWorkspace(wt.workspaceId);
  await herdr.notify('S-1 needs you', 'approve: spec ready', 'request');
  expect(herdr.calls.map(c => c.method)).toEqual(['createWorktree', 'renamePane', 'renameWorkspace', 'focusWorkspace', 'notify']);
  expect(herdr.calls[0]!.args).toEqual(['/repo', 'feat/x', 'S-1 api']);
  expect(herdr.calls[4]!.args).toEqual(['S-1 needs you', 'approve: spec ready', 'request']);
});

test('createWorktree without a label records two arguments, as before', async () => {
  const herdr = new MockHerdr();
  await herdr.createWorktree('/repo', 'feat/x');
  expect(herdr.calls[0]!.args).toEqual(['/repo', 'feat/x']);
});
```

In `tests/unit/herdr-real.test.ts`, following how that file already stubs the herdr command and the socket: one test that `createWorktree(repo, branch, 'S-1 api')` passes `--label`, `S-1 api` after `--no-focus`, and one that each new method sends its socket request with these params:

| Method | Request | Params |
|---|---|---|
| `renamePane` | `pane.rename` | `{ pane_id, label }` |
| `renameWorkspace` | `workspace.rename` | `{ workspace_id, label }` |
| `focusWorkspace` | `workspace.focus` | `{ workspace_id }` |
| `notify` | `notification.show` | `{ title, body, sound }` |

- [ ] **Step 2: Run them to see them fail**

Run: `bun test tests/unit/mock-herdr.test.ts tests/unit/herdr-real.test.ts`
Expected: FAIL, the methods do not exist.

- [ ] **Step 3: Implement**

`driver.ts`: add the five signatures above with a one-line comment each. `real.ts`: `createWorktree` appends `--label <label>` when one is given; the four new methods call `this.request(...)` with the params in the table. Add the four requests to the header comment that lists what the driver uses. `mock.ts`: each new method calls `this.record(name, args)` so the existing failure injection applies to it; `createWorktree` records the label only when given.

- [ ] **Step 4: Run the tests**

Run: `bun test tests/unit/mock-herdr.test.ts tests/unit/herdr-real.test.ts && bun run typecheck`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/herdr tests/unit/mock-herdr.test.ts tests/unit/herdr-real.test.ts
git commit -m "herdr driver: labels, renames, workspace focus, notifications"
```

---

### Task 2: Labels module and the `notifications` key

**Files:**
- Create: `src/engine/names.ts`
- Modify: `src/config/project.ts`, `src/types.ts`, `src/init/template/drover.yaml`, `src/init/template-luumo/drover.yaml`
- Test: `tests/unit/names.test.ts`, `tests/unit/config.test.ts`

**Interfaces:**
- Consumes: `plain` from `src/cli/format.ts`; `Core` from the engine.
- Produces, from `src/engine/names.ts`:
  - `cut(text: string, cells: number): string`: `plain(text)` cut to `cells`, a cut ending in `…`, no padding
  - `workspaceLabel(key: string, repo: string): string`: `<KEY> <repo>`, cut to 60
  - `runLabel(key: string, stage: string, persona: string): string`: `<KEY> <stage> <persona>`, cut to 60
  - `seatLabel(key: string, stage: string, role: string, persona: string): string`: `<KEY> <stage> <role> <persona>`, cut to 60
  - `turnLabel(key: string): string`: `<KEY> supervisor`
  - `quietly(core: Core, ticket: string | null, what: string, call: () => Promise<void>): Promise<void>`: awaits `call`; on a throw, logs `{ ticket, actor: 'daemon', action: 'herdr.error', reason: what }` and returns
  - `notifies(ticket: Ticket): boolean`: `ticket.config?.notifications !== false`
- Produces: `ProjectConfig.notifications?: boolean` (absent in an older snapshot, read as true).

- [ ] **Step 1: Write the failing tests**

`tests/unit/names.test.ts`:

```ts
test('labels name the ticket, the stage and who runs', () => {
  expect(workspaceLabel('DEMO-1', 'api')).toBe('DEMO-1 api');
  expect(runLabel('DEMO-1', 'build', 'minimalist')).toBe('DEMO-1 build minimalist');
  expect(seatLabel('DEMO-1', 'review', 'reviewer', 'security')).toBe('DEMO-1 review reviewer security');
  expect(turnLabel('DEMO-1')).toBe('DEMO-1 supervisor');
});

test('a label is cleaned and cut to 60 cells', () => {
  const label = runLabel('DEMO-1', 'b\x1b[31muild', 'x'.repeat(100));
  expect(label).not.toContain('\x1b');
  expect(Bun.stringWidth(label)).toBe(60);
  expect(label.endsWith('…')).toBe(true);
});

test('quietly logs a herdr refusal and does not throw', async () => {
  const { engine, repo } = await setup();
  await quietly(engine.core, null, 'pane.rename', async () => { throw new Error('no'); });
  expect(repo.logFor(null).at(-1)).toMatchObject({ action: 'herdr.error', reason: 'pane.rename' });
});

test('notifications are on unless the project turns them off, and on for an older snapshot', () => {
  expect(notifies({ config: { notifications: false } } as Ticket)).toBe(false);
  expect(notifies({ config: {} } as Ticket)).toBe(true);
  expect(notifies({ config: null } as Ticket)).toBe(true);
});
```

`tests/unit/config.test.ts`, with that file's own loader helper: `notifications: false` loads as `false`; left out, it loads as `true`; `notifications: "no"` is the problem `notifications must be true or false`.

- [ ] **Step 2: Run them to see them fail**

Run: `bun test tests/unit/names.test.ts tests/unit/config.test.ts`
Expected: FAIL, `names.ts` does not exist.

- [ ] **Step 3: Implement**

Write `src/engine/names.ts` with the signatures above. `cut` walks graphemes with `Intl.Segmenter` and `Bun.stringWidth`, the way `fit` in `src/board/render.ts` does, without padding. In `src/config/project.ts`: add `notifications` to `TOP_KEYS`, reject a non-boolean with `notifications must be true or false`, and set `notifications: raw.notifications ?? true` in the built config. Add the field to `ProjectConfig` in `src/types.ts` with a comment that an older snapshot reads as true. In both template `drover.yaml` files add, commented out, next to the other top-level options:

```yaml
# herdr shows a notification when a ticket needs you or is done. Turn it off here.
# notifications: false
```

- [ ] **Step 4: Run the tests**

Run: `bun test tests/unit/names.test.ts tests/unit/config.test.ts tests/unit/init.test.ts && bun run typecheck`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/engine/names.ts src/config/project.ts src/types.ts src/init tests/unit/names.test.ts tests/unit/config.test.ts
git commit -m "labels for herdr and the notifications key"
```

---

### Task 3: Label workspaces and panes

**Files:**
- Modify: `src/engine/worktrees.ts` (`makeWorktree`, line 26), `src/engine/engine.ts` (fake split, line 448), `src/engine/launching.ts` (line 146), `src/engine/seats.ts` (`splitSeat`, line 225), `src/engine/supervisor.ts` (`splitTurn`, line 232)
- Test: `tests/unit/names-engine.test.ts`; update `tests/unit/engine-flow.test.ts` where it asserts `createWorktree` arguments

**Interfaces:**
- Consumes: Task 1's driver methods, Task 2's label functions and `quietly`.
- Produces: `makeWorktree` passes `workspaceLabel(ticket.key, name)` to `createWorktree`; for a review ticket it calls `renameWorkspace` on the workspace `openWorktree` returned. `splitSeat` and `splitTurn` take the label as a new last parameter.

- [ ] **Step 1: Write the failing tests**

`tests/unit/names-engine.test.ts`, with `started`, `realSeats`, `realSupervisor` and `settleLaunches` from `tests/unit/helpers.ts`:

```ts
const renames = (herdr: MockHerdr) => herdr.calls.filter(c => c.method === 'renamePane').map(c => c.args[1]);

test('a ticket workspace is created with its label', async () => {
  const { herdr } = await started('S-1');
  expect(herdr.calls.find(c => c.method === 'createWorktree')!.args[2]).toBe('S-1 api');
});

test('a dry stage run pane is labelled before anything is typed into it', async () => {
  const { herdr } = await started('S-1');
  const at = (m: string) => herdr.calls.findIndex(c => c.method === m);
  expect(renames(herdr)).toContain('S-1 intake planner');
  expect(at('renamePane')).toBeLessThan(at('runInPane'));
});

test('a real agent pane, a reviewer pane and a supervisor pane are labelled', async () => {
  // one launch of each, with the helpers above; the stage ids and personas are the fixture's
  expect(renames(real.herdr)).toContain('S-1 build builder');
  expect(renames(seats.herdr).some(l => /^S-1 review reviewer /.test(String(l)))).toBe(true);
  expect(renames(sup.herdr)).toContain('S-1 supervisor');
});

test('a refused rename does not stop the run', async () => {
  // the mock fails renamePane (its failure injection); start a dry ticket
  expect(repo.runsFor('S-1').at(-1)!.state).toBe('working');
  expect(repo.logFor('S-1').filter(e => e.action === 'herdr.error').length).toBe(1);
});

test('a review ticket workspace is renamed after herdr opens it, and no other', async () => {
  // a review ticket, as tests/unit/prreview.test.ts starts one
  const calls = herdr.calls.filter(c => c.method === 'renameWorkspace');
  expect(calls.length).toBe(1);
  expect(calls[0]!.args[1]).toBe(`${key} api`);
});
```

- [ ] **Step 2: Run it to see it fail**

Run: `bun test tests/unit/names-engine.test.ts`
Expected: FAIL, no `renamePane` call is recorded.

- [ ] **Step 3: Implement**

At each split, right after the pane id is recorded on the run, seat or turn and before `runInPane`, `startAgent` or any prompt:

```ts
await quietly(core, ticket.key, 'pane.rename', () => herdr.renamePane(paneId, runLabel(ticket.key, stage.id, run.persona)));
```

Seats use `seatLabel(key, stageId, seat.role, seat.persona)`, turns use `turnLabel(key)`. In `makeWorktree`, pass the label to `createWorktree`, and after `openWorktree` for a review call `quietly(..., 'workspace.rename', () => herdr.renameWorkspace(info.workspaceId, label))`. Do not label the panes `control.ts:153` and `server.ts:188-241` split: those are a fresh root and the board's own diff, PR and notes shells.

- [ ] **Step 4: Run the tests**

Run: `bun test tests/unit && bun run typecheck`
Expected: PASS. Fix existing assertions on `createWorktree` argument lists (for example `engine-flow.test.ts:52`) where they now see a third argument.

- [ ] **Step 5: Commit**

```bash
git add src/engine tests/unit
git commit -m "label ticket workspaces and agent panes in herdr"
```

---

### Task 4: Notifications

**Files:**
- Modify: `src/engine/names.ts`, `src/engine/asks.ts` (`insertAsk`, line 104), `src/engine/engine.ts` (`advance`, line 589)
- Test: `tests/unit/names-engine.test.ts`

**Interfaces:**
- Consumes: `notify` from Task 1, `cut`, `notifies` and `quietly` from Task 2.
- Produces, in `src/engine/names.ts`:
  - `askPing(core: Core, ask: Ask): void`: when the ticket's project notifies, sends title `<KEY> needs you`, body `cut(`${ask.type}: ${ask.title}`, 80)`, sound `request`
  - `donePing(core: Core, key: string): void`: title `<KEY> done`, body `null`, sound `done`
  - Both return at once and run the call through `quietly`; neither is awaited by its caller.

- [ ] **Step 1: Write the failing tests**

```ts
const pings = (herdr: MockHerdr) => herdr.calls.filter(c => c.method === 'notify').map(c => c.args);

test('an ask pings with its type and title', async () => {
  const { herdr } = await atStage('S-1', 'spec');           // the spec gate is raised
  expect(pings(herdr)).toContainEqual(['S-1 needs you', 'approve: spec ready', 'request']);
});

test('a hostile ask title is cleaned and cut to 80 cells', async () => {
  // raise an agent ask whose title is '\x1b[2J' + 'x'.repeat(300)
  const body = String(pings(herdr).at(-1)![1]);
  expect(body).not.toContain('\x1b');
  expect(Bun.stringWidth(body)).toBe(80);
});

test('the ask body is never sent', async () => {
  const { herdr, repo } = await atStage('S-1', 'spec');
  const ask = openAsk(repo, 'S-1');
  expect(pings(herdr).some(p => p.join(' ').includes(ask.body.slice(0, 20)))).toBe(false);
});

test('a finished ticket pings once', async () => {
  // run a dry ticket to done
  expect(pings(herdr).filter(p => p[0] === 'S-1 done')).toEqual([['S-1 done', null, 'done']]);
});

test('notifications: false sends none', async () => {
  const { herdr } = await atStage('S-1', 'spec', undefined, { notifications: false });
  expect(pings(herdr)).toEqual([]);
});

test('a refused notification does not fail the ask', async () => {
  // the mock fails notify; reach the spec gate
  expect(openAsk(repo, 'S-1').title).toBe('spec ready');
});
```

- [ ] **Step 2: Run it to see it fail**

Run: `bun test tests/unit/names-engine.test.ts`
Expected: FAIL, no `notify` call.

- [ ] **Step 3: Implement**

Add `askPing` and `donePing` to `names.ts`. In `insertAsk`, after the `onAsk` line, call `askPing(core, ask)` inside the same kind of `try`/`catch`. In `advance`, after the `ticket.done` log line, call `donePing(this.core, ticket.key)`.

- [ ] **Step 4: Run the tests**

Run: `bun test tests/unit && bun run typecheck`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/engine tests/unit/names-engine.test.ts
git commit -m "herdr notifications for asks and finished tickets"
```

---

### Task 5: `g` always goes somewhere

**Files:**
- Modify: `src/daemon/server.ts` (`focusAgent`, line 149)
- Test: the server test file that covers `ticket.focus` today (find it with `grep -rn "ticket.focus" tests/unit`), using `tests/unit/helpers-server.ts`

**Interfaces:**
- Consumes: `focusWorkspace` from Task 1; the ownership checks `core.runPane` and its seat and worktree counterparts in `src/engine/ownership.ts`.
- Produces: `focusAgent(core, key)` tries, in order: the latest live run's pane; the latest live seat's pane (`repo.liveSeats()` for this ticket); the ticket's first worktree workspace (`repo.worktreesFor(key)[0]`) through `focusWorkspace`; else throws `EngineError('bad_state', `ticket ${key} has no workspace left`)`. Each target is used only when the snapshot shows it as the ticket's own.

- [ ] **Step 1: Write the failing tests**

```ts
test('g on a ticket at its gate focuses its workspace', async () => {
  // a ticket at the spec gate: its run has no live pane
  await call('ticket.focus', { key: 'S-1' });
  expect(herdr.calls.at(-1)).toEqual({ method: 'focusWorkspace', args: [worktree.workspaceId] });
});

test('g during a review panel focuses a reviewer pane', async () => {
  await call('ticket.focus', { key: 'S-1' });
  expect(herdr.calls.at(-1)!.method).toBe('focusPane');
  expect(liveSeatPanes).toContain(herdr.calls.at(-1)!.args[0]);
});

test('g with a live run still focuses its pane', async () => {
  await call('ticket.focus', { key: 'S-1' });
  expect(herdr.calls.at(-1)).toEqual({ method: 'focusPane', args: [run.paneId] });
});

test('g on a ticket with no workspace left says so', async () => {
  await expect(call('ticket.focus', { key: 'S-1' })).rejects.toThrow('ticket S-1 has no workspace left');
});
```

- [ ] **Step 2: Run them to see them fail**

Run: `bun test <that file>`
Expected: FAIL with `has no agent pane` on the first two.

- [ ] **Step 3: Implement `focusAgent` as the interface block says**

Take one snapshot and reuse it for all three checks. Keep `herdrDown()` for a snapshot that cannot be read.

- [ ] **Step 4: Run the tests**

Run: `bun test tests/unit && bun run typecheck`
Expected: PASS. Update any existing test that expects `has no agent pane`.

- [ ] **Step 5: Commit**

```bash
git add src/daemon/server.ts tests/unit
git commit -m "board: g falls back to a reviewer pane, then the ticket workspace"
```

---

### Task 6: End-to-end check and the README line

**Files:**
- Modify: `tests/e2e/dry-run.test.ts`, `README.md`
- Modify if needed: `src/herdr/driver.ts`, `src/herdr/real.ts`, `src/herdr/mock.ts`

**Interfaces:**
- Consumes: everything above.
- Produces, only if herdr's snapshot carries labels: `PaneInfo.label?: string` and a workspace label read from `result.snapshot.workspaces[]`.

- [ ] **Step 1: Look at what herdr's snapshot carries**

In the `drover-test` session only, read one `herdr api snapshot` after a rename and note the field names for a pane label and a workspace label. If there are none, skip the snapshot part of Step 2 and assert on herdr's server log line for `pane.rename` instead, the way the existing e2e tests read that log.

- [ ] **Step 2: Write the failing e2e assertion**

In the dry-run test, after the ticket starts: the ticket's workspace is labelled `<KEY> api`, and a pane labelled `<KEY> intake planner` exists while intake runs.

- [ ] **Step 3: Run it**

Run: `caffeinate -i bun run test:e2e`
Expected: PASS. This takes over ten minutes.

- [ ] **Step 4: README**

Under "Daily", add one line after the table:

```
In herdr: workspace `KEY repo`, pane `KEY stage persona`. Notification on ask and on done; off with `notifications: false`.
```

- [ ] **Step 5: Run everything and commit**

Run: `bun run typecheck && bun test`
Expected: PASS.

```bash
git add tests/e2e README.md src/herdr
git commit -m "e2e: labels in herdr; README line"
```
