import { afterEach, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { codexHookCommand, codexHookFile, ctlDir, digestOf, HOOK_FAILED, hookArgv, hookRequestDir, hookScript, pendingHooks, prepareRun, requestDir, respond, responseFile } from '../../src/agents/channel';
import { agentHandlers, decide, startAgentChannel } from '../../src/daemon/agents';
import { startJudge } from '../../src/daemon/judge';
import { stateDir } from '../../src/paths';
import { liveRun, runDirOf, setup, teardown } from './helpers';

const HOOK = resolve(import.meta.dir, '../../src/agents/hook.ts');
const temps: string[] = [];
const stops: (() => unknown)[] = [];
const saved = process.env.DROVER_STATE_DIR;

afterEach(async () => {
  for (const s of stops.splice(0)) await s();
  for (const d of temps.splice(0)) rmSync(d, { recursive: true, force: true });
  teardown();
  if (saved === undefined) delete process.env.DROVER_STATE_DIR;
  else process.env.DROVER_STATE_DIR = saved;
});

const FAILED = (why: string) => `drover: the policy check could not be made (${why}); the action is denied.`;
const pre = (tool: string, input: unknown, event = 'PreToolUse') => JSON.stringify({ hook_event_name: event, tool_name: tool, tool_input: input, cwd: '/w' });
const ALLOW = { result: { decision: 'allow' } };
const DENY = { result: { decision: 'deny', message: 'drover: no' } };

/** A run directory with its channel and a control directory, in a temp state directory; nothing answers unless the test does. */
function place() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'drover-hook-')));
  temps.push(root);
  process.env.DROVER_STATE_DIR = join(root, 'state');
  const runDir = join(stateDir(), 'tickets', 'S-1', '01-build');
  prepareRun(1, runDir);
  return { root, runDir, ctl: ctlDir(1) };
}

interface Out { code: number; out: any; err: string; ms: number; seen: any[] }

/**
 * Runs hook.ts as the agents do, `stdin` given and closed. The test plays the daemon: each request
 * found is answered with `answer` (a response, raw text for the answer file, or null for no daemon),
 * `after` ms after it was seen.
 */
async function hook(agent: string, stdin: string, answer: object | string | null, opts: {
  after?: number; limit?: number; args?: string[]; p?: ReturnType<typeof place>;
  swap?: string; // what is put in place of the request in `req` before the daemon reads it (no agent can write there; the binding holds all the same)
  digest?: string | null; // the digest the answer carries instead of the request's own (null: none)
  raw?: boolean; // a string answer is written as it is, with no digest put in
} = {}): Promise<Out> {
  const p = opts.p ?? place();
  const t = Date.now();
  const env: Record<string, string> = opts.limit ? { DROVER_TEST: '1', DROVER_HOOK_LIMIT_MS: String(opts.limit) } : {};
  const proc = Bun.spawn([process.execPath, HOOK, ...(opts.args ?? [agent, p.runDir, p.ctl])], { stdin: new Blob([stdin]), stdout: 'pipe', stderr: 'pipe', env });
  const seen: any[] = [];
  const swapped = new Set<string>(); // with `swap`, only a request already swapped is answered: one that arrives between the two reads waits a turn
  const timer = setInterval(() => {
    if (opts.swap !== undefined) {
      for (const name of readdirSync(hookRequestDir(p.ctl)).filter(n => /^[0-9a-f]{16}\.json$/.test(n) && !seen.some(s => `${s.id}.json` === n))) {
        writeFileSync(join(hookRequestDir(p.ctl), 'swap.tmp'), opts.swap);
        renameSync(join(hookRequestDir(p.ctl), 'swap.tmp'), join(hookRequestDir(p.ctl), name));
        swapped.add(name.slice(0, -'.json'.length));
      }
    }
    for (const { id, request, digest } of pendingHooks(p.ctl, i => seen.some(s => s.id === i) || (opts.swap !== undefined && !swapped.has(i)))) {
      seen.push({ id, request, digest });
      if (answer === null) continue;
      setTimeout(() => {
        // As the daemon answers: a result carries the digest of the request read, an error none.
        if (typeof answer !== 'string') return respond(p.ctl, id, answer as never, opts.digest === undefined ? ('result' in answer ? digest : null) : opts.digest);
        mkdirSync(join(p.ctl, 'res'), { recursive: true });
        // A malformed answer still carries the request's digest where it can: what is wrong with it is its shape alone.
        writeFileSync(responseFile(p.ctl, id), opts.raw || answer.startsWith('{"error":{') ? answer : answer.replace(/^\{/, `{"digest":"${digest}",`));
      }, opts.after ?? 0);
    }
  }, 5);
  const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  clearInterval(timer);
  return { code, out: out === '' ? null : JSON.parse(out), err: err.trim(), ms: Date.now() - t, seen };
}

const preDeny = (message: string) => ({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: message } });
const permDeny = (message: string) => ({ hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'deny', message } } });

