import { afterEach, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync as real, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { cliPath, ctlDir, hookArgv } from '../../src/agents/channel';
import { launch, type LaunchInput, preflight, type Probe } from '../../src/agents/launch';
import { parsePersona } from '../../src/config/persona';
import { ticketDir } from '../../src/paths';
import { NOT_SECRET, SECRET_FILES } from '../../src/policy/never';
import type { AgentKind, Persona, Power, ProjectConfig } from '../../src/types';
import { liveRun, openAsk, setup, teardown } from './helpers';

const temps: string[] = [];
afterEach(() => {
  teardown();
  for (const d of temps.splice(0)) rmSync(d, { recursive: true, force: true });
});

const persona = (agent: AgentKind, can: Power[], more: Partial<Persona> = {}): Persona => ({ name: 'p', agent, can, prompt: '', ...more });
const base: Omit<LaunchInput, 'persona'> = {
  runDir: '/s/tickets/S-1/03-build', ctl: '/s/runs/9', stateDir: '/s', ticketDir: '/s/tickets/S-1', home: '/h', bun: '/b/bun', hook: '/r/src/agents/hook.ts',
  worktrees: [{ repo: 'api', path: '/w/api' }, { repo: 'web', path: '/w/web' }],
};
const BUILDER: Power[] = ['read_code', 'edit_code', 'run_tests', 'commit'];
const READER: Power[] = ['read_code', 'comment', 'reject_stage'];
const settingsOf = (i: LaunchInput) => JSON.parse(launch(i).files[0]!.text);
/** The policy's secret patterns that hold anywhere below a folder, a brace list as one pattern per alternative. */
const BELOW = SECRET_FILES.filter(p => p.startsWith('**/')).flatMap(p => {
  const m = /^(.*)\{([^}]*)\}(.*)$/.exec(p);
  return m ? m[2]!.split(',').map(alt => `${m[1]}${alt}${m[3]}`) : [p];
});

// ---- Claude Code ----

