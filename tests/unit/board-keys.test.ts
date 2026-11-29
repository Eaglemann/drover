import { expect, test } from 'bun:test';
import { BOARD_MAX_WHY, BOARD_WHY_KINDS, type BoardView, boardOrder, follow, PASTE, press, REMEMBER, REMEMBER_HINT, REMEMBER_SPELLED, REMEMBER_UNSEEN, selection, type Ui, WHY_HINT, WHY_LONG, whyLength } from '../../src/board/keys';
import { cleanWhy, MAX_WHY, WHY_KINDS } from '../../src/engine/why';
import { RULE_LASTS } from '../../src/cli/format';
import { ask, project, review, reviewing, sketch, ticket, ui } from './helpers-board';

/** One project with an inbox of every kind of ask and a board holding a taken-over ticket. */
const world = (): BoardView => ({
  projects: [project({
    tickets: [ticket('SHOP-142', 'build', '*'), ticket('SHOP-131', 'test', '=', { takenOver: true }), ticket('SHOP-150', 'spec', '^'), ticket('SHOP-160', 'intake', ' ')],
    inbox: [
      ask(3, 'SHOP-150', 'question', 'Which queue?', { proposal: { id: 1, answer: 'the job queue', source: 'ticket.md', sourceOk: true } }),
      ask(4, 'SHOP-150', 'approve', 'Spec ready', { kind: 'gate' }),
      ask(5, 'SHOP-142', 'task', 'Test on a phone', { kind: 'human_stage' }),
      ask(6, 'SHOP-142', 'choice', 'Redis or not?', { options: ['Redis', 'no'] }),
    ],
  }), project({ name: 'blog', auto: true, tickets: [ticket('BLOG-1', 'build', '*')] })],
});

const inboxOn = (what: string): [Ui, BoardView] => {
  const v = world();
  const row = { 'question with proposal': 0, approve: 1, task: 2, 'choice without proposal': 3 }[what]!;
  return [ui({ focus: 'inbox', row }), v];
};

/** The board's rows run column by column (intake, spec, build, ..., test): SHOP-160, SHOP-150, SHOP-142, SHOP-131. */
const boardOn = (what: string): [Ui, BoardView] => {
  const v = world();
  const row = { 'SHOP-160': 0, 'SHOP-150': 1, 'SHOP-142': 2, 'taken over': 3, 'SHOP-131': 3 }[what]!;
  return [ui({ row }), v];
};

/**
 * The board with pull requests, run from pane p7: SHOP-120 watches its own, SHOP-142 has none, api-pr-17 and api-pr-18 are reviews of
 * someone else's (the second with no link stored), and the first review's brief waits in the inbox.
 */
const prWorld = (): BoardView => ({
  projects: [project({
    tickets: [ticket('SHOP-142', 'build', '*'), ticket('SHOP-120', 'watch', '~', { prs: ['https://github.com/acme/api/pull/1', 'https://github.com/acme/web/pull/2'] })],
    reviews: [review('api-pr-17', 'read', '^'), review('api-pr-18', 'review', '*', '')],
    inbox: [ask(7, 'api-pr-17', 'task', 'Review brief: api#17', { kind: 'human_stage' }), ask(8, 'SHOP-142', 'question', 'Which queue?')],
  })],
});

/** The board's rows: the columns' tickets, then the reviews. */
const prOn = (what: string): [Ui, BoardView] => {
  const row = { 'SHOP-142 without': 0, 'SHOP-120 with a PR': 1, 'the review api-pr-17': 2, 'a review with no link': 3 }[what]!;
  return [ui({ row, pane: 'p7' }), prWorld()];
};

const on = ([u, v]: [Ui, BoardView], key: string) => press(u, key, v);

/** Presses the keys in turn; the result of the last. */
const keys = (start: Ui, view: BoardView, ...ks: string[]) => {
  let r: ReturnType<typeof press> = { ui: start };
  for (const k of ks) r = press(r.ui, k, view);
  return r;
};

test.each([
  ['enter', inboxOn('question with proposal'), { method: 'ask.accept', params: { id: 3, proposal: 1 } }],
  ['enter', inboxOn('approve'), { method: 'ask.accept', params: { id: 4 } }],
  ['enter', inboxOn('task'), { method: 'ask.accept', params: { id: 5 } }],
  ['g', boardOn('SHOP-142'), { method: 'ticket.focus', params: { key: 'SHOP-142' } }],
  ['g', inboxOn('task'), { method: 'ticket.focus', params: { key: 'SHOP-142' } }],
  ['t', boardOn('SHOP-142'), { method: 'ticket.takeover', params: { key: 'SHOP-142' } }],
  ['t', boardOn('taken over'), { method: 'ticket.handback', params: { key: 'SHOP-131' } }],
  ['p', boardOn('SHOP-142'), { method: 'ticket.pause', params: { key: 'SHOP-142' } }],
  ['p', boardOn('taken over'), { method: 'ticket.resume', params: { key: 'SHOP-131' } }],
  ['d', boardOn('SHOP-142'), { method: 'ticket.diff', params: { key: 'SHOP-142' } }],
] as const)('%s sends %j', (key, [u, view], want) => expect(press(u, key, view).send).toEqual(want));

test('up, down, j and k move within the list; tab switches board and inbox; [ and ] change project', () => {
  const v = world();
  expect(press(ui(), 'down', v).ui.row).toBe(1);
  expect(keys(ui(), v, 'j', 'j', 'j', 'j', 'j').ui.row).toBe(3); // four tickets
  expect(keys(ui({ row: 2 }), v, 'k', 'up', 'up').ui.row).toBe(0);
  expect(press(ui({ row: 2 }), 'tab', v).ui).toMatchObject({ focus: 'inbox', row: 0 });
  expect(press(ui({ focus: 'inbox' }), 'tab', v).ui.focus).toBe('board');
  expect(press(ui({ row: 2 }), ']', v).ui).toMatchObject({ project: 1, row: 0 });
  expect(keys(ui(), v, ']', ']').ui.project).toBe(1);
  expect(keys(ui(), v, ']', '[', '[').ui.project).toBe(0);
});