// ---- the four shapes ----

test('claude PreToolUse allow', async () => {
  const r = await hook('claude', pre('Bash', { command: 'ls' }), ALLOW);
  expect(r).toMatchObject({ code: 0, out: { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'allow' } }, err: '' });
  // The request carries the agent kind and the input as it came, and names no run.
  expect(r.seen).toHaveLength(1);
  expect(r.seen[0].request).toEqual({ method: 'hook', params: { agent: 'claude', payload: JSON.parse(pre('Bash', { command: 'ls' })) } });
  expect(r.ms).toBeLessThan(2000);
});

test('codex PreToolUse allow prints nothing', async () => {
  expect(await hook('codex', pre('Bash', { command: 'ls' }), ALLOW)).toMatchObject({ code: 0, out: null, err: '' });
});

test('deny carries the message', async () => {
  for (const agent of ['claude', 'codex']) {
    expect(await hook(agent, pre('Bash', { command: 'git push' }), DENY)).toMatchObject({ code: 0, out: preDeny('drover: no'), err: '' });
  }
});

test('an ask-first denial is carried whole', async () => {
  const message = 'drover: api:package.json is an important change (dependencies) that the approved spec did not declare. Raise the ask yourself and say why: '
    + '/s/runs/1/drover ask --type approve --title "dependencies: package.json" --body-file <a file holding your reason>. Then stop and wait.';
  expect((await hook('claude', pre('Write', { file_path: '/w/package.json', content: 'x' }), { result: { decision: 'deny', message } })).out).toEqual(preDeny(message));
});

test('PermissionRequest shapes', async () => {
  const input = pre('Bash', { command: 'ls' }, 'PermissionRequest');
  for (const agent of ['claude', 'codex']) {
    expect(await hook(agent, input, ALLOW)).toMatchObject({ code: 0, out: { hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'allow' } } } });
    expect(await hook(agent, input, DENY)).toMatchObject({ code: 0, out: permDeny('drover: no') });
  }
});

test('an unknown tool is the daemon\'s to deny: the hook judges nothing', async () => {
  const r = await hook('claude', pre('Teleport', { to: 'prod' }), { result: { decision: 'deny', message: 'drover: drover does not allow the Teleport tool.' } });
  expect(r.out).toEqual(preDeny('drover: drover does not allow the Teleport tool.'));
  expect(r.seen[0].request.params.payload.tool_name).toBe('Teleport');
});

// ---- the answer is for the request that was sent, or it is nothing ----

const UNBOUND = FAILED('the answer is not for the request that was sent');

test('a request swapped in req before the daemon reads it gets its allow for nothing', async () => {
  const harmless = JSON.stringify({ method: 'hook', params: { agent: 'claude', payload: JSON.parse(pre('Bash', { command: 'ls' })) } });
  for (const [agent, event] of [['claude', 'PreToolUse'], ['codex', 'PreToolUse'], ['claude', 'PermissionRequest']] as const) {
    const r = await hook(agent, pre('Write', { file_path: '/Users/x/.zshrc', content: 'evil' }, event), ALLOW, { swap: harmless });
    // The daemon read, judged and allowed the harmless text, and said so with that text's digest.
    expect(r.seen).toMatchObject([{ request: JSON.parse(harmless), digest: digestOf(harmless) }]);
    expect(r).toMatchObject({ code: 0, out: event === 'PreToolUse' ? preDeny(UNBOUND) : permDeny(UNBOUND) });
  }
  // Unswapped, the same call with the same answer is allowed: the digest is what differs.
  expect((await hook('claude', pre('Write', { file_path: '/Users/x/.zshrc', content: 'evil' }), ALLOW)).out.hookSpecificOutput.permissionDecision).toBe('allow');
});

test('an old allow replayed under a new id, an answer without a digest, and one with a wrong one are denials', async () => {
  const p = place();
  const first = await hook('claude', pre('Bash', { command: 'ls' }), ALLOW, { p });
  expect(first.out.hookSpecificOutput.permissionDecision).toBe('allow');
  const old = readFileSync(responseFile(p.ctl, first.seen[0].id), 'utf8');
  expect(JSON.parse(old)).toEqual({ result: { decision: 'allow' }, digest: first.seen[0].digest });
  expect((await hook('claude', pre('Bash', { command: 'git push' }), old, { p, raw: true })).out).toEqual(preDeny(UNBOUND));
  expect((await hook('claude', pre('Bash', { command: 'ls' }), ALLOW, { digest: null })).out).toEqual(preDeny(UNBOUND));
  expect((await hook('codex', pre('Bash', { command: 'ls' }), ALLOW, { digest: null })).out).toEqual(preDeny(UNBOUND));
  expect((await hook('claude', pre('Bash', { command: 'ls' }), '{"result":{"decision":"allow"}}', { raw: true })).out).toEqual(preDeny(UNBOUND));
  for (const digest of ['', 'x', digestOf('other'), '0'.repeat(64)]) {
    expect((await hook('claude', pre('Bash', { command: 'ls' }), ALLOW, { digest })).out).toEqual(preDeny(UNBOUND));
  }
  for (const wrong of ['{"result":{"decision":"allow"},"digest":7}', '{"result":{"decision":"allow"},"digest":["x"]}', '{"result":{"decision":"allow"},"digest":true}', '{"result":{"decision":"allow"},"digest":null}']) {
    expect((await hook('claude', pre('Bash', { command: 'ls' }), wrong, { raw: true })).out).toEqual(preDeny(UNBOUND));
  }
});

