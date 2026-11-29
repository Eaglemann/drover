#!/usr/bin/env -S bun --no-env-file --config=/dev/null
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { type AgentMethod, agentCall } from '../agents/channel';
import { boardOnTerminal } from '../board/app';
import { call } from '../daemon/client';
import { lockPath, readLockPid } from '../daemon/lock';
import { RpcError } from '../daemon/protocol';
import { readRegular, realInside } from '../engine/folder';
import { InitRefused, initProject } from '../init/init';
import { stateDir } from '../paths';
import { type Ask, AUDIENCES, RULE_POWERS } from '../types';
import {
  bodyLines, type CloseRow, closeText, type FailedRow, failedLine, type InboxLineRow, inboxLine, type LimitsData, limitsText, limitTexts, logLine, plain, projectLine, RULE_LASTS, showText, type StatsData, statsText,
  type TicketRow, ticketLine,
} from './format';

export interface IO { out(s: string): unknown; err(s: string): unknown; stdin?(): string | Promise<string> }

class Usage extends Error {}

type Values = Record<string, any>;
type Result = { data: unknown; text: string; code?: number };
interface Cmd {
  usage: string;
  agent?: true; // for agents, over the agent channel; every other command is for the human, over the socket
  args: number;
  optionalArg?: boolean;
  options?: Record<string, { type: 'string' | 'boolean'; multiple?: boolean }>;
  run(pos: string[], v: Values, io: IO): Promise<Result>;
}

type RuleRow = { id: number; project: string; persona: string; repo: string; dir: string; command: string; lifts: string; root: string; applies: boolean; why: string; createdAt: number };

const need = (v: Values, flag: string): string => v[flag] ?? (() => { throw new Usage(`missing --${flag}`); })();
const num = (s: string, what: string): number => (/^\d+$/.test(s) ? Number(s) : (() => { throw new Usage(`${what} must be a number`); })());

async function readBody(file: string | undefined, io: IO): Promise<string> {
  if (file === undefined) return '';
  try {
    return file === '-' ? await (io.stdin ?? (() => readFileSync(0, 'utf8')))() : readFileSync(file, 'utf8');
  } catch {
    throw new Usage(`cannot read ${file}`);
  }
}

const MAX_SUMMARY_FILE = 64 * 1024;

/**
 * Text an agent wrote to a file instead of quoting it on the command line (`flag` names the
 * option). This command runs outside the agent's sandbox, so it reads only a regular file inside
 * the run directory.
 */
function readRunFile(flag: string, file: string): string {
  const dir = process.env.DROVER_RUN_DIR;
  if (!dir) throw new Usage('run this through the drover command your prompt names');
  const inside = realInside(file, process.cwd(), [dir]);
  const text = inside === null ? null : readRegular(inside, MAX_SUMMARY_FILE);
  if (text === null || text.trim() === '') throw new Usage(`--${flag} must name a file with text in it, of at most 64 KiB, inside ${dir}`);
  return text;
}

const MAX_NOTES_FILE = 64 * 1024; // what the daemon takes as reject notes (engine/reject-notes.ts `MAX_NOTES_BYTES`)

/** The human's reject notes, from a file they name: a regular file (no link is followed) with text in it, of at most 64 KiB. */
function readNotes(file: string): string {
  const text = readRegular(file, MAX_NOTES_FILE);
  if (text === null || text.trim() === '') throw new Usage('--notes-file must name a regular file with text in it, of at most 64 KiB');
  return text;
}

interface RoundDiff { repo: string; text: string; cut: boolean; fromRound: string; toRound: string }

/** The diff between two kept rounds, repo by repo, as `ticket diff` prints it: every control character but a line feed and a tab is shown as `?`. */
const roundsText = (rows: RoundDiff[]): string => rows.map(r =>
  `${plain(`${r.repo}: ${r.fromRound} -> ${r.toRound}`)}\n${r.text.replace(/[^\n\t]+/g, plain)}${r.text === '' || r.text.endsWith('\n') ? '' : '\n'}${r.cut ? '(cut at 256 KiB)\n' : ''}`).join('').replace(/\n$/, '');

