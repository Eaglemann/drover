/**
 * How a real agent is started: its arguments, its settings file, its environment, and what must hold
 * on this machine before a ticket with real agents starts (`preflight`).
 *
 * The policy screens shell commands and judges file tools; containment is the sandbox configured here.
 * For both agents: no network, and writes only in the stage-run directory and, for a persona that may
 * write, the worktrees. Never writable: any git directory, anything else in drover's state directory,
 * the agents' own folders, a temp directory.
 *
 * A drover agent runs in a profile drover controls, not in the user's own: each agent kind gets a
 * home of its own in the state directory (`agentHomes`), named to the agent through the environment
 * variable its documentation gives (`CLAUDE_CONFIG_DIR`, `CODEX_HOME`), set on the pane by herdr. The
 * user's settings, allow rules, hooks, plugins, MCP servers and command rules are therefore not
 * loaded. Claude Code keeps a login per such folder (its keychain entry is keyed to it), so the user
 * logs in once for drover's; Codex reads its login from `auth.json` there, a link to the user's.
 *
 * Claude Code (2.1.328; settings-reference, sandboxing, permissions, hooks and authentication pages):
 * - `--setting-sources user`: only the settings file in drover's folder (empty) is read; the
 *   project's and the local ones, `.mcp.json`, and the project's skills, commands and subagents (which
 *   load "through the `project` setting source") are not. `--strict-mcp-config` with no
 *   `--mcp-config`: no MCP server. `--disable-slash-commands`: no skill or command from anywhere.
 * - `dontAsk`: what no hook or rule allows is denied, never asked. The hook (`hookArgv`, exec form, no
 *   shell) decides every tool call and every permission request, and a hook that fails blocks.
 * - The sandbox holds the shell: `allowUnsandboxedCommands: false`, `failIfUnavailable: true`. In a
 *   linked worktree Claude Code lets sandboxed commands write the repository's shared git directory:
 *   every git directory is write-denied here, and so are the agent and shell-environment files at the
 *   top of each worktree. Reads are denied for the whole state directory but this run's control
 *   directory and this ticket's folder (less its frozen scopes and diff records), for other tickets'
 *   worktrees, the user's own session records, and the secret files of the policy's list in the
 *   worktrees, the main checkouts and the home folder. The same secrets are `Read` deny rules for the
 *   file tools, which the sandbox does not hold, under the hook. Variables whose names read as
 *   secrets are removed from sandboxed commands (`sandbox.credentials.envVars`).
 * - A sandboxed command can still remove, replace or move away a directory it may write (the run
 *   directory, a worktree root): the daemon and the hook never write there (channel.ts) and refuse
 *   to run anything in a worktree that is no longer a folder of its own.
 *
 * Codex (0.145.0; config-reference, agent-approvals-security, rules and hooks pages): `workspace-write`
 * with the two temp exclusions, no network, no web search, approvals never, no update check, every feature off but the
 * shell and hooks (`KEPT_FEATURES`), no MCP server (none in drover's config, which drover rebuilds
 * from an allow-list at every launch and which no project layer overrides), no extra writable root or notify program, tool commands given a short list of variables and run by a shell that is no login shell and reads no start file.
 * Codex reads skills from the user's own `~/.agents/skills` and a bundled set it installs in its home at every start, whatever the
 * home holds, and tells the model to follow a matching one: both are off (`skills`: no skill instructions, no bundled skills). Its
 * sandbox denies no read, and cannot write-protect its working directory. Its hook command is a
 * string Codex hands to the user's shell (the account's shell from the user database, with `-c`;
 * `$SHELL -lc` when it has no local environment: core/src/session/mod.rs `build_hooks_for_config`,
 * hooks/src/engine/command_runner.rs), whose first word is drover's `/usr/bin/env` by its absolute
 * path (no function can be imported under a name with a `/`); the pane's variables leave that shell
 * no start file to read first (`ZDOTDIR`, `BASH_ENV`, `ENV`). That holds for zsh only: bash and sh
 * also obey `SHELLOPTS`/`PS4` and read start files that can set them again, so `preflight` refuses
 * Codex unless both the account's shell and the pane's are zsh. Until a real session shows that
 * shell reaches drover's hook with nothing of the worktree read first, Codex personas hold read-only
 * powers (persona.ts).
 */
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { realVault, underTest, vaultTempProblem } from '../config/vault';
import { readRegular, writeAtomic } from '../engine/folder';
import type { GitReader } from '../engine/git';
import { seatCtl, seatIdOf, stateDir, turnCtl, turnIdOf, UUID } from '../paths';
import { braces } from '../policy/glob';
import { NOT_SECRET, SECRET_FILES } from '../policy/never';
import { SECRET_NAME } from '../policy/shell';
import type { Repo } from '../store/repo';
import type { AgentKind, Persona, Power, ProjectConfig, Worktree } from '../types';
import { codexHookCommand, codexHookFile, hookArgv, hookScript, quote } from './channel';

export const HOOK = resolve(import.meta.dir, 'hook.ts');

/**
 * Every path is given as its real path. `worktrees` in config order; `hook`: the absolute path of
 * hook.ts; `ticketDir` holds `runDir`; `agentHome`: drover's home for this agent kind; `gitDirs`: each
 * repository's shared git directory and each worktree's own; `mains`: the main checkouts; `others`:
 * other tickets' worktrees; `loaded`: the paths of `loadedPaths`; `features`: what `codex features
 * list` shows on; `envNames`: the names of the variables in the daemon's environment. `inRunDir`:
 * the agent starts in its run directory, the one place its sandbox may write, not in the first
 * worktree (a supervisor turn, a reviewer's or a judge's seat: it may write no worktree, whatever its kind).
 * `seats`: the ticket's other seat directories, read-denied to a seat (each reviewer finds by itself).
 * `session`: the agent's own earlier session to go on in (engine/resume.ts), a UUID: it adds the resume argument and changes nothing else.
 * `vault`: for a keeper seat alone (engine/seat-launch.ts passes it by the seat's role), the knowledge vault, the second place it may
 * write; `vaultDirty`: what the vault's owner had uncommitted when the seat started, as absolute paths, which it may not.
 */
export interface LaunchInput {
  persona: Persona; runDir: string; ctl: string; stateDir: string; ticketDir: string; home: string; agentHome: string; inRunDir?: boolean; seats?: string[]; session?: string; vault?: string; vaultDirty?: string[];
  worktrees: Pick<Worktree, 'repo' | 'path'>[]; gitDirs: string[]; mains: string[]; others: string[]; loaded: string[]; features: string[]; envNames: string[]; bun: string; hook: string;
}
/** `env`: set on the agent's pane before the agent starts. */
export interface Launch { cwd: string; args: string[]; env: Record<string, string>; files: { path: string; text: string }[] }

const WRITES: Power[] = ['edit_code', 'edit_docs', 'run_tests'];
/**
 * Not read-denied under the home folder although the policy lists it: git reads `~/.gitconfig` at
 * every start and ends with "fatal: unable to access" when the sandbox refuses it, so no `git status`
 * or `git diff` would run in the sandboxed shell. The hook still judges a read of it by name.
 */
const READ_BY_GIT = ['**/.gitconfig'];
/** What the daemon keeps in a ticket folder; no file tool may change them (the run directories beside them are the agents'). A test reads the names the source joins to a ticket folder and holds this list to them. */
export const TICKET_FILES = ['scope.json', 'repos.json', 'worktrees.txt', 'setup.sh', 'notes/**', 'scopes/**', 'results/**', 'feedback/**', 'diffs/**', 'asks/**', 'scripts/**', 'briefs/**', 'brief.md', 'traces/**', 'reject.human.json', 'pr/**', 'kept/**', 'panels/**', 'pending-feedback.md', 'ticket.md', 'evidence.md', 'rules/**', 'vault/**', 'outputs/**', 'drift.md'];
/**
 * At the top of each worktree, never written by a sandboxed command: what an agent's program loads
 * when it starts, and what the shell of a new pane (direnv, mise, asdf, nvm, a `.env` autoloader)
 * reads before that. The hook asks about a write to any of them by a file tool; this is the same for
 * the shell. `.env` and `.env.local` are here and not on the launch's drift list: `setup` writes them.
 */