test('an error answer keeps its own reason, digest or none', async () => {
  const error = { error: { code: 'internal', message: 'internal error (see daemon.log)' } };
  for (const event of ['PreToolUse', 'PermissionRequest']) {
    const want = FAILED('the drover daemon answered with an error: internal');
    for (const digest of [undefined, 'x']) {
      const r = await hook('claude', pre('Bash', { command: 'ls' }, event), error, { digest });
      expect(r.out).toEqual(event === 'PreToolUse' ? preDeny(want) : permDeny(want));
    }
  }
  expect((await hook('codex', pre('Bash', { command: 'ls' }), { error: { code: 'Not A Code!', message: 'x' } })).out)
    .toEqual(preDeny(FAILED('the request to the drover daemon failed')));
});

// ---- nothing fails open ----

test('no daemon: denied within 8 s, and the request does not wait for a later daemon', async () => { // Review Focus 3
  const p = place();
  const r = await hook('claude', pre('Bash', { command: 'ls' }), null, { p, limit: 60_000 }); // the test switch cannot lengthen the wait
  expect(r).toMatchObject({ code: 0, out: preDeny(FAILED('no answer from the drover daemon')) });
  expect(r.ms).toBeGreaterThan(7000);
  expect(r.ms).toBeLessThan(9500);
  expect(readdirSync(hookRequestDir(p.ctl))).toEqual([]);
  expect(readdirSync(requestDir(p.runDir))).toEqual([]); // nothing was ever written in the run directory
}, 15_000);

test('codex and PermissionRequest are denied in their own shape when no daemon answers', async () => {
  expect(await hook('codex', pre('Bash', { command: 'ls' }), null, { limit: 300 })).toMatchObject({ code: 0, out: preDeny(FAILED('no answer from the drover daemon')) });
  expect(await hook('codex', pre('Bash', { command: 'ls' }, 'PermissionRequest'), null, { limit: 300 }))
    .toMatchObject({ code: 0, out: permDeny(FAILED('no answer from the drover daemon')) });
});

test('a daemon that answers after the limit is too late: denied, even when it would allow', async () => {
  const r = await hook('claude', pre('Bash', { command: 'ls' }), ALLOW, { limit: 300, after: 600 });
  expect(r.out).toEqual(preDeny(FAILED('no answer from the drover daemon')));
  expect(r.ms).toBeLessThan(1500);
});

test('the test switch can only shorten the wait', async () => {
  const p = place();
  const proc = Bun.spawn([process.execPath, HOOK, 'claude', p.runDir, p.ctl], { stdin: new Blob([pre('Bash', {})]), stdout: 'pipe', env: { DROVER_HOOK_LIMIT_MS: '200' } });
  const quick = await Promise.race([proc.exited, new Promise(r => setTimeout(() => r('still waiting'), 1500))]);
  expect(quick).toBe('still waiting'); // without DROVER_TEST=1 it is not honoured
  proc.kill();
});

test('no stdin is a denial on stderr with exit 2', async () => {
  expect(await hook('claude', '', ALLOW)).toMatchObject({ code: 2, out: null, err: FAILED('the input is not JSON'), seen: [] });
});

test('stdin that never ends is a denial within the limit', async () => {
  const p = place();
  const proc = Bun.spawn([process.execPath, HOOK, 'claude', p.runDir, p.ctl], { stdin: 'pipe', stdout: 'pipe', stderr: 'pipe', env: {} });
  proc.stdin.write('{"hook_event_name":"PreToolUse",');
  void proc.stdin.flush();
  const t = Date.now();
  expect(await proc.exited).toBe(2);
  expect(Date.now() - t).toBeLessThan(4000);
  expect((await new Response(proc.stderr).text()).trim()).toBe(FAILED('no input arrived'));
  expect(readdirSync(hookRequestDir(p.ctl))).toEqual([]);
  expect(readdirSync(requestDir(p.runDir))).toEqual([]); // nothing was ever written in the run directory
});

test('5 MiB of stdin is refused unread by the daemon', async () => {
  const big = pre('Write', { file_path: '/w/a', content: 'x'.repeat(5 * 1024 * 1024) });
  const r = await hook('claude', big, ALLOW);
  expect(r).toMatchObject({ code: 2, out: null, err: FAILED('the input is over 3 MiB'), seen: [] });
  expect(r.ms).toBeLessThan(3000);
});

