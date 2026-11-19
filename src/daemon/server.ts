import { timingSafeEqual } from 'node:crypto';
import { chmodSync, mkdirSync, rmSync } from 'node:fs';
import { createServer, type Socket } from 'node:net';
import { dirname } from 'node:path';
import { ConfigError } from '../config/project';
import { fakePersona } from '../engine/control';
import { EngineError } from '../engine/errors';
import type { Engine } from '../engine/engine';
import { runDir } from '../engine/folder';
import { orderedWorktrees } from '../engine/worktrees';
import { HerdrError } from '../herdr/driver';
import { ticketDir } from '../paths';
import { LIVE_RUN_STATES, type Repo } from '../store/repo';
import type { ProjectConfig, Ticket } from '../types';
import { MAX_LINE, type Request, type Response } from './protocol';

export interface ServerDeps { engine: Engine; repo: Repo; key: string; onStop?: () => void }

const SOCKET_PATH_LIMIT = 100; // bytes; macOS allows 104, Linux 108

class BadParams extends Error {}
type Params = Record<string, unknown>;

const bad = (name: string, want: string): never => { throw new BadParams(`${name} must be ${want}`); };
const str = (p: Params, name: string): string => (typeof p[name] === 'string' ? p[name] as string : bad(name, 'a string'));
const optStr = (p: Params, name: string): string | undefined => (p[name] === undefined ? undefined : str(p, name));
const int = (p: Params, name: string): number => (Number.isInteger(p[name]) ? p[name] as number : bad(name, 'an integer'));
const optInt = (p: Params, name: string): number | undefined => (p[name] === undefined ? undefined : int(p, name));
const oneOf = <T extends string>(p: Params, name: string, values: readonly T[]): T =>
  (values as readonly unknown[]).includes(p[name]) ? p[name] as T : bad(name, `one of ${values.join(', ')}`);
const optStrings = (p: Params, name: string): string[] | undefined => {
  const v = p[name];
  if (v === undefined) return undefined;
  return Array.isArray(v) && v.every(x => typeof x === 'string') ? v as string[] : bad(name, 'a list of strings');
};

/** Real agents need the policy layer, not built yet: a flow with a stage owned by a persona that is not fake runs only dry. */
function refuseRealAgents(config: ProjectConfig): void {
  const real = config.stages.some(s => s.owner !== undefined && s.owner !== 'human' && !fakePersona(config, s.owner));
  if (real) throw new EngineError('unsupported_flow', 'real agents need the policy layer, which is not built yet; start this ticket with --dry');
}

/** The ticket without its config snapshot (large) unless the caller asked for it. */
const view = (t: Ticket, p: Params): Partial<Ticket> => {
  if (p.config === true) return t;
  const { config: _config, ...rest } = t;
  return rest;
};