test('claude, builder: every flag and every settings key', () => {
  const l = launch({ ...base, persona: persona('claude', BUILDER, { model: 'opus', effort: 'high' }) });
  expect(l.cwd).toBe('/w/api');
  expect(l.args).toEqual(['--model', 'opus', '--effort', 'high', '--permission-mode', 'dontAsk', '--settings', '/s/runs/9/claude-settings.json',
    '--setting-sources', 'user', '--strict-mcp-config', '--disable-slash-commands']);
  expect(l.files.map(f => f.path)).toEqual(['/s/runs/9/claude-settings.json']);
  const s = JSON.parse(l.files[0]!.text);
  expect(Object.keys(s).sort()).toEqual(['hooks', 'permissions', 'sandbox']);
  expect(Object.keys(s.sandbox).sort()).toEqual(['allowUnsandboxedCommands', 'autoAllowBashIfSandboxed', 'enabled', 'failIfUnavailable', 'filesystem', 'network']);
  expect(s.sandbox).toMatchObject({ enabled: true, failIfUnavailable: true, allowUnsandboxedCommands: false, autoAllowBashIfSandboxed: false, network: { allowedDomains: [] } });
  const fs = s.sandbox.filesystem;
  expect(Object.keys(fs).sort()).toEqual(['allowRead', 'allowWrite', 'denyRead', 'denyWrite']);
  expect(fs.allowWrite).toEqual(['/s/tickets/S-1/03-build', '/w/api', '/w/web']);
  expect(fs.denyWrite).toEqual([]);
  // What drover keeps to itself, then the secret files: below each worktree, at the top of the home folder, anywhere below it.
  const own = ['/s/human.key', '/s/drover.db', '/s/drover.db-wal', '/s/drover.db-shm', '/s/runs', '/s/tickets', '/s/tickets/S-1/scopes', '/s/tickets/S-1/diffs'];
  expect(fs.denyRead.slice(0, own.length)).toEqual(own);
  const home = BELOW.filter(p => p !== '**/.gitconfig');
  const secrets = [...new Set([
    ...['/w/api', '/w/web'].flatMap(w => BELOW.map(p => `${w}/${p}`)),
    ...home.flatMap(p => [`/h/${p.slice(3)}`, `/h/${p}`]),
    '/proc/*/environ', '/proc/*/task/*/environ',
  ])];
  expect(fs.denyRead.slice(own.length).sort()).toEqual([...secrets].sort()); // in the policy's order, a brace list's alternatives in any
  expect(new Set(fs.denyRead).size).toBe(fs.denyRead.length);
  for (const sample of ['/w/api/**/.env', '/w/api/**/.env.*', '/w/web/**/*.pem', '/w/api/**/*.key', '/w/api/**/.npmrc', '/w/api/**/*.tfvars', '/w/api/**/*.kdbx', '/w/api/**/secrets.json',
    '/w/web/**/secrets.yaml', '/h/.ssh/**', '/h/**/.ssh/**', '/h/.aws/credentials', '/h/.config/gh/**', '/h/.netrc', '/h/.claude.json', '/h/.codex/auth.json', '/w/api/**/.gitconfig']) {
    expect(fs.denyRead).toContain(sample);
  }
  expect(fs.denyRead.some((p: string) => p.includes('{'))).toBe(false); // neither the sandbox nor a rule reads braces as alternatives
  expect(fs.denyRead.filter((p: string) => p.startsWith('/h/') && p.endsWith('.gitconfig'))).toEqual([]); // git itself must read it, or no git command runs
  expect(fs.allowRead).toEqual(['/s/runs/9', '/s/tickets/S-1', ...['/w/api', '/w/web', '/h'].flatMap(d => NOT_SECRET.map(n => `${d}/**/${n}`))]);
  // Both events, every tool, no shell in between, the daemon's own command, and a failure blocks.
  const argv = hookArgv('/s/tickets/S-1/03-build', '/s/runs/9', 'claude', { bun: '/b/bun', hook: '/r/src/agents/hook.ts' });
  expect(s.hooks).toEqual({
    PreToolUse: [{ matcher: '*', hooks: [{ type: 'command', command: argv[0], args: argv.slice(1), timeout: 15, onFailure: 'block' }] }],
    PermissionRequest: [{ matcher: '*', hooks: [{ type: 'command', command: argv[0], args: argv.slice(1), timeout: 15, onFailure: 'block' }] }],
  });
  expect(argv.slice(0, 4)).toEqual(['/usr/bin/env', '-i', '/bin/sh', '-c']);
  expect(Object.keys(s.permissions).sort()).toEqual(['defaultMode', 'deny', 'disableBypassPermissionsMode']);
  expect(s.permissions).toMatchObject({ defaultMode: 'dontAsk', disableBypassPermissionsMode: 'disable' });
  expect(s.permissions.deny).toEqual([
    'WebFetch', 'WebSearch',
    'Read(//s/human.key)', 'Read(//s/drover.db*)', 'Read(//s/tickets/S-1/scopes/**)', 'Read(//s/tickets/S-1/diffs/**)',
    ...fs.denyRead.slice(own.length).map((p: string) => `Read(/${p})`), // the same paths, in the same order
    'Edit(//s/human.key)', 'Edit(//s/drover.db*)', 'Edit(//s/runs/**)',
    'Edit(//s/tickets/*/scope.json)', 'Edit(//s/tickets/*/repos.json)', 'Edit(//s/tickets/*/worktrees.txt)', 'Edit(//s/tickets/*/setup.sh)', 'Edit(//s/tickets/*/notes/**)',
    'Edit(//s/tickets/*/scopes/**)', 'Edit(//s/tickets/*/results/**)', 'Edit(//s/tickets/*/feedback/**)', 'Edit(//s/tickets/*/diffs/**)',
  ]);
  // No Read rule covers the run's own control directory: its `drover` command lies there.
  expect(s.permissions.deny.filter((r: string) => r.startsWith('Read(//s/runs'))).toEqual([]);
});

test('claude, reviewer: worktrees are write-denied, the run directory is not; no model or effort flag unless set', () => {
  const l = launch({ ...base, persona: persona('claude', READER) });
  const s = JSON.parse(l.files[0]!.text);
  expect(s.sandbox.filesystem.allowWrite).toEqual(['/s/tickets/S-1/03-build']);
  expect(s.sandbox.filesystem.denyWrite).toEqual(['/w/api', '/w/web']);
  expect(l.args).toEqual(['--permission-mode', 'dontAsk', '--settings', '/s/runs/9/claude-settings.json', '--setting-sources', 'user', '--strict-mcp-config', '--disable-slash-commands']);
  // Everything else is what a builder gets.
  const b = settingsOf({ ...base, persona: persona('claude', BUILDER) });
  expect({ ...s, sandbox: { ...s.sandbox, filesystem: { ...s.sandbox.filesystem, allowWrite: 0, denyWrite: 0 } } })
    .toEqual({ ...b, sandbox: { ...b.sandbox, filesystem: { ...b.sandbox.filesystem, allowWrite: 0, denyWrite: 0 } } });
  for (const power of ['edit_code', 'edit_docs', 'run_tests'] as const) {
    expect(settingsOf({ ...base, persona: persona('claude', ['read_code', power]) }).sandbox.filesystem).toMatchObject({ allowWrite: ['/s/tickets/S-1/03-build', '/w/api', '/w/web'], denyWrite: [] });
  }
});