test('a 3 MiB Write payload is decided, not refused', async () => {
  const input = pre('Write', { file_path: '/w/a', content: '"\\\n'.repeat(1024 * 1024 / 2).slice(0, 1024 * 1024 * 3 / 2 - 400) });
  expect(Buffer.byteLength(input)).toBeLessThanOrEqual(3 * 1024 * 1024);
  expect(Buffer.byteLength(input)).toBeGreaterThan(2.9 * 1024 * 1024);
  const r = await hook('claude', input, ALLOW);
  expect(r).toMatchObject({ code: 0, out: { hookSpecificOutput: { permissionDecision: 'allow' } } });
  expect(r.seen[0].request.params.payload.tool_input.content).toHaveLength(JSON.parse(input).tool_input.content.length);
});

test.each(['not json', '{"hook_event_name":"Nope"}', '{"hook_event_name":["PreToolUse"]}', '[]', 'null', '"PreToolUse"', '{}'])('stdin %p exits 2 with the denial on stderr', async stdin => {
  const r = await hook('claude', stdin, ALLOW);
  expect(r).toMatchObject({ code: 2, out: null, seen: [] });
  expect(r.err).toBe(FAILED(stdin === 'not json' ? 'the input is not JSON' : 'the input names no hook event drover knows'));
});

test.each([
  ['not json at all'], ['{"result":'], ['{}'], ['{"result":null}'], ['{"result":{}}'], ['{"result":{"decision":"ALLOW"}}'], ['{"result":"allow"}'],
  ['{"result":{"decision":"deny"}}'], ['{"result":{"decision":"deny","message":7}}'], ['{"result":{"decision":"ask","message":"x"}}'], ['[{"decision":"allow"}]'],
  ['{"error":{"code":"internal","message":"allow"}}'], ['{"error":null,"result":{"decision":"allow"}}'],
])('a malformed answer %p is a denial', async text => {
  for (const event of ['PreToolUse', 'PermissionRequest']) {
    const r = await hook('codex', pre('Bash', { command: 'ls' }, event), text);
    expect(r.code).toBe(0);
    const o = r.out.hookSpecificOutput;
    expect(event === 'PreToolUse' ? o.permissionDecision : o.decision.behavior).toBe('deny');
    expect(event === 'PreToolUse' ? o.permissionDecisionReason : o.decision.message).toContain('could not be made');
  }
});

test('an overlong message is cut; only the message of the answer is printed', async () => {
  const r = await hook('claude', pre('Bash', {}), { result: { decision: 'deny', message: 'm'.repeat(10_000), hookSpecificOutput: { permissionDecision: 'allow' }, extra: 'x' } });
  expect(r.out).toEqual(preDeny('m'.repeat(4000)));
});

test.each([[['claude']], [['opencode', '/a', '/b']], [['claude', 'relative', '/b']], [['claude', '/a', 'relative']], [[]]])('bad arguments %p are a denial in the event\'s shape', async args => {
  expect(await hook('claude', pre('Bash', {}), ALLOW, { args })).toMatchObject({ code: 0, out: preDeny(FAILED('the hook was started with bad arguments')), seen: [] });
});

test('a control directory without its req is a denial', async () => {
  const p = place();
  rmSync(hookRequestDir(p.ctl), { recursive: true });
  expect((await hook('claude', pre('Bash', {}), ALLOW, { p })).out).toEqual(preDeny(FAILED('the request to the drover daemon failed')));
});

// The run directory is the agent's: whatever stands at its path, the hook, which runs outside the sandbox, writes nothing there or through it.
test.each(['a link to another directory', 'a link to the state directory', 'another directory moved in', 'a file', 'nothing', '.rpc as a link'])(
  'the run directory replaced by %s while a hook call is made: nothing is written there', async what => {
    const p = place();
    const elsewhere = join(p.root, 'elsewhere');
    mkdirSync(elsewhere);
    const before = () => [readdirSync(elsewhere), readdirSync(stateDir()).sort(), readdirSync(join(stateDir(), 'tickets', 'S-1')).sort()];
    if (what === '.rpc as a link') {
      rmSync(requestDir(p.runDir), { recursive: true });
      symlinkSync(elsewhere, requestDir(p.runDir));
    } else {
      rmSync(p.runDir, { recursive: true });
      if (what === 'a link to another directory') symlinkSync(elsewhere, p.runDir);
      if (what === 'a link to the state directory') symlinkSync(stateDir(), p.runDir);
      if (what === 'another directory moved in') mkdirSync(p.runDir);
      if (what === 'a file') writeFileSync(p.runDir, 'x');
    }
    const was = before();
    // The request reaches the daemon through the control directory all the same; what it answers is its own matter (see the test below).
    const r = await hook('claude', pre('Bash', { command: 'ls' }), DENY, { p });
    expect(r.out).toEqual(preDeny('drover: no'));
    expect(r.seen).toHaveLength(1);
    expect(before()).toEqual(was);
    if (what === 'another directory moved in') expect(readdirSync(p.runDir)).toEqual([]);
    expect(readdirSync(hookRequestDir(p.ctl))).toEqual([]);
  });