export const LOADED = ['.codex', '.agents', '.claude', '.cursor', '.opencode', '.mcp.json', 'AGENTS.md', 'AGENTS.override.md', 'CLAUDE.md', 'CLAUDE.local.md', '.husky',
  '.envrc', '.mise.toml', 'mise.toml', 'mise.local.toml', '.mise', '.tool-versions', '.nvmrc', '.node-version', '.python-version', '.ruby-version', '.rvmrc', '.env', '.env.local'];
/**
 * `LOADED` as paths in `worktrees`. On macOS all of them. Elsewhere only those that exist: on Linux
 * Claude Code holds a write denial on a missing file by putting an empty read-only file there while a
 * command runs, which tests would see and the next launch's file check would trip over; the hook, the
 * diff check and that file check are what cover a name that does not exist yet there.
 */
export const loadedPaths = (worktrees: string[], platform: string = process.platform, exists: (path: string) => boolean = existsSync): string[] =>
  denyable(worktrees.flatMap(w => LOADED.map(name => `${w}/${name}`)), platform, exists);
/** The paths of `paths` a Claude Code sandbox is given as write denials: on macOS all of them, elsewhere those that exist (a denial of a missing path leaves a file there). */
export function denyable(paths: string[], platform: string = process.platform, exists: (path: string) => boolean = existsSync): string[] {
  return paths.filter(path => platform === 'darwin' || exists(path));
}
/** The Codex features left on: its shell tool and its hooks. Every other feature its list shows on is switched off. */
export const KEPT_FEATURES = ['shell_tool', 'hooks'];
/**
 * The only variables a Codex tool command gets (`shell_environment_policy.include_only`). A test that needs another must set it
 * itself. Codex applies `set` before it filters (protocol/src/shell_environment.rs `populate_env`), so `toolSet`'s names are here too.
 */
export const TOOL_ENV = ['PATH', 'HOME', 'LANG', 'TERM', 'TMPDIR', 'SHELL', 'USER', 'CI', 'ZDOTDIR', 'BASH_ENV', 'ENV'];
/**
 * What a Codex tool command's environment is given (`shell_environment_policy.set`): `CI=1`, and no start file for the shell that runs
 * it: zsh reads `$ZDOTDIR/.zshenv` (drover's empty folder) even with `-c`, bash `$BASH_ENV`, sh `$ENV`. With `allow_login_shell = false`
 * that shell is never a login shell (`<shell> -c`, not `-lc`; the model's `login` parameter is gone and `login = true` refused:
 * config/src/config_toml.rs, core/src/tools/handlers/shell/shell_command.rs, unified_exec.rs). Pinned in drover's `config.toml`.
 */
const toolSet = (state: string): Record<string, string> => ({ CI: '1', ZDOTDIR: noStartFiles(state), BASH_ENV: '', ENV: '' });
/**
 * herdr's own variables, as herdr 0.9.5 sets them in a pane (its binary, and `env` in a pane of the
 * test session) and as it reads them: its socket takes commands for any pane and has no key. A fixed
 * list, because a daemon started outside herdr has none of them while the agent's pane has them all.
 */
const HERDR_VARS = ['HERDR_BIN_PATH', 'HERDR_CLIENT_SOCKET_PATH', 'HERDR_CONFIG_PATH', 'HERDR_ENV', 'HERDR_PANE_ID', 'HERDR_PANE_RUNTIME_ID', 'HERDR_SESSION', 'HERDR_SOCKET_PATH', 'HERDR_TAB_ID', 'HERDR_WORKSPACE_ID'];
/** Every `CODEX_EXEC_SERVER_*` variable Codex 0.145.0 reads (exec-server/src/environment.rs). */
const EXEC_SERVER_VARS = ['CODEX_EXEC_SERVER_URL', 'CODEX_EXEC_SERVER_NOISE_REGISTRY_URL', 'CODEX_EXEC_SERVER_NOISE_ENVIRONMENT_ID', 'CODEX_EXEC_SERVER_NOISE_AUTH_TOKEN', 'CODEX_EXEC_SERVER_NOISE_CHATGPT_ACCOUNT_ID'];
/**
 * Paths written into an agent's settings hold only these: letters, digits, space and `._+@,=:~/-`.
 * Anything else Claude Code's rule or pattern syntax might read as more than itself, and a control
 * character (DEL included) is no TOML Codex reads.
 */
const PLAIN = /^[\p{L}\p{N} ._+@,=:~/-]+$/u;

const oddPath = (paths: string[]): string | undefined => paths.find(p => !PLAIN.test(p));
const ODD = (path: string): string => `drover cannot write an agent's settings for the path ${path}: it holds a character other than letters, digits, space and ._+@,=:~/-. Move or rename it (for the state directory: set DROVER_STATE_DIR)`;
/**
 * The paths a Claude Code launch writes into its settings that are known before any ticket starts.
 * One list for `ticket start` (`preflight`) and for the launch (`claude`), so what the launch would
 * refuse is refused when the ticket starts.
 */
const knownPaths = (i: Pick<LaunchInput, 'stateDir' | 'home' | 'agentHome' | 'mains' | 'bun' | 'hook'>): string[] => [i.stateDir, i.home, i.agentHome, ...i.mains, i.bun, i.hook];
/** Other tickets' worktrees as the store has them: read-denied to a Claude Code agent. One list for `ticket start` and the launch. */
export const otherWorktrees = (repo: Pick<Repo, 'listTickets' | 'worktreesFor'>, key: string): string[] =>
  repo.listTickets().filter(t => t.key !== key).flatMap(t => repo.worktreesFor(t.key).map(w => w.path));
const OTHER = (path: string): string => `another ticket's worktree ${path} holds a character other than letters, digits, space and ._+@,=:~/-, so drover cannot write it into a Claude Code agent's read denials: remove that worktree once its ticket no longer needs it`;
const within = (dir: string, path: string): boolean => path === dir || path.startsWith(dir.endsWith(sep) ? dir : dir + sep);

type Table = Record<string, unknown>;
const isTable = (v: unknown): v is Table => typeof v === 'object' && v !== null && !Array.isArray(v);
/**
 * A TOML string. Every control character, DEL and the two line separators as `\uXXXX`: TOML forbids
 * the first two raw, Bun's reader fails on the separators, and it reads `\t` as a form feed and `\f`
 * as a tab, so no short escape is written.
 */
const tomlString = (s: string): string => `"${s.replace(/[\u0000-\u001f\u007f\u2028\u2029"\\]/g, c => (c === '"' || c === '\\' ? `\\${c}` : `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`))}"`;
const tomlValue = (v: unknown): string => (typeof v === 'string' ? tomlString(v) : typeof v === 'number' || typeof v === 'boolean' ? String(v)
  : Array.isArray(v) ? `[${v.map(tomlValue).join(', ')}]` : `{ ${Object.entries(v as Table).map(([k, x]) => `${tomlString(k)} = ${tomlValue(x)}`).join(', ')} }`);