test('claude: a worktree below the home folder is covered by the home rules, once', () => {
  const s = settingsOf({ ...base, home: '/w', persona: persona('claude', BUILDER) });
  expect(s.sandbox.filesystem.denyRead.filter((p: string) => p.startsWith('/w/api/'))).toEqual([]);
  expect(s.sandbox.filesystem.denyRead).toContain('/w/**/.env');
  expect(s.sandbox.filesystem.allowWrite).toEqual(['/s/tickets/S-1/03-build', '/w/api', '/w/web']);
});

test('claude: a path Claude Code would read as a pattern is refused, not written into a rule', () => {
  for (const odd of ['/w/a*i', '/w/a?i', '/w/[slug]', '/w/${CLAUDE_PROJECT_DIR}']) {
    expect(() => launch({ ...base, worktrees: [{ repo: 'api', path: odd }], persona: persona('claude', BUILDER) })).toThrow(/would read .* as a pattern/);
  }
  expect(() => launch({ ...base, stateDir: '/s*', persona: persona('claude', READER) })).toThrow(/as a pattern/);
  expect(() => launch({ ...base, worktrees: [{ repo: 'api', path: '/w/a*i' }], persona: persona('codex', BUILDER) })).not.toThrow(); // Codex takes paths as they are
});

// ---- Codex ----

