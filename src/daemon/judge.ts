/**
 * Judges tool calls off the daemon's thread. A hostile tool input can make the policy slow, and a
 * path can make a file-system call hang: so `actionsOf` and `evaluateAll` run in worker threads
 * (judge-worker.ts), and one call has one deadline for all of it: the search for secret files,
 * asking git which of them it ignores, and the judging. At the deadline the caller has its answer
 * (not judged: it denies) at once; the worker is terminated in the background and replaced. A worker
 * blocked in a system call may never end: such workers are kept, with the run whose call they were
 * judging, until they end. A run's call waits up to GRACE_MS for that run's terminated workers to
 * end; while one is still there, the run's calls are not judged (`stuck`: denied), and other runs
 * are served. Past MAX_LEAKED of them in all, as a last resort, no call is judged until some end (`jammed`);
 * the daemon's log says so when that starts and when it ends. A `git check-ignore` that answers
 * after the deadline is kept for the next call. The daemon's loop, the engine queue and other runs'
 * calls go on meanwhile.
 */
import { resolve } from 'node:path';
import { Worker } from 'node:worker_threads';
import type { GitReader } from '../engine/git';
import type { Verdict } from '../policy/evaluate';
import type { Job, Reply, SecretFile } from './judge-worker';

export const JUDGE_DEADLINE_MS = 2000;
/** Calls judged at once, one worker each. A call that finds them all taken is not judged (`busy`). */
export const JUDGE_WORKERS = 8;
/** Workers that were terminated and have not ended; see above. */
export const MAX_LEAKED = 16;
/** How long a call waits for its run's terminated worker to end before the run counts as stuck: a terminated worker that is not blocked ends at once. */
const GRACE_MS = 200;
const SCRIPT = resolve(import.meta.dir, 'judge-worker.ts');

type Failed = { failed: 'busy' | 'time' | 'error' | 'stuck' | 'jammed' };
/**
 * Not judged: every worker is taken (`busy`), the deadline passed (`time`), the worker failed
 * (`error`), a worker of the run's is stuck (`stuck`), or too many of all are (`jammed`). Each is a denial.
 */
export type Judged = { verdict: Verdict; uses: string[]; rules?: number[]; transcript: string | null } | Failed;   // `rules`: the standing rules the call was allowed by
export interface Judge {
  judge(runId: number, job: Omit<Job, 'known'>): Promise<Judged>;
  stop(): void;
}

export function startJudge(git: GitReader, script = SCRIPT, deadlineMs = JUDGE_DEADLINE_MS, size = JUDGE_WORKERS, maxLeaked = MAX_LEAKED): Judge {
  const idle: Worker[] = [];
  const working = new Set<Worker>();
  const leaked = new Map<Worker, { runId: number; gone: Promise<void> }>(); // terminated and not ended: the run whose call it was judging, and its end
  let saidLeaked = false;
  const known = new Map<string, { version: string; files: SecretFile[] }>(); // per ticket folder: its secret files with what git says
  const remember = (owner: string, version: string, files: SecretFile[]) => {
    known.delete(owner);
    known.set(owner, { version, files });
    if (known.size > 64) known.delete(known.keys().next().value!);
  };
  /** Says when judging stops for every run, and when it starts again. */
  const sayLeaked = () => {
    const over = leaked.size > maxLeaked;
    if (over === saidLeaked) return;
    saidLeaked = over;
    console.error(over ? `drover: ${leaked.size} policy workers are stuck and could not be ended; every tool call is denied until some of them end`
      : 'drover: stuck policy workers have ended; tool calls are judged again');
  };

  const own = (runId: number) => [...leaked.values()].filter(l => l.runId === runId);

  /** One message to one worker for the run `runId`, and its reply by `until`. */
  async function ask(runId: number, job: Job, until: number): Promise<Reply | Failed> {
    if (own(runId).length) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([Promise.all(own(runId).map(l => l.gone)), new Promise(r => (timer = setTimeout(r, Math.min(GRACE_MS, until - Date.now()))))]);
      clearTimeout(timer);
    }
    sayLeaked();
    if (saidLeaked) return { failed: 'jammed' };
    if (own(runId).length) return { failed: 'stuck' };
    const ms = until - Date.now();
    if (ms <= 0) return { failed: 'time' };
    if (!idle.length && working.size >= size) return { failed: 'busy' };
    const worker = idle.pop() ?? new Worker(script);
    worker.unref(); // a worker keeps no daemon, and no test, alive
    working.add(worker);
    return new Promise(done => {
      const end = (reply: Reply | Failed) => {
        clearTimeout(timer);
        worker.removeAllListeners();
        working.delete(worker);
        if ('failed' in reply) {
          // The caller is not kept waiting for a thread that may be blocked for good; a fresh worker takes its place when next needed.
          let ended!: () => void;
          leaked.set(worker, { runId, gone: new Promise<void>(r => (ended = () => {
            leaked.delete(worker);
            sayLeaked();
            r();
          })) });
          worker.once('exit', ended);
          void worker.terminate().then(ended, ended);
        } else {
          worker.once('exit', () => void idle.splice(idle.indexOf(worker) >>> 0, 1)); // one that dies idle is not handed a call
          idle.push(worker);
        }
        done(reply);
      };
      const timer = setTimeout(() => end({ failed: 'time' }), ms);
      worker.on('message', (reply: Reply) => end(reply));
      worker.on('error', () => end({ failed: 'error' }));
      worker.on('exit', () => end({ failed: 'error' }));
      try {
        worker.postMessage(job);
      } catch {
        end({ failed: 'error' }); // a payload that cannot be copied
      }
    });
  }

  /** The files with what git says of each: one call per worktree; a file git could not be asked about counts as not ignored. */
  async function flagged(groups: { root: string; real: string; files: string[] }[], mains: Record<string, string>): Promise<SecretFile[]> {
    const out: SecretFile[] = [];
    for (const g of groups) {
      const rel = g.files.map(f => f.slice(g.real.length + 1));
      // Git is asked through the main repository's own record of the worktree, never through the worktree's `.git` (git.ts).
      const main = Object.hasOwn(mains, g.root) ? mains[g.root]! : null;
      const ignored = new Set(rel.length && main !== null ? await git.ignored(g.root, rel, main) ?? [] : []);
      out.push(...g.files.map((path, i) => ({ path, ignored: ignored.has(rel[i]!) })));
    }
    return out;
  }

  return {
    async judge(runId, job) {
      const until = Date.now() + deadlineMs;
      const left = () => until - Date.now();
      let reply = await ask(runId, { ...job, known: known.get(job.owner) ?? null }, until);
      if ('need' in reply) {
        const { groups, version } = reply.need;
        let timer: ReturnType<typeof setTimeout> | undefined;
        // Kept whenever git answers, also after the deadline: the next call has it.
        const flagging = flagged(groups!, job.mains ?? {}).then(files => {
          remember(job.owner, version, files);
          return files;
        }, () => null);
        const files = await Promise.race([flagging, new Promise<null>(r => (timer = setTimeout(() => r(null), Math.max(0, left()))))]);
        clearTimeout(timer);
        if (files === null) return { failed: 'time' }; // git was too slow (or failed): this call is not judged
        reply = await ask(runId, { ...job, known: { version, files } }, until);
      }
      return 'need' in reply ? { failed: 'time' } : reply; // changed again meanwhile: not judged, the next call is
    },
    stop() {
      for (const w of [...idle.splice(0), ...working]) void w.terminate();
    },
  };
}
