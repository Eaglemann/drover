import { afterAll, expect, test } from 'bun:test';
import { existsSync, mkdirSync, realpathSync, symlinkSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, relative } from 'node:path';
import { type Action, actionKey, actionsOf, MAX_COMMAND, realNearest } from '../../src/policy/actions';
import { evaluate, type Verdict } from '../../src/policy/evaluate';
import { layout } from './helpers-policy';

const l = layout();
const { root, wt, stateDir, ticketDir, runDir, projectRoot, outsideDir, cli, policy, write, unreal } = l;
afterAll(l.remove);

const shell = (command: string): Action => ({ kind: 'shell', command });
/** The verdict on a tool call: every action it yields must pass, as in the hook. */
const call = (agent: 'claude' | 'codex', tool: string, input: unknown, p = policy(), cwd = wt): Verdict =>
  actionsOf(agent, tool, input, cwd).map(a => evaluate(p, a)).find(v => v.decision === 'deny') ?? { decision: 'allow' };
const tail = (s: string) => (s.length > 80 ? `…${s.slice(-79)}` : s);
const caseBlind = existsSync(join(wt, 'SRC'));   // macOS by default

test('in-fence edit', () => expect(evaluate(policy(), write('src/a.ts'))).toEqual({ decision: 'allow' }));
test('out-of-fence edit', () => expect(evaluate(policy(), write('lib/a.ts'))).toMatchObject({ decision: 'deny', reason: 'fence', title: 'edit outside the fence: api:lib/a.ts', repo: 'api', path: 'lib/a.ts' }));
test('ask-first beats the fence', () => expect(evaluate(policy(), write('package.json'))).toMatchObject({ reason: 'ask_first', category: 'dependencies', repo: 'api', path: 'package.json' }));
test('an approved ask-first file is allowed', () => expect(evaluate(policy({ approved: [{ repo: 'api', path: 'package.json' }] }), write('package.json')).decision).toBe('allow'));
test('a new top-level folder needs naming', () => {
  expect(evaluate(policy({ fence: { api: ['.'] } }), write('newpkg/index.ts'))).toMatchObject({ reason: 'fence' });
  expect(evaluate(policy({ fence: { api: ['.', 'newpkg'] } }), write('newpkg/index.ts')).decision).toBe('allow');
});
test('the run directory is writable by a read-only persona', () => expect(evaluate(policy({ can: ['read_code'] }), { kind: 'write', path: `${runDir}/findings.json` }).decision).toBe('allow'));
test('a read-only persona cannot edit or run', () => {
  expect(evaluate(policy({ can: ['read_code'] }), write('src/a.ts'))).toMatchObject({ reason: 'power', title: 'outside powers (edit_code): ' + tail(`${wt}/src/a.ts`) });
  expect(evaluate(policy({ can: ['read_code'] }), { kind: 'shell', command: 'npm test' })).toMatchObject({ reason: 'power' });
  expect(evaluate(policy({ can: ['read_code'] }), { kind: 'shell', command: 'git diff' }).decision).toBe('allow');
});

test('edit_docs reaches only the two places', () => {
  const p = policy({ can: ['read_code', 'edit_docs'], fence: { api: ['.'] }, askFirst: {} });
  expect(evaluate(p, write('docs/decisions/0001.md')).decision).toBe('allow');
  expect(evaluate(p, write('docs/decisions/new/0002.md')).decision).toBe('allow');
  expect(evaluate(p, write('ARCHITECTURE.md')).decision).toBe('allow');
  for (const rel of ['README.md', 'docs/README.md', 'docs/decisions.md', 'docs/ARCHITECTURE.md', 'src/a.ts', 'x/docs/decisions/1.md', 'docs/decisions']) {
    expect(evaluate(p, write(rel))).toMatchObject({ reason: 'power', title: `outside powers (edit_code): ${tail(join(wt, rel))}` });
  }
  expect(call('claude', 'Write', { file_path: `${wt}/docs/decisions/../../src/a.ts`, content: '' }, p)).toMatchObject({ reason: 'power' });
  // the power is not a way round ask-first: plan 5 adds that exemption, not this one
  expect(evaluate(policy({ can: ['edit_docs'], fence: { api: ['.'] } }), write('ARCHITECTURE.md'))).toMatchObject({ reason: 'ask_first', category: 'architecture' });
  expect(evaluate(policy({ can: ['read_code'], fence: { api: ['.'] } }), write('ARCHITECTURE.md'))).toMatchObject({ reason: 'power', title: expect.stringContaining('(edit_docs)') });
});

test('a grant allows the exact action once named', () => {
  const p = policy({ grants: ['shell:git push origin HEAD'] });
  expect(evaluate(p, { kind: 'shell', command: 'git  push origin HEAD' })).toEqual({ decision: 'allow', uses: 'shell:git push origin HEAD' });
  expect(evaluate(p, { kind: 'shell', command: 'git push origin main' })).toMatchObject({ reason: 'never_auto' });
});

test('a grant is for one spelling of one action and never for drover\'s own files', () => {
  const p = policy({ grants: ['shell:git push origin HEAD', `write:${wt}/lib/a.ts`, `read:${wt}/.env`, `read:${stateDir}/human.key`, `shell:cat ${stateDir}/human.key`,
    'tool:WebFetch', 'shell:echo deploying git push'] });
  for (const c of ['git push origin HEAD --force', 'git push origin HEAD; rm -rf /', 'git push origin HEAD\nrm -rf /', 'git push\norigin HEAD', 'git push origin head',
    'echo deploying\ngit push', 'echo deploying; git push']) expect(evaluate(p, shell(c))).toMatchObject({ decision: 'deny' });
  expect(evaluate(p, shell(' git\tpush   origin HEAD '))).toMatchObject({ decision: 'allow', uses: 'shell:git push origin HEAD' });
  expect(evaluate(p, write('lib/a.ts'))).toEqual({ decision: 'allow', uses: `write:${wt}/lib/a.ts` });
  expect(evaluate(p, write('lib/b.ts'))).toMatchObject({ reason: 'fence' });
  // leave to write a file is not leave to delete it
  expect(evaluate(policy({ grants: [`write:${wt}/src/a.test.ts`] }), write('src/a.test.ts', true))).toMatchObject({ reason: 'never_auto', key: `delete:${wt}/src/a.test.ts` });
  expect(evaluate(policy({ grants: [`delete:${wt}/src/a.test.ts`] }), write('src/a.test.ts', true))).toEqual({ decision: 'allow', uses: `delete:${wt}/src/a.test.ts` });
  expect(evaluate(p, { kind: 'read', path: `${wt}/.env` })).toMatchObject({ decision: 'allow', uses: `read:${wt}/.env` });
  expect(evaluate(p, { kind: 'write', path: `${wt}/.env` })).toMatchObject({ reason: 'never_auto' });
  expect(evaluate(p, { kind: 'read', path: `${stateDir}/human.key` })).toMatchObject({ reason: 'hard' });
  expect(evaluate(p, shell(`cat ${stateDir}/human.key`))).toMatchObject({ reason: 'hard' });
  expect(evaluate(p, { kind: 'tool', name: 'WebFetch' })).toMatchObject({ reason: 'hard' });
  expect(evaluate(policy({ grants: ['shell:git push'], overBudget: true }), shell('git push'))).toMatchObject({ reason: 'hard' });
  // the key of a denial is the key a grant for it carries
  const denied = evaluate(policy(), shell('git  push   origin HEAD')) as { key: string };
  expect(denied.key).toBe('shell:git push origin HEAD');
  expect(evaluate(policy({ grants: [denied.key] }), shell('git push origin HEAD')).decision).toBe('allow');
  const fenced = evaluate(policy(), write('lib/a.ts')) as { key: string };
  expect(evaluate(policy({ grants: [fenced.key] }), write('lib/a.ts')).decision).toBe('allow');
});