/** `table` as TOML, as Bun read it: tables as `[a."b"]` sections, the rest inline, every key quoted. */
function toml(table: Table, path: string[] = []): string {
  const entries = Object.entries(table);
  const own = entries.filter(([, v]) => !isTable(v));
  const sub = entries.filter(([, v]) => isTable(v));
  const head = path.length && (own.length || !sub.length) ? `\n[${path.map(tomlString).join('.')}]\n` : '';
  return head + own.map(([k, v]) => `${tomlString(k)} = ${tomlValue(v)}\n`).join('') + sub.map(([k, v]) => toml(v as Table, [...path, k])).join('');
}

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
    return path; // not there: nothing to spell
  }
}

/** The secret patterns as paths: anywhere below each worktree and main checkout, and anywhere below the home folder but for `READ_BY_GIT`. */
function secretPaths(i: LaunchInput): { deny: string[]; allow: string[] } {
  const below = SECRETS.filter(p => p.startsWith('**/'));
  const trees = [...i.worktrees.map(w => w.path), ...i.mains, ...(i.vault === undefined ? [] : [i.vault])].filter(dir => !within(i.home, dir)); // one below the home folder is covered there
  const deny = [
    ...trees.flatMap(dir => below.map(p => `${dir}/${p}`)),
    ...below.filter(p => !READ_BY_GIT.includes(p)).flatMap(p => [onDisk(`${i.home}/${p.slice(3)}`), `${i.home}/${p}`]),
    ...SECRETS.filter(p => !p.startsWith('**/')).map(p => `/${p}`),
  ];
  // The example files a `.env.*` rule would take with it: readable again, as the policy has them.
  const allow = [...trees, i.home].flatMap(dir => NOT_SECRET.map(name => `${dir}/**/${name}`));
  return { deny: [...new Set(deny)], allow };
}

/**
 * What a keeper seat may not write in the vault it keeps, as sandbox paths (`deny`) and as paths for Edit rules (`edit`): every `.git`
 * (a repository inside would bring its own hooks and filters), a file named `HEAD` (with it a folder passes for a git directory) and
 * a `.gitignore` (it decides what drover's commit and check see), every dot file and dot folder (where the owner's own tools keep what
 * they run), the names an agent's program loads, the secret-named files, and what
 * its owner has uncommitted. Neither list reads a name that holds more than plain characters as that name: such a path is denied to the
 * sandbox by its nearest folder with a plain path (the vault itself at worst) and is in no Edit rule; the hook's policy holds it exactly.
 */
function vaultDenials(i: LaunchInput): { deny: string[]; edit: string[] } {
  const vault = i.vault;
  if (vault === undefined) return { deny: [], edit: [] };
  const plainUp = (path: string): string => (PLAIN.test(path) || path === vault ? path : plainUp(dirname(path)));
  const dirty = (i.vaultDirty ?? []).map(path => path.replace(/\/+$/, ''));
  const names = ['HEAD', '.gitignore'];
  const anywhere = [...names.map(n => `${vault}/**/${n}`), ...SECRETS.filter(p => p.startsWith('**/')).map(p => `${vault}/${p}`)];
  const top = [...denyable(names.map(n => `${vault}/${n}`)), ...loadedPaths([vault])];
  return {
    deny: [...new Set([`${vault}/.git`, `${vault}/**/.git`, `${vault}/.*`, `${vault}/**/.*`, ...anywhere, ...top, ...denyable(dirty.map(plainUp))])],
    edit: [`${vault}/.git/**`, `${vault}/**/.git/**`, ...[`${vault}/.*`, `${vault}/**/.*`].flatMap(path => [path, `${path}/**`]), ...anywhere, ...names.map(n => `${vault}/${n}`), ...[...loadedPaths([vault], 'darwin'), ...dirty.filter(path => PLAIN.test(path))].flatMap(path => [path, `${path}/**`])],
  };
}

function claude(i: LaunchInput, writable: boolean): Launch {
  const state = i.stateDir;
  const seats = i.seats ?? [];
  const odd = oddPath([...knownPaths(i), i.runDir, i.ctl, i.ticketDir, ...i.worktrees.map(w => w.path), ...i.gitDirs, ...i.loaded, ...seats, ...(i.vault === undefined ? [] : [i.vault])]);
  if (odd !== undefined) throw new Error(ODD(odd));
  // Left out of the read denials it could not be written into, that worktree would be readable: refused, as `ticket start` refuses it.
  const other = oddPath(i.others);
  if (other !== undefined) throw new Error(OTHER(other));
  const secrets = secretPaths(i);
  const worktrees = i.worktrees.map(w => w.path);
  const kept = vaultDenials(i);
  // The ticket's `vault/` folder names what the vault's owner has uncommitted: read by the keeper seat (the launch with a vault) and no other agent.
  const unkept = i.vault === undefined ? [`${i.ticketDir}/vault`] : [];
  // Under test no agent reads the owner's real vault: the last read denial, a string that is never resolved (config/vault.ts).
  const guarded = underTest() ? [realVault()] : [];
  const rule = (tool: string, path: string): string => `${tool}(/${path})`; // `//`: an absolute path in a Read or Edit rule
  const hook = [{ matcher: '*', hooks: [{ type: 'command', command: '/usr/bin/env', args: hookArgv(i.runDir, i.ctl, 'claude', { bun: i.bun, hook: i.hook }).slice(1), timeout: 15, onFailure: 'block' }] }];
  const settings = {
    disableAllHooks: false,
    autoMemoryEnabled: false,
    ...CLAUDE_SYNC_OFF, // also here: this file is the daemon's alone and above the home's settings, which Claude Code itself may rewrite
    permissions: {
      defaultMode: 'dontAsk', disableBypassPermissionsMode: 'disable',
      deny: [
        'WebFetch', 'WebSearch', 'mcp__*',
        ...['human.key', 'drover.db*', 'daemon.log', 'claude-home/**', 'codex-home/**'].map(f => rule('Read', `${state}/${f}`)),
        rule('Read', `${i.ticketDir}/scopes/**`), rule('Read', `${i.ticketDir}/diffs/**`), ...unkept.map(dir => rule('Read', `${dir}/**`)), rule('Read', `${i.home}/.claude/**`), rule('Read', `${i.home}/.codex/**`), ...seats.map(dir => rule('Read', `${dir}/**`)),
        ...secrets.deny.map(p => rule('Read', p)), ...guarded.map(p => rule('Read', p)),
        rule('Edit', `${state}/human.key`), rule('Edit', `${state}/drover.db*`), rule('Edit', `${state}/runs/**`), rule('Edit', `${state}/supervisor/**`), rule('Edit', `${state}/seats/**`), rule('Edit', `${state}/claude-home/**`), rule('Edit', `${state}/codex-home/**`),
        ...TICKET_FILES.map(f => rule('Edit', `${state}/tickets/*/${f}`)),
        ...worktrees.map(w => rule('Edit', `${w}/.git`)), ...kept.edit.map(p => rule('Edit', p)),
        // The checked findings a panel keeps in its run directory, read again at the pr gate (panel.ts). Not for a seat: a reviewer's own file has that name.
        ...(seatIdOf(i.runDir) === null ? [rule('Edit', `${state}/tickets/*/*/findings.*.json`)] : []),
      ],
    },
    sandbox: {
      enabled: true, failIfUnavailable: true, allowUnsandboxedCommands: false, autoAllowBashIfSandboxed: false,
      enableWeakerNestedSandbox: false, enableWeakerNetworkIsolation: false,
      filesystem: {
        disabled: false,
        allowWrite: [i.runDir, ...(writable ? worktrees : []), ...(i.vault === undefined ? [] : [i.vault])],
        // Each worktree's `.git`: the file that names its git directory. Rewritten by a command an agent starts (a test, a build), any plain
        // git there would read a git directory, a config and its programs, of the agent's own. Codex's sandbox refuses that write by
        // itself in every writable root (0.145, probed with `codex sandbox`), and has no list to add to.
        denyWrite: [...(writable ? [] : worktrees), ...worktrees.map(w => `${w}/.git`), ...i.gitDirs, ...i.loaded, ...kept.deny],
        denyRead: [state, `${i.ticketDir}/scopes`, `${i.ticketDir}/diffs`, ...unkept, `${i.home}/.claude`, `${i.home}/.codex`, ...i.others, ...seats, ...secrets.deny, ...guarded],
        // The narrower path wins: this run's control directory and this ticket's folder, inside the state directory.
        allowRead: [i.ctl, i.ticketDir, ...secrets.allow],
      },
      network: { allowedDomains: [], allowAllUnixSockets: false, allowLocalBinding: false },
      credentials: {
        envVars: [...new Set([...HERDR_VARS, ...i.envNames.filter(n => SECRET_NAME.test(n) || n.startsWith('HERDR_'))])].filter(n => /^[A-Za-z_][A-Za-z0-9_]*$/.test(n)).sort().map(name => ({ name, mode: 'deny' })),
      },
    },
    hooks: { PreToolUse: hook, PermissionRequest: hook },
  };
  const file = join(i.ctl, 'claude-settings.json');
  return {
    // `DISABLE_AUTOUPDATER`: Claude Code would otherwise update itself from drover's pane, a global install nothing judged.
    // Its sandbox writes its working directory: a turn's is its run directory, which `allowWrite` already holds.
    cwd: i.inRunDir ? i.runDir : worktrees[0]!, env: { CLAUDE_CONFIG_DIR: i.agentHome, DISABLE_AUTOUPDATER: '1' }, files: [{ path: file, text: `${JSON.stringify(settings, null, 2)}\n` }],
    args: [
      ...(i.session === undefined ? [] : ['--resume', i.session]), // `-r, --resume [value]`: by session id (claude --help, 2.1.330)
      ...(i.persona.model === undefined ? [] : ['--model', i.persona.model]), ...(i.persona.effort === undefined ? [] : ['--effort', i.persona.effort]),
      '--permission-mode', 'dontAsk', '--settings', file, '--setting-sources', 'user', '--strict-mcp-config', '--disable-slash-commands',
    ],
  };
}