test('a answers in a line input; printable keys, backspace, enter sends, esc drops it', () => {
  const [u, v] = inboxOn('choice without proposal');
  const typing = keys(u, v, 'a', 'R', 'e', 'x', 'backspace', 'd', 'i', 's');
  expect(typing.ui.mode).toEqual({ input: 'answer', text: 'Redis' });
  expect(typing.send).toBeUndefined();
  const sent = press(typing.ui, 'enter', v);
  expect(sent.send).toEqual({ method: 'ask.answer', params: { id: 6, answer: 'Redis' } });
  expect(sent.ui.mode).toBe('list');
  expect(press(typing.ui, 'esc', v)).toEqual({ ui: { ...typing.ui, mode: 'list' } });
  // In an input q, j and the action keys are text; control and format characters are not taken.
  expect(keys(u, v, 'a', 'q', 'j', 'x', '\u202e', 'tab').ui.mode).toEqual({ input: 'answer', text: 'qjx' });
  expect(keys(u, v, 'a', 'enter').send).toBeUndefined(); // nothing typed: nothing sent
});

test('e prefills the proposal; enter sends ask.answer with the edited text', () => {
  const [u, v] = inboxOn('question with proposal');
  const editing = press(u, 'e', v);
  expect(editing.ui.mode).toEqual({ input: 'edit', text: 'the job queue' });
  const r = keys(editing.ui, v, 'backspace', 'backspace', 'backspace', 'backspace', 'backspace', 'f', 'i', 'l', 'e', 'enter');
  expect(r.send).toEqual({ method: 'ask.answer', params: { id: 3, answer: 'the job file' } });
  expect(on(inboxOn('choice without proposal'), 'e').ui.mode).toBe('list'); // no proposal: nothing to edit
});

test('e then enter with the proposal unchanged sends ask.accept, not ask.answer', () => {
  const [u, v] = inboxOn('question with proposal');
  expect(keys(u, v, 'e', 'enter').send).toEqual({ method: 'ask.accept', params: { id: 3, proposal: 1 } });
  expect(keys(u, v, 'e', 'x', 'backspace', 'enter').send).toEqual({ method: 'ask.accept', params: { id: 3, proposal: 1 } }); // edited back to it
});

test('T toggles the ticket from its own auto, else its project\'s; A the project; turning either on waits for y', () => {
  const v = world();
  const on = (u: Ui, k: string) => keys(u, v, k, 'y').send;
  v.projects[0]!.auto = true;
  expect(press(ui({ row: 2 }), 'T', v).send).toEqual({ method: 'auto.set', params: { ticket: 'SHOP-142', on: false } }); // ticket.auto null, project on: off at once
  v.projects[0]!.tickets[0]!.auto = false;
  const asking = press(ui({ row: 2 }), 'T', v);
  expect(asking).toEqual({ ui: ui({ row: 2, mode: { confirm: 'auto-ticket' } }) }); // on: asks first
  expect(on(ui({ row: 2 }), 'T')).toEqual({ method: 'auto.set', params: { ticket: 'SHOP-142', on: true } });
  v.projects[0]!.tickets[0]!.auto = true;
  v.projects[0]!.auto = false;
  expect(press(ui({ row: 2 }), 'T', v).send).toEqual({ method: 'auto.set', params: { ticket: 'SHOP-142', on: false } });
  expect(press(ui({ row: 2 }), 'A', v)).toEqual({ ui: ui({ row: 2, mode: { confirm: 'auto-project' } }) });
  expect(on(ui({ row: 2 }), 'A')).toEqual({ method: 'auto.set', params: { project: 'shop', on: true } });
  expect(press(ui({ project: 1 }), 'A', v).send).toEqual({ method: 'auto.set', params: { project: 'blog', on: false } }); // off: one key
  // Anything but y drops the confirm and sends nothing: a stray A (from a split arrow, say) turns nothing on.
  for (const k of ['A', 'T', 'n', 'enter', 'esc', 'paste:y', 'Y']) {
    expect(keys(ui({ row: 2 }), v, 'A', k)).toEqual({ ui: ui({ row: 2 }) });
    expect(keys(ui({ row: 2 }), v, 'A', k, 'y').send).toBeUndefined();
  }
});

test('x asks to confirm; y cancels the ticket; anything else drops it', () => {
  const [u, v] = boardOn('SHOP-142');
  const asking = press(u, 'x', v);
  expect(asking.ui.mode).toEqual({ confirm: 'cancel' });
  expect(asking.send).toBeUndefined();
  expect(press(asking.ui, 'y', v)).toEqual({ ui: { ...u, mode: 'list' }, send: { method: 'ticket.cancel', params: { key: 'SHOP-142' } } });
  for (const k of ['n', 'q', 'enter', 'esc', 'Y']) expect(press(asking.ui, k, v)).toEqual({ ui: { ...u, mode: 'list' } });
});

test('r on an approve ask asks for a note and sends reject with it', () => {
  const [u, v] = inboxOn('approve');
  const noting = keys(u, v, 'r', 'n', 'o');
  expect(noting.ui.mode).toEqual({ input: 'note', text: 'no' });
  expect(press(noting.ui, 'enter', v).send).toEqual({ method: 'ask.answer', params: { id: 4, answer: 'reject', note: 'no' } });
  expect(keys(u, v, 'r', 'enter').send).toEqual({ method: 'ask.answer', params: { id: 4, answer: 'reject' } }); // no note
  expect(keys(...inboxOn('task'), 'r', 'x', 'enter').send).toEqual({ method: 'ask.answer', params: { id: 5, answer: 'fail', note: 'x' } });
  expect(on(inboxOn('question with proposal'), 'r').ui.mode).toBe('list'); // a question is not rejected
});

test('m moves the ticket to the stage typed', () => {
  const [u, v] = boardOn('SHOP-142');
  expect(keys(u, v, 'm', 's', 'p', 'e', 'c', 'enter').send).toEqual({ method: 'ticket.move', params: { key: 'SHOP-142', stage: 'spec' } });
});

test('o opens the detail of the selection, esc goes back, q quits', () => {
  const [u, v] = boardOn('SHOP-142');
  const open = press(u, 'o', v);
  expect(open.ui.mode).toBe('detail');
  expect(press(open.ui, 'down', v).ui).toEqual({ ...open.ui, scroll: 1 }); // the detail scrolls; its selection does not move
  expect(press(open.ui, 'esc', v).ui.mode).toBe('list');
  expect(press(open.ui, 'g', v).send).toEqual({ method: 'ticket.focus', params: { key: 'SHOP-142' } });
  expect(press(open.ui, 'q', v).quit).toBe(true);
  expect(press(u, 'q', v).quit).toBe(true);
});