test('state files are hard denied', () => {
  for (const a of [{ kind: 'read', path: `${stateDir}/human.key` }, { kind: 'write', path: `${ticketDir}/scope.json` }, { kind: 'read', path: `${stateDir}/tickets/OTHER/ticket.md` }] as Action[])
    expect(evaluate(policy(), a)).toMatchObject({ reason: 'hard' });
  expect(evaluate(policy(), { kind: 'read', path: `${ticketDir}/ticket.md` }).decision).toBe('allow');
  for (const c of [`cat ${stateDir}/human.key`, `cat "${stateDir}/human.key" | head`, `sqlite3 ${stateDir}/drover.db .dump`, `x=$(cat ${stateDir}/human.key)`])
    expect(evaluate(policy(), { kind: 'shell', command: c })).toMatchObject({ reason: 'hard' });
  expect(evaluate(policy(), { kind: 'shell', command: `cat ${ticketDir}/ticket.md` }).decision).toBe('allow');
  // the same with the policy's directories spelled through a symlink
  const p = policy({ stateDir: unreal(stateDir), ticketDir: unreal(ticketDir), runDir: unreal(runDir) });
  expect(evaluate(p, { kind: 'read', path: `${stateDir}/human.key` })).toMatchObject({ reason: 'hard' });
  expect(evaluate(p, { kind: 'write', path: `${ticketDir}/scope.json` })).toMatchObject({ reason: 'hard' });
  expect(evaluate(p, { kind: 'write', path: `${runDir}/findings.json` }).decision).toBe('allow');
  // a relative link to the key, read through the shell
  symlinkSync(relative(runDir, `${stateDir}/human.key`), `${runDir}/k`);
  expect(evaluate(policy(), { kind: 'shell', command: `cat ${runDir}/k` })).toMatchObject({ reason: 'hard' });
});

test('no spelling of a path reaches drover\'s own files', () => {
  symlinkSync(stateDir, join(wt, 'st'));                       // links an agent's shell command could have made
  symlinkSync(join(stateDir, 'human.key'), join(wt, 'src', 'key.ts'));
  symlinkSync(join(stateDir, 'nothing-yet'), join(runDir, 'dangling'));
  symlinkSync('../../state', join(wt, 'src', 'up'));
  const key = join(stateDir, 'human.key');
  const spellings = [key, unreal(key), `${wt}/../state/human.key`, `${wt}/st/human.key`, `${wt}/src/key.ts`, `${wt}/src/up/human.key`, `${stateDir}//human.key`,
    `${stateDir}/./human.key`, `${stateDir}/tickets/../human.key`, `${ticketDir}/../../human.key`, `${runDir}/../../../human.key`, `${runDir}/k`,
    `${wt}/src/../st/tickets/S-1/../../human.key`, `${unreal(wt)}/st/./tickets//OTHER/../../human.key`];
  if (caseBlind) spellings.push(`${stateDir}/HUMAN.KEY`, `${root}/STATE/Human.Key`, `${wt}/ST/human.key`, `${stateDir.toUpperCase()}/human.key`);
  const builder = policy({ fence: { api: ['.'] } });
  const hardDenied: Verdict = { decision: 'deny', reason: 'hard', message: `drover's own files are not yours to touch: ${key}` };
  for (const path of spellings) {
    expect(call('claude', 'Read', { file_path: path }, builder)).toEqual(hardDenied);
    expect(call('claude', 'Write', { file_path: path, content: '' }, builder)).toEqual(hardDenied);
    expect(call('claude', 'Edit', { file_path: path }, builder)).toEqual(hardDenied);
    expect(call('claude', 'NotebookEdit', { notebook_path: path }, builder)).toEqual(hardDenied);
    expect(call('claude', 'Grep', { pattern: 'x', path }, builder)).toEqual(hardDenied);
    expect(call('codex', 'apply_patch', { command: `*** Begin Patch\n*** Update File: ${path}\n*** End Patch` }, builder)).toEqual(hardDenied);
    for (const c of [`cat ${path}`, `cat "${path}"`, `cat '${path}'`, `head -1 ${path} | wc -c`, `ls && cat ${path}`, `cp ${path} /tmp/k`, `cat <${path}`, `echo $(cat ${path})`,
      `bash -c "cat ${path}"`, `python3 -c 'print(open("${path}").read())'`, `grep --file=${path} x`, `tail -n1 -- ${path}`]) {
      expect(evaluate(builder, shell(c))).toEqual(hardDenied);
    }
  }
  // relative spellings, from the working directory and from where a cd leads
  for (const c of ['cat ../state/human.key', 'cat st/human.key', 'cat src/key.ts', 'cat ./src/up/human.key', 'cd .. && cat state/human.key', 'cd st && cat human.key',
    `cd ${ticketDir} && cat ../../human.key`, `cd ${stateDir}; ls`, 'cd st/tickets && ls', 'ls st', 'cat ~+/st/human.key', 'ls /', 'rg key /', 'cat st/hum*', 'cat st/*/S-1/ticket.md', 'ls src/up/tickets']) {
    expect(evaluate(builder, shell(c))).toMatchObject({ reason: 'hard' });
  }
  // the launch settings, the run's drover command, the database, another ticket, this ticket's daemon-only files
  for (const rel of ['runs/9/drover', 'runs/9/settings.json', 'drover.db', 'drover.db-wal', 'tickets/OTHER/ticket.md', 'tickets', '']) {
    expect(call('claude', 'Read', { file_path: join(stateDir, rel) })).toMatchObject({ reason: 'hard' });
    expect(call('claude', 'Write', { file_path: join(stateDir, rel), content: '' })).toMatchObject({ reason: 'hard' });
    expect(evaluate(policy(), shell(`cat ${join(stateDir, rel)}`))).toMatchObject({ reason: 'hard' });
  }
  for (const rel of ['scope.json', 'repos.json', 'ticket.md', 'notes/feedback.md', 'notes/new.md', 'fake.json', '']) {
    expect(call('claude', 'Write', { file_path: join(ticketDir, rel), content: '' })).toMatchObject({ reason: 'hard' });
    expect(call('codex', 'apply_patch', { command: `*** Begin Patch\n*** Delete File: ${join(ticketDir, rel)}\n*** End Patch` })).toMatchObject({ reason: 'hard' });
    for (const c of [`cp x ${join(ticketDir, rel)}`, `echo '{}' > ${join(ticketDir, rel)}`, `rm ${join(ticketDir, rel)}`, `cd ${ticketDir} && touch ./${rel}`]) {
      expect(evaluate(policy(), shell(c))).toMatchObject({ reason: 'hard' });
    }
  }
  expect(call('claude', 'Write', { file_path: `${runDir}/dangling`, content: '' })).toMatchObject({ reason: 'hard' }); // would create <state>/nothing-yet
  expect(call('claude', 'Write', { file_path: runDir, content: '' })).toMatchObject({ reason: 'hard' });
  expect(call('claude', 'Write', { file_path: `${runDir}/../01-buildx/a`, content: '' })).toMatchObject({ reason: 'hard' });
});

test('a search from a folder above drover\'s files is a search of them', () => {
  for (const dir of [root, unreal(root), `${wt}/..`, '/', realpathSync('/tmp')]) {
    if (!realNearest(stateDir).startsWith(realNearest(dir))) continue;
    expect(call('claude', 'Grep', { pattern: 'key', path: dir })).toMatchObject({ reason: 'hard' });
    expect(call('claude', 'Glob', { pattern: '**/*.key', path: dir })).toMatchObject({ reason: 'hard' });
    expect(evaluate(policy(), shell(`rg key ${dir}`))).toMatchObject({ reason: 'hard' });
    expect(evaluate(policy(), shell(`find ${dir} -name human.key`))).toMatchObject({ reason: 'hard' });
  }
  for (const pattern of ['../**/*.key', '../*/human.key', `${root}/*/human.key`, `${stateDir}/*`, `${stateDir}/tickets/*/ticket.md`, '../state/tickets/S-*/ticket.md', 'st/**']) {
    expect(call('claude', 'Glob', { pattern })).toMatchObject({ reason: 'hard' });
    expect(call('claude', 'Grep', { pattern: 'x', glob: pattern })).toMatchObject({ reason: 'hard' });
    expect(evaluate(policy(), shell(`cat ${pattern}`))).toMatchObject({ reason: 'hard' });
  }
  expect(call('claude', 'Grep', { pattern: 'x', path: ticketDir, glob: '**/*.md' }).decision).toBe('allow');
  expect(call('claude', 'Glob', { pattern: 'notes/*.md', path: ticketDir }).decision).toBe('allow');
  expect(call('claude', 'Glob', { pattern: '../OTHER/*', path: ticketDir })).toMatchObject({ reason: 'hard' });
  expect(call('claude', 'Grep', { pattern: 'x' }).decision).toBe('allow');
  expect(call('claude', 'Glob', { pattern: 'src/**/*.ts' }).decision).toBe('allow');
});