const AGENT_TIMEOUT_MS = 120_000;

/**
 * An agent's request, through the run directory and control directory its `drover` command names
 * (channel.ts). It never touches the socket and never starts a daemon.
 */
function fromAgent<T>(method: AgentMethod, params: object): Promise<T> {
  const { DROVER_RUN_DIR, DROVER_CTL_DIR, DROVER_TEST, DROVER_AGENT_TIMEOUT_MS } = process.env;
  if (!DROVER_RUN_DIR || !DROVER_CTL_DIR) throw new Usage('run this through the drover command your prompt names');
  const timeoutMs = DROVER_TEST === '1' && DROVER_AGENT_TIMEOUT_MS ? Number(DROVER_AGENT_TIMEOUT_MS) : AGENT_TIMEOUT_MS;
  return agentCall<T>(DROVER_RUN_DIR, DROVER_CTL_DIR, method, params, timeoutMs);
}

const ticketCmd = (usage: string, method: string, past: string, args = 1): Cmd => ({
  usage, args, run: async ([key]) => (await call(method, { key }), { data: { ok: true }, text: `${key} ${past}` }),
});

const HEALTH_FAILED = 'the daemon could not answer';

async function status(): Promise<Result> {
  try {
    await call('ping', {}, { autoStart: false });
  } catch (e) {
    if (e instanceof RpcError && e.code === 'daemon_unavailable') return { data: { running: false }, text: 'not running', code: 1 };
    throw e;
  }
  const pid = readLockPid(stateDir());
  if (Number.isNaN(pid)) return { data: { running: false }, text: 'not running', code: 1 };
  // The limit holds and near-limit warnings, as the board's header has them; a daemon that does not answer that (another version) is running all the same.
  const limits = await call<LimitsData>('limits', {}, { autoStart: false }).then(limitTexts, () => []);
  const text = [`running (pid ${pid})`, ...limits].join('; ');
  // The verdict first (server.ts `health`); a daemon of another version is shown as before, with no verdict. Any other failure of `health` is a verdict of its own.
  const health = await call<{ verdict: string; reasons: string[]; waiting?: number; failed?: number }>('health', {}, { autoStart: false })
    .catch(e => (e instanceof RpcError && e.code === 'wrong_version' ? null : { verdict: 'FAILING', reasons: [HEALTH_FAILED] }));
  if (!health) return { data: { running: true, pid, limits }, text };
  const verdict = plain(health.verdict === 'OK' ? 'OK' : `${health.verdict}: ${health.reasons.join('; ')}`);
  return { data: { running: true, pid, limits, ...health }, text: `${verdict}\n${text}`, code: health.verdict === 'FAILING' ? 1 : 0 };
}

const LOOP_USAGE = 'loop "<goal>" [--until <command>] [--judge <persona>] --persona <p> --repo <r> [--project <p>] [--paths <a,b>] [--rounds <n>] [--dry]';