/**
 * The command line holds only what differs between runs or has no config key; every other pin is in drover's `config.toml` (`codexPins`),
 * which one Codex home gives every Codex agent drover runs, and which herdr's 1024-byte limit for a shell still starting leaves no room
 * for here (F11). Here: the persona's model and effort and the run's writable roots and hooks (`config.toml` serves other runs at the same
 * time); `--sandbox` and `--ask-for-approval`, which Codex was seen to start with and no trust dialog (V6); and the hook trust flag, which
 * has no key.
 */
function codex(i: LaunchInput, writable: boolean): Launch {
  const [first, ...others] = i.inRunDir ? [i.runDir] : i.worktrees.map(w => w.path);
  // One string, which Codex hands to the user's shell (`<shell> -c`), as a TOML string (JSON's escapes are TOML's). Its first word is an
  // absolute path, not `exec`: bash runs an imported function `BASH_FUNC_exec%%` in place of the builtin, and imports none whose name holds a `/`.
  const command = JSON.stringify(codexHookCommand(i.ctl));
  const hooks = (event: string): string[] => ['-c', `hooks.${event}=[{matcher="*",hooks=[{type="command",command=${command},timeout=15}]}]`];
  return {
    // What a shell reads before that command: zsh `$ZDOTDIR/.zshenv` (an empty folder of drover's), bash `$BASH_ENV`, sh `$ENV` (none),
    // and bash's `SHELLOPTS`/`PS4` (empty). The exec-server names, empty, which Codex counts as unset: set, they make Codex run commands
    // through a remote exec server, outside drover's sandbox (exec-server/src/environment.rs, environment_provider.rs).
    cwd: first!, env: { CODEX_HOME: i.agentHome, ZDOTDIR: noStartFiles(i.stateDir), BASH_ENV: '', ENV: '', SHELLOPTS: '', PS4: '', ...Object.fromEntries(EXEC_SERVER_VARS.map(n => [n, ''])) },
    files: [{ path: codexHookFile(i.ctl), text: hookScript(i.runDir, i.ctl, { bun: i.bun, hook: i.hook }) }],
    args: [
      // `codex resume [OPTIONS] [SESSION_ID]`, which takes every option below (codex resume --help, 0.145.0): the subcommand comes first.
      ...(i.session === undefined ? [] : ['resume', i.session]),
      ...(i.persona.model === undefined ? [] : ['--model', i.persona.model]),
      ...(i.persona.effort === undefined ? [] : ['-c', `model_reasoning_effort=${JSON.stringify(i.persona.effort)}`]),
      // The workspace root, which the sandbox lets commands write, is the first worktree whatever directory the pane's shell ended up in;
      // for a turn it is its run directory, and with `writable_roots` empty (`codexPins`) and no `--add-dir` the only place it may write.
      '--cd', first!, '--sandbox', 'workspace-write', '--ask-for-approval', 'never',
      ...(i.inRunDir ? [] : ['--add-dir', i.runDir]), ...(writable ? others : []).flatMap(w => ['--add-dir', w]),
      ...hooks('PreToolUse'), ...hooks('PermissionRequest'),
      // Lets Codex run the hook defined on this command line without a review step nobody is there to make; it switches no check off.
      '--dangerously-bypass-hook-trust',
    ],
  };
}

/** A session to resume is a UUID by pattern or nothing: refused before it is an argument or anything is written. */
function vetSession(session: string | undefined): void {
  if (session !== undefined && !UUID.test(session)) throw new Error('not a session id: drover resumes only a session it recorded itself, a UUID');
}

/** The arguments, environment and files for one agent of `persona`, started in `cwd`, the first worktree. `opencode` and `cursor` get none (read-only personas only: persona.ts). */
export function launch(input: LaunchInput): Launch {
  // Under test a vault lies under a temp root, or nothing is launched on it: judged as a string (config/vault.ts), whatever the seat's start already found.
  const problem = input.vault === undefined ? null : vaultTempProblem(input.vault);
  if (problem !== null) throw new Error(problem);
  vetSession(input.session);
  const writable = input.persona.can.some(p => WRITES.includes(p));
  if (input.persona.agent === 'claude') return claude(input, writable);
  if (input.persona.agent === 'codex') return codex(input, writable);
  return { cwd: input.inRunDir ? input.runDir : input.worktrees[0]!.path, args: [], env: {}, files: [] };
}

// ---- the agents' homes ----

export interface Homes { claude: string; codex: string }
export const agentHomes = (state: string = stateDir()): Homes => ({ claude: join(state, 'claude-home'), codex: join(state, 'codex-home') });
/** The `ZDOTDIR` of a Codex agent's pane: an empty folder of drover's, which nobody may write (0500), so zsh reads no start file of the user's or anyone's. */
export const noStartFiles = (state: string = stateDir()): string => join(state, 'no-start-files');

/** Where the user's own Codex keeps its login when it keeps it in a file. */
export const codexLogin = (): string => join(homedir(), '.codex', 'auth.json');

/**
 * What drover keeps of a Codex `config.toml` it finds in its Codex home, each only with the type
 * Codex writes it with (core/src/config/edit.rs, config_toml.rs): notices seen, model choices and
 * display settings. Everything else is dropped, whoever wrote it.
 */