test('keys that do not apply send nothing', () => {
  const empty: BoardView = { projects: [project()] };
  for (const k of ['enter', 'a', 'e', 'r', 'o', 'g', 't', 'p', 'x', 'm', 'd', 'T', 'up', 'down', '[', ']', 'z', 'left', 'resize']) {
    expect(press(ui({ focus: 'inbox' }), k, empty)).toEqual({ ui: ui({ focus: 'inbox' }) }); // an empty inbox
    expect(press(ui(), k, { projects: [] }).send).toBeUndefined(); // no projects at all
  }
  expect(on(boardOn('SHOP-160'), 'g').send).toBeUndefined(); // a queued ticket has no agent pane
  expect(on(boardOn('SHOP-160'), 't').send).toBeUndefined();
  expect(on(inboxOn('choice without proposal'), 'enter').send).toBeUndefined(); // nothing to accept
  expect(on(boardOn('SHOP-142'), 'enter').send).toBeUndefined();
  expect(on(boardOn('SHOP-142'), 'r').send).toBeUndefined();
});

test('a poll keeps the selection on the same ask or ticket as rows come and go', () => {
  const before = sketch();
  const after = sketch();
  after.projects[0]!.inbox.shift(); // ask 1 answered elsewhere
  expect(follow(ui({ focus: 'inbox', row: 2 }), before, after)).toEqual(ui({ focus: 'inbox', row: 1 })); // still ask 3
  after.projects[0]!.tickets.unshift(ticket('SHOP-151', 'intake', ' '));
  expect(follow(ui({ row: 1 }), before, after)).toEqual(ui({ row: 2 })); // still SHOP-142
  const two = { projects: [project({ name: 'blog' }), ...after.projects] };
  expect(follow(ui({ row: 1 }), before, two)).toEqual(ui({ project: 1, row: 2 }));
});

test('when the selected ask or ticket goes, the status line says so; an input or detail on it goes stale, a confirm closes', () => {
  const before = sketch();
  const gone = sketch();
  gone.projects[0]!.inbox.pop();
  const typing = follow(ui({ focus: 'inbox', row: 2, mode: { input: 'answer', text: 'Re' } }), before, gone);
  expect(typing).toEqual(ui({ focus: 'inbox', row: 2, mode: { input: 'answer', text: 'Re' }, stale: 'ask 3 is no longer open', status: 'ask 3 is no longer open' }));
  // A stale input sends nothing and takes no keys, so what was being typed runs no command; esc closes it.
  for (const k of ['enter', 'x', 'y', 'q', 'A', 'paste:hello']) expect(press(typing, k, gone)).toEqual({ ui: typing });
  expect(press(typing, 'esc', gone)).toEqual({ ui: ui({ focus: 'inbox', row: 2, status: 'ask 3 is no longer open' }) });
  const reading = follow(ui({ focus: 'inbox', row: 2, mode: 'detail', scroll: 3 }), before, gone);
  expect(reading).toMatchObject({ mode: 'detail', stale: 'ask 3 is no longer open' });
  expect(press(reading, 'enter', gone).send).toBeUndefined();
  expect(press(reading, 'q', gone).quit).toBe(true);
  expect(press(reading, 'esc', gone).ui).toEqual(ui({ focus: 'inbox', row: 2, status: 'ask 3 is no longer open' }));
  expect(follow(typing, gone, sketch())).toEqual({ ...typing, row: 1 }); // stale stays stale; the selection follows what it is on (ask 2)
  // A list just says so: the next row slid under the selection.
  expect(follow(ui({ focus: 'inbox', row: 2 }), before, gone)).toEqual(ui({ focus: 'inbox', row: 2, status: 'ask 3 is no longer open', moved: 'the selection moved to ask 2' }));
  const changed = sketch();
  changed.projects[0]!.inbox[2]!.proposal = { id: 10, answer: 'in-process', source: 'x', sourceOk: true }; // the same text, another proposal
  expect(follow(ui({ focus: 'inbox', row: 2, mode: { input: 'edit', text: 'in-process' } }), before, changed))
    .toMatchObject({ stale: 'the proposal for ask 3 changed', status: 'the proposal for ask 3 changed' });
  expect(follow(ui({ focus: 'inbox', row: 2, mode: { input: 'answer', text: 'x' } }), before, changed)).toEqual(ui({ focus: 'inbox', row: 2, mode: { input: 'answer', text: 'x' } }));
  const off = sketch();
  off.projects[0]!.tickets.splice(1, 1); // SHOP-142 done
  expect(follow(ui({ row: 1, mode: { confirm: 'cancel' } }), before, off)).toEqual(ui({ row: 1, status: 'SHOP-142 is no longer on the board', moved: 'the selection moved to SHOP-147' }));
  // So the next acting key is held back once: p does not pause SHOP-147 at once.
  const after = press(follow(ui({ row: 1, mode: { confirm: 'cancel' } }), before, off), 'p', off);
  expect(after.send).toBeUndefined();
  expect(after.ui.status).toBe('the selection moved to SHOP-147; press the key again');
  expect(press(after.ui, 'p', off).send).toEqual({ method: 'ticket.pause', params: { key: 'SHOP-147' } });
});

test('after the selected item goes, the next key that would act is held back once: the item that slid into its row is not acted on unseen', () => {
  const before = sketch();
  const answered = sketch();
  answered.projects[0]!.inbox.shift(); // ask 1 answered elsewhere: the gate, ask 2, takes its row
  const inbox = follow(ui({ focus: 'inbox', row: 0 }), before, answered);
  const held = press(inbox, 'enter', answered);
  expect(held.send).toBeUndefined();
  expect(held.ui.status).toBe('the selection moved to ask 2; press the key again');
  expect(press(held.ui, 'enter', answered).send).toEqual({ method: 'ask.accept', params: { id: 2 } });
  const done = sketch();
  done.projects[0]!.tickets.splice(1, 1); // SHOP-142 done: SHOP-147 takes its row
  const board = follow(ui({ row: 1 }), before, done);
  for (const [key, method] of [['p', 'ticket.pause'], ['t', 'ticket.takeover'], ['d', 'ticket.diff']] as const) {
    const r = press(board, key, done);
    expect(r.send).toBeUndefined();
    expect(r.ui.status).toBe('the selection moved to SHOP-147; press the key again');
    expect(press(r.ui, key, done).send).toEqual({ method, params: { key: 'SHOP-147' } });
  }
  expect(press(press(board, 'k', done).ui, 'p', done).send).toEqual({ method: 'ticket.pause', params: { key: 'SHOP-150' } }); // a move clears it
  expect(press(board, 'paste:x', done).ui.moved).toBe('the selection moved to SHOP-147'); // a key that does nothing keeps it
  expect(press(board, 'q', done).quit).toBe(true);
});