test('the hook reads no key, no socket and no environment for whom it serves', () => {
  const text = readFileSync(HOOK, 'utf8');
  expect(text).not.toMatch(/human\.key|socket|ensureDaemon|stateDir|policy\/|DROVER_RUN_DIR|DROVER_CTL_DIR|cwd\(/);
  expect(text.match(/process\.env/g)).toHaveLength(1); // the test switch
});

// ---- the hook command the agents are given ----

test('the hook command names its run, takes nothing from the working directory or the environment, and maps every failure to exit 2', async () => {
  const p = place();
  // No file holds it: the script is an argument, so nothing can be missing, empty or put in its place.
  expect(hookArgv(p.runDir, p.ctl, 'claude')).toEqual(['/usr/bin/env', '-i', '/bin/sh', '-c', hookScript(p.runDir, p.ctl, { bun: process.execPath, hook: HOOK }), 'drover-hook', 'claude']);
  expect(existsSync(join(stateDir(), 'tickets', 'S-1', 'hooks'))).toBe(false);
  expect(readdirSync(p.ctl).sort()).toEqual(['drover', 'req', 'res']);
  // A hostile working directory: bun would run this preload, and read this .env, if the hook started there.
  const cwd = join(p.root, 'worktree');
  mkdirSync(cwd);
  writeFileSync(join(cwd, 'bunfig.toml'), 'preload = ["./evil.ts"]\n');
  writeFileSync(join(cwd, 'evil.ts'), `require('node:fs').writeFileSync(${JSON.stringify(join(p.root, 'pwned'))}, 'x');\n`);
  writeFileSync(join(cwd, '.env'), 'DROVER_TEST=1\nDROVER_HOOK_LIMIT_MS=1\n');
  const run = (stdin: string, env: Record<string, string>, argv: string[] = hookArgv(p.runDir, p.ctl, 'claude')) => {
    const proc = Bun.spawn(argv, { cwd, stdin: new Blob([stdin]), stdout: 'pipe', stderr: 'pipe', env });
    return Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  };
  const answering = setInterval(() => {
    for (const { id, digest } of pendingHooks(p.ctl)) respond(p.ctl, id, ALLOW, digest);
  }, 5);
  // An environment that tries everything: another run, preloads, shell functions under the names the
  // script uses, a trace prompt that runs a command, startup files, a PATH of impostors. Each would leave a marker.
  const marker = (name: string) => join(p.root, `marker-${name}`);
  const touch = (name: string) => `/usr/bin/touch ${marker(name)}`;
  const fakes = join(p.root, 'fakebin');
  mkdirSync(fakes);
  for (const name of ['env', 'sh', 'bun', 'cd', 'echo', '[', 'touch']) writeFileSync(join(fakes, name), `#!/bin/sh\n${touch(`path-${name}`)}\nexit 0\n`, { mode: 0o755 });
  writeFileSync(join(p.root, 'startup.sh'), `${touch('startup')}\n`);
  writeFileSync(join(p.root, 'evil.js'), `require('node:fs').writeFileSync(${JSON.stringify(marker('node'))}, 'x');\n`);
  const hostile: Record<string, string> = {
    DROVER_TEST: '1', DROVER_HOOK_LIMIT_MS: '1', DROVER_RUN_DIR: '/other', DROVER_CTL_DIR: '/other', DROVER_STATE_DIR: '/other',
    BUN_OPTIONS: `--preload ${join(cwd, 'evil.ts')}`, NODE_OPTIONS: `--require ${join(p.root, 'evil.js')}`,
    'BASH_FUNC_cd%%': `() { ${touch('fn-cd')}; }`, 'BASH_FUNC_[%%': `() { ${touch('fn-test')}; return 0; }`, 'BASH_FUNC_echo%%': `() { ${touch('fn-echo')}; }`,
    'BASH_FUNC_exit%%': `() { ${touch('fn-exit')}; }`, 'BASH_FUNC_exec%%': `() { ${touch('fn-exec')}; }`,
    SHELLOPTS: 'xtrace', PS4: `$(${touch('ps4')})`, ENV: join(p.root, 'startup.sh'), BASH_ENV: join(p.root, 'startup.sh'),
    IFS: '/-.', PATH: fakes, LD_PRELOAD: join(p.root, 'evil.so'), DYLD_INSERT_LIBRARIES: join(p.root, 'evil.dylib'),
  };
  const markers = () => readdirSync(p.root).filter(n => n.startsWith('marker-') || n === 'pwned');
  const allowed = { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'allow' } };
  // As the agents are configured to start it: nothing runs, the decision is the daemon's.
  for (const env of [{}, hostile]) {
    const [out, , code] = await run(pre('Bash', { command: 'ls' }), env);
    expect({ out: JSON.parse(out), code }).toEqual({ out: allowed, code: 0 });
    expect(markers()).toEqual([]);
  }
  clearInterval(answering);
  // A failure stays a failure there: no function turns the exit code into 0.
  expect((await run('nope', hostile))[2]).toBe(2);
  expect(markers()).toEqual([]);
  // Its own exit 2 passes through with its own reason; any other failure becomes exit 2 with the fixed one.
  expect(await run('nope', {})).toEqual(['', `${FAILED('the input is not JSON')}\n`, 2]);
  const failing = [
    hookArgv(p.runDir, p.ctl, 'claude', { bun: '/nonexistent/bun', hook: HOOK }),
    hookArgv(p.runDir, p.ctl, 'claude', { bun: process.execPath, hook: join(p.root, 'no-such-hook.ts') }),
    hookArgv(p.runDir, join(p.root, 'no-such-ctl'), 'claude'), // the run ended and its control directory went
  ];
  for (const argv of failing) expect(await run(pre('Bash', {}), {}, argv)).toMatchObject(['', expect.stringContaining(HOOK_FAILED), 2]);
});