const CODEX_KEPT = new Map<string, (v: unknown) => boolean>([
  ...['model', 'model_reasoning_effort', 'service_tier', 'personality'].map(k => [k, (v: unknown) => typeof v === 'string'] as const),
  ...['notice', 'tui', 'tool_suggest'].map(k => [k, isTable] as const),
]);
/**
 * What Codex loads from its home beside `config.toml` and `auth.json`, and Claude Code from its
 * configuration folder beside `settings.json`, `.claude.json` and its session records. drover writes
 * none of them; any found is removed before an agent of that kind starts. Codex 0.145: `.env` (into
 * its own environment, which its hooks inherit: arg0/src/lib.rs `load_dotenv`), `environments.toml`
 * (where and through which program commands run: exec-server/src/environment_toml.rs), `agents`
 * (subagent roles: core/src/config/agent_roles.rs), `models_cache.json` (model metadata, tools among
 * it, fetched again when missing), `cloud-config-bundle-cache.json` (a cached cloud config bundle,
 * whose signing key is in Codex's source: its config and requirements layers, hooks and MCP servers
 * among them, would load below `config.toml`: cloud-config/src/cache.rs, config/src/loader/mod.rs),
 * instructions, command rules, hooks, skills, prompts, plugins, and `version.json` (the latest release
 * it found, which brings up its update dialog at startup: tui/src/updates.rs, updates_cache.rs), and
 * `cache` (what its app tools cached, filled when features are on).
 * Claude Code 2.1.328 (the `claude-directory` page): instructions, rules, subagents and their
 * memory, commands, skills, workflows, output styles, plugins, hooks, key bindings, themes,
 * `remote-settings.json`, a cached copy of server-managed settings it fetches again, and `dev-mods`
 * (mods, which can approve a call drover's hook denied).
 */
const FOREIGN = {
  codex: ['.env', 'environments.toml', 'agents', 'models_cache.json', 'cloud-config-bundle-cache.json', 'hooks.json', 'rules', 'AGENTS.md', 'AGENTS.override.md', 'skills', 'prompts', 'plugins', 'version.json', 'cache'],
  claude: ['CLAUDE.md', 'rules', 'agents', 'agent-memory', 'commands', 'skills', 'workflows', 'output-styles', 'plugins', 'hooks', 'keybindings.json', 'themes', 'remote-settings.json', 'dev-mods'],
};
const MAX_CONFIG = 1024 * 1024;

/**
 * What drover's `config.toml` pins for every Codex agent, whatever a found file said: no network, the temp directories not writable, no
 * writable root but those the command line adds (`--add-dir`), no web search, no notify program, no update check (with a newer release
 * known, Codex opens on an update dialog whose default runs a global install, and herdr's start fails; this key is the only switch:
 * tui/src/updates.rs, update_prompt.rs), tool commands run as `toolSet` says by a shell that is no login shell, and every feature in
 * `features` off but `KEPT_FEATURES` (`--disable <f>` is `-c features.<f>=false`: codex --help). This file is Codex's user layer, which
 * only the command line overrides: drover marks a ticket's worktrees untrusted, so Codex reads no project layer above it.
 */
const codexPins = (state: string, features: string[]): Table => ({
  allow_login_shell: false,
  check_for_update_on_startup: false,
  notify: [],
  web_search: 'disabled',
  features: Object.fromEntries([...new Set(features)].filter(f => !KEPT_FEATURES.includes(f)).sort().map(f => [f, false])),
  sandbox_workspace_write: { network_access: false, exclude_tmpdir_env_var: true, exclude_slash_tmp: true, writable_roots: [] },
  shell_environment_policy: { include_only: TOOL_ENV, set: toolSet(state) },
  // Codex reads skills from the user's `~/.agents/skills` and installs a bundled set at every start: neither reaches a drover agent.
  skills: { include_instructions: false, bundled: { enabled: false } },
});

/**
 * Writes one of drover's files in its homes, private: whatever stands at `file` and is not a regular
 * file (a link, a FIFO, a folder) is removed first, never followed or read; the text goes into a new
 * file under a name nobody can guess and is renamed into place.
 */
function putFile(file: string, text: string): void {
  if (lstatSync(file, { throwIfNoEntry: false })?.isFile() === false) rmSync(file, { recursive: true, force: true });
  writeAtomic(file, text, 0o600);
}

/**
 * The user settings of drover's Claude Code home, the one settings file `--setting-sources user` reads there. Its two keys are the
 * documented switches (Claude Code's skills page, "Where synced skills load", and its plugins-for-organizations page) that stop Claude Code
 * downloading the skills and plugins of the claude.ai account drover's login is for into this home (`skills/synced`, `plugins/synced`)
 * and loading them. Not seen with a real agent yet: `sweepClaudeHome` and the first-call look at the record (daemon/agents.ts) hold either way.
 */
const CLAUDE_SYNC_OFF = { syncClaudeAiSkills: false, syncClaudeAiPlugins: false };
const CLAUDE_HOME_SETTINGS = `${JSON.stringify(CLAUDE_SYNC_OFF)}\n`;

/** Removes what `FOREIGN` names from the home `dir` of `kind`, and returns the paths it removed. */
function sweep(dir: string, kind: keyof typeof FOREIGN): string[] {
  const removed: string[] = [];
  for (const name of FOREIGN[kind]) {
    const path = join(dir, name);
    if (lstatSync(path, { throwIfNoEntry: false }) === undefined) continue;
    rmSync(path, { recursive: true, force: true }); // a link is removed, not what it leads to
    removed.push(path);
  }
  return removed;
}

/**
 * Once a Claude Code agent shows its input box, before it is typed anything: Claude Code 2.1.330 makes `skills`, `plugins` and
 * `dev-mods` again in its home while it starts, after `prepareHomes` removed them. They are removed again; what was removed is returned,
 * with what could not be. Its download runs in the background and may bring them back after this.
 */
export async function sweepClaudeHome(state: string = stateDir()): Promise<string[]> {
  const dir = agentHomes(state).claude;
  const each: (string | undefined)[] = []; // in the list's order, whichever removal ends first
  // Not `rmSync`: Claude Code may still be downloading into these folders, and a removal that meets a writer waits for it (seconds, seen):
  // the daemon's thread is not held, and what is not gone in `SWEEP_MS` is said, not waited for.
  const all = Promise.all(FOREIGN.claude.map(async (name, i) => {
    const path = join(dir, name);
    if (lstatSync(path, { throwIfNoEntry: false }) === undefined) return;
    each[i] = await rm(path, { recursive: true, force: true }).then(() => path, e => `${path} (not removed: ${e instanceof Error ? e.message : String(e)})`);
  }));
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = await Promise.race([all.then(() => false), new Promise<boolean>(done => (timer = setTimeout(() => done(true), SWEEP_MS)))]);
  clearTimeout(timer);
  const said = each.filter(p => p !== undefined);
  return late ? [...said, `(not all removed within ${SWEEP_MS / 1000} s)`] : said;
}
const SWEEP_MS = 3000;

/**
 * Makes drover's home for the agent kinds in `kinds` (0700, in the state directory: daemon-only, in no
 * sandbox write list) and returns, as `removed`, the paths it took out of them (`FOREIGN`). A home that
 * is not a folder of its own in the state directory (a link, say) is refused: nothing is written or
 * removed through it. Every file drover writes there is written by `putFile`. Claude Code's holds an
 * `settings.json` of drover's (`CLAUDE_HOME_SETTINGS`), written again each time; Claude Code itself keeps its login, its trust
 * records and its session records there. Codex's holds a `config.toml` of drover's and `auth.json` as
 * a link to the user's own login file (`login`), so no secret is copied; a regular file found there
 * (Codex wrote one) is kept, mode 0600. The `config.toml` is rebuilt each time from an allow-list:
 * drover's `cli_auth_credentials_store`, its pins (`codexPins`) and `trust_level = "untrusted"` for every path in `projects` (a
 * ticket's worktrees), so Codex skips a project's own `.codex/` settings, hooks and rules; from the
 * file found, if it is a regular file Bun reads as TOML, `CODEX_KEPT`, the `trust_level` of other
 * folders, but an `untrusted` one whose folder is gone or that is a supervisor turn's or a seat's whose turn or seat is gone, and every feature it switches off. It is written whenever its bytes differ from
 * that text. For Codex also the empty folder `noStartFiles`, made anew each time. `features`: what `codex features list` shows on.
 */