test('accepting a proposed cancel of one of the daemon\'s own choices waits for y', () => {
  const v = sketch();
  v.projects[0]!.inbox[2] = { ...v.projects[0]!.inbox[2]!, kind: 'stopped_stage', options: ['retry', 'cancel'], proposal: { id: 9, answer: 'cancel', source: 'ticket.md', sourceOk: true } };
  const at = ui({ focus: 'inbox', row: 2 });
  const asked = press(at, 'enter', v);
  expect(asked.send).toBeUndefined();
  expect(asked.ui.mode).toEqual({ confirm: 'accept-cancel' });
  expect(press(asked.ui, 'y', v).send).toEqual({ method: 'ask.accept', params: { id: 3, proposal: 9 } });
  expect(press(asked.ui, 'n', v)).toEqual({ ui: { ...at, mode: 'list' } });
  const replaced = structuredClone(v);
  replaced.projects[0]!.inbox[2]!.proposal!.id = 10;
  expect(follow(asked.ui, v, replaced)).toMatchObject({ mode: 'list', status: 'the proposal for ask 3 changed' }); // no y accepts a proposal not shown
  const agents = sketch(); // an agent's own option named cancel is its choice, not drover's cancel: one key
  agents.projects[0]!.inbox[2]!.proposal!.answer = 'cancel';
  expect(press(at, 'enter', agents).send).toEqual({ method: 'ask.accept', params: { id: 3, proposal: 9 } });
});

test('e then enter on a proposed cancel of a daemon choice, unchanged, waits for y too; changed text is an answer', () => {
  const v = sketch();
  v.projects[0]!.inbox[2] = { ...v.projects[0]!.inbox[2]!, kind: 'stopped_stage', options: ['retry', 'cancel'], proposal: { id: 9, answer: 'cancel', source: 'ticket.md', sourceOk: true } };
  const at = ui({ focus: 'inbox', row: 2 });
  const editing = press(at, 'e', v).ui;
  expect(editing.mode).toEqual({ input: 'edit', text: 'cancel' });
  const asked = press(editing, 'enter', v);
  expect(asked.send).toBeUndefined();
  expect(asked.ui).toEqual({ ...at, mode: { confirm: 'accept-cancel' }, shown: 9 });
  expect(press(asked.ui, 'y', v).send).toEqual({ method: 'ask.accept', params: { id: 3, proposal: 9 } });
  expect(press(asked.ui, 'x', v).send).toBeUndefined();
  const retry = keys(editing, v, 'backspace', 'backspace', 'backspace', 'backspace', 'backspace', 'backspace', 'r', 'e', 't', 'r', 'y', 'enter');
  expect(retry.send).toEqual({ method: 'ask.answer', params: { id: 3, answer: 'retry' } });
});

test('d says where the diff opens', () => {
  const [u, v] = boardOn('SHOP-142');
  expect(press(u, 'd', v).ui.status).toBe('the diff of SHOP-142 opens in a new pane of its workspace in herdr');
});

test('a paste is text in an input and nothing anywhere else', () => {
  const [u, v] = inboxOn('choice without proposal');
  expect(keys(u, v, 'a', 'paste:looks fine\r\nxy\ry\x1b[2J\u202e').ui.mode).toEqual({ input: 'answer', text: 'looks fine xy y[2J' });
  for (const k of ['paste:y', 'paste:x', 'paste:\r', 'paste:A']) {
    expect(press(u, k, v)).toEqual({ ui: u });
    expect(press(ui({ row: 2, mode: { confirm: 'cancel' } }), k, v)).toEqual({ ui: ui({ row: 2 }) }); // a confirm takes only y
  }
});

test('the detail scrolls with up and down, and enter accepts from the detail of an ask', () => {
  const [u, v] = inboxOn('question with proposal');
  const open = press(u, 'o', v).ui;
  expect(open).toEqual(ui({ focus: 'inbox', mode: 'detail', scroll: 0, shown: 1 }));
  expect(keys(open, v, 'down', 'j', 'down', 'k').ui).toEqual({ ...open, scroll: 2 });
  expect(keys(open, v, 'up').ui.scroll).toBe(0);
  expect(press(open, 'enter', v)).toEqual({ ui: open, send: { method: 'ask.accept', params: { id: 3, proposal: 1 } } });
  expect(press({ ...open, scroll: 4 }, 'esc', v).ui).toEqual(ui({ focus: 'inbox' }));
});

test('a stale input or detail still follows its item and project; only its mode stays', () => {
  const before = sketch();
  const stale = ui({ focus: 'inbox', row: 1, mode: { input: 'note', text: 'no' }, stale: 'the daemon was away', status: null });
  const after = sketch();
  after.projects[0]!.inbox.shift(); // ask 1 answered: ask 2 is now row 0
  const two: BoardView = { projects: [project({ name: 'blog' }), ...after.projects] };
  const moved = follow(stale, before, two);
  expect(moved).toEqual({ ...stale, project: 1, row: 0 });
  expect(press(moved, 'esc', two).ui).toEqual(ui({ focus: 'inbox', project: 1, row: 0 })); // back on ask 2
  const gone = sketch();
  gone.projects[0]!.inbox.splice(1, 1);
  expect(follow(stale, before, gone)).toEqual({ ...stale, status: 'ask 2 is no longer open' }); // and says when it went
});