const codexHook = (i: Omit<LaunchInput, 'persona'>): string =>
  JSON.stringify(hookArgv(i.runDir, i.ctl, 'codex', { bun: i.bun, hook: i.hook }).map(w => `'${w.replaceAll("'", `'\\''`)}'`).join(' '));

test('codex, builder: every argument, in order, and no file', () => {
  const C = codexHook(base);
  expect(launch({ ...base, persona: persona('codex', ['read_code', 'edit_code'], { model: 'gpt-5.4', effort: 'medium' }) })).toEqual({ cwd: '/w/api', files: [], args: [
    '--model', 'gpt-5.4', '-c', 'model_reasoning_effort="medium"',
    '--sandbox', 'workspace-write', '--ask-for-approval', 'never', '-c', 'sandbox_workspace_write.network_access=false',
    '-c', 'sandbox_workspace_write.exclude_tmpdir_env_var=true', '-c', 'sandbox_workspace_write.exclude_slash_tmp=true', '-c', 'web_search="disabled"',
    '--add-dir', '/s/tickets/S-1/03-build', '--add-dir', '/w/web',
    '-c', `hooks.PreToolUse=[{matcher="*",hooks=[{type="command",command=${C},timeout=15}]}]`,
    '-c', `hooks.PermissionRequest=[{matcher="*",hooks=[{type="command",command=${C},timeout=15}]}]`,
    '--dangerously-bypass-hook-trust'] });
});

test('codex, reviewer: the other worktrees are left out of the write list; the first is its working directory, which Codex cannot protect', () => {
  const l = launch({ ...base, persona: persona('codex', READER) });
  expect(l.cwd).toBe('/w/api');
  expect(l.args.slice(0, 12)).toEqual(['--sandbox', 'workspace-write', '--ask-for-approval', 'never', '-c', 'sandbox_workspace_write.network_access=false',
    '-c', 'sandbox_workspace_write.exclude_tmpdir_env_var=true', '-c', 'sandbox_workspace_write.exclude_slash_tmp=true', '-c', 'web_search="disabled"']);
  expect(l.args.flatMap((a, k) => (a === '--add-dir' ? [l.args[k + 1]] : []))).toEqual(['/s/tickets/S-1/03-build']);
});

/** The hook command as Codex's shell would split it: the TOML value of the `-c` argument, then `sh`. */
function codexHookArgv(arg: string): string[] {
  const table = (Bun.TOML.parse(`v = ${arg.slice(arg.indexOf('=') + 1)}`) as { v: { matcher: string; hooks: { type: string; command: string; timeout: number }[] }[] }).v;
  expect(table).toHaveLength(1);
  expect(table[0]).toMatchObject({ matcher: '*', hooks: [{ type: 'command', timeout: 15 }] });
  const out = Bun.spawnSync(['/bin/sh', '-c', `for a in ${table[0]!.hooks[0]!.command}; do printf '%s\\0' "$a"; done`]).stdout.toString();
  return out.split('\0').slice(0, -1);
}

test('a path with a quote, a space, a dollar or a line break survives both quotings of the codex hook command', () => {
  for (const runDir of ["/s/it's", '/s/a b', '/s/$(touch x)`y`', '/s/"q"\\', '/s/two\nlines', '/s/ü']) {
    const i = { ...base, runDir, ctl: `${runDir}/ctl`, bun: `${runDir}/bun`, hook: `${runDir}/hook.ts` };
    const args = launch({ ...i, persona: persona('codex', BUILDER) }).args;
    for (const event of ['PreToolUse', 'PermissionRequest']) {
      const arg = args.find(a => a.startsWith(`hooks.${event}=`))!;
      expect(codexHookArgv(arg)).toEqual(hookArgv(runDir, `${runDir}/ctl`, 'codex', { bun: `${runDir}/bun`, hook: `${runDir}/hook.ts` }));
    }
  }
});

// ---- every shape ----

const POWERS: Power[][] = [[], READER, ['read_code'], ['read_code', 'edit_docs'], ['read_code', 'run_tests'], BUILDER, ['read_code', 'edit_code', 'edit_docs', 'write_vault', 'run_tests', 'commit', 'comment', 'reject_stage']];
const everyPersonaShape = (): Persona[] => (['claude', 'codex', 'opencode', 'cursor'] as const).flatMap(agent =>
  POWERS.flatMap(can => [persona(agent, can), persona(agent, can, { model: 'm', effort: 'max' })]));

test('no flag that switches a check off is ever produced', () => {
  for (const p of everyPersonaShape()) {
    const l = launch({ ...base, persona: p });
    for (const a of l.args) expect(a).not.toMatch(/dangerously-skip-permissions|bypassPermissions|danger-full-access|bypass-approvals|yolo|--add-dir=|network_access=true|--search|acceptEdits|"auto"/);
    expect(l.args.filter(a => a.startsWith('--dangerously'))).toEqual(p.agent === 'codex' ? ['--dangerously-bypass-hook-trust'] : []);
    for (const f of l.files) expect(f.text).not.toMatch(/bypassPermissions"|"allow"\s*:|excludedCommands|allowUnixSockets|allowAllUnixSockets|additionalDirectories|"disabled"\s*:\s*true|disableAllHooks|enableWeaker/);
  }
});

test('opencode and cursor get no arguments and no file', () => {
  for (const agent of ['opencode', 'cursor'] as const) expect(launch({ ...base, persona: persona(agent, READER, { model: 'x', effort: 'high' }) })).toEqual({ cwd: '/w/api', args: [], files: [] });
});

// ---- nothing drover keeps is ever in a write list ----

/** What the agent's sandbox may write, as the launch says it. */
function writeList(i: LaunchInput): string[] {
  const l = launch(i);
  if (i.persona.agent === 'claude') return [...JSON.parse(l.files[0]!.text).sandbox.filesystem.allowWrite, l.cwd]; // its working directory is writable unless write-denied
  return [l.cwd, ...l.args.flatMap((a, k) => (a === '--add-dir' ? [l.args[k + 1]!] : []))];
}
const under = (dir: string, path: string): boolean => path === dir || path.startsWith(`${dir}/`);

test('over generated layouts: the write list holds the run directory and worktrees only, never drover\'s state, a .git, the agents\' own folders or a temp root', () => {
  let seed = 7;
  const rnd = (n: number): number => (seed = (seed * 1103515245 + 12345) % 2147483648) % n;
  const pick = <T>(xs: T[]): T => xs[rnd(xs.length)]!;
  const NAMES = ['api', 'web', 'my repo', "it's", 'a"b', 'ü', 'x.y', 'feat-S-1-add-login', '$HOME', 'a;b', '-n', 'state', 'tickets', 'runs'];
  const ROOTS = ['/Users/u', '/Users/u/work', '/Users/u/.herdr/worktrees', '/srv/w t', '/Volumes/Disk', '/home/u/src'];
  const STATES = ['/Users/u/.local/state/drover', '/Users/u/state dir', "/srv/dro'ver", '/Users/u/work/api/.drover-state', '/home/u/.local/state/drover'];
  const TEMPS = ['/private/tmp', '/private/var/folders/x/T', '/tmp', '/var/tmp'];
  for (let n = 0; n < 400; n++) {
    const stateDir = pick(STATES);
    const home = pick(['/Users/u', '/home/u']);
    const key = pick(['S-1', 'SHOP-12', 'a.b_c']);
    const ticketDir = `${stateDir}/tickets/${key}`;
    const runDir = `${ticketDir}/${String(1 + rnd(40)).padStart(2, '0')}-${pick(['intake', 'spec', 'build', 'review'])}`;
    const ctl = `${stateDir}/runs/${1 + rnd(900)}`;
    const worktrees = [...new Set(Array.from({ length: 1 + rnd(3) }, () => `${pick(ROOTS)}/${pick(NAMES)}`))].map((path, k) => ({ repo: `r${k}`, path }));
    for (const agent of ['claude', 'codex'] as const) {
      for (const can of POWERS) {
        const i: LaunchInput = { persona: persona(agent, can), runDir, ctl, stateDir, ticketDir, home, worktrees, bun: '/b/bun', hook: '/r/hook.ts' };
        const list = writeList(i);
        const writable = can.some(p => p === 'edit_code' || p === 'edit_docs' || p === 'run_tests');
        // Exactly: the run directory, and worktrees (all of them when the persona may write; under Codex the first in any case).
        expect(list).toContain(runDir);
        for (const p of list) expect(p === runDir || worktrees.some(w => w.path === p)).toBe(true);
        if (writable) for (const w of worktrees) expect(list).toContain(w.path);
        if (!writable && agent === 'codex') expect(list.sort()).toEqual([runDir, worktrees[0]!.path].sort());
        if (!writable && agent === 'claude') expect(JSON.parse(launch(i).files[0]!.text).sandbox.filesystem.denyWrite).toEqual(worktrees.map(w => w.path));
        for (const p of list) {
          expect(p.split('/')).not.toContain('.git');
          expect(under(`${home}/.claude`, p) || under(`${home}/.codex`, p) || p === home).toBe(false);
          expect(TEMPS.some(t => under(p, t) || p === t)).toBe(false);
          // In the state directory nothing but the run directory itself: not the ticket folder, not `runs`, not the key or the database.
          if (under(stateDir, p) && !worktrees.some(w => w.path === p)) expect(p).toBe(runDir);
          for (const kept of [stateDir, `${stateDir}/runs`, ctl, `${ctl}/req`, `${ctl}/res`, `${stateDir}/tickets`, ticketDir, `${stateDir}/human.key`, `${stateDir}/drover.db`]) expect(p).not.toBe(kept);
        }
        // Whatever the layout, what Claude Code may not read includes drover's own and is never lifted for them.
        if (agent === 'claude') {
          const fs = JSON.parse(launch(i).files[0]!.text).sandbox.filesystem;
          for (const kept of [`${stateDir}/human.key`, `${stateDir}/drover.db`, `${stateDir}/runs`, `${stateDir}/tickets`, `${ticketDir}/scopes`, `${ticketDir}/diffs`]) expect(fs.denyRead).toContain(kept);
          expect(fs.allowRead.slice(0, 2)).toEqual([ctl, ticketDir]);
        }
      }
    }
  }
});

// ---- preflight ----

const config = (agents: AgentKind[], repos: Record<string, string> = { api: '/p/api', web: '/p/web' }): ProjectConfig => ({
  name: 'shop', root: '/p', repos, branch: 'feat/{key}', limits: { maxActiveTickets: 1, maxAgents: 1, tokensPerTicket: 1 }, neverAuto: [], askFirst: {}, prompts: {},
  personas: Object.fromEntries(agents.map((agent, k) => [`p${k}`, persona(agent, READER)])),
  stages: [...agents.map((_, k) => ({ id: `s${k}`, owner: `p${k}`, maxAttempts: 3, timeoutMin: 30 })), { id: 'test', owner: 'human', maxAttempts: 3, timeoutMin: 30 }],
});
const good: Probe = {
  which: b => `/x/${b}`, version: b => (b === 'claude' ? '2.1.328' : '0.145.0'), loggedIn: () => true, topLevel: r => r, claudeTrusted: () => true, exists: () => false, tempRoots: () => ['/private/tmp', '/private/var/folders/x/T'],
};

test('preflight: nothing to say where everything holds', () => {
  expect(preflight(config(['claude', 'codex', 'opencode', 'cursor']), good, '/Users/u/.local/state/drover')).toEqual([]);
});

test('preflight lists every problem', () => {
  const probe: Probe = { ...good, which: b => (b === 'claude' ? '/x/claude' : null), version: () => '2.1.200', topLevel: r => `/top/${basename(r)}`, claudeTrusted: () => false };
  expect(preflight(config(['claude', 'codex']), probe, '/private/tmp/drv-1')).toEqual(['claude 2.1.200 is older than 2.1.295',
    'Claude Code has not been trusted in /top/api: run claude there once and accept the dialog', 'Claude Code has not been trusted in /top/web: run claude there once and accept the dialog',
    'codex is not installed (no codex on PATH)',
    'the drover state directory /private/tmp/drv-1 is inside a temporary directory an agent sandbox can write; set DROVER_STATE_DIR elsewhere']);
});

test('preflight: each refusal with its message', () => {
  const at = '/Users/u/state';
  const one = (probe: Partial<Probe>, agents: AgentKind[] = ['claude', 'codex'], state = at) => preflight(config(agents), { ...good, ...probe }, state);
  expect(one({ which: () => null })).toEqual(['claude is not installed (no claude on PATH)', 'codex is not installed (no codex on PATH)']);
  expect(one({ version: b => (b === 'claude' ? '2.1.294' : '0.144.9') })).toEqual(['claude 2.1.294 is older than 2.1.295', 'codex 0.144.9 is older than 0.145.0']);
  expect(one({ version: b => (b === 'claude' ? '2.1.295' : '0.145.0') })).toEqual([]);
  expect(one({ version: b => (b === 'claude' ? '2.10.0' : '1.0.0') })).toEqual([]); // compared as numbers, part by part
  expect(one({ version: () => null })).toEqual(['the version of claude could not be read (claude --version)', 'the version of codex could not be read (codex --version)']);
  expect(one({ loggedIn: () => false })).toEqual(['claude is not logged in: run claude auth login', 'codex is not logged in: run codex login']);
  expect(one({ topLevel: () => null }, ['claude'])).toEqual(['/p/api is not in a git checkout', '/p/web is not in a git checkout']);
  expect(one({ claudeTrusted: top => top === '/p/api' }, ['claude'])).toEqual(['Claude Code has not been trusted in /p/web: run claude there once and accept the dialog']);
  expect(one({ claudeTrusted: () => false }, ['codex'])).toEqual([]); // asked of Claude Code only
  expect(one({ exists: p => p === '/p/web/.codex/hooks.json' || p === '/p/api/.codex/config.toml' })).toEqual([
    '/p/api/.codex/config.toml: drover cannot start Codex without also loading this project-level file; remove it, or give the stage to a claude persona',
    '/p/web/.codex/hooks.json: drover cannot start Codex without also loading this project-level file; remove it, or give the stage to a claude persona',
  ]);
  expect(one({ exists: () => true }, ['claude'])).toEqual([]); // Claude Code is started without the project's settings
  for (const state of ['/private/tmp', '/private/tmp/x', '/private/var/folders/x/T/drover-state-1']) {
    for (const agents of [['claude'], ['codex'], ['opencode'], ['cursor']] as AgentKind[][]) {
      expect(one({}, agents, state)).toEqual([`the drover state directory ${state} is inside a temporary directory an agent sandbox can write; set DROVER_STATE_DIR elsewhere`]);
    }
  }
  for (const state of ['/Users/u/.local/state/drover', '/private/tmpx', '/private/var/folders/x/Tmp/s', '/srv/private/tmp/s']) expect(one({}, ['claude', 'codex'], state)).toEqual([]);
});

test('preflight ignores fake personas, human stages and personas no stage is owned by', () => {
  const nothing: Probe = { which: () => null, version: () => null, loggedIn: () => false, topLevel: () => null, claudeTrusted: () => false, exists: () => true, tempRoots: () => ['/tmp'] };
  expect(preflight(config(['fake', 'fake']), nothing, '/tmp/drv-1')).toEqual([]);
  const unused = config(['fake']);
  unused.personas.spare = persona('claude', READER);
  expect(preflight(unused, nothing, '/tmp/drv-1')).toEqual([]);
});

test('the state directory is judged by its real path', () => {
  const dir = mkdtempSync(join(tmpdir(), 'drover-launch-'));
  temps.push(dir);
  mkdirSync(join(dir, 'real-temp'));
  symlinkSync(join(dir, 'real-temp'), join(dir, 'looks-fine'));
  expect(preflight(config(['claude']), { ...good, tempRoots: () => [real(join(dir, 'real-temp'))] }, join(dir, 'looks-fine'))).toHaveLength(1);
});

// ---- persona loading ----

test('a persona its agent kind cannot contain is refused at load', () => {
  expect(() => parsePersona('x', '---\nagent: claude\neffort: turbo\ncan: []\n---\n')).toThrow(/effort for claude must be one of low, medium, high, xhigh, max/);
  for (const effort of ['low', 'medium', 'high', 'xhigh', 'max']) expect(parsePersona('x', `---\nagent: claude\neffort: ${effort}\ncan: []\n---\n`).effort).toBe(effort);
  expect(parsePersona('x', '---\nagent: codex\neffort: ultra\ncan: []\n---\n').effort).toBe('ultra'); // Codex's levels depend on the model: passed on as written
  for (const agent of ['opencode', 'cursor']) {
    for (const power of ['edit_code', 'edit_docs', 'write_vault', 'run_tests', 'commit', 'nudge_agent', 'restart_agent', 'pause_ticket']) {
      expect(() => parsePersona('x', `---\nagent: ${agent}\ncan: [read_code, ${power}]\n---\n`)).toThrow(`persona x: ${agent} may only hold read_code, comment, reject_stage`);
    }
    expect(() => parsePersona('x', `---\nagent: ${agent}\ncan: [read_code, comment, reject_stage]\n---\n`)).not.toThrow();
  }
  expect(() => parsePersona('x', '---\nagent: gemini\ncan: []\n---\n')).toThrow(/unknown agent/);
});

// ---- the engine starts a real agent with it ----

const CLAUDE = '---\nagent: claude\nmodel: opus\ncan: [read_code, edit_code, run_tests]\n---\nSmall.\n';
async function claudeBuild(before?: (env: Awaited<ReturnType<typeof setup>>) => void) {
  const env = await setup({ stages: [{ id: 'build', owner: 'minimalist', prompt: 'prompts/build.md' }] });
  writeFileSync(`${env.projectRoot}/personas/minimalist.md`, CLAUDE);
  await env.engine.addTicket({ project: 'shop', key: 'S-1', title: 'T', body: 'B' });
  before?.(env);
  await env.engine.startTicket('S-1');
  await env.engine.idle();
  return env;
}

test('a real agent is split in its worktree, started with its arguments, then prompted', async () => {
  let settingsAtStart = false;
  const env = await claudeBuild(e => {
    const start = e.herdr.startAgent.bind(e.herdr);
    e.herdr.startAgent = async (pane, kind, args) => {
      settingsAtStart = existsSync(args[args.indexOf('--settings') + 1]!);
      return start(pane, kind, args);
    };
  });
  const run = liveRun(env.repo);
  const [api, web] = env.repo.worktreesFor('S-1').sort((a, b) => a.repo.localeCompare(b.repo));
  const calls = env.herdr.calls.filter(c => ['splitPane', 'startAgent', 'prompt'].includes(c.method));
  expect(calls.map(c => c.method)).toEqual(['splitPane', 'startAgent', 'prompt']);
  expect(calls[0]!.args).toEqual([api!.rootPaneId, { cwd: real(api!.path) }]);
  const file = join(real(ctlDir(run.id)), 'claude-settings.json');
  expect(calls[1]!.args).toEqual([run.paneId, 'claude', ['--model', 'opus', '--permission-mode', 'dontAsk', '--settings', file, '--setting-sources', 'user', '--strict-mcp-config', '--disable-slash-commands']]);
  expect(settingsAtStart).toBe(true);
  expect(calls[2]!.args[1]).toContain(cliPath(run.id));
  const s = JSON.parse(readFileSync(file, 'utf8'));
  expect(s.sandbox.filesystem.allowWrite).toEqual([real(join(ticketDir('S-1'), '01-build')), real(api!.path), real(web!.path)]);
  expect(s.hooks.PreToolUse[0].hooks[0].args.at(-1)).toBe('claude');
  expect(run.state).toBe('working');
});

test('a claude agent that does not come up fails the ticket and says where to look', async () => {
  const env = await claudeBuild(e => e.herdr.failNext('startAgent', new Error('agent start timed out')));
  expect(env.repo.getTicket('S-1')!.state).toBe('failed');
  expect(openAsk(env.repo, 'S-1').body).toBe('agent start timed out; if Claude Code is waiting on a dialog in the pane, answer it there and retry the ticket');
});

test('an agent or config file that is not as committed stops the launch: no agent is started until it is reverted', async () => {
  for (const path of ['.claude/settings.json', 'CLAUDE.md', 'AGENTS.md', '.mcp.json', 'sub/.codex/config.toml', '.husky/pre-commit']) {
    const env = await claudeBuild(e => {
      // Written since the last commit (by an earlier stage's shell, say): the worktrees exist once the ticket was added and started, so it is planted at the first snapshot.
      const createWorktree = e.herdr.createWorktree.bind(e.herdr);
      e.herdr.createWorktree = async (repo, branch) => {
        const wt = await createWorktree(repo, branch);
        if (repo.endsWith('/api')) e.git.edit(wt.path, [{ path, status: 'A' }]);
        return wt;
      };
    });
    expect(env.herdr.calls.some(c => c.method === 'startAgent' || c.method === 'splitPane')).toBe(false);
    expect(env.repo.getTicket('S-1')!.state).toBe('failed');
    expect(openAsk(env.repo, 'S-1')).toMatchObject({ kind: 'failed', options: ['retry', 'cancel'] });
    expect(openAsk(env.repo, 'S-1').body).toBe(`agent or config files differ from the last commit of the ticket's branch, and an agent started now would load them: api:${path}. `
      + 'Revert them, or commit them on that branch yourself, then retry');
    // Reverted: the retry starts the agent.
    const api = env.repo.worktreesFor('S-1').find(w => w.repo === 'api')!;
    env.git.revert(api.path);
    await env.engine.answerAsk(openAsk(env.repo, 'S-1').id, { answer: 'retry' });
    await env.engine.idle();
    expect(env.herdr.calls.filter(c => c.method === 'startAgent')).toHaveLength(1);
    teardown();
  }
});

