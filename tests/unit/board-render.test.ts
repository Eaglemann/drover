import { expect, test } from 'bun:test';
import { type BoardView, boardOrder } from '../../src/board/keys';
import type * as Board from '../../src/board/keys';
import { commandOnScreen, detailMax, fit, proposalFits, proposalOnScreen, render, type TicketDetail } from '../../src/board/render';
import { REMEMBER_HINT, REMEMBER_UNSEEN } from '../../src/board/keys';
import { seenOnly } from '../../src/board/app';
import { RULE_LASTS } from '../../src/cli/format';
import type * as Views from '../../src/engine/views';
import { ask, project, review, reviewing, sketch, ticket, ui } from './helpers-board';

const width = (l: string) => Bun.stringWidth(l.replace(/\x1b\[[0-9;]*m/g, ''));
const LEGEND = '  * agent working  ^ waiting on you  ~ watching  = paused  ! failed  z limited';

/** Agent-written text that tries to drive the terminal, or to break the layout. */
const NASTY = [
  'red \x1b[31mtitle\x1b[0m', 'bell\u0007', 'bidi \u202eevil', 'link \x1b]8;;https://x.test\x07click\x1b]8;;\x07', 'CSI \x9b31m', 'line\u2028sep',
  '漢字の題名', 'é and e\u0301', 'emoji 👍🏽 👨\u200d👩\u200d👧 🇯🇵', 'clear \x1b[2J\x1b[H', 'x'.repeat(5000), '\x1b[?1049h alt', 'tab\there',
];

function view300Tickets(): BoardView {
  const stages = ['intake', 'spec', 'build', 'review', 'test', 'pr', 'watch'];
  const tickets = Array.from({ length: 300 }, (_, i) => ticket(`SHOP-${i}${NASTY[i % NASTY.length]!.slice(0, 3)}`, stages[i % 7]!, (['*', '^', '=', '!', ' '] as const)[i % 5]!,
    { title: NASTY[i % NASTY.length]! }));
  const inbox = Array.from({ length: 120 }, (_, i) => ask(i + 1, `SHOP-${i}`, (['approve', 'question', 'task', 'choice'] as const)[i % 4]!, NASTY[i % NASTY.length]!,
    { body: NASTY.join('\n'), proposal: i % 3 ? null : { id: i, answer: NASTY[(i + 1) % NASTY.length]!, source: NASTY[i % NASTY.length]!, sourceOk: i % 2 === 0 } }));
  const reviews = Array.from({ length: 40 }, (_, i) => review(`api-pr-${i}${NASTY[i % NASTY.length]!.slice(0, 6)}`, NASTY[(i + 3) % NASTY.length]!, (['*', '^', '!'] as const)[i % 3]!));
  return { projects: [project({ name: 'shop\x1b[31m漢', columns: [...stages, 'st\x1b]0;x\x07age'], tickets, reviews, inbox, auto: true, supervisor: { persona: 'd', working: true, over: true, tokens: 1, cap: 1 } })] };
}

const clean = (lines: string[]) => {
  for (const l of lines) expect(l.replace(/\x1b\[(7|0)?m/g, '')).not.toMatch(/[\x00-\x1f\x7f-\x9f\u2028\u2029\u202e\u200d]/);
};

test('the board view the daemon serves is what the board takes', () => {
  const takes = (v: Views.BoardView): Board.BoardView => v;
  expect(takes).toBeDefined();
});

test('the sketch of the spec at 80 columns', () => {
  const lines = render(sketch(), ui({ focus: 'inbox', row: 1 }), 80, 24);
  expect(lines[0]).toStartWith('+ BOARD - shop -');
  expect(lines[0]).toEndWith(' 3/5 active, 2/8 agents +');
  expect(lines[1]).toStartWith('| intake     spec       build      review     test       pr         watch');
  expect(lines[1]).toEndWith('|');
  expect(lines.some(l => l.includes('SHOP-142 *'))).toBe(true);
  expect(lines[2]).toContain(' SHOP-150 ^ ');
  expect(lines[3]).toContain(' SHOP-147 *');
  expect(lines.find(l => l.includes('Cache'))).toContain('choice   Cache in Redis or in-process?  proposed: in-process');
  expect(lines).toContain('| ^ SHOP-131 task     Test checkout on a real iPhone'.padEnd(79) + '|');
  expect(lines.find(l => l.startsWith('+ INBOX (3) -'))).toEndWith('-+');
  expect(lines).toContain(`+${'-'.repeat(78)}+`);
  expect(lines).toContain(LEGEND.padEnd(80));
  expect(lines).toHaveLength(12);
  for (const l of lines) expect(width(l)).toBe(80);
});

test('the header says auto and an over-budget supervisor', () => {
  const v = sketch();
  v.projects[0]!.auto = true;
  expect(render(v, ui(), 100, 24)[0]).toEndWith(' 3/5 active, 2/8 agents, auto +');
  v.projects[0]!.supervisor.over = true;
  expect(render(v, ui(), 100, 24)[0]).toEndWith(' 3/5 active, 2/8 agents, auto, supervisor over budget +');
});

test('a proposal whose source was not found says so', () => {
  const v = sketch();
  v.projects[0]!.inbox[2]!.proposal!.sourceOk = false;
  expect(render(v, ui(), 100, 24).find(l => l.includes('Cache'))).toContain('Cache in Redis or in-process?  proposed (no source): in-process');
});

test.each([[40, 10], [80, 24], [200, 60], [20, 5], [20, 8], [33, 7]])('every line is exactly %i cells and there are at most %i lines', (cols, rows) => {
  const v = view300Tickets();
  for (const u of [ui(), ui({ focus: 'inbox', row: 77 }), ui({ row: 250 }), ui({ row: 300 }), ui({ row: 317 }), ui({ row: 339 }), ui({ focus: 'inbox', row: 5, mode: 'detail' }), ui({ focus: 'inbox', mode: { input: 'answer', text: 'x'.repeat(300) } }),
    ui({ mode: { confirm: 'cancel' } }), ui({ status: NASTY.join(' ') })]) {
    const lines = render(v, u, cols, rows);
    expect(lines.length).toBeLessThanOrEqual(rows);
    for (const l of lines) expect(width(l)).toBe(cols);
    clean(lines);
    expect(lines.join('').replace(/\x1b\[(7|0)?m/g, '')).not.toContain('\x1b');
  }
});

test('the only escape sequences in a line are reverse video around the selection and its reset', () => {
  const lines = render(sketch(), ui({ focus: 'inbox', row: 1 }), 80, 24);
  const selected = lines.filter(l => l.includes('\x1b'));
  expect(selected).toHaveLength(1);
  expect(selected[0]).toBe(`|\x1b[7m${' ^ SHOP-150 approve  Spec ready, 2 open questions'.padEnd(78)}\x1b[0m|`);
  const board = render(sketch(), ui({ row: 1 }), 80, 24).filter(l => l.includes('\x1b'));
  expect(board).toEqual([expect.stringContaining('\x1b[7m SHOP-142 *\x1b[0m')]);
});

test('fit cuts by whole characters, ends a cut in …, and pads to the width in cells', () => {
  expect(fit('abc', 5)).toBe('abc  ');
  expect(fit('abcdef', 5)).toBe('abcd…');
  expect(fit('漢字漢字', 5)).toBe('漢字…');
  expect(fit('漢字漢字', 4)).toBe('漢… ');
  expect(width(fit('漢字漢字', 4))).toBe(4);
  expect(fit('👨\u200d👩\u200d👧', 3)).toBe('👨…'); // the joiner is cleaned, so the family is three people
  expect(fit('e\u0301e\u0301', 2)).toBe('e\u0301e\u0301');
  expect(fit('a\x1b[31mb', 10)).toBe('a?[31mb   ');
  expect(fit('anything', 0)).toBe('');
  expect(fit('ab', 1)).toBe('…');
});

test('the inbox scrolls to the selected row', () => {
  const v = sketch();
  v.projects[0]!.inbox = Array.from({ length: 40 }, (_, i) => ask(i + 1, 'SHOP-142', 'question', `Question ${i + 1}`));
  const top = render(v, ui({ focus: 'inbox', row: 0 }), 80, 20);
  expect(top.some(l => l.includes('Question 1 '))).toBe(true);
  expect(top.some(l => l.includes('Question 30'))).toBe(false);
  const low = render(v, ui({ focus: 'inbox', row: 29 }), 80, 20);
  expect(low.filter(l => l.includes('\x1b[7m'))).toEqual([expect.stringContaining('Question 30 ')]);
  expect(low.some(l => l.includes('Question 1 '))).toBe(false);
  expect(low.length).toBe(20);
  const last = render(v, ui({ focus: 'inbox', row: 99 }), 80, 20); // past the end: the last row
  expect(last.filter(l => l.includes('\x1b[7m'))).toEqual([expect.stringContaining('Question 40 ')]);
});

test('the board scrolls to the selected ticket', () => {
  const v = sketch();
  v.projects[0]!.tickets = Array.from({ length: 50 }, (_, i) => ticket(`SHOP-${i}`, 'build', '*'));
  const lines = render(v, ui({ row: 45 }), 80, 20);
  expect(lines.filter(l => l.includes('\x1b[7m'))).toEqual([expect.stringContaining('SHOP-45 *')]);
  expect(lines.some(l => l.includes('SHOP-0 '))).toBe(false);
});

test('an input, a confirm and an error show on the status line', () => {
  const v = sketch();
  const at = (u: Parameters<typeof render>[1]) => render(v, u, 80, 24).at(-1)!;
  expect(at(ui({ focus: 'inbox', row: 2, mode: { input: 'answer', text: 'Redis' } }))).toBe('answer ask 3: Redis'.padEnd(80));
  expect(at(ui({ focus: 'inbox', row: 2, mode: { input: 'edit', text: 'in-proc' } }))).toBe('edit the proposal for ask 3: in-proc'.padEnd(80));
  expect(at(ui({ focus: 'inbox', row: 1, mode: { input: 'note', text: 'no' } }))).toBe('reject ask 2, note: no'.padEnd(80));
  expect(at(ui({ focus: 'inbox', row: 0, mode: { input: 'note', text: '' } }))).toBe('fail ask 1, note: '.padEnd(80));
  expect(at(ui({ row: 1, mode: { input: 'move', text: 'sp' } }))).toBe('move SHOP-142 to stage: sp'.padEnd(80));
  expect(at(ui({ row: 1, mode: { confirm: 'cancel' } }))).toBe('cancel SHOP-142? y to cancel it, any other key to keep it'.padEnd(80));
  expect(render(v, ui({ row: 1, mode: { confirm: 'auto-ticket' } }), 100, 24).at(-1)).toBe('turn autonomous mode on for SHOP-142? y to turn it on, any other key to leave it off'.padEnd(100));
  expect(render(v, ui({ row: 1, mode: { confirm: 'auto-project' } }), 100, 24).at(-1)).toBe('turn autonomous mode on for project shop? y to turn it on, any other key to leave it off'.padEnd(100));
  expect(at(ui({ status: 'bad answer \x1b[2J' }))).toBe('bad answer ?[2J'.padEnd(80));
  expect(at(ui({ focus: 'inbox', mode: { input: 'answer', text: `${'x'.repeat(100)}END` } }))).toEndWith('xxEND'); // a long input shows its end
});

test('detail of an ask shows its body; of a ticket its runs, artifacts, log and tokens', () => {
  const v = sketch();
  const a = render(v, ui({ focus: 'inbox', row: 2, mode: 'detail' }), 80, 24);
  expect(a[0]).toStartWith('+ ASK 3 - SHOP-139 -');
  expect(a.some(l => l.includes('^ SHOP-139 choice  Cache in Redis or in-process?'))).toBe(true);
  expect(a.some(l => l.includes('options: Redis | in-process'))).toBe(true);
  expect(a.some(l => l.includes('proposed: in-process (source: notes/cache.md)'))).toBe(true);
  expect(a.some(l => l.includes('We need a cache.'))).toBe(true);
  expect(a.some(l => l.includes('Which one?'))).toBe(true);
  expect(a.some(l => l.includes('INBOX'))).toBe(false);
  for (const l of a) expect(width(l)).toBe(80);

  const detail: TicketDetail = {
    show: {
      ticket: { key: 'SHOP-142', project: 'shop', title: 'Fix \x1b[31m', state: 'active', stageId: 'build', dry: false, queuedSeq: 1, budgetGrants: 0, auto: null, takenOver: false, kind: 'ticket', flow: null },
      runs: [
        { id: 1, ticket: 'SHOP-142', stageId: 'spec', n: 1, round: 1, persona: 'planner', paneId: null, state: 'passed', proof: 'verified', summary: null, lastOutput: null,
          startedAt: 0, endedAt: 1, terminalId: null, gateAt: null, stops: 0, stopCause: null, transcript: null, tokens: null, cacheTokens: null, audit: null, lastTrees: null, session: null, limited: 0, limitUntil: null, artifact: '/w/spec.md' },
        { id: 2, ticket: 'SHOP-142', stageId: 'build', n: 2, round: 2, persona: 'minimalist', paneId: 'p', state: 'working', proof: null, summary: null, lastOutput: null,
          startedAt: 2, endedAt: null, terminalId: null, gateAt: null, stops: 0, stopCause: null, transcript: null, tokens: null, cacheTokens: null, audit: null, lastTrees: null, session: null, limited: 0, limitUntil: null, artifact: null },
      ],
      tokens: 1204331, cacheTokens: 5, budget: 3_000_000,
      prs: [{ ticket: 'SHOP-142', repo: 'api', branch: 'b', remote: 'origin', remoteUrl: null, state: 'open', url: 'https://github.com/acme/api/pull/1', number: 1, head: null, seen: { comments: [], failedHead: null } }],
      seats: [{ id: 1, ticket: 'SHOP-142', runId: 2, role: 'judge', persona: 'skep\x1b[2Jtic', try: 2, round: 1, paneId: null, terminalId: null, state: 'working', outcome: null, transcript: null, tokens: null, cacheTokens: null, startedAt: 0, endedAt: null }],
    },
    log: Array.from({ length: 30 }, (_, i) => ({ id: i, ts: Date.UTC(2026, 10, 21, 0, 0, i), ticket: 'SHOP-142', actor: 'daemon' as const, action: `step${i}`, reason: i === 29 ? 'evil \x1b[2J' : null, source: null })),
  };
  const t = render(v, ui({ row: 1, mode: 'detail' }), 80, 40, detail);
  expect(t[0]).toStartWith('+ TICKET SHOP-142 -');
  expect(t.some(l => l.includes('SHOP-142  Fix ?[31m'))).toBe(true);
  expect(t.some(l => l.includes('tokens 1,204,331 of 3,000,000 (cache 5)'))).toBe(true);
  expect(t.some(l => l.includes('01 spec  passed  verified  round 1'))).toBe(true);
  expect(t.some(l => l.includes('artifact: /w/spec.md'))).toBe(true);
  expect(t.some(l => l.includes('02 build  working  -  round 2'))).toBe(true);
  expect(t.some(l => l.includes('| pull requests:'))).toBe(true);
  expect(t.some(l => l.includes('api  open  https://github.com/acme/api/pull/1'))).toBe(true);
  expect(t.some(l => l.includes('judge skep?[2Jtic  working  try 2'))).toBe(true);
  expect(t.some(l => l.includes('step9 '))).toBe(false); // the last 20 only
  expect(t.some(l => l.includes('step10 '))).toBe(true);
  expect(t.some(l => l.includes('step29  evil ?[2J'))).toBe(true);
  clean(t);
  for (const l of t) expect(width(l)).toBe(80);
  expect(render(v, ui({ row: 0, mode: 'detail' }), 80, 24, detail).some(l => l.includes('loading'))).toBe(true); // a detail of another ticket
});

test('an input that fits shows no …', () => {
  const v = sketch();
  const label = 'answer ask 1: ';
  const text = 'x'.repeat(80 - label.length);
  expect(render(v, ui({ focus: 'inbox', mode: { input: 'answer', text } }), 80, 24).at(-1)).toBe(label + text);
  expect(render(v, ui({ focus: 'inbox', mode: { input: 'answer', text: `${text}y` } }), 80, 24).at(-1)).toBe(`${label}…${text.slice(2)}y`);
});

test('the detail wraps long lines and scrolls; past its end it shows its last lines', () => {
  const v = sketch();
  const a = v.projects[0]!.inbox[2]!;
  a.proposal!.answer = `${'p'.repeat(150)}END`;
  a.body = Array.from({ length: 40 }, (_, i) => `body line ${i}`).join('\n');
  const u = ui({ focus: 'inbox', row: 2, mode: 'detail' });
  const top = render(v, u, 60, 20);
  expect(top.join('\n')).toContain('proposed: ppp');
  expect(top.map(l => l.slice(2, -1).trimEnd()).join('')).toContain(`proposed: ${'p'.repeat(150)}END (source: notes/cache.md)`); // whole, wrapped
  expect(top.some(l => l.includes('body line 39'))).toBe(false);
  const max = detailMax(v, u, 60, 20);
  expect(max).toBeGreaterThan(20);
  const end = render(v, { ...u, scroll: max }, 60, 20);
  expect(end.some(l => l.includes('body line 39'))).toBe(true);
  expect(render(v, { ...u, scroll: max + 50 }, 60, 20)).toEqual(end);
  expect(render(v, { ...u, scroll: 5 }, 60, 20)[1]).toBe(top[6]);
  for (const l of [...top, ...end]) expect(width(l)).toBe(60);
  expect(render(v, { ...u, scroll: max }, 60, 20)).toHaveLength(20);
});

test('whether a row shows its proposal whole', () => {
  const a = sketch().projects[0]!.inbox[2]!;
  const line = ' ^ SHOP-139 choice   Cache in Redis or in-process?  proposed: in-process';
  expect(proposalFits(a, line.length + 2)).toBe(true);
  expect(proposalFits(a, line.length + 1)).toBe(false);
});

test('a stale input or detail says why and that nothing was sent', () => {
  const v = sketch();
  const typing = ui({ focus: 'inbox', mode: { input: 'answer', text: 'hi' }, stale: 'ask 1 is no longer open' });
  expect(render(v, typing, 80, 24).at(-1)).toBe('ask 1 is no longer open: nothing was sent; esc drops what you typed'.padEnd(80));
  const reading = render(v, ui({ focus: 'inbox', mode: 'detail', stale: 'the daemon was away' }), 80, 24);
  expect(reading[0]).toStartWith('+ DETAIL -');
  expect(reading[1]).toContain('the daemon was away: esc goes back');
});

test('held, every mode shows the held word and the esc hint', () => {
  const v = sketch();
  for (const mode of ['list', 'detail', { input: 'answer', text: 'hi' }, { confirm: 'cancel' }, { confirm: 'auto-project' }] as const) {
    const lines = render(v, ui({ focus: 'inbox', mode, held: true, status: 'something else' }), 80, 24);
    expect(lines.at(-1)).toBe('paste dropped: press esc to go on'.padEnd(80));
    expect(lines.at(-2)).toBe('  esc go on'.padEnd(80));
  }
});

test('no projects: the board says how to add one', () => {
  const lines = render({ projects: [] }, ui(), 60, 10);
  expect(lines.some(l => l.includes('no project yet: drover project add <path>'))).toBe(true);
  for (const l of lines) expect(width(l)).toBe(60);
});

test('no daemon: one line', () => {
  const lines = render(null, ui(), 60, 5);
  expect(lines[0]).toStartWith('drover daemon is not running; retrying');
  expect(lines).toHaveLength(1);
  expect(width(lines[0]!)).toBe(60);
});

test('the review row and the ~ mark are drawn, every line exactly the width', () => {
  const lines = render(reviewing(), ui({ focus: 'inbox' }), 80, 24);
  expect(lines.filter(l => l.startsWith('| Reviews  api-pr-17 * (review)'))).toHaveLength(1);
  const row = lines.findIndex(l => l.startsWith('| Reviews'));
  expect(lines[row + 1]).toStartWith('+ INBOX (3) -'); // under the columns, above the inbox
  const watch = lines[1]!.indexOf(' watch');
  expect(lines[2]!.slice(watch)).toStartWith(' SHOP-120 ~'); // in the watch column
  expect(lines).toHaveLength(13); // the sketch's twelve and the review row
  for (const l of lines) expect(width(l)).toBe(80);
  expect(render(reviewing(), ui(), 200, 24).at(-2)).toContain('  d diff  v pull request  A auto project');
  expect(render(sketch(), ui(), 80, 24).some(l => l.includes('Reviews'))).toBe(false); // no review, no row
});

test('the selected review alone is in reverse video; a row of more reviews than fit starts at the selected one', () => {
  const v = reviewing();
  v.projects[0]!.reviews.push(review('web-pr-3', 'brief', '^'));
  const lines = render(v, ui({ row: 7 }), 80, 24); // six tickets, then the reviews
  expect(lines.filter(l => l.includes('\x1b'))).toEqual([`| Reviews  api-pr-17 * (review)  \x1b[7mweb-pr-3 ^ (brief)\x1b[0m${' '.repeat(28)}|`]);
  expect(render(v, ui({ row: 6 }), 80, 24).find(l => l.includes('\x1b'))).toStartWith('| Reviews  \x1b[7mapi-pr-17 * (review)\x1b[0m  web-pr-3 ^ (brief) ');
  for (let i = 0; i < 12; i++) v.projects[0]!.reviews.push(review(`docs-pr-${i}`, 'review', '*'));
  const far = render(v, ui({ row: 6 + 13 }), 80, 24).find(l => l.startsWith('| Reviews'))!;
  expect(far).toStartWith('| Reviews  \x1b[7mdocs-pr-11 * (review)\x1b[0m');
  expect(width(far)).toBe(80);
  const cut = render(v, ui(), 80, 24).find(l => l.startsWith('| Reviews'))!;
  expect(cut).toEndWith('…|');
  expect(width(cut)).toBe(80);
  // With the inbox in focus no review is marked, whatever the row.
  expect(render(v, ui({ focus: 'inbox', row: 0 }), 80, 24).find(l => l.startsWith('| Reviews'))).not.toContain('\x1b');
});

test('a review\'s key and stage are cleaned like any agent-influenced text', () => {
  const v = reviewing();
  v.projects[0]!.reviews = [review('api\x1b[2J-pr-1', 'bri\u202eef', '*'), review('x\u0007', 'st\nage', '^')];
  for (const u of [ui(), ui({ row: 6 }), ui({ row: 7 })]) {
    const lines = render(v, u, 60, 20);
    clean(lines);
    expect(lines.find(l => l.includes('Reviews'))!.replace(/\x1b\[(7|0)m/g, '')).toStartWith('| Reviews  api?[2J-pr-1 * (bri?ef)  x? ^ (st?age) ');
    for (const l of lines) expect(width(l)).toBe(60);
  }
});

test('a flow row is drawn above the Reviews row, every line exactly the width', () => {
  const v = reviewing();
  v.projects[0]!.flows = [{ name: 'bug', tickets: [ticket('B-1', 'review', '*'), ticket('B-2', 'build', '^')] }, { name: 'docs', tickets: [ticket('D-1', 'write', ' ')] }];
  const lines = render(v, ui({ focus: 'inbox' }), 80, 24);
  const i = lines.findIndex(l => l.startsWith('| bug  B-1 * (review)  B-2 ^ (build) '));
  const j = lines.findIndex(l => l.startsWith('| Reviews '));
  expect(i).toBeGreaterThan(2); // under the columns' tickets
  expect(lines[i + 1]).toStartWith('| docs  D-1   (write) ');
  expect(j).toBe(i + 2);
  expect(lines).toHaveLength(15); // the sketch's twelve, the two flow rows and the review row
  for (const l of lines) expect(width(l)).toBe(80);
  expect(render(reviewing(), ui(), 80, 24).some(l => l.startsWith('| bug'))).toBe(false); // no ticket of another flow, no row
});

test('the selected ticket of a flow row alone is in reverse video; the row is cut to the width and cleaned', () => {
  const v = sketch();
  v.projects[0]!.flows = [{ name: 'bug', tickets: [ticket('B-1', 'review', '*'), ticket(`B-2${NASTY[0]}`, `bu${NASTY[1]}ild`, '^'), ...Array.from({ length: 30 }, (_, i) => ticket(`B-${i + 10}`, 'build', ' '))] }];
  const row = (u: Parameters<typeof render>[1], cols = 80) => render(v, u, cols, 24).find(l => l.startsWith('| bug'))!;
  expect(row(ui({ row: 6 }))).toStartWith('| bug  \x1b[7mB-1 * (review)\x1b[0m  B-2'); // after the six tickets of the columns
  expect(row(ui({ row: 0 }))).not.toContain('\x1b');
  for (const cols of [80, 30, 12]) {
    for (const r of [0, 6, 7, 30]) {
      const lines = render(v, ui({ row: r }), cols, 24);
      for (const l of lines) expect(width(l)).toBe(cols);
      clean(lines);
    }
  }
  expect(row(ui({ row: 36 }))).toContain('\x1b[7mB-38   (build)\x1b[0m'); // a row of more tickets than fit starts at the selected one
});

/** The sketch with `n` other flows in use, `f1`..`fn`, one ticket each (`T-<i>`), and one review. */
const manyFlows = (n: number, name = (i: number) => `f${i}`): BoardView => {
  const v = reviewing();
  v.projects[0]!.flows = Array.from({ length: n }, (_, i) => ({ name: name(i + 1), tickets: [ticket(`T-${i + 1}`, 'build', '*')] }));
  return v;
};

test.each([[60, 14], [60, 10], [60, 9], [80, 24]])('eight flows in use at %ix%i: at most four rows and a line for the rest, the inbox and the footer whole', (cols, rows) => {
  for (const u of [ui(), ui({ focus: 'inbox', row: 2 }), ui({ row: 9 }), ui({ row: 13 })]) { // row 9: T-4, row 13: T-8 (after the six of the columns)
    const lines = render(manyFlows(8), u, cols, rows);
    expect(lines.length).toBeLessThanOrEqual(rows);
    for (const l of lines) expect(width(l)).toBe(cols);
    expect(lines.at(-4)).toBe(`+${'-'.repeat(cols - 2)}+`); // the footer: the border, the legend, the key hint, the status line
    expect(lines.at(-3)).toBe(fit(LEGEND, cols));
    expect(lines.at(-2)).toStartWith('  j/k move');
    const inbox = lines.findIndex(l => l.startsWith('+ INBOX (3) '));
    expect(inbox).toBeGreaterThan(2); // the header, the column ids and a line of tickets are above it
    expect(lines[inbox + 1]).toMatch(/^\|(\x1b\[7m)? \^ SHOP-/); // and an ask under it
    expect(lines.filter(l => l.startsWith('| Reviews  api-pr-17'))).toHaveLength(1);
    const flowRows = lines.filter(l => /^\| f\d  /.test(l));
    expect(flowRows.length).toBeLessThanOrEqual(4);
    const more = lines.filter(l => l.startsWith('| +'));
    // Ten lines hold the header, the column ids, a line of tickets, the reviews, the inbox's title, an ask and the footer: the flows get a line from the eleventh on.
    expect(more).toHaveLength(rows >= 11 ? 1 : 0);
    if (more.length) expect(more[0]).toStartWith(`| +${8 - flowRows.length} more flows: `);
    else expect(flowRows).toEqual([]);
    // Without a review there is a line more for them.
    const v = manyFlows(8);
    v.projects[0]!.reviews = [];
    const fewer = render(v, u, cols, rows);
    expect(fewer.filter(l => l.startsWith('| +'))).toHaveLength(rows >= 10 ? 1 : 0);
    expect(fewer.slice(-4, -1)).toEqual(lines.slice(-4, -1));
    expect(fewer.some(l => /^\|(\x1b\[7m)? \^ SHOP-/.test(l))).toBe(true);
  }
});

test('the flow rows shown are the first four, or the four that end at the selected ticket\'s; the line for the rest names them', () => {
  const rowsOf = (u: Parameters<typeof render>[1]) => render(manyFlows(8), u, 80, 24).filter(l => /^\| (f\d  |\+)/.test(l)).map(l => l.replace(/\x1b\[[0-9;]*m/g, '').slice(2, -1).trimEnd());
  expect(rowsOf(ui())).toEqual(['f1  T-1 * (build)', 'f2  T-2 * (build)', 'f3  T-3 * (build)', 'f4  T-4 * (build)', '+4 more flows: f5, f6, f7, f8']);
  expect(rowsOf(ui({ row: 11 }))).toEqual(['f3  T-3 * (build)', 'f4  T-4 * (build)', 'f5  T-5 * (build)', 'f6  T-6 * (build)', '+4 more flows: f1, f2, f7, f8']);
  expect(render(manyFlows(8), ui({ row: 11 }), 80, 24).find(l => l.startsWith('| f6'))).toStartWith('| f6  \x1b[7mT-6 * (build)\x1b[0m');
  expect(rowsOf(ui({ row: 13 })).at(-2)).toBe('f8  T-8 * (build)');
  expect(render(manyFlows(4), ui(), 80, 24).some(l => l.startsWith('| +'))).toBe(false); // four fit: no line for the rest
  expect(render(manyFlows(4), ui(), 80, 24).filter(l => /^\| f\d  /.test(l))).toHaveLength(4);
  const cut = render(manyFlows(30, i => `flow-number-${i}`), ui(), 60, 24).find(l => l.startsWith('| +'))!;
  expect(cut).toStartWith('| +26 more flows: flow-number-5, flow-number-6, ');
  expect(cut).toEndWith('…|');
  expect(width(cut)).toBe(60);
});

test('a long flow name is cut so that the row\'s tickets, the selected one included, are shown', () => {
  const long = 'x'.repeat(64);
  for (const cols of [40, 60, 80]) {
    const lines = render(manyFlows(1, () => long), ui({ row: 6 }), cols, 24);
    const row = lines.find(l => l.startsWith('| xxx'))!;
    expect(row).toContain('…  \x1b[7mT-1 * (build)\x1b[0m');
    expect(row).not.toContain(long);
    for (const l of lines) expect(width(l)).toBe(cols);
  }
  expect(render(manyFlows(1, () => 'bug'), ui(), 40, 24).some(l => l.startsWith('| bug  T-1 * (build)'))).toBe(true); // a short name is whole
});

test('the header shows a hold and a warning; a limited ticket is marked z', () => {
  const v = sketch();
  v.projects[0]!.limits = ['claude limit, resets 14:10', 'codex 5h 83% resets 14:10'];
  v.projects[0]!.tickets.push(ticket('S-1', 'build', 'z'), ticket('S-2', 'build', ' ', { held: 'claude limit, resets 14:10' }));
  const lines = render(v, ui(), 100, 24);
  expect(lines[0]).toContain('claude limit, resets 14:10');
  expect(lines[0]).toContain('codex 5h 83% resets 14:10');
  expect(lines[0]).toEndWith(' claude limit, resets 14:10, codex 5h 83% resets 14:10, 3/5 active, 2/8 agents +');
  expect(lines.some(l => l.includes('S-1 z'))).toBe(true);
  expect(lines.every(l => width(l) === 100)).toBe(true);
  expect(lines).toContain(fit(LEGEND, 100));
  // A header too narrow for it all is cut as one line, and what a text holds is shown cleaned.
  v.projects[0]!.limits = ['claude limit\x1b[31m, resets 14:10'];
  for (const cols of [40, 100]) {
    const narrow = render(v, ui(), cols, 24);
    expect(narrow.every(l => width(l) === cols)).toBe(true);
    clean(narrow);
  }
  // The detail of a ticket that waits for a hold says so.
  const row = boardOrder(v.projects[0]!).findIndex(t => t.key === 'S-2');
  const order = render(v, ui({ row, mode: 'detail' }), 100, 24, { show: { ticket: { key: 'S-2', title: 'T', state: 'queued', stageId: 'build', kind: 'ticket' }, runs: [], tokens: null, cacheTokens: null, budget: null, prs: [], seats: [] }, log: [] });
  expect(order.some(l => l.includes('waits: claude limit, resets 14:10'))).toBe(true);
});

test('the reason line shows as reason: <text> with its hint, and the detail of an ask that needs a reason says so', () => {
  const view = (kind: string): BoardView => ({ projects: [project({ tickets: [ticket('S-1', 'build', '^')], inbox: [ask(7, 'S-1', 'approve', 'needs you', { kind, body: 'the body' })] })] });
  const line = render(view('diff'), ui({ focus: 'inbox', mode: { input: 'why', text: 'it is additive' } }), 80, 24);
  expect(line.at(-1)).toBe('reason: it is additive'.padEnd(80));
  expect(line.at(-2)).toBe('  type your reason, then enter; esc leaves the ask open'.padEnd(80));
  expect(render(view('diff'), ui({ focus: 'inbox', mode: { input: 'why', text: `${'x'.repeat(100)}END` } }), 80, 24).at(-1)).toEndWith('xxEND');
  const says = (kind: string) => render(view(kind), ui({ focus: 'inbox', mode: 'detail' }), 80, 24).some(l => l.includes('enter: approve with a reason'));
  expect(['grant', 'diff', 'budget', 'gate', 'agent', 'reviewer'].map(says)).toEqual([true, true, true, false, false, false]);
  const detail = render(view('grant'), ui({ focus: 'inbox', mode: 'detail' }), 80, 24);
  expect(detail.slice(1, 5).map(l => l.slice(2, -1).trimEnd())).toEqual(['^ S-1 approve  needs you', 'enter: approve with a reason', '', 'the body']);
});

test('a rememberable grant: the reason line\'s hint and its detail say how to keep a standing rule, and what it means', () => { // plan 6, Task 2; fix round A1, A2
  const view = (rememberable: boolean): BoardView => ({ projects: [project({ tickets: [ticket('S-1', 'build', '^')], inbox: [ask(7, 'S-1', 'approve', 'needs you', { kind: 'grant', body: 'the body', rememberable })] })] });
  const seen = render(view(true), ui({ focus: 'inbox', mode: { input: 'why', text: 'remember: ok', seen: true } }), 600, 24);
  expect(seen.at(-1)).toBe('reason: remember: ok'.padEnd(600));
  expect(seen.at(-2)).toBe(`  ${REMEMBER_HINT}`.padEnd(600));
  // A line opened from the list does not take the word, and says so once it is typed.
  expect(render(view(true), ui({ focus: 'inbox', mode: { input: 'why', text: 'ok' } }), 400, 24).at(-2)).toBe('  type your reason, then enter; esc leaves the ask open'.padEnd(400));
  expect(render(view(true), ui({ focus: 'inbox', mode: { input: 'why', text: 'remember: ok' } }), 400, 24).at(-2)).toBe(`  ${REMEMBER_UNSEEN}`.padEnd(400));
  expect(render(view(false), ui({ focus: 'inbox', mode: { input: 'why', text: 'ok', seen: true } }), 400, 24).at(-2)).toBe('  type your reason, then enter; esc leaves the ask open'.padEnd(400));
  const detail = (r: boolean) => render(view(r), ui({ focus: 'inbox', mode: 'detail' }), 600, 24).slice(1, 7).map(l => l.slice(2, -1).trimEnd());
  expect(detail(true)).toEqual(['^ S-1 approve  needs you', 'enter: approve with a reason', '', 'the body', '', `to keep a standing rule: start the reason with remember:. ${RULE_LASTS}`]); // below the body (F4)
  expect(detail(false).slice(0, 4)).toEqual(['^ S-1 approve  needs you', 'enter: approve with a reason', '', 'the body']);
});

test('the detail shows a grant\'s whole command, wrapped; remembering is taken only while all of it is on screen (fix round, A1)', () => {
  const command = `bun install${' '.repeat(70)}&& bun run ./scripts/${'a'.repeat(200)}.ts`; // at most 300: a rule may be kept for it
  const body = `minimalist in build tried this, and was denied. Approve allows exactly this action once, in this stage run.\n| tool: Bash\n| shell:${command}\n| in "/wt/api"`;
  const view: BoardView = { projects: [project({ tickets: [ticket('S-1', 'build', '^')], inbox: [ask(7, 'S-1', 'approve', 'outside powers (run_tests): bun install…', { kind: 'grant', body, rememberable: true })] })] };
  const at = (cols: number, rows: number, scroll = 0) => commandOnScreen(view, ui({ focus: 'inbox', mode: 'detail', scroll }), cols, rows);
  const lines = render(view, ui({ focus: 'inbox', mode: 'detail' }), 80, 40);
  expect(lines.map(l => l.slice(2, -1)).join('').replace(/\s+/g, ' ')).toContain(`| shell:${command}`.replace(/\s+/g, ' ')); // wrapped, none of it cut
  expect(at(80, 40)).toBe(true);
  expect(at(80, 14)).toBe(false); // below what the pane shows
  const scrolls = [...Array(40).keys()];
  expect(scrolls.some(n => at(80, 14, n))).toBe(true); // scrolled to it
  expect(scrolls.some(n => at(80, 8, n))).toBe(false); // the pane is too short to hold it whole, however it is scrolled
  expect(commandOnScreen(view, ui({ focus: 'inbox', mode: 'list' }), 80, 40)).toBe(false); // only the detail shows it
  // The board keeps the line's `seen` only when the detail it was opened from showed all of the command.
  const line = { ...ui({ focus: 'inbox' }), mode: { input: 'why' as const, text: '', seen: true as const } };
  expect(seenOnly(line, ui({ focus: 'inbox', mode: 'detail' }), view, 80, 40).mode).toEqual({ input: 'why', text: '', seen: true });
  expect(seenOnly(line, ui({ focus: 'inbox', mode: 'detail' }), view, 80, 14).mode).toEqual({ input: 'why', text: '' });
  expect(seenOnly(line, ui({ focus: 'inbox', mode: 'detail' }), null, 80, 40).mode).toEqual({ input: 'why', text: '' });
  // A shown key split by a CR in the command holds an `in` line of the agent's own: the command ends at the last one, the daemon's.
  const split = `minimalist in build tried this, and was denied.\n| tool: Bash\n| shell:bun install \n| in "x" ${'\n| '.repeat(50)}\n| ;bun run ./e.ts\n| in "/wt/api"`;
  const forged: BoardView = { projects: [project({ tickets: [ticket('S-1', 'build', '^')], inbox: [ask(7, 'S-1', 'approve', 'x', { kind: 'grant', body: split, rememberable: true })] })] };
  expect(commandOnScreen(forged, ui({ focus: 'inbox', mode: 'detail' }), 80, 30)).toBe(false); // the tail is below the pane
  expect(commandOnScreen(forged, ui({ focus: 'inbox', mode: 'detail' }), 80, 80)).toBe(true);
  const plainAsk: BoardView = { projects: [project({ inbox: [ask(7, 'S-1', 'approve', 'x', { kind: 'grant', body: 'no command here', rememberable: true })] })] };
  expect(commandOnScreen(plainAsk, ui({ focus: 'inbox', mode: 'detail' }), 80, 40)).toBe(false);
});

test('the key hints name w, and at 60 columns the lines still fit', () => {
  const view: BoardView = { projects: [project({ tickets: [ticket('S-1', 'build', '^')], inbox: [ask(7, 'S-1', 'approve', 'needs you', { kind: 'diff', body: 'the body' })] })] };
  for (const mode of ['list', 'detail'] as const) {
    const lines = render(view, ui({ focus: 'inbox', mode }), 60, 20);
    for (const l of lines) expect(width(l)).toBe(60);
    expect(lines.at(-2)).toContain('enter accept  a answer  w reason');
  }
  // The reason line: over the limit the hint says so while it is typed, and the line is still the pane's width.
  const long = render(view, ui({ focus: 'inbox', mode: { input: 'why', text: 'x'.repeat(301) } }), 60, 20);
  for (const l of long) expect(width(l)).toBe(60);
  expect(long.at(-2)).toBe('  a reason is at most 300 characters; shorten it, then enter'.padEnd(60));
  expect(render(view, ui({ focus: 'inbox', mode: { input: 'why', text: 'x'.repeat(300) } }), 60, 20).at(-2)).toBe('  type your reason, then enter; esc leaves the ask open'.padEnd(60));
});

test('a ticket whose remember failed shows v! and the reason in its detail', () => { // plan 5, Task 9
  const v = sketch();
  v.projects[0]!.tickets.push(ticket('S-1', 'watch', ' ', { vaultFailed: true }), ticket('S-2', 'build', '*'));
  const lines = render(v, ui(), 100, 24);
  expect(lines.some(l => l.includes('S-1 v!'))).toBe(true);
  expect(lines.some(l => l.includes('S-2 v!'))).toBe(false);
  expect(lines.every(l => width(l) === 100)).toBe(true);
  const run = (stageId: string, state: string, summary: string | null) => ({ id: 1, ticket: 'S-1', stageId, n: 1, round: 1, persona: null, state, proof: null, summary, artifact: null });
  const row = boardOrder(v.projects[0]!).findIndex(t => t.key === 'S-1');
  const shown = (runs: unknown[]) => render(v, ui({ row, mode: 'detail' }), 100, 30, { show: { ticket: { key: 'S-1', title: 'T', state: 'watching', stageId: 'watch', kind: 'ticket' }, runs, tokens: null, cacheTokens: null, budget: null, prs: [], seats: [] }, log: [] } as never);
  expect(shown([run('remember', 'failed', 'a vault write was reverted'), run('watch', 'working', null)]).some(l => l.includes('vault: a vault write was reverted'))).toBe(true);
  expect(shown([run('remember', 'failed', 'x'), run('watch', 'passed', null), run('remember', 'passed', 'nothing to write')]).some(l => l.includes('vault: '))).toBe(false); // the latest one decides
});

test.each([20, 33, 40, 80, 200])('a product or a design ask carries its tag in its inbox row and in its detail\'s first line, at %i columns', cols => { // luumo flow, Task 2
  const view = (audience: Board.BoardAsk['audience']): BoardView =>
    ({ projects: [project({ tickets: [ticket('SHOP-131', 'test', '^')], inbox: [ask(4, 'SHOP-131', 'question', 'Which market first?', { audience, body: 'EU or US?' })] })] });
  for (const [audience, tag] of [['product', '[product] '], ['design', '[design] '], ['engineering', '']] as const) {
    expect(render(view(audience), ui(), cols, 24)).toContain(`|${fit(` ^ SHOP-131 question ${tag}Which market first?`, cols - 2)}|`);
    const first = `^ SHOP-131 question  ${tag}Which market first?`;
    const detail = render(view(audience), ui({ focus: 'inbox', mode: 'detail' }), cols, 24);
    const wrapped = Math.ceil(first.length / (cols - 3));
    expect(detail.slice(1, 1 + wrapped).map(l => l.slice(2, -1)).join('').trimEnd()).toBe(first);
    expect(detail[1 + wrapped]!.slice(2, -1).trim()).toBe(''); // then the line before the body, as before
    for (const l of detail) expect(width(l)).toBe(cols);
  }
  if (cols === 80) expect(render(view('product'), ui(), 80, 24)).toContain('| ^ SHOP-131 question [product] Which market first?'.padEnd(79) + '|');
});

test('a tag lives inside the ask\'s own line: whether its proposal fits the row, its proposal and a command are on screen, all count it', () => { // luumo flow, Task 2
  const v = sketch();
  const a = v.projects[0]!.inbox[2]!;
  a.audience = 'design';
  const line = ' ^ SHOP-139 choice   [design] Cache in Redis or in-process?  proposed: in-process';
  expect(proposalFits(a, line.length + 2)).toBe(true);
  expect(proposalFits(a, line.length + 1)).toBe(false);
  // At 51 columns the tag wraps the ask's line once more: the proposal comes on screen a row later, and `proposalOnScreen` counts it so, however the detail is scrolled.
  const proposalRows = (audience: Board.BoardAsk['audience']): string => {
    a.audience = audience;
    let seen = '';
    for (let rows = 5; rows <= 12; rows++) {
      for (const scroll of [0, 1, 2, 3]) {
        const u = ui({ focus: 'inbox', row: 2, mode: 'detail', scroll });
        const shown = render(v, u, 51, rows).some(l => l.includes('proposed: in-process (source: notes/cache.md)'));
        expect(proposalOnScreen(v, u, 51, rows)).toBe(shown);
        if (scroll === 0) seen += shown ? '1' : '0';
      }
    }
    return seen;
  };
  expect([proposalRows('engineering'), proposalRows('design')]).toEqual(['00011111', '00001111']);
  // At 40 columns a title of 22 fits the first line untagged and wraps tagged: the command comes whole on screen a row later.
  const body = 'tried this.\n| tool: Bash\n| shell:bun run ./scripts/check.ts\n| in "/wt/api"';
  const commandRows = (audience: Board.BoardAsk['audience']): string => {
    const view: BoardView = { projects: [project({ tickets: [ticket('S-1', 'build', '^')], inbox: [ask(7, 'S-1', 'approve', 'x'.repeat(22), { body, audience })] })] };
    let seen = '';
    for (let rows = 4; rows <= 14; rows++) {
      const shown = render(view, ui({ focus: 'inbox', mode: 'detail' }), 40, rows).map(l => l.slice(2, -1).trimEnd());
      const whole = shown.includes('| shell:bun run ./scripts/check.ts') && shown.includes('| in "/wt/api"');
      expect(commandOnScreen(view, ui({ focus: 'inbox', mode: 'detail' }), 40, rows)).toBe(whole);
      seen += whole ? '1' : '0';
    }
    return seen;
  };
  expect([commandRows('engineering'), commandRows('product')]).toEqual(['00000001111', '00000000111']); // rows 4-14: at 11, whole only untagged
});
