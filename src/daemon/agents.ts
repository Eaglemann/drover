import { existsSync } from 'node:fs';
import { type AgentMethod, type AgentRequest, type AgentResponse, channelOk, ctlDir, pending, requestDir, respond, responseFile } from '../agents/channel';
import type { Engine } from '../engine/engine';
import { EngineError, message } from '../engine/errors';
import { runDir } from '../engine/folder';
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
      ticket: run.ticket, stageId: run.stageId, runDir: runDir(run.ticket, run.n, run.stageId), ticketDir: ticketDir(run.ticket),
      worktrees: orderedWorktrees(repo, repo.getTicket(run.ticket)!).map(w => ({ repo: w.repo, path: w.path })),
    }),
  };
}

/**
 * The daemon side of the agent channel. Every `intervalMs` a pass takes each live run that has a
 * persona, lists the requests in its run directory and answers each once: a request still being
 * handled is not given again (`pending`), and one that already has an answer is only removed. A pass
 * never waits for the handlers of an earlier one, so a slow request delays no other. A run whose `.rpc` is
 * not its own real directory is answered nothing, and that is logged once (`channel.refused`).
 */
export function startAgentChannel(
  repo: Repo, handlers: Partial<Record<AgentMethod, Handler>>, intervalMs = 100,
): { stop(): void; pass(): Promise<void> } {
  const refused = new Set<number>(); // runs already logged as `channel.refused`

  async function result(run: StageRun, request: AgentRequest | null): Promise<AgentResponse> {
    const fail = (code: string, text: string): AgentResponse => ({ error: { code, message: text } });
    if (!request) return fail('bad_request', 'a request must be a JSON object {method, params}');
    const handler = Object.hasOwn(handlers, request.method) ? handlers[request.method as AgentMethod] : undefined;
    if (!handler) return fail('unknown_method', 'unknown method');
    try {
      return { result: await handler(run, request.params) };
    } catch (e) {
      if (e instanceof BadParams) return fail('bad_params', e.message);
      if (e instanceof EngineError) return fail(e.code, e.message);
      console.error(e instanceof Error ? e.stack : e);
      return fail('internal', 'internal error (see daemon.log)');
    }
  }

  async function answer(run: StageRun, id: string, request: AgentRequest | null): Promise<void> {
    const ctl = ctlDir(run.id);
    const answered = existsSync(responseFile(ctl, id));
    respond(ctl, id, answered ? { error: { code: 'duplicate', message: 'this request was already answered' } } : await result(run, request));
  }

  async function pass(): Promise<void> {
    const jobs: Promise<void>[] = [];
    for (const run of repo.liveRuns()) {
      if (run.persona === null) continue;
      try {
        const dir = runDir(run.ticket, run.n, run.stageId);
        if (!channelOk(dir)) {
          if (!refused.has(run.id)) repo.log({ ticket: run.ticket, actor: 'daemon', action: 'channel.refused', reason: `run ${run.id}: ${requestDir(dir)} is not a directory of its own` });
          refused.add(run.id);
          continue;
        }
        for (const { id, request } of pending(dir)) {
          jobs.push(answer(run, id, request).catch(e => console.error(`drover: answering a request of run ${run.id} failed: ${message(e)}`)));
        }
      } catch (e) {
        console.error(`drover: the agent channel of run ${run.id} failed: ${message(e)}`); // one run's trouble stops no other's
      }
    }
    await Promise.all(jobs);
  }

  const timer = setInterval(() => void pass().catch(e => console.error('drover: an agent channel pass failed:', e)), intervalMs);
  return { stop: () => clearInterval(timer), pass };
}