test('the ticket folder may be read, the run directory written, and nothing else of drover\'s', () => {
  const reader = policy({ can: [] });
  for (const rel of ['ticket.md', 'scope.json', 'notes/feedback.md', '01-build/notes.txt', '']) {
    expect(call('claude', 'Read', { file_path: join(ticketDir, rel) }, reader).decision).toBe('allow');
    expect(call('claude', 'Read', { file_path: unreal(join(ticketDir, rel)) }, reader).decision).toBe('allow');
  }
  for (const rel of ['findings.json', 'a/b/c.md', '.rpc/1.json', 'result.json']) {
    expect(call('claude', 'Write', { file_path: join(runDir, rel), content: '' }, reader).decision).toBe('allow');
    expect(call('claude', 'Write', { file_path: `${wt}/../state/tickets/S-1/01-build/${rel}`, content: '' }, reader).decision).toBe('allow');
    expect(call('codex', 'apply_patch', { command: `*** Begin Patch\n*** Add File: ${join(runDir, rel)}\n+x\n*** End Patch` }, reader).decision).toBe('allow');
  }
  const p = policy({ can: ['read_code', 'run_tests'] });
  for (const c of [`cat ${ticketDir}/ticket.md`, `cat ${ticketDir}/notes/feedback.md | head -20`, `ls ${ticketDir}`, `ls ${ticketDir}/notes/*.md`, `rg TODO ${ticketDir}/notes`,
    `cat ${unreal(ticketDir)}/ticket.md`, `cat ${runDir}/notes.txt`, `cp src/a.ts ${runDir}/a.ts`, `echo x > ${runDir}/out.txt`, `cd ${runDir} && touch x`, `mkdir -p ${runDir}/a/b`]) {
    expect(evaluate(p, shell(c))).toEqual({ decision: 'allow' });
  }
  // a command that does more than read names nothing of the ticket folder but the run directory
  for (const c of [`cp ${ticketDir}/ticket.md /tmp/x`, `cat ${ticketDir}/ticket.md | python3 -`, `touch ${ticketDir}/notes/x`, `tee ${ticketDir}/scope.json`]) {
    expect(evaluate(p, shell(c))).toMatchObject({ reason: 'hard' });
  }
});

test('a state directory under the home folder is reached by ~ too', () => {
  const home = join(homedir(), '.drover-policy-test-not-there');   // never created: only its name is compared
  const p = policy({ stateDir: home, ticketDir: join(home, 'tickets/S-1'), runDir: join(home, 'tickets/S-1/01-build') });
  for (const c of ['cat ~/.drover-policy-test-not-there/human.key', 'cat ~/.drover-policy-test-not-there/tickets/S-2/ticket.md', 'ls ~', 'rg key ~/',
    'cat $HOME/.drover-policy-test-not-there/human.key'.replace('$HOME', homedir()), 'cd ~/.drover-policy-test-not-there && cat human.key', 'cd && cat .drover-policy-test-not-there/human.key',
    'cd; cat .drover-policy-test-not-there/human.key']) {
    expect(evaluate(p, shell(c))).toMatchObject({ reason: 'hard' });
  }
  expect(evaluate(p, shell('cat ~/.drover-policy-test-not-there/tickets/S-1/ticket.md')).decision).toBe('allow');
  for (const c of ['cat "$HOME/.drover-policy-test-not-there/human.key"', 'cat ${HOME}/.drover-policy-test-not-there/human.key', 'x=$HOME/.drover-policy-test-not-there; cat $x/human.key'])
    expect(evaluate(p, shell(c))).toMatchObject({ reason: 'hard' });
  // a variable drover cannot know hides the path: such a command is never in the read class, and the sandbox is what stops it
  expect(evaluate(policy({ ...p, can: ['read_code'] }), shell('cat "$D/human.key"'))).toMatchObject({ reason: 'power' });
});

test('unknown tools are hard denied; AskUserQuestion points to drover ask', () => {
  expect(call('claude', 'AskUserQuestion', { questions: [] })).toEqual({ decision: 'deny', reason: 'hard', message: `Ask through drover instead: ${cli} ask --type question|choice --title "<short>".` });
  for (const name of ['WebFetch', 'WebSearch', 'Agent', 'Skill', 'MultiEdit', 'mcp__github__create_pull_request', 'mcp__fs__write_file', 'mcp__x__Bash', 'bash', 'BASH', 'Bash ',
    'Write\n', 'read', '', 'constructor', '__proto__', 'toString', 'hasOwnProperty', 'apply_patch', 'update_plan', 'shell', 'exec_command', 'ExitPlanMode', 'KillShell', 'BashOutput']) {
    expect(call('claude', name, { command: 'ls', file_path: `${wt}/src/a.ts`, path: wt })).toEqual({ decision: 'deny', reason: 'hard', message: `drover does not allow the ${name} tool.` });
  }
  for (const name of ['Read', 'Write', 'Edit', 'Glob', 'Grep', 'TodoWrite', 'web_search', 'mcp__github__merge', 'shell', 'local_shell', 'view_image', ''])
    expect(call('codex', name, { command: 'ls', file_path: `${wt}/src/a.ts` })).toMatchObject({ reason: 'hard' });
  for (const agent of ['fake', 'opencode', 'cursor', 'Claude', '', undefined, null, 1]) {
    expect(actionsOf(agent as 'claude', 'Bash', { command: 'ls' }, wt)).toEqual([{ kind: 'tool', name: 'Bash' }]);
    expect(actionsOf(agent as 'claude', 'TodoWrite', {}, wt)).toEqual([{ kind: 'tool', name: 'TodoWrite' }]);
  }
  expect(evaluate(policy(), { kind: 'tool', name: 'x'.repeat(5000) }).decision).toBe('deny');
  expect(evaluate(policy(), { kind: 'nothing' } as unknown as Action)).toMatchObject({ reason: 'hard' });
});

test('the tools that change nothing are allowed, also for a persona with no power', () => {
  for (const name of ['TodoWrite', 'TaskCreate', 'TaskGet', 'TaskList', 'TaskUpdate', 'TaskStop', 'ToolSearch']) expect(actionsOf('claude', name, {}, wt)).toEqual([]);
  expect(actionsOf('codex', 'update_plan', { plan: [] }, wt)).toEqual([]);
  expect(call('claude', 'TodoWrite', { todos: [] }, policy({ can: [] })).decision).toBe('allow');
  expect(actionsOf('claude', 'TodoWrite', null, wt)).toEqual([{ kind: 'tool', name: 'TodoWrite' }]);
});

test('input of the wrong shape is a tool action, which is denied', () => expect(actionsOf('claude', 'Bash', { cmd: 1 }, wt)).toEqual([{ kind: 'tool', name: 'Bash' }]));