export function startServer(deps: ServerDeps, socket: string): Promise<{ close(): Promise<void> }> {
  const { engine, repo } = deps;
  if (Buffer.byteLength(socket) > SOCKET_PATH_LIMIT) {
    return Promise.reject(new Error(`socket path is too long (${Buffer.byteLength(socket)} bytes, limit ${SOCKET_PATH_LIMIT}): ${socket}; use a shorter DROVER_STATE_DIR`));
  }
  const ticketOrThrow = (key: string): Ticket => {
    const t = repo.getTicket(key);
    if (!t) throw new EngineError('unknown_ticket', `unknown ticket: ${key}`);
    return t;
  };
  const ok = { ok: true };
  const key = Buffer.from(deps.key);
  /** Whether a request carries the human key; a missing, empty or wrong key is the same no. */
  const human = (k: unknown): boolean => {
    if (typeof k !== 'string') return false;
    const given = Buffer.from(k);
    return given.length === key.length && timingSafeEqual(given, key);
  };

  const methods: Record<string, (p: Params) => unknown> = {
    ping: () => ({ type: 'pong' }),
    'project.add': async p => {
      const c = await engine.addProject(str(p, 'path'));
      return { name: c.name, path: c.root };
    },
    'project.list': () => repo.listProjects(),
    'ticket.add': async p => view(await engine.addTicket({
      project: str(p, 'project'), key: str(p, 'key'), title: str(p, 'title'), body: optStr(p, 'body') ?? '',
    }), p),
    'ticket.start': async p => {
      const dry = p.dry === true;
      await engine.startTicket(str(p, 'key'), { dry, vet: dry ? undefined : refuseRealAgents });
      return ok;
    },
    'ticket.list': p => repo.listTickets(optStr(p, 'project')).map(t => ({ ...view(t, p), runCount: repo.runsFor(t.key).length })),
    'ticket.show': p => {
      const ticket = ticketOrThrow(str(p, 'key'));
      return {
        ticket: view(ticket, p),
        runs: repo.runsFor(ticket.key),
        asks: repo.openAsks().filter(a => a.ticket === ticket.key),
        worktrees: repo.worktreesFor(ticket.key),
      };
    },
    'ticket.pause': async p => (await engine.pauseTicket(str(p, 'key')), ok),
    'ticket.resume': async p => (await engine.resumeTicket(str(p, 'key')), ok),
    'ticket.cancel': async p => (await engine.cancelTicket(str(p, 'key')), ok),
    'ticket.move': async p => (await engine.moveTicket(str(p, 'key'), str(p, 'stage')), ok),
    'ticket.close': p => engine.closeTicket(str(p, 'key')),
    inbox: () => repo.openAsks(),
    // Failed tickets with why they failed (their last `stage.fail` or `ticket.fail`); failing also raises a `failed` ask.
    failed: () => repo.ticketRows().filter(t => t.state === 'failed').map(t => ({
      key: t.key, stageId: repo.getTicket(t.key)!.stageId,
      reason: repo.logFor(t.key).filter(e => e.action === 'stage.fail' || e.action === 'ticket.fail').at(-1)?.reason ?? '',
    })),
    'ask.answer': async p => (await engine.answerAsk(int(p, 'id'), { answer: str(p, 'answer'), note: optStr(p, 'note') }), ok),
    'agent.done': async p => {
      await engine.agentDone({ paneId: optStr(p, 'paneId'), runId: optInt(p, 'runId') }, {
        status: oneOf(p, 'status', ['pass', 'reject']), summary: str(p, 'summary'), artifact: optStr(p, 'artifact'),
      });
      return ok;
    },
    'agent.ask': async p => engine.raiseAsk({ paneId: optStr(p, 'paneId'), runId: optInt(p, 'runId') }, {
      type: oneOf(p, 'type', ['approve', 'question', 'task', 'choice']), title: str(p, 'title'),
      body: optStr(p, 'body'), options: optStrings(p, 'options'),
    }),
    'agent.context': p => {
      const run = repo.getRun(int(p, 'runId'));
      if (!run || !LIVE_RUN_STATES.includes(run.state)) throw new EngineError('no_active_run', 'no live stage run has this id');
      return {
        ticket: run.ticket, stageId: run.stageId, runDir: runDir(run.ticket, run.n, run.stageId), ticketDir: ticketDir(run.ticket),
        worktrees: orderedWorktrees(repo, ticketOrThrow(run.ticket)).map(w => ({ repo: w.repo, path: w.path })),
      };
    },
    log: p => repo.logFor(str(p, 'ticket')),
  };

  const fail = (id: string, code: string, message: string): Response => ({ id, error: { code, message } });

  async function handle(line: string): Promise<{ response: Response; stop?: boolean }> {
    let req: Request;
    try {
      req = JSON.parse(line);
      if (!req || typeof req !== 'object' || typeof req.id !== 'string' || typeof req.method !== 'string') throw new Error();
      if (req.params === undefined) req.params = {};
      if (typeof req.params !== 'object' || req.params === null || Array.isArray(req.params)) throw new Error();
    } catch {
      return { response: fail('', 'bad_request', 'each line must be a JSON object {id, method, params}') };
    }
    // Every method but `ping`, `daemon.stop` and unknown ones included, is for the human only.
    if (req.method !== 'ping' && !human(req.key)) return { response: fail(req.id, 'forbidden', 'this command is for the human at the terminal') };
    const fn = Object.hasOwn(methods, req.method) ? methods[req.method] : undefined;
    if (req.method === 'daemon.stop') return { response: { id: req.id, result: ok }, stop: true };
    if (!fn) return { response: fail(req.id, 'unknown_method', `unknown method: ${req.method}`) };
    try {
      return { response: { id: req.id, result: await fn(req.params) } };
    } catch (e) {
      if (e instanceof BadParams) return { response: fail(req.id, 'bad_params', e.message) };
      if (e instanceof EngineError) return { response: fail(req.id, e.code, e.message) };
      if (e instanceof ConfigError) return { response: fail(req.id, 'config_error', e.problems.join('; ')) };
      if (e instanceof HerdrError) return { response: fail(req.id, `herdr_${e.code}`, e.message) };
      console.error(e instanceof Error ? e.stack : e);
      return { response: fail(req.id, 'internal', 'internal error (see daemon.log)') };
    }
  }

  const sockets = new Set<Socket>();
  const server = createServer(conn => {
    sockets.add(conn);
    conn.on('close', () => sockets.delete(conn));
    conn.on('error', () => conn.destroy());
    let buffer = '';
    let chain = Promise.resolve(); // requests on one connection are answered in order
    conn.setEncoding('utf8');
    conn.on('data', (chunk: string) => {
      buffer += chunk;
      let nl: number;
      while ((nl = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, nl);
        buffer = buffer.slice(nl + 1);
        if (line.length > MAX_LINE) return void conn.destroy();
        if (!line.trim()) continue;
        chain = chain.then(async () => {
          const { response, stop } = await handle(line);
          if (conn.destroyed) return;
          await new Promise<void>(done => conn.write(`${JSON.stringify(response)}\n`, () => done()));
          if (stop) deps.onStop?.();
        });
      }
      if (buffer.length > MAX_LINE) conn.destroy();
    });
  });

  mkdirSync(dirname(socket), { recursive: true, mode: 0o700 });
  rmSync(socket, { force: true });
  return new Promise((resolve, reject) => {
    const umask = process.umask(0o177); // the socket is never world-accessible, not even briefly
    const onError = (e: Error) => {
      process.umask(umask);
      reject(e);
    };
    server.once('error', onError);
    server.listen(socket, () => {
      process.umask(umask);
      server.off('error', onError);
      chmodSync(socket, 0o600);
      resolve({
        close: () => new Promise<void>(done => {
          server.close(() => {
            rmSync(socket, { force: true });
            done();
          });
          for (const s of sockets) s.destroy();
        }),
      });
    });
  });
}