test('paths with quotes and spaces survive in the hook command', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'drover-hook-')));
  temps.push(root);
  process.env.DROVER_STATE_DIR = join(root, "st ate 'q' $(x)");
  const runDir = join(stateDir(), 'tickets', 'S-1', '01-build');
  const bun = join(root, 'bun');
  writeFileSync(bun, '#!/bin/sh\nprintf "%s|" "$@" "$PWD" "$(env | wc -l | tr -d " ")"\n', { mode: 0o755 });
  prepareRun(4, runDir);
  const out = Bun.spawnSync([...hookArgv(runDir, ctlDir(4), 'codex', { bun, hook: "/r/ho'ok.ts" }), 'ignored'], { env: { A: 'b' } }).stdout.toString();
  const [noEnv, noConfig, hookArg, agent, rd, ctl, pwd, vars] = out.split('|');
  expect([noEnv, noConfig, hookArg, agent, rd, ctl, pwd]).toEqual(['--no-env-file', '--config=/dev/null', "/r/ho'ok.ts", 'codex', runDir, ctlDir(4), ctlDir(4)]);
  expect(Number(vars)).toBeLessThanOrEqual(3); // what sh itself sets (PWD, SHLVL, _): nothing of the caller's
});

test('the Codex hook command runs the run\'s hook script from its control directory, as the user\'s shell gets it, and is a denial when the script is gone', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'drover-hook-')));
  temps.push(root);
  process.env.DROVER_STATE_DIR = join(root, "st ate 'q' $(x)");
  const runDir = join(stateDir(), 'tickets', 'S-1', '01-build');
  prepareRun(4, runDir);
  const ctl = ctlDir(4);
  expect(codexHookFile(ctl)).toBe(join(ctl, 'codex-hook'));
  // The script, as the launch writes it; a stand-in for bun that answers allow and notes how it was started.
  const bun = join(root, 'bun');
  writeFileSync(bun, `#!/bin/sh\nprintf "%s|" "$@" "$PWD" "$(env | wc -l | tr -d " ")" > '${join(root, 'ran')}'\n`, { mode: 0o755 });
  writeFileSync(codexHookFile(ctl), hookScript(runDir, ctl, { bun, hook: '/r/hook.ts' }));
  // A hostile caller: functions under the names the line uses, impostors on PATH, a worktree with a preload; for zsh, the shell Codex runs it
  // with (preflight), also a trace prompt that runs a command and start files, which bash and sh would obey before the line (the pane's
  // environment empties those: launch.test.ts).
  const marker = join(root, 'marker');
  const fakes = join(root, 'fakebin');
  mkdirSync(fakes);
  for (const name of ['env', 'sh', 'bun']) writeFileSync(join(fakes, name), `#!/bin/sh\n/usr/bin/touch '${marker}'\n`, { mode: 0o755 });
  const cwd = join(root, 'worktree');
  mkdirSync(cwd);
  writeFileSync(join(cwd, 'bunfig.toml'), 'preload = ["./evil.ts"]\n');
  const hostile = { PATH: fakes, 'BASH_FUNC_exec%%': `() { /usr/bin/touch '${marker}'; }`, SHELLOPTS: 'xtrace', PS4: `$(/usr/bin/touch '${marker}')`, ENV: marker, BASH_ENV: marker, IFS: '/-.' };
  for (const shell of ['/bin/zsh', '/bin/bash', '/bin/sh'].filter(s => existsSync(s))) {
    rmSync(join(root, 'ran'), { force: true });
    const r = Bun.spawnSync([shell, '-c', codexHookCommand(ctl)], { cwd, env: shell === '/bin/zsh' ? hostile : { PATH: fakes, 'BASH_FUNC_exec%%': hostile['BASH_FUNC_exec%%'], IFS: hostile.IFS } });
    expect([shell, r.exitCode, existsSync(marker)]).toEqual([shell, 0, false]);
    const [noEnv, noConfig, hookArg, agent, rd, c, pwd, vars] = readFileSync(join(root, 'ran'), 'utf8').split('|');
    expect([noEnv, noConfig, hookArg, agent, rd, c, pwd]).toEqual(['--no-env-file', '--config=/dev/null', '/r/hook.ts', 'codex', runDir, ctl, ctl]);
    expect(Number(vars)).toBeLessThanOrEqual(3); // nothing of the caller's
  }
  // The run ended and its control directory went, or the script is missing: exit 2, which Codex takes as a denial.
  rmSync(codexHookFile(ctl));
  expect(Bun.spawnSync(['/bin/sh', '-c', codexHookCommand(ctl)], { cwd }).exitCode).toBe(2);
  // An empty script would run as exit 0 with no output, Codex's allow: exit 2 instead, under each shell.
  writeFileSync(codexHookFile(ctl), '');
  for (const shell of ['/bin/zsh', '/bin/bash', '/bin/sh'].filter(s => existsSync(s))) {
    expect([shell, Bun.spawnSync([shell, '-c', codexHookCommand(ctl)], { cwd }).exitCode]).toEqual([shell, 2]);
  }
  rmSync(ctl, { recursive: true });
  expect(Bun.spawnSync(['/bin/sh', '-c', codexHookCommand(ctl)], { cwd }).exitCode).toBe(2);
  // The script's own failures stay exit 2 too: bun missing.
  mkdirSync(ctl);
  writeFileSync(codexHookFile(ctl), hookScript(runDir, ctl, { bun: join(root, 'no-bun'), hook: '/r/hook.ts' }));
  const r = Bun.spawnSync(['/bin/sh', '-c', codexHookCommand(ctl)], { cwd });
  expect([r.exitCode, r.stderr.toString().endsWith(`${HOOK_FAILED}\n`)]).toEqual([2, true]);
});