test('an agent file git ignores counts too, and a changed source file does not', async () => {
  const env = await claudeBuild(e => {
    const createWorktree = e.herdr.createWorktree.bind(e.herdr);
    e.herdr.createWorktree = async (repo, branch) => {
      const wt = await createWorktree(repo, branch);
      if (repo.endsWith('/web')) {
        mkdirSync(join(wt.path, '.claude'));
        writeFileSync(join(wt.path, '.claude', 'settings.local.json'), '{}');
        e.git.edit(wt.path, [{ path: 'src/a.ts', status: 'M' }]);
      }
      return wt;
    };
    e.git.ignored = async (_path, files) => files.filter(f => f.endsWith('settings.local.json'));
  });
  expect(env.herdr.calls.some(c => c.method === 'startAgent')).toBe(false);
  expect(openAsk(env.repo, 'S-1').body).toContain('would load them: web:.claude/settings.local.json. Revert');
});

test('a worktree that cannot be read stops the launch; a fake agent is asked nothing', async () => {
  const env = await claudeBuild(e => { e.git.facts = async () => null; });
  expect(env.herdr.calls.some(c => c.method === 'startAgent')).toBe(false);
  expect(openAsk(env.repo, 'S-1').body).toContain('api: the worktree could not be looked through, web: the worktree could not be looked through');
  teardown();
  const dry = await setup({ stages: [{ id: 'build', owner: 'minimalist', prompt: 'prompts/build.md' }] });
  writeFileSync(`${dry.projectRoot}/personas/minimalist.md`, CLAUDE);
  dry.git.facts = async () => null;
  await dry.engine.addTicket({ project: 'shop', key: 'S-1', title: 'T', body: 'B' });
  await dry.engine.startTicket('S-1', { dry: true });
  expect(liveRun(dry.repo).state).toBe('working');
  expect(dry.herdr.calls.filter(c => c.method === 'splitPane').at(-1)!.args).toHaveLength(1); // as before: no cwd, no settings file
  expect(existsSync(join(ctlDir(liveRun(dry.repo).id), 'claude-settings.json'))).toBe(false);
});