const commands: Record<string, Cmd> = {
  init: {
    usage: 'init [dir] [--template luumo]', args: 1, optionalArg: true, options: { template: { type: 'string' } },
    run: async ([dirArg], v) => {
      if (v.template !== undefined && v.template !== 'luumo') throw new Usage('--template must be luumo');
      let r;
      try {
        r = initProject(dirArg ?? '.', v.template ?? 'default');
      } catch (e) {
        if (e instanceof InitRefused) throw new RpcError('exists', e.message);
        throw e;
      }
      const dir = r.dir;
      return {
        data: r,
        text: [
          `drover project initialised in ${dir}`,
          'next:',
          `  1. edit ${dir}/drover.yaml and list your repos under \`repos:\``,
          `  2. drover project add ${dir}`,
          `  3. drover ticket add DEMO-1 --project ${r.name} --title "First ticket"`,
          '  4. drover ticket start DEMO-1 --dry',
        ].join('\n'),
      };
    },
  },
  'project add': {
    usage: 'project add <path>', args: 1,
    run: async ([path]) => {
      const p = await call<{ name: string; warnings: string[]; offers: string[] }>('project.add', { path: resolve(path!) });
      return { data: p, text: [`project ${p.name} added`, ...p.warnings, ...p.offers].map(plain).join('\n') };
    },
  },
  'project onboard': {
    usage: 'project onboard <project> --repo <r>', args: 1, options: { repo: { type: 'string' } },
    run: async ([project], v) => {
      const t = await call<{ key: string }>('project.onboard', { project, repo: need(v, 'repo') });
      return { data: t, text: plain(`${t.key} added`) };
    },
  },
  'project list': {
    usage: 'project list', args: 0,
    run: async () => {
      const ps = await call<{ name: string; path: string }[]>('project.list', {});
      return { data: ps, text: ps.map(projectLine).join('\n') };
    },
  },
  'daemon ensure': {
    usage: 'daemon ensure', args: 0,
    // herdr's plugin start command: it did its job when the daemon runs, whatever the verdict says.
    run: async () => {
      await call('ping', {});
      const r = await status();
      return (r.data as { running: boolean }).running ? { ...r, code: 0 } : r;
    },
  },
  'daemon status': { usage: 'daemon status', args: 0, run: status },
  'daemon stop': {
    usage: 'daemon stop', args: 0,
    run: async () => {
      try {
        await call('daemon.stop', {}, { autoStart: false });
      } catch (e) {
        if (e instanceof RpcError && e.code === 'daemon_unavailable') return { data: { running: false }, text: 'not running' };
        throw e;
      }
      for (const deadline = Date.now() + 5000; existsSync(lockPath(stateDir())) && Date.now() < deadline;) await new Promise(r => setTimeout(r, 25));
      return { data: { ok: true }, text: 'stopped' };
    },
  },
  'ticket add': {
    usage: 'ticket add <key> --project <p> --title <t> [--body-file <f>] [--flow <name>]', args: 1,
    options: { project: { type: 'string' }, title: { type: 'string' }, 'body-file': { type: 'string' }, flow: { type: 'string' } },
    run: async ([key], v, io) => {
      const project = need(v, 'project'), title = need(v, 'title');
      const t = await call('ticket.add', { project, key, title, body: await readBody(v['body-file'], io), flow: v.flow });
      return { data: t, text: plain(`${key} added`) };
    },
  },
  'ticket start': {
    usage: 'ticket start <key> [--dry] [--flow <name>]', args: 1, options: { dry: { type: 'boolean' }, flow: { type: 'string' } },
    run: async ([key], v) => (await call('ticket.start', { key, dry: v.dry === true, flow: v.flow }), { data: { ok: true }, text: `${key} started` }),
  },
  'ticket list': {
    usage: 'ticket list', args: 0,
    run: async () => {
      const ts = await call<TicketRow[]>('ticket.list', {});
      return { data: ts, text: ts.map(ticketLine).join('\n') };
    },
  },
  'ticket show': {
    usage: 'ticket show <key> [--evidence]', args: 1, options: { evidence: { type: 'boolean' } },
    run: async ([key], v) => {
      if (v.evidence === true) {
        const data = await call<{ evidence: string }>('ticket.show', { key, evidence: true });
        return { data, text: data.evidence.replace(/\n$/, '').split('\n').map(plain).join('\n') }; // the daemon's text, cleaned for the terminal all the same
      }
      const s = await call<Parameters<typeof showText>[0]>('ticket.show', { key });
      return { data: s, text: showText(s) };
    },
  },
  'ticket pause': ticketCmd('ticket pause <key>', 'ticket.pause', 'paused'),
  'ticket resume': ticketCmd('ticket resume <key>', 'ticket.resume', 'resumed'),
  'ticket take-over': {
    usage: 'ticket take-over <key>', args: 1,
    run: async ([key]) => (await call('ticket.takeover', { key }), {
      data: { ok: true }, text: `${key} taken over: its agent's pane is yours; run drover ticket hand-back ${key} when you are done`,
    }),
  },
  'ticket hand-back': ticketCmd('ticket hand-back <key>', 'ticket.handback', 'handed back'),
  'ticket cancel': ticketCmd('ticket cancel <key>', 'ticket.cancel', 'cancelled'),
  'ticket move': {
    usage: 'ticket move <key> <stage>', args: 2,
    run: async ([key, stage]) => (await call('ticket.move', { key, stage }), { data: { ok: true }, text: `${key} moved to ${stage}` }),
  },
  'ticket diff': {
    usage: 'ticket diff <key> [--stage <id>] [--rounds <a>..<b>]', args: 1, options: { stage: { type: 'string' }, rounds: { type: 'string' } },
    run: async ([key], v) => {
      const places = v.rounds === undefined ? undefined : /^(\d+)\.\.(\d+)$/.exec(v.rounds);
      if (places === null) throw new Usage('--rounds must be <a>..<b>, two kept rounds by their place, counted from 1\nusage: drover ticket diff <key> [--stage <id>] [--rounds <a>..<b>]');
      const rows = await call<RoundDiff[]>('ticket.rounds', { key, stage: v.stage, rounds: places && [Number(places[1]), Number(places[2])] });
      return { data: rows, text: roundsText(rows) };
    },
  },
  'ticket close': {
    usage: 'ticket close <key>', args: 1,
    run: async ([key]) => {
      const r = await call<{ worktrees: CloseRow[] }>('ticket.close', { key });
      return { data: r, text: closeText(key!, r.worktrees) };
    },
  },
  loop: {
    usage: LOOP_USAGE, args: 1,
    options: { until: { type: 'string' }, judge: { type: 'string' }, persona: { type: 'string' }, repo: { type: 'string' }, project: { type: 'string' },
      paths: { type: 'string' }, rounds: { type: 'string' }, dry: { type: 'boolean' } },
    run: async ([goal], v) => {
      if (v.persona === undefined || v.repo === undefined) throw new Usage(`usage: drover ${LOOP_USAGE}`);
      if (v.rounds !== undefined && !/^\d+$/.test(v.rounds)) throw new Usage(`--rounds must be a number\nusage: drover ${LOOP_USAGE}`);
      const r = await call<{ key: string; repo: string; rounds: number }>('loop.start', {
        goal, until: v.until, judge: v.judge, persona: v.persona, repo: v.repo, project: v.project,
        paths: v.paths?.split(','), rounds: v.rounds === undefined ? undefined : Number(v.rounds), dry: v.dry === true,
      });
      return { data: r, text: plain(`${r.key} started: looping on ${r.repo} for at most ${r.rounds} rounds`) };
    },
  },
  drift: {
    usage: 'drift <project> [--repo <r>] [--persona <p>] [--dry]', args: 1, options: { repo: { type: 'string' }, persona: { type: 'string' }, dry: { type: 'boolean' } },
    run: async ([project], v) => {
      const r = await call<{ key: string; repos: string[] }>('drift.start', { project, repo: v.repo, persona: v.persona, dry: v.dry === true });
      return { data: r, text: plain(`${r.key} started: ${r.repos.join(', ')}`) };
    },
  },
  review: {
    usage: 'review <pr-url>', args: 1, options: { dry: { type: 'boolean' } },
    run: async ([url], v) => {
      if (v.dry === true) throw new Usage('drover review has no dry form');
      const r = await call<{ key: string; pr: string; head: string }>('review.start', { url });
      return { data: r, text: plain(`${r.key} started: reviewing ${r.pr} at ${r.head.slice(0, 12)}`) };
    },
  },
  inbox: {
    usage: 'inbox [--for product|design|engineering]', args: 0, options: { for: { type: 'string' } },
    run: async (_, v) => {
      if (v.for !== undefined && !AUDIENCES.includes(v.for)) throw new Usage('--for must be product, design or engineering');
      const asks = await call<(InboxLineRow & Pick<Ask, 'body' | 'kind'>)[]>('inbox', {});
      // One audience's asks with their bodies, to pass on: the field decides, never the title's text.
      if (v.for !== undefined) {
        const theirs = asks.filter(a => a.audience === v.for);
        return { data: { asks: theirs }, text: theirs.flatMap(a => [inboxLine(a), ...bodyLines(a)]).join('\n') };
      }
      const failed = await call<FailedRow[]>('failed', {});
      return { data: { asks, failed }, text: [...asks.map(inboxLine), ...failed.map(failedLine)].join('\n') };
    },
  },
  limits: {
    usage: 'limits', args: 0,
    run: async () => {
      const l = await call<LimitsData>('limits', {});
      return { data: l, text: limitsText(l) };
    },
  },
  'limits clear': {
    usage: 'limits clear <kind>', args: 1,
    run: async ([kind]) => {
      if (kind !== 'claude' && kind !== 'codex' && kind !== 'fake') throw new Usage('the kind is claude, codex or fake\nusage: drover limits clear <kind>');
      await call('limits.clear', { kind });
      return { data: { ok: true }, text: `${kind} limit cleared` };
    },
  },
  rules: {
    // The standing rules of a project, or of every project: the command text as JSON, so that every space and line of it shows.
    usage: 'rules [--project <p>]', args: 0, options: { project: { type: 'string' } },
    run: async (_, v) => {
      const names = v.project !== undefined ? [v.project as string] : (await call<{ name: string }[]>('project.list', {})).map(p => p.name);
      const rules: RuleRow[] = [];
      for (const project of names) rules.push(...(await call<{ rules: Omit<RuleRow, 'project'>[] }>('rules.list', { project })).rules.map(r => ({ project, ...r })));
      // Not applying: a rule an earlier drover kept for the fence or an edit power (types.ts `RULE_POWERS`), or a project at another folder.
      const why = (r: RuleRow): string => (RULE_POWERS.includes(r.lifts) ? `${r.project} is not at ${r.root} now` : 'a standing rule stands in only for run_tests or read_code now');
      const text = rules.map(r => plain(`${r.id} ${r.project} ${r.persona} ${r.repo}:${r.dir} ${JSON.stringify(r.command)} (${r.lifts}): ${r.why}${r.applies ? '' : `  [not applying: ${why(r)}]`}`));
      return { data: { rules }, text: text.length ? text.join('\n') : 'no standing rules' };
    },
  },
  'rules remove': {
    usage: 'rules remove <id> --why <text>', args: 1, options: { why: { type: 'string' } },
    run: async ([id], v) => {
      await call('rules.remove', { id: num(id!, 'id'), why: need(v, 'why') });
      return { data: { ok: true }, text: `rule ${id} removed` };
    },
  },
  stats: {
    usage: 'stats [--project <p>]', args: 0, options: { project: { type: 'string' } },
    run: async (_, v) => {
      const s = await call<StatsData>('stats', { project: v.project });
      return { data: s, text: statsText(s) };
    },
  },
  answer: {
    // `--remember`: the approval of a grant ask also makes a standing rule of its one shell command (`drover rules` lists them).
    usage: `answer <ask-id> <answer> [--note <text>] [--notes-file <f>] [--why <text>] [--remember] (--remember: ${RULE_LASTS})`, args: 2,
    options: { note: { type: 'string' }, 'notes-file': { type: 'string' }, why: { type: 'string' }, remember: { type: 'boolean' } },
    run: async ([id, answer], v) => {
      const notes = v['notes-file'] === undefined ? undefined : readNotes(v['notes-file']);
      const r = await call<{ warning?: string; rule?: { id: number; persona: string; repo: string; dir: string; command: string; lifts: string; kept: string } }>(
        'ask.answer', { id: num(id!, 'ask-id'), answer, note: v.note, notes, why: v.why, remember: v.remember });
      // The rule as kept, its command whole: what the human approved for every later ticket.
      const kept = r.rule && [plain(`standing rule ${r.rule.id} ${r.rule.kept === 'new' ? 'kept' : 'was kept already'}: ${r.rule.persona} ${r.rule.repo}:${r.rule.dir} ${JSON.stringify(r.rule.command)}, standing in for ${r.rule.lifts}`), RULE_LASTS];
      return { data: r, text: [`ask ${id} answered`, ...(r.warning ? [plain(`warning: ${r.warning}`)] : []), ...(kept ?? [])].join('\n') };
    },
  },
  accept: {
    // A question or choice needs the proposal's id (`drover inbox` shows it): only the proposal the human read is accepted.
    usage: 'accept <ask-id> [<proposal-id>]', args: 2, optionalArg: true,
    run: async ([id, proposal]) => {
      const n = num(id!, 'ask-id');
      await call('ask.accept', proposal === undefined ? { id: n } : { id: n, proposal: num(proposal, 'proposal-id') });
      return { data: { ok: true }, text: `ask ${n} answered` };
    },
  },
  auto: {
    usage: 'auto on|off (--project <p> | --ticket <k>)', args: 1, options: { project: { type: 'string' }, ticket: { type: 'string' } },
    run: async ([state], v) => {
      if (state !== 'on' && state !== 'off') throw new Usage('usage: drover auto on|off (--project <p> | --ticket <k>)');
      if ((v.project === undefined) === (v.ticket === undefined)) throw new Usage('give --project or --ticket');
      await call('auto.set', { project: v.project, ticket: v.ticket, on: state === 'on' });
      return { data: { ok: true }, text: plain(`autonomous mode ${state} for ${v.project !== undefined ? `project ${v.project}` : `ticket ${v.ticket}`}`) };
    },
  },
  'plugin link': {
    usage: 'plugin link', args: 0,
    run: async () => {
      const r = await call<{ pluginId: string; warnings: string[] }>('plugin.link', {});
      return { data: r, text: [`drover plugin linked to herdr as ${r.pluginId}`, ...r.warnings].map(plain).join('\n') };
    },
  },
  board: {
    usage: 'board [--project <p>] | board --open', args: 0, options: { open: { type: 'boolean' }, project: { type: 'string' } },
    run: async (_, v) => {
      if (v.open !== true) return { data: { ok: true }, text: '', code: await boardOnTerminal(v.project) };
      // herdr sets both in its panes and in a plugin action's command
      await call('board.open', { pane: process.env.HERDR_PANE_ID || undefined, workspace: process.env.HERDR_WORKSPACE_ID || undefined });
      return { data: { ok: true }, text: 'board pane opened' };
    },
  },
  log: {
    usage: 'log <ticket>', args: 1,
    run: async ([ticket]) => {
      const es = await call<Parameters<typeof logLine>[0][]>('log', { ticket });
      return { data: es, text: es.map(logLine).join('\n') };
    },
  },
  done: {
    usage: 'done --status pass|reject (--summary <text> | --summary-file <file in the run directory>) [--artifact <path>]', args: 0, agent: true,
    options: { status: { type: 'string' }, summary: { type: 'string' }, 'summary-file': { type: 'string' }, artifact: { type: 'string' } },
    run: async (_, v) => {
      const status = need(v, 'status');
      if (status !== 'pass' && status !== 'reject') throw new Usage('--status must be pass or reject');
      if ((v.summary === undefined) === (v['summary-file'] === undefined)) throw new Usage('give --summary or --summary-file, one of them');
      const summary: string = v.summary ?? readRunFile('summary-file', v['summary-file']);
      await fromAgent('done', { status, summary, artifact: v.artifact === undefined ? undefined : resolve(v.artifact) });
      return { data: { ok: true }, text: 'done recorded' };
    },
  },
  ask: {
    usage: 'ask --type approve|question|task|choice --title <t> [--body-file <file in the run directory, or - for stdin>] [--option <o>]... [--for product|design|engineering]', args: 0, agent: true,
    options: { type: { type: 'string' }, title: { type: 'string' }, 'body-file': { type: 'string' }, option: { type: 'string', multiple: true }, for: { type: 'string' } },
    run: async (_, v, io) => {
      const type = need(v, 'type'), title = need(v, 'title');
      if (!['approve', 'question', 'task', 'choice'].includes(type)) throw new Usage('--type must be approve, question, task or choice');
      if (v.for !== undefined && !['product', 'design', 'engineering'].includes(v.for)) throw new Usage('--for must be product, design or engineering');
      const file: string | undefined = v['body-file'];
      const body = file === undefined || file === '-' ? await readBody(file, io) : readRunFile('body-file', file);
      const a = await fromAgent<Ask>('ask', { type, title, body, options: v.option, audience: v.for });
      return { data: a, text: `ask ${a.id} raised. Stop here and wait; the answer will arrive as a prompt.` };
    },
  },
  propose: {
    usage: 'propose <ask-id> (--answer <text> --source <path> | --none)', args: 1, agent: true,
    options: { answer: { type: 'string' }, source: { type: 'string' }, none: { type: 'boolean' } },
    run: async ([id], v) => {
      const askId = num(id!, 'ask-id');
      const none = v.none === true;
      if (none ? v.answer !== undefined || v.source !== undefined : v.answer === undefined || v.source === undefined) throw new Usage('give --answer and --source, or --none');
      // The source goes as written: the daemon looks it up from the ticket folder (proposals.ts).
      await fromAgent('propose', none ? { askId, none } : { askId, answer: v.answer, source: v.source });
      return { data: { ok: true }, text: none ? `no proposal for ask ${askId}` : `proposal for ask ${askId} recorded` };
    },
  },
  pause: {
    usage: 'pause --reason <text>', args: 0, agent: true, options: { reason: { type: 'string' } },
    run: async (_, v) => {
      await fromAgent('pause', { reason: need(v, 'reason') });
      return { data: { ok: true }, text: 'ticket paused' };
    },
  },
  restart: {
    usage: 'restart', args: 0, agent: true,
    run: async () => {
      await fromAgent('restart', {});
      return { data: { ok: true }, text: 'stage restarted' };
    },
  },
};