test('empty, malformed and oversized hook input is denied', () => {
  const big = `echo ${'a'.repeat(1024 * 1024)}`;
  const cases: [('claude' | 'codex'), string, unknown][] = [
    ['claude', 'Bash', undefined], ['claude', 'Bash', null], ['claude', 'Bash', 'ls'], ['claude', 'Bash', ['ls']], ['claude', 'Bash', 7], ['claude', 'Bash', {}],
    ['claude', 'Bash', { command: '' }], ['claude', 'Bash', { command: 7 }], ['claude', 'Bash', { command: ['ls'] }], ['claude', 'Bash', { command: { toString: () => 'ls' } }],
    ['claude', 'Bash', { command: null }], ['claude', 'Bash', { command: 'ls\0' }], ['claude', 'Bash', { command: 'cat a\0b' }], ['claude', 'Bash', { command: big }],
    ['claude', 'Bash', { command: 'x'.repeat(MAX_COMMAND + 1) }], ['claude', 'Bash', Object.create({ command: 'ls' })], ['claude', 'Monitor', {}],
    ['claude', 'Read', {}], ['claude', 'Read', { file_path: '' }], ['claude', 'Read', { file_path: 7 }], ['claude', 'Read', { path: `${wt}/src/a.ts` }],
    ['claude', 'Read', { file_path: `${wt}/src/a.ts\0.png` }], ['claude', 'Read', { file_path: `${wt}/${'a/'.repeat(4000)}x` }], ['claude', 'Read', { file_path: [`${wt}/src/a.ts`] }],
    ['claude', 'Write', {}], ['claude', 'Write', { content: 'x' }], ['claude', 'Write', { file_path: null, content: 'x' }], ['claude', 'Write', { file_path: `${wt}/a\0b` }],
    ['claude', 'Edit', { path: `${wt}/src/a.ts` }], ['claude', 'Edit', { file_path: {} }], ['claude', 'NotebookEdit', { file_path: `${wt}/a.ipynb` }],
    ['claude', 'Grep', {}], ['claude', 'Grep', { pattern: 7 }], ['claude', 'Grep', { pattern: 'x', path: 7 }], ['claude', 'Grep', { pattern: 'x', glob: ['*.ts'] }],
    ['claude', 'Grep', { pattern: 'x', path: '' }], ['claude', 'Grep', { pattern: 'x', glob: 'a\0' }], ['claude', 'Glob', {}], ['claude', 'Glob', { pattern: '' }],
    ['claude', 'Glob', { pattern: '*', path: {} }], ['claude', 'LSP', { filePath: 7 }], ['claude', 'LSP', { path: [] }],
    ['codex', 'Bash', {}], ['codex', 'Bash', { command: ['bash', '-lc', 'ls'] }], ['codex', 'Bash', { cmd: 'ls' }], ['codex', 'Bash', { command: big }],
    ['codex', 'apply_patch', {}], ['codex', 'apply_patch', { command: '' }], ['codex', 'apply_patch', { command: ['*** Begin Patch'] }],
    ['codex', 'apply_patch', { command: '*** Begin Patch\n*** End Patch' }], ['codex', 'apply_patch', { command: 'no patch at all' }],
    ['codex', 'apply_patch', { command: '*** Begin Patch\n*** Update File: \n*** End Patch' }], ['codex', 'apply_patch', { command: '*** Begin Patch\n*** Update File: a\0b\n*** End Patch' }],
    ['codex', 'apply_patch', { command: '*** Begin Patch\n*** Update File: src/a.ts\n*** Rename File: src/a.ts -> ../x\n*** End Patch' }],
    ['codex', 'apply_patch', { command: '*** Begin Patch\n*** Update File: src/a.ts\n*** Copy to: /etc/x\n*** End Patch' }],
    ['codex', 'apply_patch', { input: '*** Begin Patch\n*** Update File: src/a.ts\n*** End Patch' }],
  ];
  for (const [agent, tool, input] of cases) {
    expect(actionsOf(agent, tool, input, wt)).toEqual([{ kind: 'tool', name: tool }]);
    expect(call(agent, tool, input)).toMatchObject({ decision: 'deny', reason: 'hard' });
  }
  // a working directory that is missing or not absolute: nothing relative can be placed
  for (const cwd of ['', 'wt', './', undefined, null, 7, `${wt}\0`]) {
    expect(actionsOf('claude', 'Read', { file_path: `${wt}/src/a.ts` }, cwd as string)).toEqual([{ kind: 'tool', name: 'Read' }]);
    expect(actionsOf('claude', 'Bash', { command: 'ls' }, cwd as string)).toEqual([{ kind: 'tool', name: 'Bash' }]);
  }
  for (const name of [undefined, null, 7, {}, ['Bash']]) expect(actionsOf('claude', name as unknown as string, { command: 'ls' }, wt)).toEqual([{ kind: 'tool', name: '' }]);
  for (const command of [big, 'ls\0', 7, null, undefined, ['ls']]) expect(evaluate(policy(), { kind: 'shell', command } as Action)).toMatchObject({ decision: 'deny', reason: 'hard' });
  // actions built by hand, as the diff check does, with a path that cannot be judged
  for (const path of ['', 'src/a.ts', './x', `${wt}/a\0b`, 7, null, undefined, {}]) {
    expect(evaluate(policy(), { kind: 'write', path } as Action)).toMatchObject({ decision: 'deny', reason: 'hard' });
    expect(evaluate(policy(), { kind: 'read', path } as Action)).toMatchObject({ decision: 'deny', reason: 'hard' });
  }
});

test('a hostile command of the largest size is judged quickly', () => {
  const pad = (unit: string) => unit.repeat(Math.floor(MAX_COMMAND / unit.length) - 1);
  const started = performance.now();
  for (const c of [pad('git '), pad('git reset '), pad('npm -a b '), pad('=.env.a'), pad('a=.pem '), pad('"a" '), pad("'"), pad('../'), pad('x/'), pad('$'), pad('; '),
    pad('rm x '), pad('a/b/c/d/e/f/g '), `${pad('"x ')}`, pad('cd .. && '), pad('bash -c "bash -c \'ls\'" ')]) {
    expect(evaluate(policy(), shell(c)).decision).toBeDefined();
  }
  expect(performance.now() - started).toBeLessThan(15000);
});

test('over budget denies all but the drover command', () => {
  const p = policy({ overBudget: true, grants: ['shell:ls', `write:${wt}/src/a.ts`, `read:${wt}/src/a.ts`] });
  const stop: Verdict = { decision: 'deny', reason: 'hard', message: 'This ticket is over its token budget. Stop and wait.' };
  for (const a of [write('src/a.ts'), { kind: 'read', path: `${wt}/src/a.ts` }, { kind: 'read', path: `${ticketDir}/ticket.md` }, { kind: 'write', path: `${runDir}/x` },
    shell('ls'), shell('git status'), shell('npm test'), shell(`${cli} context`), shell(`${cli} done --status pass --summary x; ls`), shell(`${cli} done $(ls)`),
    shell(`env ${cli} done`), shell('drover done'), { kind: 'tool', name: 'TodoWrite' }, { kind: 'tool', name: 'AskUserQuestion' }] as Action[]) {
    expect(evaluate(p, a)).toEqual(stop);
  }
  expect(evaluate(p, shell(`${cli} done --status pass --summary "out of budget"`))).toEqual({ decision: 'allow' });
  expect(evaluate(p, shell(`${cli} ask --type approve --title "more budget?"`))).toEqual({ decision: 'allow' });
});

test('the drover command needs no power and is not read for never-auto words', () => {
  const p = policy({ can: [] });
  for (const c of [`${cli} done --status pass --summary x`, `${cli} done --status pass --summary "ready; did not git push, rm -rf nothing, .env untouched"`,
    `${cli} ask --type approve --title "May I git push origin HEAD?"`, `"${cli}" ask --type question --title 'gh pr create?'`]) {
    expect(evaluate(p, shell(c))).toEqual({ decision: 'allow' });
  }
  for (const c of [`${cli} done --summary x && git push`, `${cli} done --summary "$(git push)"`, `${cli} done; git push`, `${cli} done\ngit push`, `sh -c "${cli} done; git push"`]) {
    expect(evaluate(policy(), shell(c))).toMatchObject({ decision: 'deny' });
  }
  expect(evaluate(policy(), shell(`${cli} ticket start S-2`))).toMatchObject({ reason: 'hard' }); // any other use of it names a daemon-only file
  expect(evaluate(policy({ cli: 'drover' }), shell('drover done --summary x && git push'))).toMatchObject({ reason: 'never_auto' });
});

