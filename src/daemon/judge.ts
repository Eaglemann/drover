/**
 * Judges tool calls off the daemon's thread. A hostile tool input can make the policy slow, and a
 * path can make a file-system call hang: so `actionsOf` and `evaluateAll` run in worker threads
 * (judge-worker.ts), and one call has one deadline for all of it: the search for secret files,
 * asking git which of them it ignores, and the judging. At the deadline the caller has its answer
 * (not judged: it denies) at once; the worker is terminated in the background and replaced. A worker
 * blocked in a system call may never end: such workers are counted, and past MAX_LEAKED nothing is
 * judged any more (every call is denied, said once in the daemon's log) until the daemon restarts.
 * The daemon's loop, the engine queue and other runs' calls go on meanwhile.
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
const SCRIPT = resolve(import.meta.dir, 'judge-worker.ts');

type Failed = { failed: 'busy' | 'time' | 'error' };
/** Not judged: every worker is taken (`busy`), the deadline passed (`time`) or the worker failed (`error`). Each is a denial. */
export type Judged = { verdict: Verdict; uses: string[]; transcript: string | null } | Failed;
export interface Judge {
  judge(job: Omit<Job, 'known'>): Promise<Judged>;
  stop(): void;
}

export function startJudge(git: GitReader, script = SCRIPT, deadlineMs = JUDGE_DEADLINE_MS, size = JUDGE_WORKERS, maxLeaked = MAX_LEAKED): Judge {
  const idle: Worker[] = [];
  const working = new Set<Worker>();
  const leaked = new Set<Worker>();
  let saidLeaked = false;
  const known = new Map<string, { version: string; files: SecretFile[] }>(); // per ticket folder: its secret files with what git says

  /** One message to one worker, and its reply within `ms`. */
  function ask(job: Job, ms: number): Promise<Reply | Failed> {
    if (leaked.size > maxLeaked) {
      if (!saidLeaked) console.error(`drover: ${leaked.size} policy workers are stuck and could not be ended; every tool call is denied until the daemon is restarted`);
      saidLeaked = true;
      return Promise.resolve({ failed: 'error' });
    }
    if (ms <= 0) return Promise.resolve({ failed: 'time' });
    if (!idle.length && working.size >= size) return Promise.resolve({ failed: 'busy' });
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
          leaked.add(worker);
          const ended = () => void leaked.delete(worker);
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
  async function flagged(groups: { root: string; real: string; files: string[] }[]): Promise<SecretFile[]> {
    const out: SecretFile[] = [];
    for (const g of groups) {
      const rel = g.files.map(f => f.slice(g.real.length + 1));
      const ignored = new Set(rel.length ? await git.ignored(g.root, rel) ?? [] : []);
      out.push(...g.files.map((path, i) => ({ path, ignored: ignored.has(rel[i]!) })));
    }
    return out;
  }

  return {
    async judge(job) {
      const until = Date.now() + deadlineMs;
      const left = () => until - Date.now();
      let reply = await ask({ ...job, known: known.get(job.owner) ?? null }, left());
      if ('need' in reply) {
        const { groups, version } = reply.need;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const files = await Promise.race([flagged(groups!), new Promise<null>(r => (timer = setTimeout(() => r(null), Math.max(0, left()))))]);
        clearTimeout(timer);
        if (files === null) return { failed: 'time' }; // git was too slow: asked again by the next call
        known.delete(job.owner);
        known.set(job.owner, { version, files });
        if (known.size > 64) known.delete(known.keys().next().value!);
        reply = await ask({ ...job, known: known.get(job.owner)! }, left());
      }
      return 'need' in reply ? { failed: 'time' } : reply; // changed again meanwhile: not judged, the next call is
    },
    stop() {
      for (const w of [...idle.splice(0), ...working]) void w.terminate();
    },
  };
}