const defaultIO: IO = { out: s => process.stdout.write(s), err: s => process.stderr.write(s) };

export async function main(argv: string[], io: IO = defaultIO): Promise<number> {
  const json = argv.includes('--json');
  const name = Object.hasOwn(commands, `${argv[0]} ${argv[1]}`) ? `${argv[0]} ${argv[1]}` : argv[0];
  const cmd = name !== undefined && Object.hasOwn(commands, name) ? commands[name] : undefined;
  const fail = (code: number, errCode: string, message: string): number => {
    if (json) io.out(`${JSON.stringify({ ok: false, error: { code: errCode, message } })}\n`);
    else io.err(`error: ${plain(message)}\n`);
    return code;
  };
  try {
    // An agent's `drover` command sets DROVER_RUN_DIR: from there only the agent commands (`done`, `ask`, `propose`, `pause`, `restart`) are served.
    if (process.env.DROVER_RUN_DIR && !cmd?.agent) throw new Usage('this command is not for agents');
    if (!cmd) throw new Usage(`unknown command${argv.length ? `: ${argv.slice(0, 2).join(' ')}` : ''}; commands: ${Object.values(commands).map(c => c.usage).join(' | ')}`);
    let parsed;
    try {
      parsed = parseArgs({
        args: argv.slice(name!.split(' ').length), allowPositionals: true,
        options: { json: { type: 'boolean' }, ...cmd.options },
      });
    } catch (e) {
      throw new Usage(`${(e as Error).message}\nusage: drover ${cmd.usage}`);
    }
    if (parsed.positionals.length !== cmd.args && !(cmd.optionalArg && parsed.positionals.length === cmd.args - 1)) throw new Usage(`usage: drover ${cmd.usage}`);
    const r = await cmd.run(parsed.positionals, parsed.values, io);
    if (parsed.values.json) io.out(`${JSON.stringify(r.data)}\n`);
    else if (r.text) io.out(`${r.text}\n`);
    return r.code ?? 0;
  } catch (e) {
    if (e instanceof Usage) return fail(2, 'usage', e.message);
    if (e instanceof RpcError && e.code === 'unknown_flow') return fail(2, e.code, e.message); // a flow the project does not have: a usage error, with the names it has
    if (e instanceof RpcError && e.code === 'why_required') return fail(2, e.code, e.message); // an approval that needs its reason: a usage error, which says how to give it
    return fail(1, e instanceof RpcError ? e.code : 'error', e instanceof Error ? e.message : String(e));
  }
}

if (import.meta.main) process.exit(await main(process.argv.slice(2)));