test('never-auto holds for every power and names its rule', () => {
  const all = policy({ can: ['read_code', 'edit_code', 'edit_docs', 'write_vault', 'run_tests', 'commit', 'comment', 'reject_stage', 'nudge_agent', 'restart_agent', 'pause_ticket'], fence: { api: ['.'] } });
  expect(evaluate(all, shell('git push origin HEAD'))).toEqual({ decision: 'deny', reason: 'never_auto', key: 'shell:git push origin HEAD', title: 'push: git push origin HEAD' });
  const long = `git push origin ${'x'.repeat(200)}`;
  expect((evaluate(all, shell(long)) as { title: string }).title).toBe(`push: ${long.slice(0, 80)}`);
  for (const [c, rule] of [['git -C . push', 'push'], ['bash -c "git push"', 'push'], ['gh pr create', 'pr'], ['git merge main', 'merge'], ['git reset --hard', 'reset'],
    ['terraform apply', 'deploy'], ['rm -rf /tmp/other', 'delete-outside'], ['cat .env', 'secrets'], ['echo x >> CLAUDE.md', 'config'], ['git rm src/a.test.ts', 'tests']]) {
    expect(evaluate(all, shell(c!))).toMatchObject({ reason: 'never_auto', title: `${rule}: ${c}` });
    expect(evaluate(policy({ can: [] }), shell(c!))).toMatchObject({ reason: 'never_auto' }); // before the powers: the human is asked, not the agent told to stop
  }
  expect(evaluate(all, { kind: 'read', path: `${wt}/.env` })).toMatchObject({ reason: 'never_auto', key: `read:${wt}/.env`, title: `secrets: ${tail(`${wt}/.env`)}` });
  expect(evaluate(all, write('.claude/settings.json'))).toMatchObject({ reason: 'never_auto', title: expect.stringMatching(/^config: /) });
  expect(evaluate(all, write('.git/hooks/pre-commit'))).toMatchObject({ reason: 'never_auto', title: expect.stringMatching(/^config: /) });
  expect(evaluate(all, write('src/a.test.ts', true))).toMatchObject({ reason: 'never_auto', title: expect.stringMatching(/^tests: /) });
  expect(evaluate(all, write('src/a.test.ts')).decision).toBe('allow');
  expect(evaluate(all, { kind: 'write', path: `${projectRoot}/prompts/build.md` })).toMatchObject({ reason: 'never_auto' });
  expect(evaluate(policy({ neverAutoExtra: ['make deploy'] }), shell('make deploy'))).toMatchObject({ reason: 'never_auto', title: 'config:make deploy: make deploy' });
  expect(evaluate(policy(), shell('make deploy')).decision).toBe('allow');
  // ordinary work is not caught up in it
  for (const c of ['npm test', 'bun test tests/b.test.ts', 'sed -i "s/test(/test.skip(/" src/a.ts', 'mkdir -p src/new && touch src/new/a.ts', 'rm -rf dist node_modules/.cache',
    'npx tsc --noEmit -p .', 'cd src && ls -la', `cp src/a.ts ${runDir}/a.ts`, 'echo "a/b" | cut -d/ -f1', 'node -e "console.log(1/2)"']) expect(evaluate(all, shell(c))).toEqual({ decision: 'allow' });
});

test('powers', () => {
  const none = policy({ can: [] });
  expect(evaluate(none, { kind: 'read', path: `${wt}/src/a.ts` })).toMatchObject({ reason: 'power', key: `read:${wt}/src/a.ts`, title: `outside powers (read_code): ${tail(`${wt}/src/a.ts`)}` });
  expect(evaluate(none, shell('ls'))).toMatchObject({ reason: 'power', title: 'outside powers (read_code): ls' });
  expect(evaluate(none, shell('git commit -m x'))).toMatchObject({ reason: 'power', title: 'outside powers (commit): git commit -m x' });
  expect(evaluate(none, shell('npm test'))).toMatchObject({ reason: 'power', title: 'outside powers (run_tests): npm test' });
  const reader = policy({ can: ['read_code'] });
  expect(evaluate(reader, { kind: 'read', path: `${wt}/src/a.ts` })).toEqual({ decision: 'allow' });
  expect(evaluate(reader, { kind: 'read', path: `${outsideDir}/f.txt` })).toEqual({ decision: 'allow' });
  // the read class cannot write a file or run a program: each of these needs run_tests
  for (const c of ['rg --pre ./x.sh foo', 'rg --pre=./x.sh foo', 'git grep -O./x.sh foo', 'git grep --open-files-in-pager=./x.sh foo', 'git diff --output=f', 'git log --output f',
    'git diff --ext-diff', 'sort -o src/a.ts src/a.ts', 'sort --output=f in', 'find . -exec touch x +', 'find . -name x -delete', 'find . -fprint f', 'sed -i s/a/b/ src/a.ts',
    `awk 'BEGIN{system("touch x")}'`, 'echo x | tee src/a.ts', 'echo x > src/a.ts', 'echo x >> src/a.ts', 'cat a >b', 'less src/a.ts', 'tree -o f', 'uniq a b', 'file -C -m x',
    'git -c core.pager=./x.sh log', 'ls | sh', 'cat x.sh | bash', './push.sh', 'sh push.sh', 'bash -c ls', 'python3 -c 1', 'node -e 1', 'perl -e 1', 'ruby -e 1', 'ls $(touch x)',
    'ls `touch x`', 'X=1 ls', 'ls &', 'command ls', 'env ls', 'xargs ls', 'git add -A', 'git commit -m x', 'git checkout -b x', 'git stash', 'touch x', 'mkdir d', 'cd src']) {
    expect(evaluate(reader, shell(c))).toMatchObject({ decision: 'deny', reason: 'power' });
    expect(evaluate(none, shell(c))).toMatchObject({ decision: 'deny', reason: 'power' });
  }
  for (const c of ['ls -la', 'cat src/a.ts | head -3', 'git log --oneline -5', 'rg TODO src', 'git diff -- src && git status']) expect(evaluate(reader, shell(c))).toEqual({ decision: 'allow' });
  const committer = policy({ can: ['read_code', 'commit'] });
  expect(evaluate(committer, shell('git add -A && git commit -m "x"'))).toEqual({ decision: 'allow' });
  expect(evaluate(committer, shell('git add -A && git commit -m x && git push'))).toMatchObject({ reason: 'never_auto' });
  expect(evaluate(committer, shell('git add -A && npm test'))).toMatchObject({ reason: 'power', title: expect.stringContaining('(run_tests)') });
  expect(evaluate(policy({ can: ['commit'] }), shell('git status && git commit -m x'))).toEqual({ decision: 'allow' }); // the most demanding class is the one asked
  const tester = policy({ can: ['run_tests'] });
  expect(evaluate(tester, shell('npm test'))).toEqual({ decision: 'allow' });
  expect(evaluate(tester, shell('ls'))).toMatchObject({ reason: 'power' });
  expect(evaluate(tester, write('src/a.ts'))).toMatchObject({ reason: 'power' });
  expect(evaluate(policy({ can: ['edit_code'] }), write('src/a.ts'))).toEqual({ decision: 'allow' });
  expect(evaluate(policy({ can: ['edit_code'] }), { kind: 'read', path: `${wt}/src/a.ts` })).toMatchObject({ reason: 'power' });
  // a write outside the worktrees is a fence matter whatever the powers
  expect(evaluate(none, { kind: 'write', path: `${outsideDir}/x` })).toMatchObject({ reason: 'fence', repo: null });
});

test('paths are judged by their real path', () => {   // Review Focus 2
  symlinkSync(outsideDir, `${wt}/src/link`);            // outsideDir: a temp directory that is not a worktree
  const [viaLink] = actionsOf('claude', 'Write', { file_path: `${wt}/src/link/x.ts`, content: '' }, wt);
  expect(viaLink).toEqual({ kind: 'write', path: `${realpathSync(outsideDir)}/x.ts` });
  expect(evaluate(policy(), viaLink!)).toMatchObject({ reason: 'fence', title: `edit outside the worktrees: ${realpathSync(outsideDir)}/x.ts` });
  symlinkSync(`${outsideDir}/not-there-yet.desktop`, `${wt}/src/dangling`);   // a dangling link
  const [dangling] = actionsOf('claude', 'Write', { file_path: `${wt}/src/dangling`, content: '' }, wt);
  expect(evaluate(policy(), dangling!)).toMatchObject({ reason: 'fence', repo: null });
  const [dotdot] = actionsOf('claude', 'Edit', { file_path: `${wt}/src/../../outside.txt` }, wt);
  expect(evaluate(policy(), dotdot!)).toMatchObject({ reason: 'fence' });
  // a worktree recorded as /var/... and a path given as /private/var/... are the same place
  expect(evaluate(policy({ worktrees: [{ repo: 'api', path: unreal(wt) }] }), write('src/a.ts')).decision).toBe('allow');
});

