import { KEEP_ENV } from './check';

/** What the engine reads from git. */
export interface GitReader {
  /** The branch checked out at `path`; null when `path` is not a checkout, its HEAD is detached, or git fails. */
  branch(path: string): Promise<string | null>;
  /** Which of `files` (paths relative to the checkout at `path`) git ignores there; null when git fails or takes too long. One call for all of them. */
  ignored(path: string, files: string[]): Promise<string[] | null>;
}

const TIMEOUT_MS = 30_000;
const IGNORED_TIMEOUT_MS = 5000; // a hook decision may wait for it

/** The stripped environment of a check (check.ts), with no prompts and no optional locks. */
function gitEnv(): Record<string, string> {
  const env: Record<string, string> = { GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' };
  for (const k of KEEP_ENV) if (process.env[k] !== undefined) env[k] = process.env[k];
  return env;
}

/** The git CLI, with the stripped environment of a check (check.ts) and no prompts or optional locks. */
export const realGit: GitReader = {
  async branch(path) {
    try {
      const proc = Bun.spawn(['git', '-C', path, 'rev-parse', '--abbrev-ref', 'HEAD'],
        { env: gitEnv(), stdin: 'ignore', stdout: 'pipe', stderr: 'ignore', timeout: TIMEOUT_MS });
      const [out, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
      const branch = out.trim();
      return code === 0 && branch !== '' && branch !== 'HEAD' ? branch : null; // `HEAD`: detached
    } catch {
      return null; // git cannot be run
    }
  },
  async ignored(path, files) {
    if (!files.length) return [];
    try {
      const proc = Bun.spawn(['git', '-C', path, 'check-ignore', '-z', '--stdin'],
        { env: gitEnv(), stdin: Buffer.from(files.map(f => `${f}\0`).join('')), stdout: 'pipe', stderr: 'ignore', timeout: IGNORED_TIMEOUT_MS });
      const [out, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
      return code === 0 || code === 1 ? out.split('\0').filter(Boolean) : null; // 1: none is ignored
    } catch {
      return null;
    }
  },
};
