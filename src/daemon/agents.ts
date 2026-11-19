import { readdirSync, rmSync } from 'node:fs';
import { type AgentMethod, type AgentRequest, type AgentResponse, answered, channelOk, ctlDir, pending, respond, runsDir } from '../agents/channel';
import type { Engine } from '../engine/engine';
import { EngineError, message } from '../engine/errors';
import { runPath } from '../engine/folder';
import { orderedWorktrees } from '../engine/worktrees';
import { ticketDir } from '../paths';
import type { Repo } from '../store/repo';
import type { StageRun } from '../types';
import { bad, BadParams, optStr, type Params, str } from './server';

const oneOf = <T extends string>(p: Params, name: string, values: readonly T[]): T =>
  (values as readonly unknown[]).includes(p[name]) ? p[name] as T : bad(name, `one of ${values.join(', ')}`);
const optStrings = (p: Params, name: string): string[] | undefined => {
  const v = p[name];
  if (v === undefined) return undefined;
  return Array.isArray(v) && v.every(x => typeof x === 'string') ? v as string[] : bad(name, 'a list of strings');
};

/** Carries out one request of `run`: the run is the one whose directory the request was written in. */
export type Handler = (run: StageRun, params: Params) => unknown | Promise<unknown>;

/** What the daemon does for `done`, `ask` and `context`. Nothing in `params` names a run, a ticket or a pane. */
export function agentHandlers(engine: Engine, repo: Repo): Partial<Record<AgentMethod, Handler>> {
  return {
    done: async (run, p) => {
      await engine.agentDone({ runId: run.id }, {
        status: oneOf(p, 'status', ['pass', 'reject']), summary: str(p, 'summary'), artifact: optStr(p, 'artifact'),
      });
      return { ok: true };
    },
    ask: (run, p) => engine.raiseAsk({ runId: run.id }, {
      type: oneOf(p, 'type', ['approve', 'question', 'task', 'choice']), title: str(p, 'title'),
      body: optStr(p, 'body'), options: optStrings(p, 'options'),
    }),
    context: run => ({
      ticket: run.ticket, stageId: run.stageId, runDir: runPath(run.ticket, run.n, run.stageId), ticketDir: ticketDir(run.ticket),
      worktrees: orderedWorktrees(repo, repo.getTicket(run.ticket)!).map(w => ({ repo: w.repo, path: w.path })),
    }),
  };
}

const KEEP_MS = 5000;

/**
 * The daemon side of the agent channel. Every `intervalMs` a pass takes each live run that has a
 * persona, lists the requests in its run directory and answers each once: a request being handled
 * (kept here, by run and request id, so no run's requests stand in another's way) or already answered
 * is skipped, and nothing in the run directory is changed. A pass never waits for the handlers of an
 * earlier one, so a slow request delays no other. A run whose directory or `.rpc` is not its own real
 * directory is answered nothing, and that is logged once (`channel.refused`).
 *
 * A pass also removes the control directory of every run that ended, whichever way, `keepMs` after it
 * was first seen ended (its command reads its last answer meanwhile) and never while a request of
 * it is being handled. A run waiting at a gate keeps its own: its artifact is still to be recorded.
 *
 * `stop()` ends the polling and resolves once the handlers in flight have answered.
 */
export function startAgentChannel(
  repo: Repo, handlers: Partial<Record<AgentMethod, Handler>>, intervalMs = 100, keepMs = KEEP_MS,
): { stop(): Promise<void>; pass(): Promise<void> } {
  const refused = new Set<number>(); // runs already logged as `channel.refused`
  const busy = new Map<string, Promise<void>>(); // `<run id>/<request id>` being handled
  const ended = new Map<number, number>(); // run id -> when its control directory was first seen without a live run
  const unremoved = new Set<number>(); // control directories whose removal failed, logged once

  async function answer(run: StageRun, id: string, request: AgentRequest | null): Promise<void> {
    const fail = (code: string, text: string): AgentResponse => ({ error: { code, message: text } });
    const handler = request && Object.hasOwn(handlers, request.method) ? handlers[request.method as AgentMethod] : undefined;
    let response: AgentResponse;
    if (!request) response = fail('bad_request', 'a request must be a JSON object {method, params}');
    else if (!handler) response = fail('unknown_method', 'unknown method');
    else {
      try {
        response = { result: await handler(run, request.params) };
      } catch (e) {
        if (e instanceof BadParams) response = fail('bad_params', e.message);
        else if (e instanceof EngineError) response = fail(e.code, e.message);
        else {
          console.error(e instanceof Error ? e.stack : e);
          response = fail('internal', 'internal error (see daemon.log)');
        }
      }
    }
    respond(ctlDir(run.id), id, response);
  }

  /** Removes what ended runs left in `<state>/runs`; see above. */
  function tidy(live: Set<number>): void {
    const now = Date.now();
    for (const name of readdirSync(runsDir())) {
      if (!/^\d+$/.test(name)) continue;
      const id = Number(name);
      const inFlight = [...busy.keys()].some(k => k.startsWith(`${id}/`));
      if (live.has(id) || inFlight || repo.getRun(id)?.state === 'waiting_gate') {
        ended.delete(id);
        continue;
      }
      const since = ended.get(id) ?? now;
      ended.set(id, since);
      if (now - since < keepMs) continue;
      try {
        rmSync(ctlDir(id), { recursive: true, force: true });
        ended.delete(id);
      } catch (e) {
        // One that cannot be removed holds up none of the others, and is said once.
        if (!unremoved.has(id)) console.error(`drover: removing ${ctlDir(id)} failed: ${message(e)}`);
        unremoved.add(id);
      }
    }
  }

  async function pass(): Promise<void> {
    const jobs: Promise<void>[] = [];
    const runs = repo.liveRuns();
    for (const run of runs) {
      if (run.persona === null) continue;
      try {
        const dir = runPath(run.ticket, run.n, run.stageId); // never created here: a directory replaced by a file is refused, not an error
        if (!channelOk(dir)) {
          if (!refused.has(run.id)) repo.log({ ticket: run.ticket, actor: 'daemon', action: 'channel.refused', reason: `run ${run.id}: ${dir} or its .rpc is not a directory of its own` });
          refused.add(run.id);
          continue;
        }
        const ctl = ctlDir(run.id);
        for (const { id, request } of pending(dir, id => busy.has(`${run.id}/${id}`) || answered(ctl, id))) {
          const key = `${run.id}/${id}`;
          // An answer that could not be written leaves its request marked: it was carried out, and is not again.
          const job = answer(run, id, request)
            .then(() => void busy.delete(key), e => console.error(`drover: answering a request of run ${run.id} failed: ${message(e)}`));
          busy.set(key, job);
          jobs.push(job);
        }
      } catch (e) {
        console.error(`drover: the agent channel of run ${run.id} failed: ${message(e)}`); // one run's trouble stops no other's
      }
    }
    try {
      tidy(new Set(runs.map(r => r.id)));
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') console.error(`drover: tidying control directories failed: ${message(e)}`); // ENOENT: no run yet
    }
    await Promise.all(jobs);
  }

  const timer = setInterval(() => void pass().catch(e => console.error('drover: an agent channel pass failed:', e)), intervalMs);
  return {
    stop: async () => {
      clearInterval(timer);
      await Promise.all(busy.values());
    },
    pass,
  };
}