export function prepareHomes(kinds: AgentKind[], projects: string[] = [], state: string = stateDir(), login: string = codexLogin(), features: string[] = []): Homes & { removed: string[] } {
  const homes = agentHomes(state);
  const removed: string[] = [];
  const make = (dir: string, kind: keyof typeof FOREIGN): void => {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (lstatSync(dir).isSymbolicLink() || realpathSync(dir) !== join(realpathSync(state), basename(dir))) throw new Error(`${dir} is not a folder of drover's own in its state directory: remove it, and drover makes it again`);
    chmodSync(dir, 0o700);
    removed.push(...sweep(dir, kind));
  };
  if (kinds.includes('claude')) {
    make(homes.claude, 'claude');
    putFile(join(homes.claude, 'settings.json'), CLAUDE_HOME_SETTINGS);
  }
  if (!kinds.includes('codex')) return { ...homes, removed };
  make(homes.codex, 'codex');
  const empty = noStartFiles(state);
  if (lstatSync(empty, { throwIfNoEntry: false })?.isDirectory()) chmodSync(empty, 0o700);
  rmSync(empty, { recursive: true, force: true }); // a link is removed, not what it leads to
  mkdirSync(empty, { mode: 0o500 });
  const file = join(homes.codex, 'config.toml');
  const found = lstatSync(file, { throwIfNoEntry: false })?.isFile() ? readRegular(file, MAX_CONFIG) : null;
  let had: Table | null = null;
  try {
    had = found === null ? null : (Bun.TOML.parse(found) as Table);
  } catch { /* no TOML Bun reads: drover's keys alone */ }
  const MARK = { trust_level: 'untrusted' };
  // A supervisor turn's directory (`<state>/tickets/<key>/sup-<n>`, launch with `inRunDir`) stays with its ticket's folder; its mark goes
  // once the turn is gone: its control directory removed (the agent channel does, shortly after the turn ends). A seat's (`seat-<n>`) likewise.
  const tickets = join(realpathSync(state), 'tickets');
  const turnGone = (p: string): boolean => dirname(dirname(p)) === tickets && ownerGone(p, state);
  // In the order found, so that a launch that changes nothing writes the same bytes.
  const marks = Object.entries(isTable(had?.projects) ? had.projects : {}).flatMap(([p, v]) => {
    if (projects.includes(p)) return [[p, MARK] as const];
    const level = isTable(v) ? v.trust_level : undefined;
    const keep = (level === 'trusted' || level === 'untrusted') && (level === 'trusted' || (existsSync(p) && !turnGone(p)));
    return keep ? [[p, { trust_level: level }] as const] : [];
  });
  // Kept switched off: `codex features list` reads this file, so a feature switched off here no longer shows on, and a launch that
  // dropped it would switch it on again for every Codex agent that starts after.
  const wasOff = Object.entries(isTable(had?.features) ? had.features : {}).flatMap(([f, v]) => (v === false ? [f] : []));
  const want: Table = {
    ...Object.fromEntries(Object.entries(had ?? {}).filter(([k, v]) => CODEX_KEPT.get(k)?.(v) === true)),
    cli_auth_credentials_store: 'file',
    ...codexPins(realpathSync(state), [...wasOff, ...features]),
    projects: Object.fromEntries([...marks, ...projects.map(p => [p, MARK] as const)]),
  };
  if (!Object.keys(want.projects as Table).length) delete want.projects;
  const text = `# Written by drover for the Codex agents it starts; not your own Codex settings. Rebuilt at every launch: only notices, model and display choices, other folders' trust levels and features switched off are kept.\n${toml(want)}`;
  if (found !== text) putFile(file, text);
  const link = join(homes.codex, 'auth.json');
  const st = lstatSync(link, { throwIfNoEntry: false });
  if (st?.isFile()) chmodSync(link, 0o600);
  else if (!st?.isSymbolicLink() || readlinkSync(link) !== login) {
    rmSync(link, { recursive: true, force: true });
    symlinkSync(login, link);
  }
  return { ...homes, removed };
}

/** Whether `path` is by its name a supervisor turn's directory (`sup-<n>`) or a seat's (`seat-<n>`) whose control directory is gone: the turn or seat is. */
function ownerGone(path: string, state: string): boolean {
  const [turn, seat] = [turnIdOf(path), seatIdOf(path)];
  return (turn !== null && !existsSync(turnCtl(turn, state))) || (seat !== null && !existsSync(seatCtl(seat, state)));
}

/** Claude Code's own record in drover's folder for it: its login state, trust records and more, which Claude Code itself rewrites. */
const CLAUDE_STATE_MAX = 16 * 1024 * 1024;

/**
 * Records in drover's Claude Code folder (`<state>/claude-home/.claude.json`, never the user's own) that
 * Claude Code may trust the supervisor turn directory `dir` (its real path), as accepting its trust
 * dialog there would: `projects[<dir>].hasTrustDialogAccepted = true`. The folder holds only drover's
 * files, so trusting it is drover's call, unlike a repository's. The marks of turns and seats that are gone (their
 * control directory removed) are taken out at the same write. Read, changed and written whole (a new
 * file renamed into place) in one synchronous step, so no other write of the daemon comes between.
 * Nothing is written when the file is not there yet or is no regular JSON file of an object, and why is
 * returned (else null): Claude Code then shows its dialog, which the launch finds on screen and refuses
 * (`notReady`, engine/launching.ts). A Claude Code session that rewrites the file meanwhile may drop the
 * mark the same way. The file's content is never in what is returned.
 */
export function trustTurnDir(dir: string, state: string = stateDir()): string | null {
  const file = join(agentHomes(state).claude, '.claude.json');
  try {
    lstatSync(file);
  } catch {
    return `${file} is missing (log in for drover first: CLAUDE_CONFIG_DIR=${quote(agentHomes(state).claude)} claude auth login)`;
  }
  const found = readRegular(file, CLAUDE_STATE_MAX);
  if (found === null) return `${file} is not a regular file or is over 16 MiB`;
  let had: unknown;
  try {
    had = JSON.parse(found);
  } catch {
    return `${file} is not JSON`;
  }
  if (!isTable(had)) return `${file} is not a JSON object`;
  const tickets = join(realpathSync(state), 'tickets');
  const projects = Object.fromEntries(Object.entries(isTable(had.projects) ? had.projects : {}).filter(([p]) => dirname(dirname(p)) !== tickets || !ownerGone(p, state)));
  const real = realpathSync(dir);
  projects[real] = { ...(isTable(projects[real]) ? projects[real] : {}), hasTrustDialogAccepted: true };
  writeAtomic(file, `${JSON.stringify({ ...had, projects }, null, 2)}\n`, 0o600);
  return null;
}

const NO_CODEX_LOGIN = (home: string): string => `codex is not logged in for drover, which reads your Codex login from the file ~/.codex/auth.json through a link in ${home}: run codex login. `
  + 'If `codex login status` already says you are logged in, your login is kept in the system keyring: set cli_auth_credentials_store = "file" in ~/.codex/config.toml and run codex login again';

/**
 * `launch` for a stage run, a supervisor turn or a seat on this machine, every path by its real path, its files
 * written into its control directory `ctl` (daemon-only: `ctlDir` of a run, `turnCtl` of a turn, `seatCtl` of a seat).
 * `features`: as `codex features list` gave them just before.
 * `removed`: what `prepareHomes` took out of the agent's home. `inRunDir`: a supervisor turn's or a seat's;
 * `seats`: the ticket's other seat directories, for a seat (`LaunchInput`). `session`: as `LaunchInput`'s; one that is no UUID is refused
 * before a home is made or a file written.
 */
