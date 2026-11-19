import { KEEP_ENV } from './check';

/** What the engine reads from git. */
export interface GitReader {
  /** The branch checked out at `path`; null when `path` is not a checkout, its HEAD is detached, or git fails. */
  branch(path: string): Promise<string | null>;
}

const TIMEOUT_MS = 30_000;

/** The git CLI, with the stripped environment of a check (check.ts) and no prompts or optional locks. */
export const realGit: GitReader = {
  async branch(path) {
    const env: Record<string, string> = { GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' };
    for (const k of KEEP_ENV) if (process.env[k] !== undefined) env[k] = process.env[k];
    try {
      const proc = Bun.spawn(['git', '-C', path, 'rev-parse', '--abbrev-ref', 'HEAD'],
        { env, stdin: 'ignore', stdout: 'pipe', stderr: 'ignore', timeout: TIMEOUT_MS });
      const [out, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
      const branch = out.trim();
      return code === 0 && branch !== '' && branch !== 'HEAD' ? branch : null; // `HEAD`: detached
    } catch {
      return null; // git cannot be run
    }
  },
};