test.each(['a link to another folder', 'a file', 'moved away'])('a worktree whose path holds %s: no agent is started there, the human is asked', async what => {
  const elsewhere = mkdtempSync(join(tmpdir(), 'drover-launch-'));
  temps.push(elsewhere);
  const env = await claudeBuild(e => {
    const createWorktree = e.herdr.createWorktree.bind(e.herdr);
    e.herdr.createWorktree = async (repo, branch) => {
      const wt = await createWorktree(repo, branch);
      if (repo.endsWith('/web')) {
        renameSync(wt.path, join(elsewhere, 'moved'));
        if (what === 'a link to another folder') symlinkSync(elsewhere, wt.path);
        if (what === 'a file') writeFileSync(wt.path, 'x');
      }
      return wt;
    };
  });
  expect(env.herdr.calls.some(c => c.method === 'startAgent' || c.method === 'splitPane')).toBe(false);
  expect(env.repo.getTicket('S-1')!.state).toBe('waiting_human');
  expect(openAsk(env.repo, 'S-1')).toMatchObject({ kind: 'missing_worktree', subject: 'web' });
  expect(env.repo.runsFor('S-1').map(r => r.state)).toEqual(['interrupted']);
  const web = env.repo.worktreesFor('S-1').find(w => w.repo === 'web')!;
  if (what !== 'moved away') rmSync(web.path);
});