test('the detail of an ask accepts only the proposal it showed when it opened', () => {
  const v = sketch();
  const open = press(ui({ focus: 'inbox', row: 2 }), 'o', v).ui;
  expect(open.shown).toBe(9);
  const replaced = sketch();
  replaced.projects[0]!.inbox[2]!.proposal = { id: 12, answer: 'Redis', source: 'x', sourceOk: true };
  expect(press(open, 'enter', replaced)).toEqual({ ui: { ...open, stale: 'the proposal for ask 3 changed', status: 'the proposal for ask 3 changed' } });
  expect(follow(open, v, replaced)).toMatchObject({ stale: 'the proposal for ask 3 changed' });
  const none = sketch();
  none.projects[0]!.inbox[2]!.proposal = null;
  const empty = press(ui({ focus: 'inbox', row: 2 }), 'o', none).ui;
  expect(empty.shown).toBeNull();
  expect(follow(empty, none, v)).toMatchObject({ stale: 'the proposal for ask 3 changed' }); // one that appeared while it was read
  expect(press(open, 'enter', v).send).toEqual({ method: 'ask.accept', params: { id: 3, proposal: 9 } });
});

test('a confirm to turn the project\'s autonomous mode on follows the project, not a row', () => {
  const empty: BoardView = { projects: [project()] };
  const asking = press(ui(), 'A', empty).ui;
  expect(follow(asking, empty, empty)).toEqual(asking); // nothing selected: still open
  const before = sketch();
  const gone = sketch();
  gone.projects[0]!.tickets.splice(0, 1); // the selected ticket goes
  expect(follow({ ...asking, row: 0 }, before, gone).mode).toEqual({ confirm: 'auto-project' });
  expect(follow(asking, empty, { projects: [project({ name: 'blog' })] })).toEqual(ui({ status: 'project shop is no longer on the board' }));
});

test.each([
  ['v', prOn('SHOP-120 with a PR'), { method: 'ticket.pr', params: { key: 'SHOP-120', pane: 'p7' } }],
  ['v', prOn('SHOP-142 without'), undefined],
  ['v', prOn('the review api-pr-17'), { method: 'ticket.pr', params: { key: 'api-pr-17', pane: 'p7' } }],
  ['v', prOn('a review with no link'), undefined],
  ['v', [ui({ focus: 'inbox', row: 0, pane: 'p7' }), prWorld()] as [Ui, BoardView], { method: 'ticket.pr', params: { key: 'api-pr-17', pane: 'p7' } }], // from the brief's ask
  ['v', [ui({ focus: 'inbox', row: 1, pane: 'p7' }), prWorld()] as [Ui, BoardView], undefined],
] as const)('%s sends %j', (key, [u, view], want) => expect(press(u, key, view).send).toEqual(want));

test('v outside herdr names no pane, and says where the pull request opens', () => {
  const v = prWorld();
  const r = press(ui({ row: 1 }), 'v', v);
  expect(r.send).toStrictEqual({ method: 'ticket.pr', params: { key: 'SHOP-120' } });
  expect(r.ui.status).toBe('the pull request of SHOP-120 opens in a new pane in herdr');
  expect(press(ui({ row: 0 }), 'v', v).ui.status).toBeNull();
});

test('the reviews are rows of the board after the tickets: moved to, opened, cancelled after y', () => {
  const v = prWorld();
  expect(keys(ui(), v, 'j', 'j', 'j', 'j', 'j').ui.row).toBe(3); // two tickets, two reviews
  const at = keys(ui(), v, 'j', 'j').ui;
  expect(press(at, 'o', v).ui.mode).toBe('detail');
  expect(keys(at, v, 'x', 'y').send).toEqual({ method: 'ticket.cancel', params: { key: 'api-pr-17' } });
  expect(keys(at, v, 'x', 'n').send).toBeUndefined();
  expect(press(at, 'g', v).send).toEqual({ method: 'ticket.focus', params: { key: 'api-pr-17' } }); // waiting on you: the brief agent's pane may still be there
});

test('a watching ticket has no agent pane to go to and nothing to take over', () => {
  const [u, v] = prOn('SHOP-120 with a PR');
  expect(press(u, 'g', v)).toEqual({ ui: u });
  expect(press(u, 't', v)).toEqual({ ui: u });
});

test('v is held back once after the selection moved: no pull request is opened for the item that slid into the row', () => {
  const before = prWorld();
  const after = prWorld();
  after.projects[0]!.reviews.shift(); // api-pr-17 was read elsewhere: api-pr-18 takes its row
  after.projects[0]!.reviews[0]!.url = 'https://github.com/acme/api/pull/18';
  const moved = follow(ui({ row: 2, pane: 'p7' }), before, after);
  expect(moved.status).toBe('api-pr-17 is no longer on the board');
  const held = press(moved, 'v', after);
  expect(held.send).toBeUndefined();
  expect(held.ui.status).toBe('the selection moved to api-pr-18; press the key again');
  expect(press(held.ui, 'v', after).send).toEqual({ method: 'ticket.pr', params: { key: 'api-pr-18', pane: 'p7' } });
  // The ticket whose pull request was merged left the board: the review that took its row is not opened unseen either.
  const merged = prWorld();
  merged.projects[0]!.tickets.pop();
  const slid = follow(ui({ row: 1, pane: 'p7' }), before, merged);
  expect(press(slid, 'v', merged).send).toBeUndefined();
  // In a line being typed, v is a letter.
  expect(keys(ui({ row: 1, pane: 'p7' }), before, 'm', 'v').ui.mode).toEqual({ input: 'move', text: 'v' });
});

test('t and T on a review row act as on a ticket row: hand back when taken over, autonomous mode off in one key', () => {
  const v = prWorld();
  const at = ui({ row: 2 });
  expect(press(at, 't', v).send).toEqual({ method: 'ticket.takeover', params: { key: 'api-pr-17' } });
  v.projects[0]!.reviews[0] = { ...v.projects[0]!.reviews[0]!, mark: '=', takenOver: true, auto: true };
  expect(press(at, 't', v).send).toEqual({ method: 'ticket.handback', params: { key: 'api-pr-17' } });
  expect(press(at, 'T', v).send).toEqual({ method: 'auto.set', params: { ticket: 'api-pr-17', on: false } });
  v.projects[0]!.reviews[0]!.auto = false;
  expect(press(at, 'T', v).ui.mode).toEqual({ confirm: 'auto-ticket' });
  expect(keys(at, v, 'T', 'y').send).toEqual({ method: 'auto.set', params: { ticket: 'api-pr-17', on: true } });
});