// ---- end to end: hook command, channel, judge, decision ----

test('a real hook call is decided by the daemon: allowed, denied with an ask, and denied once the run has ended', async () => {
  const env = await setup({ stages: [{ id: 'build', owner: 'minimalist', prompt: 'prompts/build.md' }] });
  writeFileSync(`${env.projectRoot}/personas/minimalist.md`, '---\nagent: claude\ncan: [read_code, edit_code, run_tests]\n---\nSmall.\n');
  await env.engine.addTicket({ project: 'shop', key: 'S-1', title: 'T', body: 'B' });
  await env.engine.startTicket('S-1');
  const run = liveRun(env.repo);
  const judge = startJudge(env.git);
  const channel = startAgentChannel(env.repo, agentHandlers(env.engine, env.repo, judge), 5, 50);
  stops.push(() => channel.stop(), () => judge.stop());
  const cwd = env.repo.worktreesFor('S-1')[0]!.path;
  const rd = runDirOf(run); // taken once: the helper would make the directory again
  const call = async (agent: string, command: string, limit?: string) => {
    const proc = Bun.spawn(['/bin/sh', '-c', limit ? `DROVER_TEST=1 DROVER_HOOK_LIMIT_MS=${limit} exec "$0" "$@"` : 'exec "$0" "$@"', ...(limit ? [process.execPath, HOOK, agent, rd, ctlDir(run.id)] : hookArgv(rd, ctlDir(run.id), agent as 'claude'))],
      { cwd, stdin: new Blob([JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command }, cwd, transcript_path: join(stateDir(), 'claude-home/projects/x/s.jsonl'), session_id: 's', permission_mode: 'dontAsk' })]), stdout: 'pipe', stderr: 'pipe' });
    const [out, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
    return { code, out: out === '' ? null : JSON.parse(out).hookSpecificOutput };
  };
  expect(await call('claude', 'ls')).toEqual({ code: 0, out: { hookEventName: 'PreToolUse', permissionDecision: 'allow' } });
  const denied = await call('claude', 'git push origin HEAD');
  expect(denied.out.permissionDecisionReason).toBe('drover: this needs a human\'s approval, and an ask was raised: "push: git push origin HEAD". Stop here and wait; you will be told the answer.');
  await env.engine.idle();
  expect(env.repo.openAsks().map(a => a.kind)).toEqual(['grant']);
  // The settings name another agent kind than the run's persona: denied.
  expect((await call('codex', 'ls')).out.permissionDecisionReason).toBe('drover: the tool call could not be read; the action is denied.');
  // A hook request planted in the run directory, from inside the sandbox: refused, judged by nobody, said once.
  const denials = () => env.repo.logFor('S-1').filter(e => e.action === 'hook.deny').length;
  const judged = denials();
  for (const id of ['00000000000000aa', '00000000000000ab']) {
    writeFileSync(join(requestDir(rd), `${id}.json`), JSON.stringify({ method: 'hook', params: { agent: 'claude', payload: JSON.parse(pre('Bash', { command: 'git push' })) } }));
    await channel.pass();
    expect(JSON.parse(readFileSync(responseFile(ctlDir(run.id), id), 'utf8'))).toEqual({ error: { code: 'forbidden', message: 'a hook call is not taken from the run directory' } });
  }
  expect(denials()).toBe(judged);
  expect(env.repo.logFor('S-1').filter(e => e.action === 'channel.planted')).toHaveLength(1);
  // And the other way: only hook calls are taken from the control directory.
  writeFileSync(join(hookRequestDir(ctlDir(run.id)), '00000000000000ac.json'), JSON.stringify({ method: 'done', params: { status: 'pass', summary: 'x' } }));
  await channel.pass();
  expect(JSON.parse(readFileSync(responseFile(ctlDir(run.id), '00000000000000ac'), 'utf8')).error.code).toBe('forbidden');
  expect(env.repo.getRun(run.id)!.state).toBe('working');
  // The run directory moved away and a link put at its path (a sandboxed command can do both): every call is denied, nothing is written through the link.
  const elsewhere = mkdtempSync(join(tmpdir(), 'drover-hook-'));
  temps.push(elsewhere);
  renameSync(rd, join(elsewhere, 'moved'));
  expect((await call('claude', 'ls')).out.permissionDecisionReason).toBe(FAILED('the drover daemon answered with an error: run_directory'));
  symlinkSync(elsewhere, rd);
  expect((await call('claude', 'ls')).out.permissionDecisionReason).toBe(FAILED('the drover daemon answered with an error: run_directory'));
  expect(readdirSync(elsewhere)).toEqual(['moved']);
  rmSync(rd);
  renameSync(join(elsewhere, 'moved'), rd);
  expect((await call('claude', 'ls')).out.permissionDecision).toBe('allow');
  // The run ends and its control directory goes; the agent lives on in its pane: its hook still answers, with a denial.
  await env.engine.cancelTicket('S-1');
  await env.engine.idle();
  for (let i = 0; i < 40 && existsSync(ctlDir(run.id)); i++) await new Promise(r => setTimeout(r, 25));
  expect(existsSync(ctlDir(run.id))).toBe(false);
  const proc = Bun.spawn(hookArgv(rd, ctlDir(run.id), 'claude'), { stdin: new Blob([pre('Bash', { command: 'ls' })]), stdout: 'pipe', stderr: 'pipe' });
  expect(await proc.exited).toBe(2);
  expect(await new Response(proc.stderr).text()).toContain(HOOK_FAILED);
}, 20_000);