/** A keeper seat's vault by its real path, and its owner's uncommitted paths (given from the vault's top) under it. Judged as a string first: under test nothing asks the disk about a vault outside the temp roots. */
function vaultOf(o: { vault?: string; vaultDirty?: string[] }): Pick<LaunchInput, 'vault' | 'vaultDirty'> {
  if (o.vault === undefined) return {};
  const problem = vaultTempProblem(o.vault);
  if (problem !== null) throw new Error(problem);
  const vault = realpathSync(o.vault);
  return { vault, vaultDirty: (o.vaultDirty ?? []).map(rel => join(vault, rel)) };
}

export async function prepareLaunch(o: {
  persona: Persona; ctl: string; runDir: string; ticketDir: string; worktrees: Worktree[]; mains: Record<string, string>; others: string[]; git: GitReader; features: string[];
  inRunDir?: boolean; seats?: string[]; session?: string; vault?: string; vaultDirty?: string[];
}): Promise<Launch & { removed: string[] }> {
  vetSession(o.session);
  const kind = o.persona.agent;
  const worktrees = o.worktrees.map(w => ({ repo: w.repo, path: realpathSync(w.path) }));
  // herdr names the worktrees: refused before they go into Codex's config or Claude Code's settings, by the rule the other paths meet.
  const odd = kind === 'codex' || kind === 'claude' ? oddPath(worktrees.map(w => w.path)) : undefined;
  if (odd !== undefined) throw new Error(ODD(odd));
  // Marked untrusted for Codex, so it reads no project layer from them: the worktrees, and a turn's run directory, where it starts.
  const projects = [...worktrees.map(w => w.path), ...(o.inRunDir ? [realpathSync(o.runDir)] : [])];
  const homes = prepareHomes(kind === 'codex' || kind === 'claude' ? [kind] : [], projects, stateDir(), codexLogin(), o.features);
  if (kind === 'codex' && !existsSync(join(homes.codex, 'auth.json'))) throw new Error(NO_CODEX_LOGIN(homes.codex)); // logged out since the ticket started: the link leads nowhere
  const gitDirs: string[] = [];
  for (const w of o.worktrees) {
    const own = await o.git.gitDir(o.mains[w.repo]!, w.path);
    if (own === null) throw new Error(`the git directory of the worktree for ${w.repo} cannot be found, or is not the repository's own`);
    let common: string | null = null;
    try {
      common = resolve(own, readFileSync(join(own, 'commondir'), 'utf8').trim());
    } catch { /* the main checkout itself: its git directory is the shared one */ }
    // What git names exists; a path that does not is no directory a command could write.
    for (const dir of [own, ...(common === null ? [] : [common])]) gitDirs.push(existsSync(dir) ? realpathSync(dir) : dir);
  }
  const made = launch({
    persona: o.persona, inRunDir: o.inRunDir, session: o.session, ...vaultOf(o), runDir: realpathSync(o.runDir), ctl: realpathSync(o.ctl), stateDir: realpathSync(stateDir()), ticketDir: realpathSync(o.ticketDir),
    home: realpathSync(homedir()), agentHome: kind === 'codex' ? realpathSync(homes.codex) : kind === 'claude' ? realpathSync(homes.claude) : '',
    worktrees, gitDirs: [...new Set(gitDirs)], loaded: loadedPaths(worktrees.map(w => w.path)),
    mains: Object.values(o.mains).map(m => realpathSync(m)), others: o.others.flatMap(p => (existsSync(p) ? [realpathSync(p)] : [])),
    features: o.features, envNames: Object.keys(process.env), bun: process.execPath, hook: HOOK,
    // Each in the ticket folder under its own name, whether it is there yet (a queued seat's is made when it starts) or not. Off macOS only
    // those that exist, as for `loadedPaths`: a denial of a missing path leaves a file behind there.
    seats: (o.seats ?? []).map(dir => join(realpathSync(o.ticketDir), basename(dir))).filter(dir => process.platform === 'darwin' || existsSync(dir)),
  });
  for (const f of made.files) {
    writeAtomic(f.path, f.text, 0o600);
    if (readRegular(f.path, MAX_CONFIG) !== f.text) throw new Error(`drover could not write ${f.path} whole`);
  }
  return { ...made, removed: homes.removed };
}

// ---- before a ticket with real agents starts ----

export interface Probe {
  which(bin: string): string | null;
  /** `<bin> --version` as `1.2.3`, null when it cannot be read. */
  version(bin: string): Promise<string | null>;
  /** Whether the agent kind is logged in as drover starts it: with `home` as its home. */
  loggedIn(kind: 'claude' | 'codex', home: string): Promise<boolean>;
  /** The top of the git checkout that holds `repoPath`. */
  topLevel(repoPath: string): string | null;
  /** Whether Claude Code, with `home` as its settings folder, was told to trust `topLevel`. */
  claudeTrusted(topLevel: string, home: string): boolean;
  exists(path: string): boolean;
  /** A variable of the daemon's own environment. */
  env(name: string): string | undefined;
  /** The Codex features that are on with `home` as its home; null when they cannot be listed. */
  codexFeatures(home: string): Promise<string[] | null>;
  /** The real paths of `$TMPDIR`, `/tmp` and the system's temp directory. */
  tempRoots(): string[];
  /** The login shell the user database gives the daemon's account (Codex runs its hooks with it); null when it cannot be read. */
  accountShell(): Promise<string | null>;
}

const FLOORS = { claude: '2.1.295', codex: '0.145.0' } as const; // `onFailure: "block"`; the version the Codex facts were read from
const older = (a: string, b: string): boolean => {
  const [x, y] = [a, b].map(v => v.split('.').map(Number));
  for (let k = 0; k < 3; k++) if (x![k] !== y![k]) return (x![k] ?? 0) < (y![k] ?? 0);
  return false;
};

/** What a drover agent that is not in drover's home was started with; said at `ticket start` and when a hook call shows it (daemon/agents.ts). */
export const MISPLACED = 'the agent is not running in drover\'s own configuration directory: check your shell start files for CODEX_HOME / CLAUDE_CONFIG_DIR, or an alias or function named codex / claude';

const NOT_ZSH = (account: string | null, pane: string | undefined): string => `Codex agents run only where both your account's shell (${account ?? 'unreadable'}) and the shell herdr starts their pane with, the daemon's SHELL (${pane ?? 'unset'}), are zsh: `
  + 'Codex runs drover\'s hook through those shells, and bash and sh obey BASH_ENV, SHELLOPTS and PS4 and read start files that can run code before that hook, which drover cannot stop; '
  + 'make zsh your login shell (chsh -s /bin/zsh) and start herdr\'s server and the drover daemon with SHELL set to it, or give the stage to a claude persona';

/** The real agent kinds that own a stage of the flow, review it in a panel (`owners`) or judge it, are its supervisor, or are named by the `review` block. */
export const kindsOf = (config: ProjectConfig): AgentKind[] => [...new Set([
  ...config.stages.flatMap(s => [...(s.owner === undefined || s.owner === 'human' ? [] : [s.owner]), ...(s.owners ?? []), ...(s.judge === undefined ? [] : [s.judge])]),
  ...(config.supervisor === undefined ? [] : [config.supervisor]),
  ...(config.review === undefined ? [] : [...config.review.owners, config.review.brief]),
].map(name => config.personas[name]?.agent).filter((k): k is AgentKind => k !== undefined && k !== 'fake'))];