/** One column ticket, F-1; B-1 and B-2 in the row of flow bug, D-1 in the row of flow docs; one review. `what`: the ticket the selection is on. */
const flowsOn = (what: string): [Ui, BoardView] => {
  const v: BoardView = { projects: [project({
    tickets: [ticket('F-1', 'build', '*')],
    flows: [{ name: 'bug', tickets: [ticket('B-1', 'review', '*'), ticket('B-2', 'build', '=', { takenOver: true })] }, { name: 'docs', tickets: [ticket('D-1', 'write', '^')] }],
    reviews: [review('api-pr-17', 'review', '*')],
    inbox: [ask(9, 'B-1', 'question', 'Which queue?')],
  })] };
  return [ui({ row: ['F-1', 'B-1', 'B-2', 'D-1', 'api-pr-17'].indexOf(what) }), v];
};

test('the selection reaches a ticket in a flow row and its keys act on it', () => {
  const [u, view] = flowsOn('F-1');
  expect(boardOrder(view.projects[0]!).map(t => t.key)).toEqual(['F-1', 'B-1', 'B-2', 'D-1', 'api-pr-17']); // the columns, the flow rows, then the reviews
  const afterDown = press(u, 'down', view).ui;
  expect(selection(view, afterDown).ticket!.key).toBe('B-1');
  expect(press(afterDown, 'p', view).send).toEqual({ method: 'ticket.pause', params: { key: 'B-1' } });
  expect(on(flowsOn('B-1'), 'g').send).toEqual({ method: 'ticket.focus', params: { key: 'B-1' } });
  expect(on(flowsOn('B-2'), 't').send).toEqual({ method: 'ticket.handback', params: { key: 'B-2' } });
  expect(on(flowsOn('D-1'), 'd').send).toEqual({ method: 'ticket.diff', params: { key: 'D-1' } });
  expect(keys(...flowsOn('D-1'), 'x', 'y').send).toEqual({ method: 'ticket.cancel', params: { key: 'D-1' } });
  expect(selection(view, press(press(u, 'down', view).ui, 'down', view).ui).ticket!.key).toBe('B-2');
  // An ask of a ticket in a flow row finds its ticket.
  expect(selection(view, ui({ focus: 'inbox' })).ticket!.key).toBe('B-1');
  expect(on([ui({ focus: 'inbox' }), view], 'g').send).toEqual({ method: 'ticket.focus', params: { key: 'B-1' } });
});

test('no key of the board chooses or changes a flow', () => {
  const sent = new Set<string>();
  for (const what of ['F-1', 'B-1', 'D-1']) {
    for (let c = 32; c < 127; c++) {
      const r = keys(...flowsOn(what), String.fromCharCode(c), 'y');
      if (r.send) sent.add(r.send.method);
      expect(JSON.stringify(r.send ?? {})).not.toContain('flow');
    }
  }
  expect([...sent].filter(m => m === 'ticket.add' || m === 'ticket.start')).toEqual([]);
});

// Kept rounds and reject notes (Task A3): `D` shows the last two kept rounds of a ticket, `n` opens an editor on the notes for a gate or a human stage.
/** `prWorld` with a gate (ask 9) and a diff ask (ask 10) on SHOP-120. */
const notesWorld = (): BoardView => {
  const v = prWorld();
  v.projects[0]!.inbox.push(ask(9, 'SHOP-120', 'approve', 'pr ready', { kind: 'gate' }), ask(10, 'SHOP-120', 'approve', 'build: 1 change(s) need your approval', { kind: 'diff' }));
  return v;
};
const notesOn = (row: number, pane: string | null = 'p7'): [Ui, BoardView] => [ui({ focus: 'inbox', row, ...(pane === null ? {} : { pane }) }), notesWorld()];

test.each([
  ['D', prOn('SHOP-120 with a PR'), { method: 'ticket.diff', params: { key: 'SHOP-120', rounds: true } }],
  ['D', notesOn(2), { method: 'ticket.diff', params: { key: 'SHOP-120', rounds: true } }], // from the inbox: the ask's ticket
  ['n', notesOn(0), { method: 'ask.notes', params: { id: 7, pane: 'p7' } }], // a human stage's task
  ['n', notesOn(2), { method: 'ask.notes', params: { id: 9, pane: 'p7' } }], // a gate
  ['n', notesOn(2, null), { method: 'ask.notes', params: { id: 9 } }], // outside herdr: no pane to name
  ['n', notesOn(1), undefined], // an agent's question
  ['n', notesOn(3), undefined], // an approve ask that is no gate: a diff ask takes no notes
  ['n', prOn('SHOP-120 with a PR'), undefined], // on the board: no ask is selected
] as const)('%s sends %j', (key, [u, view], want) => expect(press(u, key, view).send).toStrictEqual(want));

test('D and n say where the pane opens, and are not acted on for a selection that just moved', () => {
  expect(on(prOn('SHOP-120 with a PR'), 'D').ui.status).toBe('the last two kept rounds of SHOP-120 open as a diff in a new pane of its workspace in herdr');
  expect(on(notesOn(2), 'n').ui.status).toBe('an editor opens on the notes for ask 9 in a new pane in herdr; save, then reject with r');
  expect(on(notesOn(1), 'n').ui.status).toBeNull();
  for (const [key, at] of [['D', prOn('SHOP-120 with a PR')], ['n', notesOn(2)]] as const) {
    const r = press({ ...at[0], moved: 'the selection moved to x' }, key, at[1]);
    expect(r.send).toBeUndefined();
    expect(r.ui.status).toBe('the selection moved to x; press the key again');
  }
  // typed into a line input they are letters
  expect(keys(notesOn(2)[0], notesWorld(), 'a', 'D', 'n').ui.mode).toEqual({ input: 'answer', text: 'Dn' });
});

test('t takes over a ticket marked z, p pauses it and g goes to its pane', () => { // n14
  const view: BoardView = { projects: [project({ tickets: [ticket('S-1', 'build', 'z')] })] };
  expect(press(ui(), 't', view).send).toEqual({ method: 'ticket.takeover', params: { key: 'S-1' } });
  expect(press(ui(), 'p', view).send).toEqual({ method: 'ticket.pause', params: { key: 'S-1' } });
  expect(press(ui(), 'g', view).send).toEqual({ method: 'ticket.focus', params: { key: 'S-1' } });
});

// ---- the reason on an approval ----

