// Smoke A6 (no agent): drover's Codex hook command string, taken from a real `launch()`, passed as ONE argument to
// `<account shell> -c` and `$SHELL -lc`, as Codex runs it. Usage: bun tests/smoke/a6.ts <scratch state dir>.
// Prints a header line, then one line per case (8); exit 1 on any unexpected result.
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { launch, prepareHomes, realProbe } from '../../src/agents/launch';

const state = process.argv[2];
if (!state) throw new Error('usage: bun tests/smoke/a6.ts <scratch state dir>');
mkdirSync(state, { recursive: true });
prepareHomes(['codex'], [], state, '/nowhere/auth.json');
const hostile = join(state, 'hostile');
const marks = join(state, 'marks');
mkdirSync(hostile, { recursive: true });
for (const f of ['.zshenv', '.zprofile', '.zshrc', '.zlogin', '.profile', '.bash_profile', '.bashrc', 'env.sh']) writeFileSync(join(hostile, f), `echo "${f} ran as $0" >> '${marks}'\n`);
const l = launch({
  persona: { name: 'p', agent: 'codex', can: ['read_code'], prompt: '' }, runDir: join(state, 'run'), ctl: join(state, 'runs', '9'), stateDir: state, ticketDir: state, home: '/h',
  agentHome: join(state, 'codex-home'), worktrees: [{ repo: 'api', path: state }], gitDirs: [], mains: [], others: [], loaded: [], features: ['shell_tool', 'hooks'], envNames: [],
  bun: process.execPath, hook: resolve(import.meta.dir, '../../src/agents/hook.ts'),
});
mkdirSync(join(state, 'runs', '9'), { recursive: true });
for (const f of l.files) writeFileSync(f.path, f.text); // the hook script the command line runs, as the launch writes it
const arg = l.args.find(a => a.startsWith('hooks.PreToolUse='))!;
const command = (Bun.TOML.parse(`v = ${arg.slice(arg.indexOf('=') + 1)}`) as any).v[0].hooks[0].command as string;
const account = await realProbe.accountShell();
const login = process.env.SHELL;
if (!account || !login) throw new Error(`account shell ${account}, SHELL ${login}: both are needed`);
console.log(`account shell: ${account}; SHELL: ${login}; command starts: ${JSON.stringify(command.slice(0, 40))}`);

// Start files where each shell looks without drover's variables (HOME, ZDOTDIR, BASH_ENV, ENV all point at them).
const startFiles = { HOME: hostile, ZDOTDIR: hostile, BASH_ENV: join(hostile, 'env.sh'), ENV: join(hostile, 'env.sh') };
const trace = { SHELLOPTS: 'xtrace', PS4: `$(echo PS4 ran >> '${marks}')` };
const { SHELLOPTS: _s, PS4: _p, ...paneButTrace } = l.env;
const cases: [string, Record<string, string>, boolean][] = [
  ['without the pane variables (start files must run)', startFiles, true],
  ['with the pane variables', { ...startFiles, ...l.env }, false],
  ['(a) pane variables + BASH_FUNC_exec%%', { ...startFiles, ...l.env, 'BASH_FUNC_exec%%': `() { echo "BASH_FUNC_exec ran" >> '${marks}'; }` }, false],
  ['(b) pane variables, hostile SHELLOPTS/PS4 in place of its empty ones', { ...startFiles, ...paneButTrace, ...trace }, false],
];
let failed = false;
for (const [shell, flag] of [[account, '-c'], [login, '-lc']]) {
  for (const [label, vars, expectRun] of cases) {
    rmSync(marks, { force: true });
    const r = Bun.spawnSync([shell!, flag!, command], { env: { ...process.env, ...vars }, cwd: state, stdin: new TextEncoder().encode('{}') });
    const ran = existsSync(marks) ? readFileSync(marks, 'utf8').trim().replaceAll('\n', '; ') : '';
    const answered = r.exitCode === 2 && r.stderr.toString().includes('drover: the policy check could not be made'); // hook.ts's denial of `{}`
    const ok = expectRun ? ran !== '' : ran === '' && answered;
    if (!ok) failed = true;
    console.log(`${ok ? 'ok  ' : 'FAIL'} ${shell} ${flag} | ${label}: exit ${r.exitCode}, drover answered: ${answered}, planted: ${ran || 'none'}`);
  }
}
process.exit(failed ? 1 : 0);