/**
 * Every reason a ticket of this project cannot run its real agents here; empty when there is none.
 * Fake personas and human stages need nothing. `homes`: drover's homes for the agents (`prepareHomes`);
 * `others`: other tickets' worktrees (`otherWorktrees`). The version is read from the program the
 * daemon finds; the pane starts the one its own shell finds.
 */
export async function preflight(config: ProjectConfig, probe: Probe, stateDir: string, homes: Homes, others: string[] = []): Promise<string[]> {
  const kinds = kindsOf(config);
  const problems: string[] = [];
  const repos = Object.values(config.repos);
  for (const kind of ['claude', 'codex'] as const) {
    if (!kinds.includes(kind)) continue;
    // What the daemon has, a pane's shell most likely has too, and there it would override what drover sets on the pane.
    const name = kind === 'claude' ? 'CLAUDE_CONFIG_DIR' : 'CODEX_HOME';
    if (probe.env(name) !== undefined) problems.push(`${name} is set in the daemon's environment: ${MISPLACED}`);
    if (probe.which(kind) === null) {
      problems.push(`${kind} is not installed (no ${kind} on PATH)`);
      continue;
    }
    const version = await probe.version(kind);
    if (version === null) problems.push(`the version of ${kind} could not be read (${kind} --version)`);
    else if (older(version, FLOORS[kind])) problems.push(`${kind} ${version} is older than ${FLOORS[kind]}`);
    if (kind === 'codex' && !probe.exists(codexLogin())) problems.push(NO_CODEX_LOGIN(homes.codex));
    else if (!(await probe.loggedIn(kind, homes[kind]))) {
      problems.push(kind === 'claude'
        ? `Claude Code is not logged in for drover, whose agents use a Claude Code folder of their own: run CLAUDE_CONFIG_DIR=${quote(homes.claude)} claude auth login`
        : `codex does not accept the login in ~/.codex/auth.json (codex login status, with drover's Codex home ${homes.codex}): run codex login`);
    }
    if (kind === 'codex' && (await probe.codexFeatures(homes.codex)) === null) problems.push('codex features list could not be read, so drover cannot switch off the Codex tools that run outside the sandbox');
    if (kind === 'codex') {
      // Codex runs drover's hook with the account's shell, inside the pane herdr starts with its server's `SHELL`. herdr gives no way to read
      // that, so the daemon's `SHELL` stands in for it (README: start both with zsh); a herdr server started with another is not caught. An account shell that is
      // no file Codex replaces with another (shell-command/src/shell_detect.rs: `which zsh`, `/bin/zsh`, then bash on Linux): refused.
      const account = await probe.accountShell();
      const pane = probe.env('SHELL');
      const zsh = (s: string | null | undefined): boolean => s !== null && s !== undefined && basename(s) === 'zsh';
      if (!zsh(account) || !probe.exists(account!) || !zsh(pane)) problems.push(NOT_ZSH(account === null || probe.exists(account) ? account : `${account}, no such file`, pane));
    }
    for (const repo of repos) {
      if (kind === 'claude') {
        const top = probe.topLevel(repo);
        if (top === null) problems.push(`${repo} is not in a git checkout`);
        else if (!probe.claudeTrusted(top, homes.claude)) problems.push(`Claude Code has not been trusted in ${top} for drover: run CLAUDE_CONFIG_DIR=${quote(homes.claude)} claude there once and accept the dialog`);
      } else {
        // Codex loads a project's `.codex/` (settings, hooks, command rules that run outside its sandbox) and `.agents/`; drover cannot keep it from doing so.
        for (const f of ['.codex', '.agents']) {
          if (probe.exists(join(repo, f))) problems.push(`${join(repo, f)}: a Codex agent would load this project folder, and drover cannot keep it from that; remove it, or give the stage to a claude persona`);
        }
      }
    }
  }
  // Known now, so said now and not when a stage starts, as the launch gives them (real paths): the paths Claude Code's rules will be
  // written from, and for Codex the main checkouts, whose names herdr gives the worktrees a Codex launch refuses an odd path of.
  const real = (p: string): string => (existsSync(p) ? realpathSync(p) : p);
  const odd = oddPath([
    ...(kinds.includes('claude') ? knownPaths({ stateDir: real(stateDir), home: real(homedir()), agentHome: real(homes.claude), mains: repos.map(real), bun: process.execPath, hook: HOOK }) : []),
    ...(kinds.includes('codex') ? repos.map(real) : []),
  ]);
  if (odd !== undefined) problems.push(ODD(odd));
  const other = kinds.includes('claude') ? oddPath(others.filter(p => existsSync(p)).map(p => realpathSync(p))) : undefined;
  if (other !== undefined) problems.push(OTHER(other));
  if (kinds.length && probe.tempRoots().some(root => within(root, existsSync(stateDir) ? realpathSync(stateDir) : stateDir))) {
    problems.push(`the drover state directory ${stateDir} is inside a temporary directory an agent sandbox can write; set DROVER_STATE_DIR elsewhere`);
  }
  return problems;
}

/** Runs a program off the daemon's thread, its output read whole; null when it fails or takes over 10 s. */
async function run(argv: string[], env: Record<string, string> = {}, cwd?: string): Promise<string | null> {
  try {
    const proc = Bun.spawn(argv, { stdout: 'pipe', stderr: 'ignore', stdin: 'ignore', env: { ...process.env, ...env }, cwd });
    const timer = setTimeout(() => proc.kill(), 10_000);
    const [out, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
    clearTimeout(timer);
    return code === 0 ? out : null;
  } catch {
    return null;
  }
}

export const realProbe: Probe = {
  which: bin => Bun.which(bin),
  version: async bin => /\d+\.\d+\.\d+/.exec((await run([bin, '--version'])) ?? '')?.[0] ?? null,
  loggedIn: async (kind, home) => {
    if (kind === 'codex') return (await run(['codex', 'login', 'status'], { CODEX_HOME: home })) !== null;
    try {
      return JSON.parse((await run(['claude', 'auth', 'status', '--json'], { CLAUDE_CONFIG_DIR: home })) ?? '').loggedIn === true;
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
  claudeTrusted: (top, home) => {
    try {
      return JSON.parse(readFileSync(join(home, '.claude.json'), 'utf8')).projects?.[top]?.hasTrustDialogAccepted === true;
    } catch {
      return false;
    }
  },
  exists: existsSync,
  env: name => process.env[name],
  // `<name>  <stage>  true|false` per line. Asked in an empty folder of drover's, in no project whose `.codex/` could change the list.
  codexFeatures: async home => {
    const cwd = join(home, 'empty');
    try {
      mkdirSync(cwd, { recursive: true, mode: 0o700 });
    } catch {
      return null;
    }
    const out = await run(['codex', 'features', 'list'], { CODEX_HOME: home }, cwd);
    const on = out?.split('\n').map(line => line.trim().split(/\s+/)).filter(w => w.length >= 3 && w.at(-1) === 'true').map(w => w[0]!);
    return on?.includes('shell_tool') && on.includes('hooks') ? on : null; // without these two drover's hook would not be called
  },
  tempRoots: () => [...new Set([process.env.TMPDIR, '/tmp', tmpdir()].flatMap(p => {
    try {
      return p ? [realpathSync(p)] : [];
    } catch {
      return [];
    }
  }))],
  // From the user database for the daemon's uid, as Codex reads it (getpwuid(getuid())), not `$SHELL` or `$USER`:
  // macOS `id -P <uid>` gives `name:pw:uid:gid:class:change:expire:gecos:home:shell`, Linux `getent passwd <uid>` `name:x:uid:gid:gecos:home:shell`.
  accountShell: async () => {
    const uid = String(process.getuid!());
    const mac = process.platform === 'darwin';
    return (await run(mac ? ['id', '-P', uid] : ['getent', 'passwd', uid]))?.trim().split(':')[mac ? 9 : 6] || null;
  },
};