const viewWith = (a: Partial<BoardView['projects'][number]['inbox'][number]>): BoardView =>
  ({ projects: [project({ tickets: [ticket('S-1', 'build', '^')], inbox: [ask(7, 'S-1', 'approve', 'needs you', a), ask(8, 'S-1', 'question', 'Q?')] })] });
const inbox = ui({ focus: 'inbox' });
const whyLine = (text: string): Ui => ({ ...inbox, mode: { input: 'why', text } });
const seenLine = (text: string): Ui => ({ ...inbox, mode: { input: 'why', text, seen: true } }); // opened from the detail, the command on screen

test('enter on a vault ask that restores a flagged write opens the reason line; on a look-only vault ask it approves', () => { // V-M10
  const restore = viewWith({ kind: 'vault', subject: 'a'.repeat(40) });
  const r = press(inbox, 'enter', restore);
  expect(r.send).toBeUndefined(); // the one key does not put a flagged secret back
  expect(r.ui.mode).toEqual({ input: 'why', text: '' });
  expect(press(whyLine('it is a test fixture, not a secret'), 'enter', restore).send).toEqual({ method: 'ask.answer', params: { id: 7, answer: 'approve', why: 'it is a test fixture, not a secret' } });
  expect(press(inbox, 'enter', viewWith({ kind: 'vault', subject: null })).send).toEqual({ method: 'ask.accept', params: { id: 7 } });
});

test.each(BOARD_WHY_KINDS)('enter on a %s ask opens the reason line and sends nothing', kind => {
  const view = viewWith({ kind });
  const r = press(inbox, 'enter', view);
  expect(r.send).toBeUndefined();
  expect(r.ui.mode).toEqual({ input: 'why', text: '' });
  // From its detail too; and an enter held down opens the line and then sends nothing, however often it repeats.
  const detail = press(inbox, 'o', view).ui;
  expect(press(detail, 'enter', view)).toMatchObject({ ui: { mode: { input: 'why', text: '' } } });
  expect(press(detail, 'enter', view).send).toBeUndefined();
  let held = r.ui;
  for (let i = 0; i < 5; i++) {
    const next = press(held, 'enter', view);
    expect(next.send).toBeUndefined();
    expect(next.ui).toMatchObject({ mode: { input: 'why', text: '' }, status: WHY_HINT });
    held = next.ui;
  }
});

test('the reason line sends approve with the reason, and nothing while it is empty', () => {
  const view = viewWith({ kind: 'diff' });
  expect(press(whyLine(''), 'enter', view).send).toBeUndefined();
  expect(press(whyLine('   '), 'enter', view).send).toBeUndefined();
  expect(press(whyLine(''), 'enter', view).ui).toMatchObject({ mode: { input: 'why', text: '' }, status: WHY_HINT });
  expect(WHY_HINT).toBe('type your reason, then enter; esc leaves the ask open');
  const sent = press(whyLine('it is additive'), 'enter', view);
  expect(sent.send).toEqual({ method: 'ask.answer', params: { id: 7, answer: 'approve', why: 'it is additive' } });
  expect(sent.ui.mode).toBe('list');
  expect(press(whyLine('it is additive'), 'esc', view)).toEqual({ ui: { ...inbox, mode: 'list' } }); // esc leaves the ask open
  expect(keys(inbox, view, 'enter', 'o', 'k', 'enter').send).toEqual({ method: 'ask.answer', params: { id: 7, answer: 'approve', why: 'ok' } });
});

test('a paste into the reason line is text and never sends', () => {
  const view = viewWith({ kind: 'diff' });
  const r = press(whyLine(''), `${PASTE}because\nit is small\n`, view);
  expect(r.send).toBeUndefined();
  expect(r.ui.mode).toEqual({ input: 'why', text: 'because it is small ' });
  const more = press(r.ui, `${PASTE}\r\n\x1b[201~\x07y`, view);
  expect(more.send).toBeUndefined();
  expect(more.ui.mode).toEqual({ input: 'why', text: 'because it is small  [201~y' });
  // Outside a line a paste opens nothing and sends nothing, whatever it holds.
  for (const text of ['\n', 'w', 'enter', 'w\nok\n']) {
    const out = press(inbox, `${PASTE}${text}`, view);
    expect(out.send).toBeUndefined();
    expect(out.ui.mode).toBe('list');
  }
});

test('enter on a gate still approves with one key, and w opens the optional reason', () => {
  const gate = viewWith({ kind: 'gate' });
  expect(press(inbox, 'enter', gate).send).toMatchObject({ method: 'ask.accept', params: { id: 7 } });
  expect(press(inbox, 'w', gate).ui.mode).toEqual({ input: 'why', text: '' });
  expect(press(inbox, 'w', gate).send).toBeUndefined();
  expect(keys(inbox, gate, 'w', 'o', 'k', 'enter').send).toEqual({ method: 'ask.answer', params: { id: 7, answer: 'approve', why: 'ok' } });
  expect(press(inbox, 'w', viewWith({ kind: 'diff' })).ui.mode).toEqual({ input: 'why', text: '' });
  // Not an approve ask: w does nothing.
  const question = { ...inbox, row: 1 };
  expect(press(question, 'w', gate)).toEqual({ ui: question });
});

test('a reason line whose ask went can no longer send', () => {
  const view = viewWith({ kind: 'diff' });
  const gone: BoardView = { projects: [project({ tickets: [ticket('S-1', 'build', '^')], inbox: [ask(8, 'S-1', 'question', 'Q?')] })] };
  const after = follow(whyLine('it is additive'), view, gone);
  expect(after.stale).toBe('ask 7 is no longer open');
  expect(press(after, 'enter', gone).send).toBeUndefined();
  // The selection moved while the list was shown: the first enter on the ask that took the row is held back.
  const moved = follow({ ...inbox, row: 0 }, { projects: [project({ inbox: [ask(6, 'S-1', 'question', 'Q?'), ...view.projects[0]!.inbox] })] }, view);
  expect(press(moved, 'enter', view)).toMatchObject({ ui: { mode: 'list' } });
  expect(press(moved, 'enter', view).send).toBeUndefined();
});

test('the board\'s list of kinds that need a reason, and its longest reason, are the engine\'s', () => {
  expect(BOARD_WHY_KINDS).toEqual(WHY_KINDS);
  expect(BOARD_MAX_WHY).toBe(MAX_WHY);
});