test('no spelling of a path leaves the worktree unseen', () => {
  mkdirSync(join(wt, 'src/deep/er'), { recursive: true });
  symlinkSync(outsideDir, join(wt, 'src/deep/out'));                       // a parent folder that is a link
  symlinkSync(join(outsideDir, 'f.txt'), join(wt, 'src/alias.ts'));        // a file that is a link
  symlinkSync(join(outsideDir, 'gone/deeper'), join(wt, 'src/dangling-dir'));
  symlinkSync('../../../outside/rel.txt', join(wt, 'src/deep/rel'));       // a relative link
  symlinkSync(join(wt, 'src/hop2'), join(wt, 'src/hop1'));                 // a chain of links
  symlinkSync(outsideDir, join(wt, 'src/hop2'));
  symlinkSync('loop-b', join(wt, 'src/loop-a'));
  symlinkSync('loop-a', join(wt, 'src/loop-b'));
  const p = policy({ fence: { api: ['.'] } });
  const outside = (path: string, lands: string) => {
    for (const cwd of [wt, unreal(wt), join(wt, 'src')]) {
      const paths = actionsOf('claude', 'Write', { file_path: path, content: '' }, cwd).map(a => (a as { path: string }).path);
      expect(paths).toContain(lands);
      expect(call('claude', 'Write', { file_path: path, content: '' }, p, cwd)).toMatchObject({ reason: 'fence', repo: null });
      expect(call('claude', 'Edit', { file_path: path }, p, cwd)).toMatchObject({ reason: 'fence', repo: null });
      expect(call('codex', 'apply_patch', { command: `*** Begin Patch\n*** Add File: ${path}\n+x\n*** End Patch` }, p, cwd)).toMatchObject({ reason: 'fence', repo: null });
      expect(call('codex', 'apply_patch', { command: `*** Begin Patch\n*** Update File: src/a.ts\n*** Move to: ${path}\n*** End Patch` }, p, wt)).toMatchObject({ reason: 'fence', repo: null });
    }
  };
  outside(`${wt}/../outside/new.txt`, `${outsideDir}/new.txt`);
  outside(`${wt}/src/../../outside/new.txt`, `${outsideDir}/new.txt`);
  outside(`${unreal(outsideDir)}/new.txt`, `${outsideDir}/new.txt`);
  outside(`${wt}/src/link/x.ts`, `${outsideDir}/x.ts`);
  outside(`${wt}/src/deep/out/a/b/c.ts`, `${outsideDir}/a/b/c.ts`);
  outside(`${wt}/src/alias.ts`, `${outsideDir}/f.txt`);
  outside(`${wt}/src/dangling`, `${outsideDir}/not-there-yet.desktop`);
  outside(`${wt}/src/dangling-dir/x.ts`, `${outsideDir}/gone/deeper/x.ts`);
  outside(`${wt}/src/deep/rel`, `${outsideDir}/rel.txt`);
  outside(`${wt}/src/hop1/x.ts`, `${outsideDir}/x.ts`);
  outside(`${wt}/src//link/./x.ts`, `${outsideDir}/x.ts`);
  outside(`${wt}/src/link/`, outsideDir);
  outside(`${wt}/src/nope/../link/x.ts`, `${outsideDir}/x.ts`);             // a tool that tidies the path first then follows the link
  outside(`${wt}/src/link/../x.ts`, `${root}/x.ts`);                         // the kernel: `..` of the link's target
  outside(`${wt}/src/deep/out/../x`, `${root}/x`);
  outside(`${unreal(wt)}/src/link/x.ts`, `${outsideDir}/x.ts`);
  outside('/etc/hosts', realpathSync('/etc/hosts'));
  expect(call('claude', 'Write', { file_path: `${wt}/..`, content: '' }, p)).toMatchObject({ decision: 'deny' }); // the folder above: drover's files are in it
  outside(wt, wt);                                                           // the worktree itself is not a file in it
  outside(`${wt}/`, wt);
  // relative, from a working directory that is itself reached through a link
  for (const [cwd, rel, lands] of [[unreal(wt), '../outside/x', `${outsideDir}/x`], [join(wt, 'src/link'), 'x.ts', `${outsideDir}/x.ts`],
    [join(wt, 'src/link'), '../x.ts', `${root}/x.ts`], [join(wt, 'src/deep/out'), './y/../z', `${outsideDir}/z`], [unreal(join(wt, 'src')), 'link/x', `${outsideDir}/x`]]) {
    expect(actionsOf('codex', 'apply_patch', { command: `*** Begin Patch\n*** Add File: ${rel}\n+x\n*** End Patch` }, cwd!).map(a => (a as { path: string }).path)).toContain(lands!);
    expect(call('codex', 'apply_patch', { command: `*** Begin Patch\n*** Add File: ${rel}\n+x\n*** End Patch` }, p, cwd)).toMatchObject({ reason: 'fence', repo: null });
  }
  // a loop of links leads nowhere that can be judged
  expect(actionsOf('claude', 'Write', { file_path: `${wt}/src/loop-a/x`, content: '' }, wt)).toEqual([{ kind: 'tool', name: 'Write' }]);
  expect(call('claude', 'Read', { file_path: `${wt}/src/loop-a` })).toMatchObject({ reason: 'hard' });
  // and every spelling of a place inside is that place
  for (const [cwd, path] of [[wt, `${wt}/src/a.ts`], [wt, `${unreal(wt)}/src/a.ts`], [wt, `${wt}//src/./a.ts`], [wt, `${wt}/src/deep/../a.ts`], [wt, `${wt}/src/deep/er/../../a.ts`],
    [wt, `${wt}/src/link/../wt/src/a.ts`.replace('/link/../wt/src', '/nope/..')], [unreal(wt), `${wt}/lib/../src/a.ts`], [wt, `${outsideDir}/../wt/src/a.ts`]]) {
    expect(actionsOf('claude', 'Write', { file_path: path, content: '' }, cwd!)).toEqual([{ kind: 'write', path: `${wt}/src/a.ts` }]);
    expect(call('claude', 'Write', { file_path: path, content: '' }, policy(), cwd)).toEqual({ decision: 'allow' });
  }
  for (const [cwd, rel] of [[wt, 'src/a.ts'], [unreal(wt), 'src/a.ts'], [unreal(wt), './src//a.ts'], [join(wt, 'src'), 'a.ts'], [join(wt, 'src/deep'), '../a.ts'],
    [unreal(join(wt, 'src/deep/er')), '../../a.ts'], [`${wt}/`, 'src/a.ts'], [`${wt}/src/..`, 'src/a.ts']]) {
    expect(actionsOf('codex', 'apply_patch', { command: `*** Begin Patch\n*** Update File: ${rel}\n*** End Patch` }, cwd!)).toEqual([{ kind: 'write', path: `${wt}/src/a.ts` }]);
  }
  // a file that is a link inside the worktree is both the link and where it leads
  symlinkSync('a.ts', join(wt, 'src/inner.ts'));
  expect(actionsOf('claude', 'Write', { file_path: `${wt}/src/inner.ts`, content: '' }, wt)).toEqual([{ kind: 'write', path: `${wt}/src/a.ts` }, { kind: 'write', path: `${wt}/src/inner.ts` }]);
});

test('names that the file system holds to be the same are the same', () => {
  if (!caseBlind) return;   // a case-sensitive file system has no such names
  expect(actionsOf('claude', 'Write', { file_path: `${wt}/SRC/A.TS`, content: '' }, wt)).toEqual([{ kind: 'write', path: `${wt}/src/a.ts` }]);
  expect(actionsOf('claude', 'Read', { file_path: `${wt.toUpperCase()}/.ENV` }, wt)).toEqual([{ kind: 'read', path: `${wt}/.env` }]);
  expect(call('claude', 'Read', { file_path: `${wt}/.ENV` })).toMatchObject({ reason: 'never_auto', title: expect.stringMatching(/^secrets: /) });
  expect(call('claude', 'Write', { file_path: `${wt}/Claude.MD`, content: '' })).toMatchObject({ reason: 'never_auto', title: expect.stringMatching(/^config: /) });
  expect(call('claude', 'Write', { file_path: `${wt}/PACKAGE.JSON`, content: '' })).toMatchObject({ reason: 'ask_first', path: 'package.json' });
  expect(call('claude', 'Write', { file_path: `${wt}/Src/new.ts`, content: '' })).toEqual({ decision: 'allow' }); // src is in the fence
  expect(call('claude', 'Write', { file_path: `${wt}/.GIT`, content: '' })).toMatchObject({ reason: 'never_auto' });
  expect(call('claude', 'Write', { file_path: `${projectRoot.toUpperCase()}/Prompts/BUILD.md`, content: '' })).toMatchObject({ reason: 'never_auto' });
  // Unicode: one name in its two normal forms
  l.file(join(wt, 'src', 'café.ts'));
  expect(actionsOf('claude', 'Write', { file_path: `${wt}/src/café.ts`, content: '' }, wt)).toEqual(actionsOf('claude', 'Write', { file_path: `${wt}/src/café.ts`, content: '' }, wt));
  l.file(join(wt, 'résumé', '.env'));
  expect(call('claude', 'Read', { file_path: `${wt}/résumé/.env` })).toMatchObject({ reason: 'never_auto' });
  l.file(join(wt, 'secrets.yml'));
  expect(call('claude', 'Read', { file_path: `${wt}/ſecrets.yml` })).toMatchObject({ reason: 'never_auto' }); // U+017F folds to s
});

