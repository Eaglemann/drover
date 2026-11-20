/**
 * Judges tool calls off the daemon's thread. A hostile tool input can make the policy slow, and a
 * path can make a file-system call hang: so `actionsOf` and `evaluateAll` run in worker threads
 * (judge-worker.ts), each call with a deadline. A worker that is late or fails is terminated and
 * replaced, and its call is not judged: the caller denies. The daemon's loop, the engine queue and
 * other runs' calls go on meanwhile.
 */
import { resolve } from 'node:path';
import { Worker } from 'node:worker_threads';
import type { GitReader } from '../engine/git';
import type { Verdict } from '../policy/evaluate';
import type { Job, Reply, SecretFile } from './judge-worker';

export const JUDGE_DEADLINE_MS = 2000;
/** Calls judged at once, one worker each. A call that finds them all taken is not judged (`busy`). */
export const JUDGE_WORKERS = 8;
const SCRIPT = resolve(import.meta.dir, 'judge-worker.ts');

/** Not judged: every worker is taken (`busy`), the worker was late (`time`) or failed (`error`). Each is a denial. */
export type Judged = { verdict: Verdict; uses: string[] } | { failed: 'busy' | 'time' | 'error' };
export interface Judge {
  judge(job: Omit<Job, 'known'>): Promise<Judged>;
  stop(): void;
}

export function startJudge(git: GitReader, script = SCRIPT, deadlineMs = JUDGE_DEADLINE_MS, size = JUDGE_WORKERS): Judge {
  const idle: Worker[] = [];
  const working = new Set<Worker>();
  const known = new Map<string, { version: string; files: SecretFile[] }>(); // per ticket folder: its secret files with what git says

  /** One message to one worker, and its reply within the deadline. */
  function ask(job: Job): Promise<Reply | { failed: 'busy' | 'time' | 'error' }> {
    if (!idle.length && working.size >= size) return Promise.resolve({ failed: 'busy' });
    const worker = idle.pop() ?? new Worker(script);
    worker.unref(); // a worker keeps no daemon, and no test, alive
    working.add(worker);
    return new Promise(done => {
      const end = (reply: Reply | { failed: 'time' | 'error' }) => {
        clearTimeout(timer);
        worker.removeAllListeners();
        working.delete(worker);
        if ('failed' in reply) return void worker.terminate().then(() => done(reply), () => done(reply)); // replaced by a fresh one when next needed
        worker.once('exit', () => void idle.splice(idle.indexOf(worker) >>> 0, 1)); // one that dies idle is not handed a call
        idle.push(worker);
        done(reply);
      };
      const timer = setTimeout(() => end({ failed: 'time' }), deadlineMs);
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
      let reply = await ask({ ...job, known: known.get(job.owner) ?? null });
      if ('need' in reply) {
        const { groups, version } = reply.need;
        known.delete(job.owner);
        known.set(job.owner, { version, files: await flagged(groups!) });
        if (known.size > 64) known.delete(known.keys().next().value!);
        reply = await ask({ ...job, known: known.get(job.owner)! });
      }
      return 'need' in reply ? { failed: 'time' } : reply; // changed again meanwhile: not judged, the next call is
    },
    stop() {
      for (const w of [...idle.splice(0), ...working]) void w.terminate();
    },
  };
}