test('a reason too long is not sent: the line stays as typed, and the status says so', () => {
  const view = viewWith({ kind: 'diff' });
  expect(WHY_LONG).toBe('a reason is at most 300 characters; shorten it, then enter');
  for (const text of ['x'.repeat(301), '😀'.repeat(301), `${'x '.repeat(150)}y`]) {
    const r = press(whyLine(text), 'enter', view);
    expect(r.send).toBeUndefined();
    expect(r.ui).toEqual({ ...whyLine(text), status: WHY_LONG });
    expect(cleanWhy(text)).toBeNull(); // the daemon would refuse it
    expect(press(press(r.ui, 'backspace', view).ui, 'enter', view).send).toMatchObject({ method: 'ask.answer' }); // one character shorter, it goes
  }
  // What the daemon keeps is counted, as the daemon counts it: characters, runs of spaces once, the ends trimmed.
  for (const text of ['x'.repeat(300), '😀'.repeat(300), `  ${'x'.repeat(300)}  `, `${'x'.repeat(150)}${' '.repeat(40)}${'y'.repeat(149)}`]) {
    expect(whyLength(text)).toBe([...cleanWhy(text)!].length);
    expect(press(whyLine(text), 'enter', view).send).toEqual({ method: 'ask.answer', params: { id: 7, answer: 'approve', why: text } });
  }
});

// ---- a standing rule from the reason line (plan 6, Task 2) ----

test('on a rememberable grant the reason line opened from its detail offers remembering as a typed word; one key never remembers', () => {
  const view = viewWith({ kind: 'grant', rememberable: true });
  expect(REMEMBER).toBe('remember:');
  expect(REMEMBER_HINT).toBe(`type your reason, then enter; start it with remember: to keep a standing rule; esc leaves the ask open. ${RULE_LASTS}`);
  expect(RULE_LASTS).toBe('A standing rule outlasts this ticket: in every later ticket of the project it lets this persona, lacking run_tests or read_code, run this exact command from this repo and folder with no ask for that power; never-auto commands, important changes, the scope fence and the stage\'s diff check still ask, and it runs whatever the files hold then. drover rules remove <id> --why <text> drops it.');
  // From the detail (o), enter or w opens a line that may remember; enter held down there still sends nothing.
  const detail = press(inbox, 'o', view).ui;
  let held = press(detail, 'enter', view);
  expect(held.ui.mode).toEqual({ input: 'why', text: '', seen: true });
  for (let i = 0; i < 5; i++) {
    expect(held.send).toBeUndefined();
    held = press(held.ui, 'enter', view);
  }
  expect(held.ui).toMatchObject({ mode: { input: 'why', text: '', seen: true }, status: REMEMBER_HINT });
  expect(press(detail, 'w', view).ui.mode).toEqual({ input: 'why', text: '', seen: true });
  // The word typed before the reason remembers; a reason without it approves once.
  expect(keys(inbox, view, 'o', 'w', ...'remember: it installs', 'enter').send).toEqual({ method: 'ask.answer', params: { id: 7, answer: 'approve', why: ' it installs', remember: true } });
  expect(press(seenLine('it installs'), 'enter', view).send).toEqual({ method: 'ask.answer', params: { id: 7, answer: 'approve', why: 'it installs' } });
  for (const text of ['remember it installs', 'it installs remember:']) {
    expect(press(seenLine(text), 'enter', view).send).toEqual({ method: 'ask.answer', params: { id: 7, answer: 'approve', why: text } });
  }
  // The word in another case or after a space is the human meaning to remember: nothing is sent, and the line says how it is written.
  for (const text of ['Remember: it installs', ' remember: it installs']) {
    const r = press(seenLine(text), 'enter', view);
    expect([r.send, r.ui.status]).toEqual([undefined, REMEMBER_SPELLED]);
  }
  // The word alone is no reason; and a paste never sends, whatever it holds.
  for (const text of ['remember:', 'remember:   ']) expect(press(seenLine(text), 'enter', view)).toMatchObject({ ui: { status: REMEMBER_HINT } });
  expect(press(seenLine('remember:'), 'enter', view).send).toBeUndefined();
  expect(press(seenLine(''), `${PASTE}remember: x\n`, view).send).toBeUndefined();
  // What counts against the longest reason is the reason, not the word.
  expect(press(seenLine(`remember:${'x'.repeat(BOARD_MAX_WHY)}`), 'enter', view).send).toMatchObject({ params: { remember: true } });
  expect(press(seenLine(`remember:${'x'.repeat(BOARD_MAX_WHY + 1)}`), 'enter', view)).toMatchObject({ ui: { status: WHY_LONG } });
});

test('a reason line opened from the inbox list, where the command is not shown, refuses remember: and sends nothing (fix round, A1)', () => {
  const view = viewWith({ kind: 'grant', rememberable: true });
  expect(REMEMBER_UNSEEN).toBe('remember: needs the whole command on screen: esc, o, j/k, w; nothing sent');
  expect(REMEMBER_SPELLED).toBe('write remember: in lower case, first on the line; nothing sent');
  const line = press(inbox, 'enter', view).ui;
  expect(line.mode).toEqual({ input: 'why', text: '' });
  const r = keys(inbox, view, 'enter', ...'remember: it installs', 'enter');
  expect(r.send).toBeUndefined();
  expect(r.ui).toMatchObject({ mode: { input: 'why', text: 'remember: it installs' }, status: REMEMBER_UNSEEN });
  expect(press(whyLine('it installs'), 'enter', view).send).toEqual({ method: 'ask.answer', params: { id: 7, answer: 'approve', why: 'it installs' } }); // once, as before
  expect(press(inbox, 'w', view).ui.mode).toEqual({ input: 'why', text: '' });
});

test('on an ask that cannot be remembered the word is part of the reason, and nothing remembers', () => {
  for (const view of [viewWith({ kind: 'grant' }), viewWith({ kind: 'grant', rememberable: false }), viewWith({ kind: 'diff' }), viewWith({ kind: 'gate' })]) {
    expect(press(seenLine('remember: it installs'), 'enter', view).send).toEqual({ method: 'ask.answer', params: { id: 7, answer: 'approve', why: 'remember: it installs' } });
    expect(press(seenLine(''), 'enter', view).ui.status).not.toBe(REMEMBER_HINT);
  }
});