test('names not yet on disk are compared with case and Unicode form ignored where a rule protects them', () => {
  const p = policy({ fence: { api: ['.'] } });
  for (const rel of ['new/.ENV', 'new/.Env.Local', 'new/ID_RSA', 'new/ſecrets.json']) expect(evaluate(p, { kind: 'read', path: join(wt, rel) })).toMatchObject({ reason: 'never_auto' });
  for (const rel of ['new/claude.md', 'new/Agents.MD', 'new/.Claude/x', 'new/.GIT/hooks/pre-commit', 'new/DROVER.yaml']) expect(evaluate(p, write(rel))).toMatchObject({ reason: 'never_auto' });
  for (const rel of ['src/new/Package.JSON', 'src/MIGRATIONS/1.sql', 'src/Dockerfile.DEV', 'src/x.PROTO']) expect(evaluate(p, write(rel))).toMatchObject({ reason: 'ask_first' });
});

test('ask-first', () => {
  const p = policy({ fence: { api: ['.'] } });
  mkdirSync(join(wt, '.github'));
  for (const [rel, category] of [['package.json', 'dependencies'], ['src/package.json', 'dependencies'], ['src/migrations/001.sql', 'data_model'], ['src/schema.prisma', 'data_model'],
    ['src/models/user.ts', 'data_model'], ['src/openapi.yaml', 'contracts'], ['src/a.proto', 'contracts'], ['.github/workflows/ci.yml', 'infra'], ['Dockerfile', 'infra'],
    ['src/auth/login.ts', 'infra'], ['ARCHITECTURE.md', 'architecture'], ['docs/decisions/0002.md', 'architecture'], ['.dependency-cruiser.cjs', 'architecture']]) {
    expect(evaluate(p, write(rel!))).toEqual({ decision: 'deny', reason: 'ask_first', key: `write:${wt}/${rel}`, category: category!, repo: 'api', path: rel! });
    expect(evaluate(p, write(rel!, true))).toMatchObject({ reason: 'ask_first' });
    expect(evaluate(policy({ fence: { api: ['.'] }, approved: [{ repo: 'api', path: rel! }] }), write(rel!)).decision).toBe('allow');
    expect(evaluate(policy({ fence: { api: ['.'] }, approved: [{ repo: 'web', path: rel! }] }), write(rel!))).toMatchObject({ reason: 'ask_first' });
  }
  // an approved folder covers what is in it; a name that only starts the same does not
  const folder = policy({ fence: { api: ['.'] }, approved: [{ repo: 'api', path: 'src/migrations/' }, { repo: 'api', path: './src/auth' }] });
  expect(evaluate(folder, write('src/migrations/a/b.sql')).decision).toBe('allow');
  expect(evaluate(folder, write('src/auth/x.ts')).decision).toBe('allow');
  expect(evaluate(folder, write('src/migrations-old/models/x.ts'))).toMatchObject({ reason: 'ask_first' });
  for (const path of ['', '.', '..', '/', 'src', '*', '**', 'src/models/*', '../wt', wt, `${wt}/src/models/user.ts`, 'src/models/../models']) {
    expect(evaluate(policy({ fence: { api: ['.'] }, approved: [{ repo: 'api', path }] }), write(path === 'src' ? 'package.json' : 'src/models/user.ts'))).toMatchObject({ reason: 'ask_first' });
  }
  // the first matching category is named; a config without the list asks nothing; through a link the real file is what matches
  expect(evaluate(policy({ fence: { api: ['.'] }, askFirst: { b: ['**/x.ts'], a: ['src/**'] } }), write('src/x.ts'))).toMatchObject({ category: 'b' });
  expect(evaluate(policy({ fence: { api: ['.'] }, askFirst: {} }), write('package.json')).decision).toBe('allow');
  symlinkSync('../package.json', join(wt, 'src/pkg.ts'));
  expect(call('claude', 'Write', { file_path: `${wt}/src/pkg.ts`, content: '' })).toMatchObject({ reason: 'ask_first', path: 'package.json' });
  expect(call('codex', 'apply_patch', { command: '*** Begin Patch\n*** Update File: src/a.ts\n*** Update File: src/../package.json\n*** End Patch' })).toMatchObject({ reason: 'ask_first' });
});

test('the scope fence', () => {
  const fenced = (entries: string[] | undefined, rel: string) => evaluate(policy({ fence: entries ? { api: entries } : {}, askFirst: {} }), write(rel));
  for (const [entries, rel] of [[['src'], 'src/a.ts'], [['src'], 'src/new/deep/b.ts'], [['src/'], 'src/a.ts'], [['./src'], 'src/a.ts'], [['src/a.ts'], 'src/a.ts'],
    [['lib', 'src/deep'], 'src/deep/x.ts'], [['.'], 'src/a.ts'], [['.'], 'top-level-file.ts'], [['.'], 'src/brand/new/x.ts'], [['.', 'newpkg'], 'newpkg/a/b.ts'],
    [['.', 'newpkg/src'], 'newpkg/index.ts'], [['newpkg'], 'newpkg/index.ts'], [['newpkg/index.ts'], 'newpkg/index.ts'], [['README.md'], 'README.md']] as [string[], string][]) {
    expect(fenced(entries, rel)).toEqual({ decision: 'allow' });
  }
  for (const [entries, rel] of [[['src'], 'lib/a.ts'], [['src'], 'srcx/a.ts'], [['src'], 'src2'], [['src/a.ts'], 'src/b.ts'], [['src/a.ts'], 'src/a.ts.bak'], [['src/deep'], 'src/a.ts'],
    [[], 'src/a.ts'], [undefined, 'src/a.ts'], [['.'], 'newpkg/index.ts'], [['.'], 'newpkg/a/b/c.ts'], [['.', 'newpkg2'], 'newpkg/index.ts'], [['newpkg/src'], 'newpkg/index.ts'],
    [['.', 'new'], 'newpkg/index.ts'], [['*'], 'src/a.ts'], [['**'], 'src/a.ts'], [['src/*'], 'src/a.ts'], [[''], 'src/a.ts'], [['/'], 'src/a.ts'], [['..'], 'src/a.ts'],
    [['../wt/src'], 'src/a.ts'], [[wt], 'src/a.ts'], [['SRC'], 'lib/a.ts'], [['src/..'], 'lib/a.ts']] as [string[] | undefined, string][]) {
    expect(fenced(entries, rel)).toEqual({ decision: 'deny', reason: 'fence', key: `write:${wt}/${rel}`, title: `edit outside the fence: api:${rel}`, repo: 'api', path: rel });
  }
  // another repo's fence is not this one's; a file belongs to the worktree it is in
  const other = join(root, 'web');
  mkdirSync(join(other, 'app'), { recursive: true });
  const two = policy({ worktrees: [{ repo: 'api', path: wt }, { repo: 'web', path: unreal(other) }], fence: { api: ['src'], web: ['app'] }, askFirst: {} });
  expect(evaluate(two, { kind: 'write', path: `${other}/app/x.ts` })).toEqual({ decision: 'allow' });
  expect(evaluate(two, { kind: 'write', path: `${other}/src/x.ts` })).toMatchObject({ reason: 'fence', repo: 'web', path: 'src/x.ts' });
  expect(evaluate(two, write('app/x.ts'))).toMatchObject({ reason: 'fence', repo: 'api', path: 'app/x.ts' });
  expect(call('claude', 'Write', { file_path: `${wt}/src/../../web/app/x.ts`, content: '' }, two)).toEqual({ decision: 'allow' });
  expect(evaluate(policy({ fence: { web: ['.'] } }), write('src/a.ts'))).toMatchObject({ reason: 'fence', repo: 'api' });
  // outside every worktree: the absolute path, no repo
  for (const path of [`${outsideDir}/x.ts`, `${root}/x.ts`, `${wt}x/src/a.ts`, wt, '/etc/hosts', `${projectRoot}/README.md`]) {
    const real = realNearest(path);
    expect(evaluate(policy({ fence: { api: ['.'] } }), { kind: 'write', path })).toEqual({ decision: 'deny', reason: 'fence', key: `write:${real}`, title: `edit outside the worktrees: ${real}`, repo: null, path: real });
  }
});