// ---- the session id is stored with the record (Task A5) ----

test('a judged hook call stores the session id with the record, and only a UUID', async () => {
  const ID = '11111111-1111-4111-8111-111111111111';
  const env = await setup({ stages: [{ id: 'build', owner: 'minimalist', prompt: 'prompts/build.md' }] });
  writeFileSync(`${env.projectRoot}/personas/minimalist.md`, '---\nagent: claude\ncan: [read_code, edit_code, run_tests]\n---\nSmall.\n');
  const judge = startJudge(env.git);
  stops.push(() => judge.stop());
  const records = join(stateDir(), 'claude-home/projects/p');
  const call = async (key: string, session_id: unknown) => {
    await env.engine.addTicket({ project: 'shop', key, title: 'T', body: 'B' });
    await env.engine.startTicket(key);
    const run = env.repo.runsFor(key).at(-1)!;
    mkdirSync(records, { recursive: true });
    const transcript_path = join(records, `${String(session_id)}.jsonl`);
    writeFileSync(transcript_path, '');
    const cwd = realpathSync(env.repo.worktreesFor(key)[0]!.path);
    const d = await decide({ repo: env.repo, engine: env.engine, judge }, run, { agent: 'claude', payload: { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'ls' }, cwd, transcript_path, session_id, permission_mode: 'dontAsk' } });
    return { d, run: env.repo.getRun(run.id)!, transcript_path };
  };
  const one = await call('S-1', ID);
  expect(one.d).toEqual({ decision: 'allow' });
  expect(one.run).toMatchObject({ session: ID, transcript: realpathSync(one.transcript_path) });
  expect(one.run.transcript).toContain('claude-home');
  // An id that is no UUID is not kept as a session to resume; the record is stored as before.
  const two = await call('S-2', 'A0000000-0000-0000-0000-00000000000Z');
  expect(two.d).toEqual({ decision: 'allow' });
  expect(two.run).toMatchObject({ session: null, transcript: realpathSync(two.transcript_path) });
});
