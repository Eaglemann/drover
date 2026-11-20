/**
 * How a real agent is started: its arguments, its settings file, and what must hold on this machine
 * before a ticket with real agents starts (`preflight`).
 *
 * The policy screens shell commands and judges file tools; containment is the sandbox configured here.
 * For both agents: no network, and writes only in the stage-run directory and, for a persona that may
 * write, the worktrees. Never in a write list: any `.git`, anything else in drover's state directory,
 * the agents' own folders under the home folder, a temp directory.
 *
 * Claude Code (2.1.328; settings-reference, sandboxing, permissions and hooks pages of its docs):
 * - `--setting-sources user`: the project's and the local settings files and `.mcp.json` are not read,
 *   so nothing in a worktree sets hooks, `env`, permissions or sandbox paths. `--strict-mcp-config`
 *   with no `--mcp-config`: no MCP server at all. `--disable-slash-commands`: no skill or command, so
 *   none from a worktree brings a hook of its own.
 * - `dontAsk`: what no hook or rule allows is denied, never asked. The hook (`hookArgv`, exec form, no
 *   shell) decides every tool call and every permission request, and a hook that fails blocks.
 * - The sandbox holds the shell: `allowUnsandboxedCommands: false`, `failIfUnavailable: true`. Reads
 *   are denied there for the key, the database, other runs' control directories, other tickets'
 *   folders, this ticket's frozen scopes and diff records, and the secret files of the policy's list
 *   in the worktrees and under the home folder. The same paths are `Read` deny rules for the file
 *   tools, which the sandbox does not hold, under the hook.
 * - A sandboxed command can still remove, replace or move away a directory it may write (the run
 *   directory, a worktree root): the daemon and the hook never write there (channel.ts) and refuse
 *   to run anything in a worktree that is no longer a folder of its own (worktree-recovery.ts).
 *
 * Codex (0.145.0; config-reference, agent-approvals-security and hooks pages): `workspace-write` with
 * the two temp exclusions, no network, no web search, approvals never. Its sandbox denies no read, and
 * cannot write-protect its working directory: for a persona that may not write, the other worktrees
 * are left out of the write list and the diff check holds the first. Its hook command is a string
 * Codex hands to a shell; that shell starts in Codex's own environment, which is the pane's (the
 * user's), and nothing in a worktree is read by it before the first word, `/usr/bin/env -i`.
 */
import { existsSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import { stateDir } from '../paths';
import { NOT_SECRET, SECRET_FILES } from '../policy/never';
import { braces } from '../policy/glob';
import type { AgentKind, Persona, Power, ProjectConfig, Worktree } from '../types';
import { ctlDir, hookArgv, quote } from './channel';

const HOOK = resolve(import.meta.dir, 'hook.ts');

/** `worktrees` in config order; `hook`: the absolute path of hook.ts; every path given as its real path. `ticketDir` holds `runDir`. */
export interface LaunchInput {
  persona: Persona; runDir: string; ctl: string; stateDir: string; ticketDir: string; home: string; worktrees: Pick<Worktree, 'repo' | 'path'>[]; bun: string; hook: string;
}
export interface Launch { cwd: string; args: string[]; files: { path: string; text: string }[] }

const WRITES: Power[] = ['edit_code', 'edit_docs', 'run_tests'];
/**
 * Not read-denied under the home folder although the policy lists it: git reads `~/.gitconfig` at
 * every start and ends with "fatal: unable to access" when the sandbox refuses it, so no `git status`
 * or `git diff` would run in the sandboxed shell. The hook still judges a read of it by name.
 */
const READ_BY_GIT = ['**/.gitconfig'];
/** What the daemon keeps in a ticket folder; no file tool may change them (the run directories beside them are the agents'). */
const TICKET_FILES = ['scope.json', 'repos.json', 'worktrees.txt', 'setup.sh', 'notes/**', 'scopes/**', 'results/**', 'feedback/**', 'diffs/**'];

const within = (dir: string, path: string): boolean => path === dir || path.startsWith(dir.endsWith(sep) ? dir : dir + sep);

/** The policy's secret patterns, brace lists written out (neither the sandbox nor a permission rule reads them as alternatives). */
const SECRETS = SECRET_FILES.flatMap(p => braces(p) ?? [p]);

/** `path` with the part before its first wildcard as the disk spells it (case, links): the sandbox compares real paths, letter for letter. */
function onDisk(path: string): string {
  const parts = path.split('/');
  const wild = parts.findIndex(p => /[*?[]/.test(p));
  const fixed = (wild < 0 ? parts : parts.slice(0, wild)).join('/');
  try {
    return [realpathSync.native(fixed), ...(wild < 0 ? [] : parts.slice(wild))].join('/');
  } catch {
    return path;
  }
}

/** The secret patterns as paths: anywhere below each worktree, and anywhere below the home folder but for `READ_BY_GIT`. */
function secretPaths(i: LaunchInput): { deny: string[]; allow: string[] } {
  const below = SECRETS.filter(p => p.startsWith('**/'));
  const deny = [
    ...i.worktrees.filter(w => !within(i.home, w.path)).flatMap(w => below.map(p => `${w.path}/${p}`)), // one below the home folder is covered there
    ...below.filter(p => !READ_BY_GIT.includes(p)).flatMap(p => [onDisk(`${i.home}/${p.slice(3)}`), `${i.home}/${p}`]),
    ...SECRETS.filter(p => !p.startsWith('**/')).map(p => `/${p}`),
  ];
  // The example files a `.env.*` rule would take with it: readable again, as the policy has them.
  const allow = [...i.worktrees.map(w => w.path).filter(w => !within(i.home, w)), i.home].flatMap(dir => NOT_SECRET.map(name => `${dir}/**/${name}`));
  return { deny: [...new Set(deny)], allow };
}

function claude(i: LaunchInput, writable: boolean): Launch {
  const state = i.stateDir;
  const paths = [state, i.runDir, i.ctl, i.ticketDir, i.home, i.bun, i.hook, ...i.worktrees.map(w => w.path)];
  const odd = paths.find(p => /[*?[\]]|\$\{/.test(p));
  if (odd !== undefined) throw new Error(`Claude Code would read ${odd} as a pattern (it holds *, ?, [, ] or \${); drover cannot write its sandbox rules for such a path`);
  const secrets = secretPaths(i);
  const worktrees = i.worktrees.map(w => w.path);
  const db = ['drover.db', 'drover.db-wal', 'drover.db-shm'].map(f => `${state}/${f}`);
  const rule = (tool: string, path: string): string => `${tool}(/${path})`; // `//`: an absolute path in a Read or Edit rule
  const hook = [{ matcher: '*', hooks: [{ type: 'command', command: '/usr/bin/env', args: hookArgv(i.runDir, i.ctl, 'claude', { bun: i.bun, hook: i.hook }).slice(1), timeout: 15, onFailure: 'block' }] }];
  const settings = {
    permissions: {
      defaultMode: 'dontAsk', disableBypassPermissionsMode: 'disable',
      deny: [
        'WebFetch', 'WebSearch',
        rule('Read', `${state}/human.key`), rule('Read', `${state}/drover.db*`), rule('Read', `${i.ticketDir}/scopes/**`), rule('Read', `${i.ticketDir}/diffs/**`),
        ...secrets.deny.map(p => rule('Read', p)),
        rule('Edit', `${state}/human.key`), rule('Edit', `${state}/drover.db*`), rule('Edit', `${state}/runs/**`),
        ...TICKET_FILES.map(f => rule('Edit', `${state}/tickets/*/${f}`)),
      ],
    },
    sandbox: {
      enabled: true, failIfUnavailable: true, allowUnsandboxedCommands: false, autoAllowBashIfSandboxed: false,
      filesystem: {
        allowWrite: [i.runDir, ...(writable ? worktrees : [])],
        denyWrite: writable ? [] : worktrees,
        denyRead: [`${state}/human.key`, ...db, `${state}/runs`, `${state}/tickets`, `${i.ticketDir}/scopes`, `${i.ticketDir}/diffs`, ...secrets.deny],
        // The narrower path wins: this run's control directory and this ticket's folder, inside what is denied.
        allowRead: [i.ctl, i.ticketDir, ...secrets.allow],
      },
      network: { allowedDomains: [] },
    },
    hooks: { PreToolUse: hook, PermissionRequest: hook },
  };
  const file = join(i.ctl, 'claude-settings.json');
  return {
    cwd: worktrees[0]!, files: [{ path: file, text: `${JSON.stringify(settings, null, 2)}\n` }],
    args: [
      ...(i.persona.model === undefined ? [] : ['--model', i.persona.model]), ...(i.persona.effort === undefined ? [] : ['--effort', i.persona.effort]),
      '--permission-mode', 'dontAsk', '--settings', file, '--setting-sources', 'user', '--strict-mcp-config', '--disable-slash-commands',
    ],
  };
}

function codex(i: LaunchInput, writable: boolean): Launch {
  const [first, ...others] = i.worktrees.map(w => w.path);
  // One string, which Codex hands to a shell: each word single-quoted, then the whole as a TOML string (JSON's escapes are TOML's).
  const command = JSON.stringify(hookArgv(i.runDir, i.ctl, 'codex', { bun: i.bun, hook: i.hook }).map(quote).join(' '));
  const hooks = (event: string): string[] => ['-c', `hooks.${event}=[{matcher="*",hooks=[{type="command",command=${command},timeout=15}]}]`];
  return {
    cwd: first!, files: [],
    args: [
      ...(i.persona.model === undefined ? [] : ['--model', i.persona.model]),
      ...(i.persona.effort === undefined ? [] : ['-c', `model_reasoning_effort=${JSON.stringify(i.persona.effort)}`]),
      '--sandbox', 'workspace-write', '--ask-for-approval', 'never', '-c', 'sandbox_workspace_write.network_access=false',
      '-c', 'sandbox_workspace_write.exclude_tmpdir_env_var=true', '-c', 'sandbox_workspace_write.exclude_slash_tmp=true', '-c', 'web_search="disabled"',
      '--add-dir', i.runDir, ...(writable ? others : []).flatMap(w => ['--add-dir', w]),
      ...hooks('PreToolUse'), ...hooks('PermissionRequest'),
      // Lets Codex run the hook defined on this command line without a review step nobody is there to make; it switches no check off.
      '--dangerously-bypass-hook-trust',
    ],
  };
}

/** The arguments and files for one agent of `persona`, started in `cwd`, the first worktree. `opencode` and `cursor` get none (read-only personas only: persona.ts). */
export function launch(input: LaunchInput): Launch {
  const writable = input.persona.can.some(p => WRITES.includes(p));
  if (input.persona.agent === 'claude') return claude(input, writable);
  if (input.persona.agent === 'codex') return codex(input, writable);
  return { cwd: input.worktrees[0]!.path, args: [], files: [] };
}

const realPath = (p: string): string => {
  try {
    return realpathSync(p);
  } catch {
    return p;
  }
};

/** `launch` for run `runId` on this machine, every path by its real path, its files written into the run's control directory (daemon-only). */
export function prepareLaunch(persona: Persona, runId: number, runDir: string, ticketDir: string, worktrees: Worktree[]): Launch {
  const made = launch({
    persona, runDir: realPath(runDir), ctl: realPath(ctlDir(runId)), stateDir: realPath(stateDir()), ticketDir: realPath(ticketDir), home: realPath(homedir()),
    worktrees: worktrees.map(w => ({ repo: w.repo, path: realPath(w.path) })), bun: process.execPath, hook: HOOK,
  });
  for (const f of made.files) writeFileSync(f.path, f.text, { mode: 0o600 });
  return made;
}

// ---- before a ticket with real agents starts ----

export interface Probe {
  which(bin: string): string | null;
  /** `<bin> --version` as `1.2.3`, null when it cannot be read. */
  version(bin: string): string | null;
  loggedIn(kind: 'claude' | 'codex'): boolean;
  /** The top of the git checkout that holds `repoPath`. */
  topLevel(repoPath: string): string | null;
  claudeTrusted(topLevel: string): boolean;
  exists(path: string): boolean;
  /** The real paths of `$TMPDIR`, `/tmp` and the system's temp directory. */
  tempRoots(): string[];
}

const FLOORS = { claude: '2.1.295', codex: '0.145.0' } as const; // `onFailure: "block"`; the version the Codex facts were read from
const LOGIN = { claude: 'claude auth login', codex: 'codex login' } as const;
const older = (a: string, b: string): boolean => {
  const [x, y] = [a, b].map(v => v.split('.').map(Number));
  for (let k = 0; k < 3; k++) if (x![k] !== y![k]) return (x![k] ?? 0) < (y![k] ?? 0);
  return false;
};

/** Every reason a ticket of this project cannot run its real agents here; empty when there is none. Fake personas and human stages need nothing. */
export function preflight(config: ProjectConfig, probe: Probe, stateDir: string): string[] {
  const kinds = new Set(config.stages.flatMap(s => (s.owner === undefined || s.owner === 'human' ? [] : [config.personas[s.owner]?.agent])).filter((k): k is AgentKind => k !== undefined && k !== 'fake'));
  const problems: string[] = [];
  const repos = Object.values(config.repos);
  for (const kind of ['claude', 'codex'] as const) {
    if (!kinds.has(kind)) continue;
    if (probe.which(kind) === null) {
      problems.push(`${kind} is not installed (no ${kind} on PATH)`);
      continue;
    }
    const version = probe.version(kind);
    if (version === null) problems.push(`the version of ${kind} could not be read (${kind} --version)`);
    else if (older(version, FLOORS[kind])) problems.push(`${kind} ${version} is older than ${FLOORS[kind]}`);
    if (!probe.loggedIn(kind)) problems.push(`${kind} is not logged in: run ${LOGIN[kind]}`);
    for (const repo of repos) {
      if (kind === 'claude') {
        const top = probe.topLevel(repo);
        if (top === null) problems.push(`${repo} is not in a git checkout`);
        else if (!probe.claudeTrusted(top)) problems.push(`Claude Code has not been trusted in ${top}: run claude there once and accept the dialog`);
      } else {
        // With hook trust bypassed for drover's own hook, Codex would also run a hook the project names, unreviewed, and take the project's settings.
        for (const f of ['.codex/config.toml', '.codex/hooks.json']) {
          if (probe.exists(join(repo, f))) problems.push(`${join(repo, f)}: drover cannot start Codex without also loading this project-level file; remove it, or give the stage to a claude persona`);
        }
      }
    }
  }
  if (kinds.size && probe.tempRoots().some(root => within(root, realPath(stateDir)))) {
    problems.push(`the drover state directory ${stateDir} is inside a temporary directory an agent sandbox can write; set DROVER_STATE_DIR elsewhere`);
  }
  return problems;
}

const run = (argv: string[]): string | null => {
  try {
    const r = Bun.spawnSync(argv, { stdout: 'pipe', stderr: 'ignore', stdin: 'ignore', timeout: 10_000 });
    return r.exitCode === 0 ? r.stdout.toString() : null;
  } catch {
    return null;
  }
};

export const realProbe: Probe = {
  which: bin => Bun.which(bin),
  version: bin => /\d+\.\d+\.\d+/.exec(run([bin, '--version']) ?? '')?.[0] ?? null,
  loggedIn: kind => {
    if (kind === 'codex') return run(['codex', 'login', 'status']) !== null;
    try {
      return JSON.parse(run(['claude', 'auth', 'status', '--json']) ?? '').loggedIn === true;
    } catch {
      return false;
    }
  },
  // Looked for on disk, not asked of git: the daemon starts git only in git.ts.
  topLevel: repoPath => {
    try {
      for (let dir = realpathSync(repoPath); ; dir = dirname(dir)) {
        if (existsSync(join(dir, '.git'))) return dir;
        if (dirname(dir) === dir) return null;
      }
    } catch {
      return null;
    }
  },
  claudeTrusted: top => {
    try {
      const file = join(process.env.CLAUDE_CONFIG_DIR || homedir(), '.claude.json');
      return JSON.parse(readFileSync(file, 'utf8')).projects?.[top]?.hasTrustDialogAccepted === true;
    } catch {
      return false;
    }
  },
  exists: existsSync,
  tempRoots: () => [...new Set([process.env.TMPDIR, '/tmp', tmpdir()].flatMap(p => {
    try {
      return p ? [realpathSync(p)] : [];
    } catch {
      return [];
    }
  }))],
};