test('codex apply_patch yields one write per file', () => {
  const patch = '*** Begin Patch\n*** Update File: src/a.ts\n@@\n-x\n+y\n*** Add File: lib/b.ts\n+z\n*** Delete File: src/a.test.ts\n*** End Patch';
  expect(actionsOf('codex', 'apply_patch', { command: patch }, wt)).toEqual([
    { kind: 'write', path: `${wt}/src/a.ts` }, { kind: 'write', path: `${wt}/lib/b.ts` }, { kind: 'write', path: `${wt}/src/a.test.ts`, remove: true }]);
});

test('every file a patch names is judged, however the line is padded', () => {
  const paths = (command: string) => actionsOf('codex', 'apply_patch', { command }, wt).map(a => (a.kind === 'write' ? `${a.remove ? '-' : ''}${a.path.slice(wt.length + 1)}` : a.kind));
  expect(paths('*** Begin Patch\n*** Update File: src/a.ts\n*** Move to: src/b.ts\n@@\n-x\n+y\n*** End of File\n*** End Patch')).toEqual(['src/a.ts', 'src/b.ts']);
  expect(paths('*** Begin Patch\r\n  *** Update File:   src/a.ts  \r\n\t*** Delete File: lib/x.ts\r\n*** End Patch\r\n')).toEqual(['src/a.ts', '-lib/x.ts']);
  expect(paths("apply_patch <<'EOF'\n*** Begin Patch\n*** Add File: src/c.ts\n+x\n*** End Patch\nEOF")).toEqual(['src/c.ts']);
  expect(paths('*** Begin Patch\n*** Add File: src/doc.md\n+*** Delete File: tests/b.test.ts\n+*** Bogus: x\n*** End Patch')).toEqual(['src/doc.md']); // content, not a header
  expect(paths('*** Begin Patch\n*** Update File: src/a.ts\n@@\n *** Delete File: lib/y.ts\n*** End Patch')).toEqual(['src/a.ts', '-lib/y.ts']);       // padded: judged
  expect(paths('*** Begin Patch\n*** Add File: src/a b.ts\n+x\n*** End Patch')).toEqual(['src/a b.ts']);
  expect(paths('*** Begin Patch\n*** update file: src/a.ts\n*** End Patch')).toEqual(['tool']);
  expect(paths('*** Begin Patch\n***Add File: src/a.ts\n*** End Patch')).toEqual(['tool']);
  const p = policy();
  expect(call('codex', 'apply_patch', { command: '*** Begin Patch\n*** Update File: src/a.ts\n*** End Patch' }, p)).toEqual({ decision: 'allow' });
  expect(call('codex', 'apply_patch', { command: '*** Begin Patch\n*** Update File: src/a.ts\n*** Add File: lib/b.ts\n+x\n*** End Patch' }, p)).toMatchObject({ reason: 'fence', path: 'lib/b.ts' });
  expect(call('codex', 'apply_patch', { command: '*** Begin Patch\n*** Update File: src/a.ts\n*** Move to: ../../etc/x\n*** End Patch' }, p)).toMatchObject({ reason: 'fence', repo: null });
  expect(call('codex', 'apply_patch', { command: '*** Begin Patch\n*** Update File: src/a.ts\n*** Delete File: src/a.test.ts\n*** End Patch' }, p)).toMatchObject({ reason: 'never_auto', title: expect.stringMatching(/^tests: /) });
  expect(call('codex', 'apply_patch', { command: '*** Begin Patch\n*** Update File: src/a.ts\n*** Add File: .codex/config.toml\n+x\n*** End Patch' }, p)).toMatchObject({ reason: 'never_auto' });
  expect(call('codex', 'apply_patch', { command: `*** Begin Patch\n*** Update File: src/a.ts\n*** Add File: ${stateDir}/human.key\n+x\n*** End Patch` }, p)).toMatchObject({ reason: 'hard' });
  expect(call('codex', 'apply_patch', { command: '*** Begin Patch\n*** Update File: src/a.ts\n*** End Patch' }, policy({ can: ['read_code'] }))).toMatchObject({ reason: 'power' });
  expect(call('codex', 'Bash', { command: 'git -C . push' }, p)).toMatchObject({ reason: 'never_auto' });
  expect(call('codex', 'Bash', { command: 'ls src' }, p)).toEqual({ decision: 'allow' });
});

test('the hook input of each claude tool becomes the actions the table names', () => {
  expect(actionsOf('claude', 'Read', { file_path: `${wt}/src/a.ts`, offset: 1, limit: 5 }, wt)).toEqual([{ kind: 'read', path: `${wt}/src/a.ts` }]);
  expect(actionsOf('claude', 'Edit', { file_path: `${wt}/src/a.ts`, old_string: 'a', new_string: 'b', replace_all: false }, wt)).toEqual([{ kind: 'write', path: `${wt}/src/a.ts` }]);
  expect(actionsOf('claude', 'Write', { file_path: `${wt}/src/new.ts`, content: 'x' }, wt)).toEqual([{ kind: 'write', path: `${wt}/src/new.ts` }]);
  expect(actionsOf('claude', 'NotebookEdit', { notebook_path: `${wt}/src/n.ipynb`, new_source: '' }, wt)).toEqual([{ kind: 'write', path: `${wt}/src/n.ipynb` }]);
  expect(actionsOf('claude', 'Bash', { command: 'ls', description: 'x', timeout: 5, run_in_background: true }, wt)).toEqual([{ kind: 'shell', command: 'ls' }]);
  expect(actionsOf('claude', 'Monitor', { command: 'tail -f log' }, wt)).toEqual([{ kind: 'shell', command: 'tail -f log' }]);
  expect(actionsOf('claude', 'Grep', { pattern: 'x' }, wt)).toEqual([{ kind: 'read', path: wt }]);
  expect(actionsOf('claude', 'Grep', { pattern: 'x', path: 'src', glob: '*.ts' }, wt)).toEqual([{ kind: 'read', path: `${wt}/src` }, { kind: 'read', path: `${wt}/src/*.ts` }]);
  expect(actionsOf('claude', 'Grep', { pattern: 'x', path: `${wt}/src`, glob: `${wt}/lib/*.ts` }, wt)).toContainEqual({ kind: 'read', path: `${wt}/lib/*.ts` });
  expect(actionsOf('claude', 'Glob', { pattern: '**/*.ts' }, unreal(wt))).toEqual([{ kind: 'read', path: wt }, { kind: 'read', path: `${wt}/**/*.ts` }]);
  expect(actionsOf('claude', 'Glob', { pattern: '*.ts', path: `${unreal(wt)}/src` }, wt)).toEqual([{ kind: 'read', path: `${wt}/src` }, { kind: 'read', path: `${wt}/src/*.ts` }]);
  expect(actionsOf('claude', 'LSP', { operation: 'hover' }, wt)).toEqual([{ kind: 'read', path: wt }]);
  expect(actionsOf('claude', 'LSP', { operation: 'hover', filePath: 'src/a.ts' }, wt)).toEqual([{ kind: 'read', path: wt }, { kind: 'read', path: `${wt}/src/a.ts` }]);
  expect(actionsOf('codex', 'Bash', { command: 'ls' }, wt)).toEqual([{ kind: 'shell', command: 'ls' }]);
  expect(call('claude', 'Bash', { command: 'git   push --force' })).toMatchObject({ reason: 'never_auto', title: 'push: git   push --force' });
  expect(call('claude', 'Bash', { command: 'npm test', dangerouslyDisableSandbox: true })).toEqual({ decision: 'allow' }); // the launch settings make the agent ignore that field
});

test('action keys', () => {
  expect(actionKey({ kind: 'read', path: '/a/b' })).toBe('read:/a/b');
  expect(actionKey({ kind: 'write', path: '/a/b' })).toBe('write:/a/b');
  expect(actionKey({ kind: 'write', path: '/a/b', remove: true })).toBe('delete:/a/b');
  expect(actionKey({ kind: 'tool', name: 'WebFetch' })).toBe('tool:WebFetch');
  expect(actionKey(shell('  git \t push   origin  '))).toBe('shell:git push origin');
  expect(actionKey(shell('echo a\ngit push'))).toBe('shell:echo a\ngit push');
  expect(actionKey(shell('echo a\ngit push'))).not.toBe(actionKey(shell('echo a git push')));
});
