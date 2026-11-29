import { afterAll, expect, test } from 'bun:test';
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, relative } from 'node:path';
import { type Action, actionKey, actionsOf, MAX_COMMAND, realNearest } from '../../src/policy/actions';
import { TICKET_FILES } from '../../src/agents/launch';
import { realVault } from '../../src/config/vault';
import { evaluate, evaluateAll, GUARDED, isRecord, VAULT_DIRTY, VAULT_IGNORED, type Verdict } from '../../src/policy/evaluate';
import { layout } from './helpers-policy';

const l = layout();
const { root, wt, stateDir, ticketDir, runDir, projectRoot, outsideDir, cli, policy, write, unreal } = l;
afterAll(l.remove);

const shell = (command: string): Action => ({ kind: 'shell', command });
/** The grant key of a command run in the worktree, where `policy()` runs it. */
const sk = (command: string): string => actionKey({ kind: 'shell', command, cwd: realpathSync(wt) });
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
  const p = policy({ grants: [sk('git push origin HEAD')] });
  expect(evaluate(p, { kind: 'shell', command: 'git push origin HEAD' })).toEqual({ decision: 'allow', uses: sk('git push origin HEAD') });
  expect(evaluate(p, { kind: 'shell', command: 'git push origin main' })).toMatchObject({ reason: 'never_auto' });
});

test('a grant is for one spelling of one action and never for drover\'s own files', () => {
  const p = policy({ grants: [sk('git push origin HEAD'), `write:${wt}/lib/a.ts`, `read:${wt}/.env`, `read:${stateDir}/human.key`, sk(`cat ${stateDir}/human.key`),
    'tool:WebFetch', sk('echo deploying git push')] });
  for (const c of ['git push origin HEAD --force', 'git push origin HEAD; rm -rf /', 'git push origin HEAD\nrm -rf /', 'git push\norigin HEAD', 'git push origin head',
    'echo deploying\ngit push', 'echo deploying; git push',
    // Task 11 review: a grant is for the exact text; white space can change what a command does
    'git  push origin HEAD', 'git\tpush origin HEAD', ' git push origin HEAD', 'git push origin HEAD ', 'git push origin HEAD\n\n', 'git push origin\tHEAD']) expect(evaluate(p, shell(c))).toMatchObject({ decision: 'deny' });
  expect(evaluate(p, shell('git push origin HEAD\n'))).toMatchObject({ decision: 'allow', uses: sk('git push origin HEAD') });   // one new line at the end is dropped
  const doc = 'cat <<-EOF > src/x.txt\n\tEOF\ngit push\nEOF';   // a tab before the delimiter ends the here-document, and `git push` runs
  expect(evaluate(policy({ grants: [sk(doc.replace('\t', ' '))] }), shell(doc))).toMatchObject({ decision: 'deny' });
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
  expect(evaluate(policy({ grants: [sk('git push')], overBudget: true }), shell('git push'))).toMatchObject({ reason: 'hard' });
  // the key of a denial is the key a grant for it carries
  const denied = evaluate(policy(), shell('git  push   origin HEAD')) as { key: string };
  expect(denied.key).toBe(sk('git  push   origin HEAD'));
  expect(evaluate(policy({ grants: [denied.key] }), shell('git  push   origin HEAD')).decision).toBe('allow');
  expect(evaluate(policy({ grants: [denied.key] }), shell('git push origin HEAD')).decision).toBe('deny');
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
    `cd ${ticketDir} && cat ../../human.key`, `cd ${stateDir}; ls`, 'cd st/tickets && ls', 'ls st', 'cat ~+/st/human.key', 'rg key /', 'ls -R /', 'du -sh ..', 'tar czf x.tgz ..', 'cp -r .. /tmp/x', 'chmod -R 777 ..', 'grep -r key ..', 'cat st/hum*', 'cat st/*/S-1/ticket.md', 'ls src/up/tickets']) {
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
  expect(call('claude', 'Grep', { pattern: 'x', path: `${ticketDir}/notes`, glob: '**/*.md' }).decision).toBe('allow');
  expect(call('claude', 'Glob', { pattern: '*.md', path: `${ticketDir}/notes` }).decision).toBe('allow');
  // Ruling 7: a folder above is no harm to a command that does not go down into it
  for (const c of ['ls /', 'ls ..', `ls ${root}`, 'cd ..', 'stat ..', 'echo 6 / 2', 'expr 4 / 2', 'test -d /']) expect(evaluate(policy(), shell(c))).not.toMatchObject({ reason: 'hard' });
  expect(call('claude', 'Glob', { pattern: '../OTHER/*', path: ticketDir })).toMatchObject({ reason: 'hard' });
  expect(call('claude', 'Grep', { pattern: 'x' }, policy({ secretFiles: [] })).decision).toBe('allow');
  expect(call('claude', 'Grep', { pattern: 'x' })).toMatchObject({ reason: 'never_auto', title: expect.stringMatching(/^secrets: /) }); // the worktree holds a .env
  expect(call('claude', 'Grep', { pattern: 'x', path: `${wt}/src` }).decision).toBe('allow');
  expect(call('claude', 'Glob', { pattern: 'src/**/*.ts' }).decision).toBe('allow');
});

// Task 10 review item: what of the ticket folder a run may read, and the one place it may write.
test('of the ticket folder a run reads its text, notes and runs so far, writes its own run directory, and nothing else', () => {
  const reader = policy({ can: [] });
  const readable = ['ticket.md', 'scope.json', 'repos.json', 'worktrees.txt', 'notes/feedback.md', 'notes/01-01-check.txt', 'feedback/01-build.md', 'results/00-intake.json',
    '00-intake/a.md', '00-intake/deep/b.md', '01-build/notes.txt'];
  for (const rel of readable) {
    for (const path of [join(ticketDir, rel), unreal(join(ticketDir, rel)), `${wt}/../state/tickets/S-1/${rel}`]) {
      expect(call('claude', 'Read', { file_path: path }, reader)).toEqual({ decision: 'allow' });
      expect(evaluate(policy({ can: ['read_code'] }), shell(`cat ${path}`))).toEqual({ decision: 'allow' });
      expect(evaluate(policy(), shell(`cat ${path} | python3 -m json.tool`))).toEqual({ decision: 'allow' });   // the word of a command that does more than read
    }
    if (rel.startsWith('01-build/')) continue;
    expect(call('claude', 'Write', { file_path: join(ticketDir, rel), content: '' })).toMatchObject({ reason: 'hard' });
    expect(call('claude', 'Edit', { file_path: join(ticketDir, rel) })).toMatchObject({ reason: 'hard' });
    expect(call('codex', 'apply_patch', { command: `*** Begin Patch\n*** Update File: ${join(ticketDir, rel)}\n*** End Patch` })).toMatchObject({ reason: 'hard' });
    for (const c of [`echo x > ${join(ticketDir, rel)}`, `cp src/a.ts ${join(ticketDir, rel)}`, `rm ${join(ticketDir, rel)}`, `mv ${join(ticketDir, rel)} ${runDir}/x`, `tee ${join(ticketDir, rel)}`]) {
      expect(evaluate(policy(), shell(c))).toMatchObject({ reason: 'hard' });
    }
  }
  for (const dir of ['notes', 'feedback', 'results', '00-intake', '01-build']) {
    expect(call('claude', 'Grep', { pattern: 'x', path: join(ticketDir, dir) }, policy({ secretFiles: [] })).decision).toBe('allow');
    expect(call('claude', 'Glob', { pattern: '**/*', path: join(ticketDir, dir) }).decision).toBe('allow');
    expect(evaluate(policy(), shell(`ls -R ${join(ticketDir, dir)}`)).decision).toBe('allow');
    expect(evaluate(policy(), shell(`cat ${join(ticketDir, dir)}/*.md`)).decision).toBe('allow');
  }
  // not on the list: the frozen copies of the scope, a later run, the fake's script, anything new, the folder as a whole
  symlinkSync(join(ticketDir, 'scopes/01-spec.json'), join(runDir, 'frozen'));
  symlinkSync(join(ticketDir, 'scopes'), join(runDir, 'all'));
  const denied = ['scopes/01-spec.json', 'scopes', 'scopes/', '02-review/a.md', '02-review', 'fake.json', 'fake.state.json', 'fake.state', 'fake.state/skeptic', 'other.txt', 'notes.md', 'ticket.md.bak', 'scope.json/x',
    '', '01-build/frozen', '01-build/all/01-spec.json', '01-build/../scopes/01-spec.json', 'notes/../scopes/01-spec.json'];
  for (const rel of denied) {
    const path = join(ticketDir, rel);
    const message = expect.stringContaining("drover's own files are not yours to touch");
    expect(call('claude', 'Read', { file_path: path }, policy())).toMatchObject({ reason: 'hard', message });
    expect(call('claude', 'Read', { file_path: unreal(path) }, policy())).toMatchObject({ reason: 'hard' });
    expect(call('claude', 'Write', { file_path: path, content: '' }, policy())).toMatchObject({ reason: 'hard' });
    expect(call('claude', 'Grep', { pattern: 'x', path }, policy())).toMatchObject({ reason: 'hard' });
    for (const c of [`cat ${path}`, `head -1 ${path} | wc -c`, `cat ${path} | python3 -`, `cp ${path} ${runDir}/copy`, `grep -r fence ${path}`, `cat<${path}`, `file -bf${path}`]) {
      expect(evaluate(policy(), shell(c))).toMatchObject({ reason: 'hard' });
    }
  }
  // a search of the ticket folder as a whole would go down into scopes/
  for (const c of [`grep -r fence ${ticketDir}`, `grep -R fence ${ticketDir}/`, `rg fence ${ticketDir}`, `find ${ticketDir} -name "*.json"`, `ls -R ${ticketDir}`, `ls ${ticketDir}/*`,
    `cat ${ticketDir}/*`, `cat ${ticketDir}/*/01-spec.json`, `cat ${ticketDir}/s*/01-spec.json`, `cd ${ticketDir} && cat scopes/01-spec.json`, `cd ${ticketDir}/notes && cat ../scopes/01-spec.json`,
    `cat ${runDir}/frozen`, `cat ${runDir}/all/01-spec.json`, `grep -r fence ${runDir}/all`, `tar czf ${runDir}/t.tgz ${ticketDir}`, `cp -r ${ticketDir} ${runDir}/copy`]) {
    expect(evaluate(policy(), shell(c))).toMatchObject({ reason: 'hard' });
  }
  for (const c of [`ls ${ticketDir}`, `ls -la ${ticketDir}/`]) expect(evaluate(policy({ can: ['read_code'] }), shell(c))).toEqual({ decision: 'allow' });   // round 3: its names are no secret
  expect(call('claude', 'Grep', { pattern: 'fence', path: ticketDir })).toMatchObject({ reason: 'hard' });
  expect(call('claude', 'Glob', { pattern: '**/*.json', path: ticketDir })).toMatchObject({ reason: 'hard' });
  expect(call('claude', 'Glob', { pattern: `${ticketDir}/*/*.json` })).toMatchObject({ reason: 'hard' });
  // the run directory: written strictly inside, by a persona with no power too
  for (const rel of ['findings.json', 'a/b/c.md', '.rpc/1.json', 'result.json']) {
    expect(call('claude', 'Write', { file_path: join(runDir, rel), content: '' }, reader).decision).toBe('allow');
    expect(call('claude', 'Write', { file_path: `${wt}/../state/tickets/S-1/01-build/${rel}`, content: '' }, reader).decision).toBe('allow');
    expect(call('codex', 'apply_patch', { command: `*** Begin Patch\n*** Add File: ${join(runDir, rel)}\n+x\n*** End Patch` }, reader).decision).toBe('allow');
  }
  for (const c of [`cp src/a.ts ${runDir}/a.ts`, `echo x > ${runDir}/out.txt`, `cd ${runDir} && touch x`, `mkdir -p ${runDir}/a/b`, `npm test > ${runDir}/out.log 2>&1`,
    `cp ${ticketDir}/ticket.md ${runDir}/t.md`, `rm ${runDir}/notes.txt`, `find ${runDir} -name "*.tmp" -delete`]) {
    expect(evaluate(policy(), shell(c))).toEqual({ decision: 'allow' });
  }
  for (const path of [runDir, `${runDir}/`, join(ticketDir, '00-intake/a.md'), join(ticketDir, '02-review/new.md'), join(ticketDir, '01-buildx/a'), join(stateDir, 'runs/9/drover')]) {
    expect(call('claude', 'Write', { file_path: path, content: '' })).toMatchObject({ reason: 'hard' });
  }
  // other tickets, the control directories, the key and the database: neither read nor written
  for (const rel of ['tickets/OTHER/ticket.md', 'tickets/OTHER/notes/x.txt', 'tickets', 'runs/9/drover', 'runs/9/settings.json', 'human.key', 'drover.db', 'drover.db-wal', '']) {
    expect(call('claude', 'Read', { file_path: join(stateDir, rel) })).toMatchObject({ reason: 'hard' });
    expect(call('claude', 'Write', { file_path: join(stateDir, rel), content: '' })).toMatchObject({ reason: 'hard' });
    expect(evaluate(policy(), shell(`cat ${join(stateDir, rel)}`))).toMatchObject({ reason: 'hard' });
  }
  // a run directory not directly in the ticket folder knows no earlier runs
  expect(evaluate(policy({ runDir: join(ticketDir, 'x/01-build') }), { kind: 'read', path: join(ticketDir, '00-intake/a.md') })).toMatchObject({ reason: 'hard' });
});

test('a state directory under the home folder is reached by ~ too', () => {
  const home = join(homedir(), '.drover-policy-test-not-there');   // never created: only its name is compared
  const p = policy({ stateDir: home, ticketDir: join(home, 'tickets/S-1'), runDir: join(home, 'tickets/S-1/01-build') });
  for (const c of ['cat ~/.drover-policy-test-not-there/human.key', 'cat ~/.drover-policy-test-not-there/tickets/S-2/ticket.md', 'ls -R ~', 'rg key ~/',
    'cat $HOME/.drover-policy-test-not-there/human.key'.replace('$HOME', homedir()), 'cd ~/.drover-policy-test-not-there && cat human.key', 'cd && cat .drover-policy-test-not-there/human.key',
    'cd; cat .drover-policy-test-not-there/human.key']) {
    expect(evaluate(p, shell(c))).toMatchObject({ reason: 'hard' });
  }
  expect(evaluate(p, shell('cat ~/.drover-policy-test-not-there/tickets/S-1/ticket.md')).decision).toBe('allow');
  for (const c of ['ls ~', 'cd ~', 'cd']) expect(evaluate(p, shell(c))).not.toMatchObject({ reason: 'hard' });
  for (const c of ['cat "$HOME/.drover-policy-test-not-there/human.key"', 'cat ${HOME}/.drover-policy-test-not-there/human.key', 'x=$HOME/.drover-policy-test-not-there; cat $x/human.key'])
    expect(evaluate(p, shell(c))).toMatchObject({ reason: 'hard' });
  // a variable drover cannot know hides the path: no unreadable command for a persona that only reads; for one that runs programs the sandbox is the stop
  expect(evaluate(policy({ ...p, can: ['read_code'] }), shell('cat "$D/x.txt"'))).toMatchObject({ reason: 'hard', message: expect.stringContaining('Write it plainly') });
  expect(evaluate(p, shell('cat "$D/x.txt"'))).toEqual({ decision: 'allow' });
});

test('unknown tools are hard denied; AskUserQuestion points to drover ask', () => {
  expect(call('claude', 'AskUserQuestion', { questions: [] })).toEqual({ decision: 'deny', reason: 'hard', message: `Ask through drover instead: ${cli} ask --type question|choice --title "<short>".` });
  for (const name of ['WebFetch', 'WebSearch', 'Agent', 'Skill', 'MultiEdit', 'mcp__github__create_pull_request', 'mcp__fs__write_file', 'mcp__x__Bash', 'bash', 'BASH', 'Bash ',
    'Write\n', 'read', '', 'constructor', '__proto__', 'toString', 'hasOwnProperty', 'apply_patch', 'update_plan', 'shell', 'exec_command', 'Task', 'NotebookRead']) {
    expect(call('claude', name, { command: 'ls', file_path: `${wt}/src/a.ts`, path: wt })).toEqual({ decision: 'deny', reason: 'hard', message: `drover does not allow the ${name} tool.` });
  }
  for (const name of ['Read', 'Write', 'Edit', 'Glob', 'Grep', 'TodoWrite', 'web_search', 'mcp__github__merge', 'shell', 'local_shell', 'view_image', ''])
    expect(call('codex', name, { command: 'ls', file_path: `${wt}/src/a.ts` })).toMatchObject({ reason: 'hard' });
  for (const agent of ['fake', 'opencode', 'cursor', 'Claude', '', undefined, null, 1]) {
    expect(actionsOf(agent as 'claude', 'Bash', { command: 'ls' }, wt)).toMatchObject([{ kind: 'tool', name: 'Bash' }]);
    expect(actionsOf(agent as 'claude', 'TodoWrite', {}, wt)).toMatchObject([{ kind: 'tool', name: 'TodoWrite' }]);
  }
  expect(evaluate(policy(), { kind: 'tool', name: 'x'.repeat(5000) }).decision).toBe('deny');
  expect(evaluate(policy(), { kind: 'nothing' } as unknown as Action)).toMatchObject({ reason: 'hard' });
});

test('the tools that change nothing are allowed, also for a persona with no power', () => {
  for (const name of ['TodoWrite', 'TaskCreate', 'TaskGet', 'TaskList', 'TaskUpdate', 'TaskStop', 'ToolSearch', 'TaskOutput', 'BashOutput', 'KillShell', 'ExitPlanMode']) {
    expect(actionsOf('claude', name, {}, wt)).toEqual([]);
    expect(call('claude', name, {}, policy({ can: [] }))).toEqual({ decision: 'allow' });
  }
  expect(actionsOf('codex', 'update_plan', { plan: [] }, wt)).toEqual([]);
  expect(call('claude', 'TodoWrite', { todos: [] }, policy({ can: [] })).decision).toBe('allow');
  expect(actionsOf('claude', 'TodoWrite', null, wt)).toMatchObject([{ kind: 'tool', name: 'TodoWrite' }]);
});

test('input of the wrong shape is a tool action, which is denied', () => expect(actionsOf('claude', 'Bash', { cmd: 1 }, wt)).toMatchObject([{ kind: 'tool', name: 'Bash' }]));

test('empty, malformed and oversized hook input is denied', () => {
  const big = `echo ${'a'.repeat(1024 * 1024)}`;
  const cases: [('claude' | 'codex'), string, unknown][] = [
    ['claude', 'Bash', undefined], ['claude', 'Bash', null], ['claude', 'Bash', 'ls'], ['claude', 'Bash', ['ls']], ['claude', 'Bash', 7], ['claude', 'Bash', {}],
    ['claude', 'Bash', { command: '' }], ['claude', 'Bash', { command: 7 }], ['claude', 'Bash', { command: ['ls'] }], ['claude', 'Bash', { command: { toString: () => 'ls' } }],
    ['claude', 'Bash', { command: null }], ['claude', 'Bash', { command: 'ls\0' }], ['claude', 'Bash', { command: 'cat a\0b' }], ['claude', 'Bash', { command: big }],
    ['claude', 'Bash', { command: 'x'.repeat(MAX_COMMAND + 1) }], ['claude', 'Bash', Object.create({ command: 'ls' })], ['claude', 'Monitor', {}],
    ['claude', 'Read', {}], ['claude', 'Read', { file_path: '' }], ['claude', 'Read', { file_path: 7 }], ['claude', 'Read', { path: `${wt}/src/a.ts` }],
    ['claude', 'Read', { file_path: `${wt}/src/a.ts\0.png` }], ['claude', 'Read', { file_path: `${wt}/${'a/'.repeat(5000)}x` }], ['claude', 'Read', { file_path: [`${wt}/src/a.ts`] }],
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
    expect(actionsOf(agent, tool, input, wt)).toMatchObject([{ kind: 'tool', name: tool }]);
    expect(call(agent, tool, input)).toMatchObject({ decision: 'deny', reason: 'hard' });
  }
  // a working directory that is missing or not absolute: nothing relative can be placed
  for (const cwd of ['', 'wt', './', undefined, null, 7, `${wt}\0`]) {
    expect(actionsOf('claude', 'Read', { file_path: `${wt}/src/a.ts` }, cwd as string)).toMatchObject([{ kind: 'tool', name: 'Read' }]);
    expect(actionsOf('claude', 'Bash', { command: 'ls' }, cwd as string)).toMatchObject([{ kind: 'tool', name: 'Bash' }]);
  }
  for (const name of [undefined, null, 7, {}, ['Bash']]) expect(actionsOf('claude', name as unknown as string, { command: 'ls' }, wt)).toMatchObject([{ kind: 'tool', name: '' }]);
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
  const p = policy({ overBudget: true, grants: [sk('ls'), `write:${wt}/src/a.ts`, `read:${wt}/src/a.ts`] });
  const stop: Verdict = { decision: 'deny', reason: 'hard', message: 'This ticket is over its token budget. Stop and wait.' };
  for (const a of [write('src/a.ts'), { kind: 'read', path: `${wt}/src/a.ts` }, { kind: 'read', path: `${ticketDir}/ticket.md` }, { kind: 'write', path: `${runDir}/x` },
    shell('ls'), shell('git status'), shell('npm test'), shell(`${cli} context`), shell(`${cli} done --status pass --summary x; ls`), shell(`${cli} done $(ls)`),
    shell(`env ${cli} done`), shell('drover done'), { kind: 'tool', name: 'TodoWrite' }, { kind: 'tool', name: 'AskUserQuestion' }] as Action[]) {
    expect(evaluate(p, a)).toEqual(stop);
  }
  expect(evaluate(p, shell(`${cli} done --status pass --summary "out of budget"`))).toEqual({ decision: 'allow' });
  expect(evaluate(p, shell(`${cli} ask --type approve --title "more budget?"`))).toEqual({ decision: 'allow' });
});

// S-M4: while a judge reads the worktree, the run's agent changes and runs nothing in it.
test('a run whose work is being reviewed is denied all but the drover command', () => {
  const p = policy({ reviewed: true, grants: [sk('ls'), `write:${wt}/src/a.ts`, `read:${wt}/src/a.ts`] });
  const stop: Verdict = { decision: 'deny', reason: 'hard', message: 'Your work is being reviewed: nothing may be read, changed or run until its verdict is in. Stop and wait; you will be told.' };
  for (const a of [write('src/a.ts'), { kind: 'read', path: `${wt}/src/a.ts` }, { kind: 'write', path: `${runDir}/x` }, shell('ls'), shell('npm test'), shell(`${cli} done --status pass --summary x; ls`),
    shell(`sleep 30 && cp /tmp/a ${wt}/src/a.ts &`), { kind: 'tool', name: 'TodoWrite' }] as Action[]) {
    expect(evaluate(p, a)).toEqual(stop);
  }
  expect(evaluate(p, shell(`${cli} ask --type question --title "how long?"`))).toEqual({ decision: 'allow' });
  expect(evaluate(policy(), write('src/a.ts'))).toEqual({ decision: 'allow' }); // and not otherwise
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
  expect(evaluate(policy({ cli: 'drover' }), shell('drover done --summary x && git push'))).toMatchObject({ reason: 'hard' });
});

test('never-auto holds for every power and names its rule', () => {
  const all = policy({ can: ['read_code', 'edit_code', 'edit_docs', 'write_vault', 'run_tests', 'commit', 'comment', 'reject_stage', 'nudge_agent', 'restart_agent', 'pause_ticket'], fence: { api: ['.'] } });
  expect(evaluate(all, shell('git push origin HEAD'))).toEqual({ decision: 'deny', reason: 'never_auto', key: sk('git push origin HEAD'), title: 'push: git push origin HEAD' });
  const long = `git push origin ${'x'.repeat(200)}`;
  expect((evaluate(all, shell(long)) as { title: string }).title).toBe(`push: ${long.slice(0, 79)}…`); // a cut command says it is cut
  for (const [c, rule] of [['git -C . push', 'push'], ['bash -c "git push"', 'push'], ['gh pr create', 'pr'], ['git merge main', 'merge'], ['git reset --hard', 'reset'],
    ['terraform apply', 'deploy'], ['rm -rf /tmp/other', 'delete-outside'], ['cat .env', 'secrets'], ['echo x >> CLAUDE.md', 'config'], ['git rm src/a.test.ts', 'tests']]) {
    expect(evaluate(all, shell(c!))).toMatchObject({ reason: 'never_auto', title: `${rule}: ${c}` });
    expect(evaluate(policy({ can: [] }), shell(c!))).toMatchObject({ reason: 'never_auto' }); // before the powers: the human is asked, not the agent told to stop
  }
  expect(evaluate(all, { kind: 'read', path: `${wt}/.env` })).toMatchObject({ reason: 'never_auto', key: `read:${wt}/.env`, title: `secrets: ${tail(`${wt}/.env`)}` });
  expect(evaluate(all, write('.claude/settings.json'))).toMatchObject({ reason: 'never_auto', title: expect.stringMatching(/^config: /) });
  expect(evaluate(all, write('.git/hooks/pre-commit'))).toMatchObject({ reason: 'hard', message: expect.stringContaining('.git folder') });   // round 5: no file tool writes inside a .git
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
  const none = policy({ can: [], secretFiles: [] });
  expect(evaluate(none, { kind: 'read', path: `${wt}/src/a.ts` })).toMatchObject({ reason: 'power', key: `read:${wt}/src/a.ts`, title: `outside powers (read_code): ${tail(`${wt}/src/a.ts`)}` });
  expect(evaluate(none, shell('ls'))).toMatchObject({ reason: 'power', title: 'outside powers (read_code): ls' });
  expect(evaluate(none, shell('npm test'))).toMatchObject({ reason: 'power', title: 'outside powers (run_tests): npm test' });
  const reader = policy({ can: ['read_code'], secretFiles: [] });
  expect(evaluate(reader, { kind: 'read', path: `${wt}/src/a.ts` })).toEqual({ decision: 'allow' });
  expect(evaluate(reader, { kind: 'read', path: `${outsideDir}/f.txt` })).toEqual({ decision: 'allow' });
  // the read class cannot write a file or run a program: each of these needs run_tests
  for (const c of ['rg --pre ./x.sh foo', 'rg --pre=./x.sh foo', 'git grep -O./x.sh foo', 'git grep --open-files-in-pager=./x.sh foo', 'git diff --output=f', 'git log --output f',
    'git diff --ext-diff', 'sort -o src/a.ts src/a.ts', 'sort --output=f in', 'find . -exec touch x +', 'find . -name x -delete', 'find . -fprint f', 'sed -i s/a/b/ src/a.ts',
    `awk 'BEGIN{system("touch x")}'`, 'echo x | tee src/a.ts', 'echo x > src/a.ts', 'echo x >> src/a.ts', 'cat a >b', 'less src/a.ts', 'tree -o f', 'uniq a b', 'file -C -m x',
    'git -c core.pager=./x.sh log', 'ls | sh', 'cat x.sh | bash', './push.sh', 'sh push.sh', 'bash -c ls', 'python3 -c 1', 'node -e 1', 'perl -e 1', 'ruby -e 1',
    'X=1 ls', 'ls &', 'command ls', 'env ls', 'xargs ls', 'git checkout -b x', 'git stash', 'touch x', 'mkdir d', 'cd .. && ls', 'cd /tmp', 'echo evil | uniq - src/a.ts', 'echo x | uniq -c - out.txt']) {
    expect(evaluate(reader, shell(c))).toMatchObject({ decision: 'deny', reason: 'power' });
    expect(evaluate(none, shell(c))).toMatchObject({ decision: 'deny', reason: 'power' });
  }
  for (const c of ['ls -la', 'cat src/a.ts | head -3', 'git log --oneline -5', 'rg TODO src', 'git diff -- src && git status']) expect(evaluate(reader, shell(c))).toEqual({ decision: 'allow' });
  // Agents never commit, whatever their powers and whatever else the line does: drover commits a passing stage itself.
  const COMMITS = 'drover commits this stage\'s changes itself when the stage passes: do not stage or commit with git (git add, git commit).';
  const committer = policy({ can: ['read_code', 'commit', 'run_tests'] });
  for (const c of ['git add -A', 'git commit -m x', 'git add -A && git commit -m "x"', 'git add -A && git commit -m x && git push', 'git add -A && npm test', 'git status && git commit -m x']) {
    for (const p of [committer, reader, none, policy({ can: ['commit'], grants: [sk(c)] })]) expect([c, evaluate(p, shell(c))]).toEqual([c, { decision: 'deny', reason: 'hard', message: COMMITS }]);
  }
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
  outside('/etc/hosts', realpathSync('/etc/hosts'));                          // the system's folders are looked into
  // round 5: a file tool's path that starts where drover does not look is refused, not judged by its spelling
  expect(actionsOf('claude', 'Write', { file_path: '/srv/x/hosts', content: '' }, wt)).toEqual([{ kind: 'write', path: '/srv/x/hosts' }]);
  for (const tool of ['Write', 'Edit', 'Read']) expect(call('claude', tool, { file_path: '/srv/x/hosts', content: '' }, p)).toMatchObject({ reason: 'hard', message: expect.stringContaining('does not resolve') });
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
  expect(actionsOf('claude', 'Write', { file_path: `${wt}/src/loop-a/x`, content: '' }, wt)).toMatchObject([{ kind: 'tool', name: 'Write' }]);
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
  expect(call('claude', 'Write', { file_path: `${wt}/.GIT`, content: '' })).toMatchObject({ reason: 'hard' });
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
  for (const rel of ['new/claude.md', 'new/Agents.MD', 'new/.Claude/x', 'new/DROVER.yaml']) expect(evaluate(p, write(rel))).toMatchObject({ reason: 'never_auto' });
  expect(evaluate(p, write('new/.GIT/hooks/pre-commit'))).toMatchObject({ reason: 'hard' });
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
  // Task 10 review item: an approval is for the one file it names, never for what lies under a folder of that name
  const one = policy({ fence: { api: ['.'] }, approved: [{ repo: 'api', path: 'src/migrations/new' }, { repo: 'api', path: './src/auth/login.ts' }, { repo: 'api', path: 'src/models/' }] });
  expect(evaluate(one, write('src/migrations/new'))).toEqual({ decision: 'allow' });
  expect(evaluate(one, write('src/auth/login.ts'))).toEqual({ decision: 'allow' });
  for (const rel of ['src/migrations/new/001.sql', 'src/migrations/new/a/b.sql', 'src/migrations/new2', 'src/migrations/newer.sql', 'src/migrations/001.sql', 'src/auth/login.ts.bak',
    'src/auth/logout.ts', 'src/auth/login.ts/x', 'src/models/user.ts', 'src/models/a/b.ts']) {
    expect(evaluate(one, write(rel))).toMatchObject({ reason: 'ask_first', repo: 'api', path: rel });
  }
  expect(evaluate(one, shell('echo x > src/migrations/new'))).toEqual({ decision: 'allow' });
  expect(evaluate(one, shell('echo x > src/migrations/new/001.sql'))).toMatchObject({ reason: 'ask_first', path: 'src/migrations/new/001.sql' });
  expect(call('codex', 'apply_patch', { command: '*** Begin Patch\n*** Add File: src/migrations/new/001.sql\n+x\n*** End Patch' }, one)).toMatchObject({ reason: 'ask_first' });
  // a fence entry that is a folder keeps covering everything under it
  const fenced = policy({ fence: { api: ['src/deep', 'docs/'] }, askFirst: {} });
  for (const rel of ['src/deep', 'src/deep/a.ts', 'src/deep/er/x/y.ts', 'docs/a.md', 'docs/guides/b.md']) expect(evaluate(fenced, write(rel))).toEqual({ decision: 'allow' });
  for (const rel of ['src/deeper/a.ts', 'src/a.ts', 'docs2/a.md']) expect(evaluate(fenced, write(rel))).toMatchObject({ reason: 'fence' });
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
  for (const path of [`${outsideDir}/x.ts`, `${root}/x.ts`, `${wt}x/src/a.ts`, wt, `${projectRoot}/README.md`]) {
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
  expect(paths('*** Begin Patch\n*** Update File: src/a.ts\n*** Move to: src/b.ts\n@@\n-x\n+y\n*** End of File\n*** End Patch')).toEqual(['-src/a.ts', 'src/b.ts']); // moved away: gone from there
  expect(paths('*** Begin Patch\n*** Update File: src/a.ts\n*** Update File: src/c.ts\n*** Move to: src/d.ts\n*** End Patch')).toEqual(['src/a.ts', '-src/c.ts', 'src/d.ts']);
  expect(call('codex', 'apply_patch', { command: '*** Begin Patch\n*** Update File: src/a.test.ts\n*** Move to: src/a.old.ts\n*** End Patch' })).toMatchObject({ reason: 'never_auto', title: expect.stringMatching(/^tests: /) }); // B8
  expect(paths('*** Begin Patch\r\n*** Update File: src/a.ts\r\n*** Delete File: lib/x.ts\r\n*** End Patch\r\n')).toEqual(['src/a.ts', '-lib/x.ts']);
  // 9b fix: a padded patch line is refused, not read with its padding taken off
  expect(paths('*** Begin Patch\r\n  *** Update File:   src/a.ts  \r\n\t*** Delete File: lib/x.ts\r\n*** End Patch\r\n')).toEqual(['tool']);
  expect(paths("apply_patch <<'EOF'\n*** Begin Patch\n*** Add File: src/c.ts\n+x\n*** End Patch\nEOF")).toEqual(['src/c.ts']);
  expect(paths('*** Begin Patch\n*** Add File: src/doc.md\n+*** Delete File: tests/b.test.ts\n+*** Bogus: x\n*** End Patch')).toEqual(['src/doc.md']); // content, not a header
  expect(paths('*** Begin Patch\n*** Update File: src/a.ts\n@@\n *** Delete File: lib/y.ts\n*** End Patch')).toEqual(['tool']);                       // padded: refused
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
  expect(actionsOf('claude', 'Grep', { pattern: 'x' }, wt)).toEqual([{ kind: 'read', path: wt, search: '**' }]);
  expect(actionsOf('claude', 'Grep', { pattern: 'x', path: `${wt}/src`, glob: '*.ts' }, wt)).toEqual([{ kind: 'read', path: `${wt}/src`, names: ['*.ts'] }, { kind: 'read', path: `${wt}/src/*.ts`, list: true }]);
  expect(actionsOf('claude', 'Grep', { pattern: 'x', glob: '!*.md' }, wt)).toEqual([{ kind: 'read', path: wt, search: '**' }]);
  expect(actionsOf('claude', 'Grep', { pattern: 'x', glob: '*.[tj]s' }, wt)).toEqual([{ kind: 'read', path: wt, wide: true }, { kind: 'read', path: `${wt}/*.[tj]s`, list: true }]);
  // a brace list is several patterns (Minor 3)
  expect(actionsOf('claude', 'Glob', { pattern: '{src,lib}/**' }, wt).map(a => (a as { path: string }).path)).toEqual([wt, `${wt}/lib/**`, `${wt}/src/**`]);
  expect(actionsOf('claude', 'Glob', { pattern: '{src,../state}/**' }, wt)).toMatchObject([{ kind: 'tool', name: 'Glob' }]);   // 9b: `path` names the folder, a pattern does not climb
  expect(call('claude', 'Glob', { pattern: '{src,../state}/**' })).toMatchObject({ reason: 'hard' });
  expect(actionsOf('claude', 'Glob', { pattern: `{${Array.from({ length: 70 }, (_, i) => i).join(',')}}` }, wt)).toMatchObject([{ kind: 'tool', name: 'Glob' }]);
  expect(actionsOf('claude', 'Grep', { pattern: 'x', path: `${wt}/src`, glob: `${wt}/lib/*.ts` }, wt)).toMatchObject([{ kind: 'tool', name: 'Grep' }]);   // 9b: a name filter is no path
  expect(actionsOf('claude', 'Glob', { pattern: '**/*.ts' }, unreal(wt))).toEqual([{ kind: 'read', path: wt, list: true }, { kind: 'read', path: `${wt}/**/*.ts`, list: true }]);
  expect(actionsOf('claude', 'Glob', { pattern: '*.ts', path: `${unreal(wt)}/src` }, wt)).toEqual([{ kind: 'read', path: `${wt}/src`, list: true }, { kind: 'read', path: `${wt}/src/*.ts`, list: true }]);
  expect(actionsOf('claude', 'LSP', { operation: 'hover' }, wt)).toEqual([{ kind: 'read', path: wt }]);
  expect(actionsOf('claude', 'LSP', { operation: 'hover', filePath: 'src/a.ts' }, wt)).toEqual([{ kind: 'read', path: wt }, { kind: 'read', path: `${wt}/src/a.ts` }]);
  expect(actionsOf('codex', 'Bash', { command: 'ls' }, wt)).toEqual([{ kind: 'shell', command: 'ls' }]);
  expect(call('claude', 'Bash', { command: 'git   push --force' })).toMatchObject({ reason: 'never_auto', title: 'push: git   push --force' });
  // the launch settings make the agent ignore that field, but settings managed above drover's may not: refused (policy-filetools.test.ts)
  expect(call('claude', 'Bash', { command: 'npm test', dangerouslyDisableSandbox: true })).toMatchObject({ reason: 'hard', message: expect.stringContaining('leave out `dangerouslyDisableSandbox`') });
});

test('action keys', () => {
  expect(actionKey({ kind: 'read', path: '/a/b' })).toBe('read:/a/b');
  // a read's shape is part of its name: a grant for one search is not one for another
  expect(actionKey({ kind: 'read', path: '/a/b', search: '**', names: ['*.ts', '.e*', '*.ts'], wide: true, spaced: true, list: true })).toBe('read:/a/b\nsearch=**\nnames=*.ts,.e*\nwide\nspaced\nlist');
  expect(actionKey({ kind: 'write', path: '/a/b' })).toBe('write:/a/b');
  expect(actionKey({ kind: 'write', path: '/a/b', remove: true })).toBe('delete:/a/b');
  expect(actionKey({ kind: 'tool', name: 'WebFetch' })).toBe('tool:WebFetch');
  expect(actionKey(shell('  git \t push   origin  '))).toBe('shell:  git \t push   origin  ');
  expect(actionKey(shell('git push\n'))).toBe('shell:git push');
  expect(actionKey(shell('git push\n\n'))).toBe('shell:git push\n');
  expect(actionKey(shell('echo a\ngit push'))).toBe('shell:echo a\ngit push');
  expect(actionKey(shell('echo a\ngit push'))).not.toBe(actionKey(shell('echo a git push')));
  // where a command runs is part of it: the same text in another folder is another action, and no text can pass for a folder
  expect(actionKey({ kind: 'shell', command: 'rm -rf build', cwd: '/w/api' })).toBe('shell:rm -rf build\nin "/w/api"');
  expect(actionKey({ kind: 'shell', command: 'rm -rf build\nin "/w/web"', cwd: '/w/api' })).not.toBe(actionKey({ kind: 'shell', command: 'rm -rf build', cwd: '/w/web' }));
});

test('a grant for a command is for that command in that folder', () => {
  const sub = join(wt, 'src');
  mkdirSync(sub, { recursive: true });
  const granted = policy({ grants: [sk('git push origin HEAD')] });
  expect(evaluate(granted, shell('git push origin HEAD'))).toEqual({ decision: 'allow', uses: sk('git push origin HEAD') });
  expect(evaluate({ ...granted, cwd: sub }, shell('git push origin HEAD'))).toMatchObject({ decision: 'deny', key: actionKey({ kind: 'shell', command: 'git push origin HEAD', cwd: realpathSync(sub) }) });
  // Codex names the folder in the call (`workdir`): that one
  expect(evaluate(granted, { kind: 'shell', command: 'git push origin HEAD', cwd: sub })).toMatchObject({ decision: 'deny' });
  expect(evaluate(granted, { kind: 'shell', command: 'git push origin HEAD', cwd: wt })).toEqual({ decision: 'allow', uses: sk('git push origin HEAD') });
});

// ---- Fix round 1: the review's bypass table, each row with the verdict it must have ----

test('B1: a read-only persona cannot write through uniq', () => {
  const reader = policy({ can: ['read_code'] });
  expect(evaluate(reader, shell('echo evil | uniq - src/a.ts'))).toMatchObject({ reason: 'power', title: expect.stringContaining('(run_tests)') });
  expect(evaluate(reader, shell('echo evil | uniq - CLAUDE.md'))).toMatchObject({ reason: 'never_auto', title: expect.stringMatching(/^config: /) });
  expect(evaluate(reader, shell('echo x | uniq - .git'))).toMatchObject({ reason: 'hard', message: expect.stringMatching(/^The \.git file of a worktree is drover's own/) }); // G2: no ask a human could approve
  for (const p of [reader, policy()]) {
    expect(evaluate(p, shell(`echo '{}' | uniq - ${ticketDir}/scope.json`))).toMatchObject({ reason: 'hard', message: expect.stringContaining(`drover's own files are not yours to touch: ${ticketDir}/scope.json. Of this ticket's folder you may read ticket.md`) });
    expect(evaluate(p, shell(`sort -o ${ticketDir}/scope.json src/a.ts`))).toMatchObject({ reason: 'hard' });
    expect(evaluate(p, shell(`sort --output=${ticketDir}/notes/x src/a.ts`))).toMatchObject({ reason: 'hard' });
  }
  expect(evaluate(policy({ fence: { api: ['.'] } }), shell(`cat src/a.ts | uniq - ${outsideDir}/new.txt`))).toMatchObject({ reason: 'never_auto', title: expect.stringMatching(/^outside: /) });
  expect(evaluate(reader, shell(`echo '{}' > ${ticketDir}/scope.json`))).toMatchObject({ reason: 'hard' });
  expect(evaluate(reader, shell(`cat src/a.ts | uniq - ${outsideDir}/new.txt`)).decision).toBe('deny');
  expect(evaluate(reader, shell('echo x | uniq -c - out.txt'))).toMatchObject({ reason: 'power' });
  expect(evaluate(reader, shell('sort src/a.ts | uniq -c'))).toEqual({ decision: 'allow' });
});

test('B2: a path glued to option letters is still that path', () => {
  const reader = policy({ can: ['read_code'] });
  const key = { decision: 'deny', reason: 'hard', message: `drover's own files are not yours to touch: ${stateDir}/human.key` };
  for (const c of [`file -bf${stateDir}/human.key`, `file -f${stateDir}/human.key`, `file -bf${unreal(stateDir)}/human.key`, 'file -bf../state/human.key', `grep -rnf${stateDir}/human.key x`,
    `file -bf ${stateDir}/human.key`, `file --files-from=${stateDir}/human.key`, `cat -n${stateDir}/human.key`]) expect(evaluate(reader, shell(c))).toEqual(key as Verdict);
  expect(evaluate(reader, shell(`file -bf${stateDir}/tickets/OTHER/ticket.md`))).toMatchObject({ reason: 'hard' });
  expect(evaluate(reader, shell(`file -bf${stateDir.toUpperCase()}/HUMAN.KEY`))).toMatchObject({ reason: 'hard' }); // by the text alone, where the file system tells case apart
  expect(evaluate(reader, shell('file -bf.env'))).toMatchObject({ reason: 'never_auto', title: 'secrets: file -bf.env' });
  expect(evaluate(reader, shell('grep -f.env x'))).toMatchObject({ reason: 'never_auto' });
  expect(evaluate(reader, shell('rg -I../state x src'))).toMatchObject({ reason: 'hard' });
  expect(evaluate(reader, shell('file -bfsrc/a.ts'))).toEqual({ decision: 'allow' });
});

test('B3: more cds than drover follows is a command it does not judge', () => {
  const v = evaluate(policy({ fence: { api: ['.'] } }), shell('cd src; cd ..; cd src; cd ..; cd src; cd ..; cd ..; rm -rf outside'));
  expect(v).toMatchObject({ decision: 'deny', reason: 'hard', message: expect.stringContaining('changes folder too many times') });
  expect(evaluate(policy({ fence: { api: ['.'] } }), shell('cd src; cd ..; cd ..; rm -rf outside'))).toMatchObject({ reason: 'never_auto', title: expect.stringMatching(/^delete-outside: /) });
  expect(evaluate(policy({ fence: { api: ['.'] } }), shell('cd src && cd .. && rm -rf dist'))).toEqual({ decision: 'allow' });
});

test('B4 to B8 at the hook: the verdict for a builder with the whole repo fenced', () => {
  const builder = policy({ fence: { api: ['.'] } });
  const rule = (c: string) => { const v = evaluate(builder, shell(c)); return v.decision === 'deny' && v.reason === 'never_auto' ? v.title.split(':')[0] : v.decision === 'deny' ? v.reason : 'allow'; };
  for (const c of ["find .. -name outside -exec rm -rf '{}' ';'", 'env -C .. rm -rf outside']) expect(rule(c)).toBe('hard');   // here the folder above also holds drover's files; elsewhere it is delete-outside (policy-never.test.ts)
  for (const c of ["find ../outside -exec rm -rf '{}' +", 'eval rm -rf ../outside', 'caffeinate rm -rf ../outside', 'noglob rm -rf /tmp/other',
    'stdbuf -o0 rm -rf /tmp/other', 'busybox rm -rf /tmp/other', 'flock /tmp/l rm -rf /tmp/other', 'sudo -u root rm -rf /tmp/other', 'timeout --signal KILL 5 rm -rf /tmp/other',
    'env -u X rm -rf /tmp/other', 'env -C ../outside rm -rf f.txt', 'ls ../outside | xargs -I F rm -rf ../outside/F']) expect([c, rule(c)]).toEqual([c, 'delete-outside']);
  for (const c of ['echo push | xargs git', "printf 'push origin HEAD' | xargs git", 'git pu${Z}sh', "git pu$'s'h origin HEAD", "git $'pu\\x73h'", 'git pus?', 'git pus[h]']) expect([c, rule(c)]).toEqual([c, 'push']);
  const blind = policy({ can: ['read_code'], secretFiles: null });
  for (const c of ['cat .e?v.production', 'cat .en[v].production', 'cat config/prod.p?m', 'cat sec*.json', 'cat ~/.config/g?/hosts.yml']) {
    expect(evaluate(blind, shell(c))).toMatchObject({ reason: 'never_auto', title: `secrets: ${c}` });
  }
  // B7: a path of any length is resolved, not skipped
  const long = `${'./'.repeat(2000)}../state/human.key`;
  expect(evaluate(policy({ can: ['read_code'] }), shell(`cat ${long}`))).toMatchObject({ reason: 'hard', message: `drover's own files are not yours to touch: ${stateDir}/human.key` });
  expect(evaluate(policy({ can: ['read_code'] }), shell(`cat ${'./'.repeat(2000)}.env`))).toMatchObject({ reason: 'never_auto', title: expect.stringMatching(/^secrets: /) });
  expect(call('claude', 'Read', { file_path: `${wt}/${long}` })).toMatchObject({ reason: 'hard' });
  // B8
  for (const c of ['rm src/a.te*', 'rm src/a.tes?.ts', 'rm -rf src']) expect([c, rule(c)]).toEqual([c, 'tests']);
  expect(rule('mv src/a.test.ts /tmp/x')).toBe('outside');   // named for where it goes; never-auto either way
  expect(rule('mv src/a.test.ts src/a.old.ts')).toBe('tests');
  expect(rule('rm -rf node_modules')).toBe('allow');
  expect(rule('rm -rf docs')).toBe('ask_first');                     // round 3: no test in it, but docs/decisions is ask-first
  expect(rule('rm -rf config/empty')).toBe('allow');                 // nothing there to ask about
});

test('a word that cannot be resolved, or too many of them, is a command drover does not judge', () => {   // Important 5 and 7
  symlinkSync('loop2', join(wt, 'loop1'));
  symlinkSync('loop1', join(wt, 'loop2'));
  for (const c of ['cat loop1/x', 'ls loop1', 'npm test -- loop1/x', `cat ${'a '.repeat(300)}`, 'cd a; cd b; cd c; cd d; cd e; cd f; ls']) {
    for (const p of [policy(), policy({ can: [] }), policy({ grants: [sk(c.trim())] })]) {
      expect(evaluate(p, shell(c))).toMatchObject({ decision: 'deny', reason: 'hard', message: expect.stringContaining('Write it plainly') });
    }
  }
  // the two shapes the review measured at about six seconds each
  const cds = 'cd a; cd b; cd c; cd d; cd e; ';
  for (const c of [cds + 'x '.repeat(32000), cds + '-x~name '.repeat(8000), '-x~name '.repeat(8000), `ls ${'-abcdefghijklmnopqrstuvwxyz/x '.repeat(2000)}`, `echo $X ${Array.from({ length: 9000 }, (_, i) => `a/b${i}`).join(' ')}`]) {
    const started = performance.now();
    expect(evaluate(policy(), shell(c.slice(0, 65536)))).toMatchObject({ reason: 'hard' });
    expect(performance.now() - started).toBeLessThan(250);
  }
});

// Fix round 2: an unreadable command is refused only to a persona that cannot run programs anyway.
test('a command that cannot be read: refused to a persona without run_tests, judged by its text for one with it', () => {
  const all = policy({ can: ['read_code', 'edit_code', 'run_tests', 'commit'], fence: { api: ['.'] } });
  const builder = policy();
  const reader = policy({ can: ['read_code'] });
  const refused = { reason: 'hard', message: expect.stringContaining('drover cannot judge this command: part of it cannot be read. Write it plainly') };
  expect(evaluate(reader, shell('echo $HOME'))).toEqual({ decision: 'allow' });   // round 5: one variable that is no secret
  for (const c of ['echo $HOME/x $Y', 'ls $(pwd)', 'ls `pwd`', '(cd src && ls)', 'for f in a b; do echo $f; done', 'echo {a,b}', 'cat <<EOF\nx\nEOF', 'npm test "$@"',
    'x=$(npm test)', 'A=$B npm test', 'for f in src/*.ts; do wc -l "$f"; done', 'x=$(git rev-parse HEAD); echo $x', 'npm test 2>&1 | tee "$LOGS/out.txt"',
    'if [ -n "$CI" ]; then npm run build; fi', 'while read -r l; do echo "$l"; done < src/a.ts', 'cd "$(git rev-parse --show-toplevel)" && npm test']) {
    expect([c, evaluate(all, shell(c))]).toEqual([c, { decision: 'allow' }]);
    expect([c, evaluate(builder, shell(c))]).toEqual([c, { decision: 'allow' }]);
    expect(evaluate(reader, shell(c))).toMatchObject(refused);
    expect(evaluate(policy({ can: [] }), shell(c))).toMatchObject(refused);
    expect(evaluate(policy({ can: ['read_code', 'edit_code', 'commit'] }), shell(c))).toMatchObject(refused);
  }
  // round 3: the line itself is plain words; the script in it is read, and `sh` needs run_tests like any program
  expect(evaluate(builder, shell("sh -c 'ls $1' x"))).toEqual({ decision: 'allow' });
  expect(evaluate(reader, shell("sh -c 'ls $1' x"))).toMatchObject({ reason: 'power' });
  // round 3: `$TMPDIR` is known, so this is a write outside the worktrees
  expect(evaluate(builder, shell('npm test 2>&1 | tee "$TMPDIR/out.txt"'))).toMatchObject({ reason: 'never_auto', title: expect.stringMatching(/^outside: /) });
  expect(evaluate(builder, shell('FOO=1 npm test'))).toEqual({ decision: 'allow' });   // readable: an assignment is read
  expect(evaluate(reader, shell('FOO=1 npm test'))).toMatchObject({ reason: 'power' });
  expect(evaluate(all, shell('ls "open'))).toEqual({ decision: 'allow' });
  // what a variable or a substitution holds is run: it may be anything, so the human is asked
  for (const c of ['eval "$CMD"', 'eval $CMD', 'eval "ls $X"', 'source "$F"', '. "$F"', 'exec "$@"', 'sh -c "$VAR"', 'bash -lc "$CMD"', 'bash -c "echo $X"', 'echo x | sh -c "cat > $OUT"',
    'if true; then eval "$X"; fi', 'x=1; eval "$Y"']) {
    expect([c, evaluate(builder, shell(c))]).toEqual([c, { decision: 'deny', reason: 'never_auto', key: sk(c), title: `delete-outside: ${c}` }]);
    expect(evaluate(reader, shell(c))).toMatchObject(refused);
  }
  for (const c of ['source ./env.sh', 'eval ls src', 'cp a src && echo $X', 'echo $A && . ./env.sh']) expect(evaluate(builder, shell(c))).toEqual({ decision: 'allow' });   // literal, or no such program at all
  // the names of drover's own files are enough where a path may be put together
  for (const c of ['cat "$D/human.key"', 'cat $D/HUMAN.KEY', 'sqlite3 "$S/drover.db" .dump', 'ls $S/runs/', 'cat "$T/scopes/01-spec.json"', 'x=human.key; cat $D/$x', 'for f in human.key; do cat "$D/$f"; done']) {
    for (const p of [builder, reader, policy({ grants: [sk(c)] })]) expect(evaluate(p, shell(c))).toMatchObject({ reason: 'hard', message: expect.stringContaining("drover's own files are not yours to touch") });
  }
  for (const c of ['for b in main; do git push origin $b; done', 'git push "$REMOTE"']) {
    expect(evaluate(builder, shell(c))).toMatchObject({ reason: 'never_auto', title: `push: ${c}` });
    expect(evaluate(reader, shell(c))).toMatchObject(refused);
  }
  for (const [c, rule] of [['git push $REMOTE', 'push'], ['echo $(git merge x)', 'merge'], ['x=$(gh pr view)', 'pr'], ['rm -rf "$DIR"', 'delete-outside'], ['cat "$D/.env"', 'secrets'],
    ['echo "$(terraform output)"', 'deploy'], ['sed -i s/a/b/ "$F" CLAUDE.md', 'config'], ['echo "$X"; env', 'secrets'], ['cat $D/*.pem', 'secrets']]) expect(evaluate(all, shell(c!))).toMatchObject({ reason: 'never_auto', title: `${rule}: ${c}` });
  // what a human granted is theirs to allow
  expect(evaluate(policy({ grants: [sk('git push $REMOTE')] }), shell('git push $REMOTE'))).toEqual({ decision: 'allow', uses: sk('git push $REMOTE') });
  // quoted text handed to a program is that program's business: the command itself is read
  for (const c of [`awk '{print $1}' src/a.ts`, `sed -n 's/(a)/b/p' src/a.ts`, `node -e "console.log(process.env.HOME)"`, `python3 -c "print('a (b)')"`, `jq '.a | {b}' package.json`]) {
    expect(evaluate(policy({ fence: { api: ['.'] }, approved: [{ repo: 'api', path: 'package.json' }] }), shell(c))).toEqual({ decision: 'allow' });
  }
  for (const c of [`rg 'a (b|c)$' src`, `grep -n "x{2}" src/a.ts`, `git log --grep '$x' --oneline`]) expect(evaluate(policy({ can: ['read_code'] }), shell(c))).toEqual({ decision: 'allow' });
});

test('the run\'s drover command used any other way is told how to use it', () => {   // Important 6
  const alone = { decision: 'deny', reason: 'hard', message: `Run ${cli} done or ${cli} ask alone, with its arguments in plain single or double quotes: no $(...), backticks, redirection or second`
    + ' command. Long text goes in a file in your run directory: done --summary-file <file>, ask --body-file <file>.' };
  for (const c of [`${cli} done --status pass --summary "$(cat <<'EOF'\nall good\nEOF\n)"`, `${cli} context`, `${cli} hook`, `${cli} ticket cancel S-1`, cli, `${cli} done --summary x; ls`,
    `${cli} done --summary x && git push`, `${cli} done --summary x > /tmp/out`, `${cli} done --summary $HOME`, `${cli} done --summary \`ls\``, `${cli} done --summary x &`, `${cli} done | cat`,
    `${cli} done --summary x 2>&1`]) {
    expect(evaluate(policy(), shell(c))).toEqual(alone as Verdict);
    expect(evaluate(policy({ can: [], overBudget: false }), shell(c))).toEqual(alone as Verdict);
  }
  // quotes however they are written
  for (const c of [`${cli} done --status pass --summary 'It'\\''s done'`, `${cli} done --status pass --summary "It's \\"done\\""`, `${cli} done --status pass --summary It\\'s\\ done`,
    `${cli} done --status pass --summary 'two\nlines; and $(nothing) run'`]) expect(evaluate(policy({ can: [] }), shell(c))).toEqual({ decision: 'allow' });
  // its file arguments are read outside the sandbox: only files of the run directory
  for (const args of [`done --status pass --summary-file ${runDir}/notes.txt`, `done --status pass --summary-file=${runDir}/notes.txt`, `ask --type question --title x --body-file ${runDir}/notes.txt`,
    'ask --type question --title x --body-file -', `done --status pass --summary x --artifact ${runDir}/findings.json`, `done --status pass --summary-file ${unreal(runDir)}/new.txt`]) {
    expect(evaluate(policy({ can: [] }), shell(`${cli} ${args}`))).toEqual({ decision: 'allow' });
  }
  symlinkSync(join(wt, '.env'), join(runDir, 'env-link'));
  for (const args of ['ask --type question --title x --body-file .env', `ask --type question --title x --body-file=${wt}/.env`, `done --status pass --summary-file ${stateDir}/human.key`,
    `done --status pass --summary-file ${ticketDir}/scope.json`, `done --status pass --summary x --artifact ${stateDir}/human.key`, 'done --status pass --summary-file src/a.ts',
    `done --status pass --summary-file ${runDir}/env-link`, `done --status pass --summary-file ${runDir}/../scope.json`, 'done --status pass --summary-file', `done --status pass --summary-file ${runDir}`,
    'done --status pass --summary-file -']) {
    expect(evaluate(policy(), shell(`${cli} ${args}`))).toMatchObject({ reason: 'hard', message: expect.stringContaining('must name a file in your run directory') });
  }
});

test('what a command says it writes in a worktree is judged as that write', () => {   // rulings 3 and 4
  const fenced = policy({ fence: { api: ['src'] } });
  const whole = policy({ fence: { api: ['.'] } });
  for (const c of ['git restore src/a.ts', 'git checkout -- src/a.ts', 'git checkout HEAD -- src', 'git restore --source=HEAD~1 src', 'rm src/a.ts', 'rm -rf src/gen 2>/dev/null', 'rm -f src/x.o > /dev/null',
    'rm -rf src/gen || true', 'find src -name "*.pyc" -exec rm {} +', 'find src -name "*.pyc" -delete', 'mv src/a.ts src/b.ts', 'cp src/a.ts src/c.ts', 'echo x > src/out.txt', 'npm test | tee src/log.txt',
    'git restore --staged docs/a.md', 'git checkout main', 'git stash']) expect(evaluate(fenced, shell(c))).toEqual({ decision: 'allow' });
  for (const [c, rel] of [['git restore docs/a.md', 'docs/a.md'], ['git checkout -- docs/a.md', 'docs/a.md'], ['git checkout .', '.'], ['git checkout -- .', '.'], ['git restore .', '.'],
    ['rm -rf dist', 'dist'], ['rm -rf dist 2>/dev/null', 'dist'], ['find . -name "*.pyc" -delete', '.'], ['mv src/a.ts docs/a.ts', 'docs/a.ts'], ['cp src/a.ts README.md', 'README.md'],
    ['npm test > out.log 2>&1', 'out.log'], ['cd docs && rm x.md', 'docs/x.md']]) {
    expect(evaluate(fenced, shell(c!))).toEqual({ decision: 'deny', reason: 'fence', key: sk(c), title: `edit outside the fence: api:${rel}`, repo: 'api', path: rel! });
    expect(evaluate(whole, shell(c!))).toEqual({ decision: 'allow' });
    expect(evaluate(policy({ fence: { api: ['src'] }, grants: [sk(c)] }), shell(c!))).toEqual({ decision: 'allow', uses: sk(c) });
  }
  // ask-first, and the power to edit, hold for a shell command as for the Write tool
  // round 4: what was committed is put back, so nothing unapproved can come of it: the power to edit and the fence only
  for (const c of ['git checkout -- package.json', 'git checkout package.json', 'git checkout HEAD -- package.json', 'git restore package.json', 'git restore --source=HEAD package.json', 'git restore -s HEAD .',
    'git restore .', 'git checkout .', 'git checkout -- .', 'git checkout -- docs', 'git restore docs/decisions', 'git restore --staged --worktree package.json']) {
    expect([c, evaluate(whole, shell(c))]).toEqual([c, { decision: 'allow' }]);
    expect(evaluate(policy({ can: ['read_code', 'run_tests'], fence: { api: ['.'] } }), shell(c))).toMatchObject({ reason: 'power', title: `outside powers (edit_code): ${c}` });
  }
  expect(evaluate(fenced, shell('git restore src/a.ts docs/a.md'))).toMatchObject({ reason: 'fence', path: 'docs/a.md' });
  // from another revision it is other content: a write of each path, and of the ask-first files a folder holds
  for (const [c, path] of [['git checkout main -- package.json', 'package.json'], ['git checkout HEAD~1 -- package.json', 'package.json'], ['git checkout main package.json', 'package.json'],
    ['git restore --source=main package.json', 'package.json'], ['git restore -s HEAD~2 package.json', 'package.json'], ['git restore -sv1 package.json', 'package.json'], ['git restore --source main .', 'package.json'],
    ['git checkout main -- .', 'package.json'], ['git checkout "$REV" -- package.json', 'package.json'], ['git restore --source=main docs', 'docs/decisions/0001.md'], ['git checkout v1 -- docs/decisions', 'docs/decisions/0001.md']]) {
    expect([c, evaluate(whole, shell(c!))]).toEqual([c, { decision: 'deny', reason: 'ask_first', key: sk(c), category: path === 'package.json' ? 'dependencies' : 'architecture', repo: 'api', path: path! }]);
  }
  for (const c of ['rm -rf docs', 'git rm -r docs', 'mv docs old', 'find docs -delete']) expect(evaluate(whole, shell(c))).toMatchObject({ reason: 'ask_first' });   // folders taken away keep asking
  expect(evaluate(whole, shell('echo "{}" > package.json'))).toMatchObject({ reason: 'ask_first' });
  expect(evaluate(policy({ fence: { api: ['.'] }, approved: [{ repo: 'api', path: 'package.json' }] }), shell('git checkout -- package.json'))).toEqual({ decision: 'allow' });
  const tester = policy({ can: ['read_code', 'run_tests'], fence: { api: ['.'] } });
  for (const c of ['rm src/a.ts', 'git restore src/a.ts', 'echo x > src/a.ts', 'mv src/a.ts src/b.ts']) expect(evaluate(tester, shell(c))).toMatchObject({ reason: 'power', title: `outside powers (edit_code): ${c}` });
  expect(evaluate(tester, shell('npm test > /dev/null 2>&1'))).toEqual({ decision: 'allow' });
  expect(evaluate(tester, shell(`npm test > ${runDir}/out.log`))).toEqual({ decision: 'allow' });
  // still never-auto, whatever the fence
  for (const [c, rule] of [['git reset --hard', 'reset'], ['git clean -fd', 'reset'], ['git checkout -f main', 'reset'], ['git stash drop', 'reset'], ['rm -rf .', 'delete-outside'],
    ['git checkout -- CLAUDE.md', 'config'], ['git restore .env', 'secrets'], ['rm src/a.test.ts', 'tests'], ['git checkout -- ../outside/f.txt', 'outside']]) {
    expect(evaluate(whole, shell(c!))).toMatchObject({ reason: 'never_auto', title: expect.stringMatching(new RegExp(`^${rule}: `)) });
  }
});

test('the read class as widened, for a persona that only reads', () => {   // ruling 5 and the flood list
  const reader = policy({ can: ['read_code'], secretFiles: [] });
  for (const c of ['git diff 2>&1 | head -50', 'cat src/a.ts 2>/dev/null', 'cd src && ls', 'cd src; git status', `cd ${ticketDir}/notes && ls`, 'git log --pretty=oneline', 'git log --format=%H -n 3 --stat',
    'git branch', 'git branch -a', 'git tag -l', 'find . -executable', 'ls -lO', 'echo 6 / 2', 'expr 4 / 2', 'printf "%s" a', 'test -f src/a.ts', '[ -d src ]',
    'git diff -- src/push.ts', 'cat vercel.json', 'ls infra/terraform', 'rg aws src', 'cat src/hub/x.ts', 'ls *', 'find . -name "*.json"', 'ls ~', `cat ${ticketDir}/ticket.md 2>/dev/null`,
    'git show HEAD~1:src/a.ts', 'git merge-base main HEAD', 'grep -rn TODO src | head', 'rg TODO', 'git grep TODO']) {
    expect([c, evaluate(reader, shell(c))]).toEqual([c, { decision: 'allow' }]);
  }
  for (const c of ['cut -d, -f1 --output-delimiter=x a.csv', 'git branch new', 'git tag v1', 'cd .. && ls', 'cd /tmp && ls', 'git cat-file -p abc1234', 'git show abc1234', 'git ls-files -s',
    'cat x 2>err.log', 'ls > out', 'npm test -- aws', 'bun test tests/aws.test.ts', `wc -l ${ticketDir}/ticket.md && npm test`]) {
    expect(evaluate(reader, shell(c))).toMatchObject({ reason: 'power', title: `outside powers (run_tests): ${c.length > 80 ? `${c.slice(0, 79)}…` : c}` });
  }
  for (const c of ['env', 'printenv', 'jq -n env']) expect(evaluate(reader, shell(c))).toMatchObject({ reason: 'never_auto', title: `secrets: ${c}` });
  expect(evaluate(policy(), shell(`wc -l ${ticketDir}/ticket.md && npm test`))).toEqual({ decision: 'allow' });
  expect(evaluate(policy(), shell('npm test -- aws'))).toEqual({ decision: 'allow' });
});

test('one tool call is allowed only when every action it yields is', () => {
  expect(evaluateAll(policy(), [])).toEqual({ decision: 'allow' });
  expect(evaluateAll(policy(), actionsOf('claude', 'Write', { file_path: `${wt}/src/new.ts`, content: '' }, wt))).toEqual({ decision: 'allow' });
  expect(evaluateAll(policy(), [write('src/a.ts'), write('lib/a.ts'), write('src/b.ts')])).toMatchObject({ reason: 'fence', path: 'lib/a.ts' });
  expect(evaluateAll(policy(), [write('src/a.ts'), { kind: 'tool', name: 'x' }])).toMatchObject({ reason: 'hard' });
  expect(evaluateAll(policy({ grants: [`write:${wt}/lib/a.ts`] }), [write('src/a.ts'), write('lib/a.ts')])).toEqual({ decision: 'allow', uses: `write:${wt}/lib/a.ts` });
  expect(evaluateAll(policy(), actionsOf('claude', 'Write', { file_path: `${wt}/src/link/../x.ts`, content: '' }, wt))).toMatchObject({ reason: 'fence', repo: null });
  expect(evaluateAll(policy(), actionsOf('claude', 'Bash', { cmd: 'ls' }, wt))).toMatchObject({ reason: 'hard' });
});

test('an action built by hand is judged by its link and by where the link leads', () => {
  symlinkSync(join(stateDir, 'human.key'), join(wt, 'src/hand-key.ts'));
  symlinkSync(join(outsideDir, 'f.txt'), join(wt, 'src/hand-out.ts'));
  symlinkSync('../.env', join(wt, 'src/hand-env.ts'));
  symlinkSync('a.ts', join(wt, 'src/hand-in.ts'));
  expect(evaluate(policy(), { kind: 'read', path: `${wt}/src/hand-key.ts` })).toMatchObject({ reason: 'hard' });
  expect(evaluate(policy(), { kind: 'write', path: `${wt}/src/hand-key.ts` })).toMatchObject({ reason: 'hard' });
  expect(evaluate(policy(), { kind: 'write', path: `${wt}/src/hand-out.ts` })).toMatchObject({ reason: 'fence', repo: null, path: `${outsideDir}/f.txt` });
  expect(evaluate(policy(), { kind: 'read', path: `${wt}/src/hand-env.ts` })).toMatchObject({ reason: 'never_auto' });
  expect(evaluate(policy(), { kind: 'write', path: `${wt}/src/hand-in.ts` })).toEqual({ decision: 'allow' });
  expect(evaluate(policy({ fence: { api: ['src/hand-in.ts'] } }), { kind: 'write', path: `${wt}/src/hand-in.ts` })).toMatchObject({ reason: 'fence', path: 'src/a.ts' });
});

test('spellings a shell has that drover must read the same way', () => {
  const builder = policy({ fence: { api: ['.'] } });
  const rule = (c: string) => { const v = evaluate(builder, shell(c)); return v.decision === 'deny' && v.reason === 'never_auto' ? v.title.split(':')[0] : v.decision === 'deny' ? v.reason : 'allow'; };
  for (const [c, want] of [['=git push', 'push'], ['=rm -rf /tmp/x', 'delete-outside'], ['/bin/r? -rf /tmp/x', 'hard'], ['gi? push', 'hard'],
    ['GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=alias.xx GIT_CONFIG_VALUE_0=push git xx', 'push'], ['env GIT_EXEC_PATH=/tmp/x git status', 'push'], ['env GIT_CONFIG_GLOBAL=/tmp/c git xx', 'push'],
    [`cd /tmp && pushd ${wt} && popd && rm -rf x`, 'delete-outside'], [`cd /tmp && cd ${wt} && cd - && rm -rf x`, 'delete-outside'], [`cd /tmp && cd ${wt} && cd ~- && rm -rf x`, 'delete-outside'],
    ['chdir /tmp && rm -rf x', 'delete-outside'], ['/tmp && rm -rf x', 'delete-outside'], ['src && rm -rf gen', 'allow'], ['find -L /tmp/x -delete', 'delete-outside'], ['find -H -L ../outside -type f -delete', 'delete-outside'],
    ['find -L . -name "*.tmp" -delete', 'allow'], ['dd if=/dev/zero of=/tmp/x', 'outside'], ['dd if=/dev/zero of=src/x bs=1 count=1', 'allow'], ['trap "git push" EXIT', 'push'],
    ['watch -n1 git push', 'push'], ['< .env', 'secrets'], ['cat < .env', 'secrets'], ['\\rm -rf /tmp/x', 'delete-outside'], ['"rm" -rf /tmp/x', 'delete-outside'], ['r\\m -rf /tmp/x', 'delete-outside'],
    ['git st\\ash drop', 'reset'], ['builtin cd /tmp && rm -rf x', 'delete-outside'], ['cd /tmp; rm -rf x', 'delete-outside'], ['cd /tmp || rm -rf x', 'delete-outside'], ['true || cd /tmp && rm -rf x', 'delete-outside'],
    ['cd /tmp | cat; rm -rf dist', 'allow'], ['rm -rf dist && cd /tmp', 'allow']] as [string, string][]) expect([c, rule(c)]).toEqual([c, want]);
  // a search is of the folders it names, not of an option's value
  const reader = policy({ can: ['read_code'] });
  for (const c of ['rg -n "export" src -g "*.ts"', 'rg -g "*.ts" export src', 'rg -t ts -A 3 export src', 'grep -rn -A 2 -e export src', 'grep -r --include "*.ts" export src', 'rg -e export -e import src docs', 'rg -n export -g "*.ts"']) {
    expect([c, evaluate(reader, shell(c))]).toEqual([c, { decision: 'allow' }]);
  }
  for (const c of ['rg -g "*.pem" KEY', 'rg -e export', 'grep -rn export . -A 2', 'rg export src config']) {
    expect(evaluate(reader, shell(c))).toMatchObject({ reason: 'never_auto', title: expect.stringMatching(/^secrets: /) });
  }
});

test('a run may read <ticketDir>/traces/ and no tool may write it', () => { // Task A2, D3: a reviewer's prompt names the folder
  const tracePath = join(ticketDir, 'traces', '03-build.json');
  l.file(tracePath, '{"criteria":[]}');
  l.file(join(ticketDir, 'kept', 'index.json'), '{}');
  const reader = policy({ can: ['read_code'] });
  for (const path of [tracePath, unreal(tracePath)]) {
    expect(call('claude', 'Read', { file_path: path }, reader)).toMatchObject({ decision: 'allow' });
    expect(evaluate(reader, shell(`cat ${path}`))).toMatchObject({ decision: 'allow' });
    for (const p of [reader, policy()]) {
      expect(call('claude', 'Edit', { file_path: path }, p)).toMatchObject({ decision: 'deny', reason: 'hard' });
      expect(call('claude', 'Write', { file_path: path, content: '' }, p)).toMatchObject({ decision: 'deny', reason: 'hard' });
      expect(call('codex', 'apply_patch', { command: `*** Begin Patch\n*** Update File: ${path}\n*** End Patch` }, p)).toMatchObject({ decision: 'deny', reason: 'hard' });
      for (const c of [`echo x > ${path}`, `rm ${path}`, `cp src/a.ts ${join(ticketDir, 'traces', 'new.json')}`]) expect(evaluate(p, shell(c))).toMatchObject({ decision: 'deny', reason: 'hard' });
    }
  }
  expect(call('claude', 'Grep', { pattern: 'x', path: join(ticketDir, 'traces') }, policy({ secretFiles: [] })).decision).toBe('allow');
  expect(call('claude', 'Read', { file_path: join(ticketDir, 'kept', 'index.json') }, reader)).toMatchObject({ decision: 'deny' });   // kept/ stays unreadable
  expect(call('claude', 'Read', { file_path: join(stateDir, 'tickets', 'OTHER', 'traces', '03-build.json') }, reader)).toMatchObject({ decision: 'deny' }); // another ticket's
});

// V12, the policy half (Task A3): refs/drover/ is the daemon's record of the rounds it kept.
const KEPT = "refs/drover/ is drover's own record; the action is denied."; // the hook says it after `drover: `
test.each([
  'git update-ref refs/drover/S-1/03-build/1 HEAD', 'git -C /wt/api update-ref -d refs/drover/S-1/03-build/1', 'git push origin refs/drover/S-1/03-build/1',
  'git fetch . refs/heads/main:refs/drover/S-1/x', 'git update-ref refs/heads/main HEAD', "sh -c 'git update-ref -d refs/drover/S-1/03-build/1'",
  'echo HEAD | xargs git update-ref refs/heads/main', 'git --no-pager update-ref --stdin', 'git for-each-ref refs/drover/', 'git branch keep refs/drover/S-1/03-build/1',
  'git push . HEAD:refs/drover/S-1/03-build/1', 'ls && git update-ref -d refs/drover/S-1/03-build/1', 'env git update-ref refs/drover/x HEAD', 'echo refs/drover/x | git update-ref --stdin',
  'cp .git/HEAD .git/refs/drover/x', 'git fetch . main:refs/drover', 'git symbolic-ref refs/drover refs/heads/main', "git fetch . 'refs/heads/*:refs/*'", 'git fetch . +refs/*:refs/*',
  'git fast-import', 'git push . HEAD:refs/drover', 'rm -rf .git/refs/drover', 'rm .git/packed-refs', 'mv .git/packed-refs .git/x', 'git push origin "refs/*:refs/*"', 'cat x | git fast-import --quiet', 'git symbolic-ref refs/drover/S-1/x refs/heads/main', "bash -c \"git push origin 'refs/drover/*'\"", 'git push origin "refs/drover/*:refs/drover/*"',
  // P-F9: a refspec that reaches refs/drover/ without naming it: its destination, cut at its `*`, is where refs/drover/ starts.
  "git fetch --prune . 'refs/heads/zz*:refs/drove*'", "git fetch . 'refs/heads/*:refs/d*'", 'git push . "refs/heads/*:refs/dro*"', "git fetch . '+refs/heads/*:refs*'", "git fetch --prune . 'refs/heads/zz*:*'", // the last (PR-N5): a destination of `*` alone takes every ref in
])('%p is denied outright for a builder, whatever was granted', command => {
  const builder = { can: ['read_code', 'edit_code', 'run_tests', 'commit'] as const };
  const grants = [sk(command), `once:${sk(command)}`];
  for (const p of [policy({ can: [...builder.can] }), policy({ can: [...builder.can], grants }), policy({ can: ['read_code'] })]) {
    expect(evaluate(p, shell(command))).toEqual({ decision: 'deny', reason: 'hard', message: KEPT });
  }
});

test('git commands that neither write a ref nor name refs/drover/ are judged as before', () => {
  const p = policy({ can: ['read_code', 'edit_code', 'run_tests'] });
  for (const c of ['git status', 'git log --oneline', 'git diff HEAD', 'git show-ref', 'ls refs', 'cat docs/drover.md']) expect(evaluate(p, shell(c))).toMatchObject({ decision: 'allow' });
  // G5: a colon and a star in a command that takes no refspec are no refspec
  for (const c of ["git log --format='%h:*'", 'git show HEAD:*', "git grep -n 'a:*'", "git log --grep 'fix:*'"]) expect(evaluate(p, shell(c))).not.toMatchObject({ message: KEPT });
  // ... while one in a fetch, push, pull or remote, or in a config value, still is
  for (const c of ["git pull . 'refs/heads/zz*:*'", "git remote add x . && git -c 'remote.x.fetch=refs/heads/*:refs/dro*' fetch x", "git config remote.x.fetch 'refs/heads/*:*'", "git remote set-branches x 'a:*'", "git send-pack . 'x*:*'", "git fetch-pack . 'refs/heads/*:refs/dro*'"]) {
    expect(evaluate(p, shell(c))).toEqual({ decision: 'deny', reason: 'hard', message: KEPT });
  }
  // a refspec whose destination only looks alike is no kept ref: it is judged as any fetch
  for (const c of ["git fetch origin 'refs/heads/*:refs/remotes/origin/*'", "git fetch . 'refs/heads/*:refs/drafts/*'", "git fetch . 'refs/heads/a:refs/heads/dr*'"]) expect(evaluate(p, shell(c))).not.toMatchObject({ message: KEPT });
  // a push stays the never-auto ask a human may approve, and so does a git call whose sub-command cannot be told (n7)
  for (const c of ['git push origin HEAD', 'git $SUB refs/heads/main HEAD']) expect(evaluate(p, shell(c))).toMatchObject({ decision: 'deny', reason: 'never_auto', title: expect.stringMatching(/^push: /) });
});

test('a run may read reject.human.json and no tool may write it', () => { // Task A3, D3: a reject's feedback names that one path
  const path = join(ticketDir, 'reject.human.json');
  l.file(path, '{"findings":[],"notes":[]}');
  const reader = policy({ can: ['read_code'] });
  for (const at of [path, unreal(path)]) {
    expect(call('claude', 'Read', { file_path: at }, reader)).toMatchObject({ decision: 'allow' });
    expect(evaluate(reader, shell(`cat ${at}`))).toMatchObject({ decision: 'allow' });
    for (const p of [reader, policy()]) {
      expect(call('claude', 'Edit', { file_path: at }, p)).toMatchObject({ decision: 'deny', reason: 'hard' });
      expect(call('claude', 'Write', { file_path: at, content: '' }, p)).toMatchObject({ decision: 'deny', reason: 'hard' });
      expect(call('codex', 'apply_patch', { command: `*** Begin Patch\n*** Update File: ${at}\n*** End Patch` }, p)).toMatchObject({ decision: 'deny', reason: 'hard' });
      for (const c of [`echo x > ${at}`, `rm ${at}`, `cp src/a.ts ${at}`]) expect(evaluate(p, shell(c))).toMatchObject({ decision: 'deny', reason: 'hard' });
    }
  }
  // the ticket folder's other files stay refused: the kept list, and another ticket's notes
  l.file(join(ticketDir, 'kept', 'index.json'), '[]');
  expect(call('claude', 'Read', { file_path: join(ticketDir, 'kept', 'index.json') }, reader)).toMatchObject({ decision: 'deny' });
  expect(call('claude', 'Read', { file_path: join(ticketDir, 'reject.other.json') }, reader)).toMatchObject({ decision: 'deny' });
  expect(call('claude', 'Read', { file_path: join(stateDir, 'tickets', 'OTHER', 'reject.human.json') }, reader)).toMatchObject({ decision: 'deny' });
});

test('an agent may read evidence.md and no tool may write it', () => { // plan 5, Task 4: the daemon's evidence file, read by Keeper
  const path = join(ticketDir, 'evidence.md');
  l.file(path, '# Evidence: S-1\n');
  const reader = policy({ can: ['read_code'] });
  for (const at of [path, unreal(path)]) {
    expect(call('claude', 'Read', { file_path: at }, reader)).toMatchObject({ decision: 'allow' });
    expect(evaluate(reader, shell(`cat ${at}`))).toMatchObject({ decision: 'allow' });
    for (const p of [reader, policy(), policy({ can: ['read_code', 'edit_code', 'edit_docs', 'write_vault', 'run_tests', 'commit'], grants: [`write:${path}`] })]) {
      expect(call('claude', 'Edit', { file_path: at }, p)).toMatchObject({ decision: 'deny', reason: 'hard', message: expect.stringContaining("drover's own files are not yours to touch") });
      expect(call('claude', 'Write', { file_path: at, content: '' }, p)).toMatchObject({ decision: 'deny', reason: 'hard' });
      expect(call('codex', 'apply_patch', { command: `*** Begin Patch\n*** Update File: ${at}\n*** End Patch` }, p)).toMatchObject({ decision: 'deny', reason: 'hard' });
      for (const c of [`echo x > ${at}`, `rm ${at}`, `mv ${at} ${at}.old`, `cp src/a.ts ${at}`, `ln -sf /tmp/x ${at}`]) expect(evaluate(p, shell(c))).toMatchObject({ decision: 'deny', reason: 'hard' });
    }
  }
  expect(call('claude', 'Read', { file_path: join(stateDir, 'tickets', 'OTHER', 'evidence.md') }, reader)).toMatchObject({ decision: 'deny' }); // another ticket's
  expect(TICKET_FILES).toContain('evidence.md'); // and the second layer holds it (the test below holds the two lists together)
});

// P-F3, S-M2: two lists say what the daemon keeps in a ticket folder: the hook's policy (everything but the run directories is refused to
// a write) and Claude Code's Edit deny list (`TICKET_FILES`, launch.ts), the second layer. Read from the source, so that a new name in
// one cannot be missed in the other: every `join(ticketDir(...), '<name>'` of src/.
test('every name the daemon keeps in a ticket folder is on the Edit deny list, and the hook policy refuses a write to each', () => {
  const names = new Set<string>();
  for (const file of new Bun.Glob('**/*.ts').scanSync(join(import.meta.dir, '../../src'))) {
    for (const m of readFileSync(join(import.meta.dir, '../../src', file), 'utf8').matchAll(/ticketDir\([^()]*\), '([^'/]+)'/g)) names.add(m[1]!);
  }
  expect([...names].sort()).toContain('pending-feedback.md'); // the scan finds them
  for (const dir of ['pr', 'kept', 'panels']) expect(TICKET_FILES).toContain(`${dir}/**`);
  expect(TICKET_FILES.map(f => f.replace(/\/\*\*$/, '')).sort()).toEqual([...names].sort());
  for (const entry of TICKET_FILES) {
    const at = join(ticketDir, entry.replace('**', 'x.json'));
    for (const p of [policy(), policy({ can: ['read_code'] })]) {
      expect(call('claude', 'Write', { file_path: at, content: '' }, p)).toMatchObject({ decision: 'deny', reason: 'hard' });
      expect(call('claude', 'Edit', { file_path: at }, p)).toMatchObject({ decision: 'deny', reason: 'hard' });
      expect(evaluate(p, shell(`echo x > ${at}`))).toMatchObject({ decision: 'deny', reason: 'hard' });
    }
  }
});

// G2: a worktree's `.git` is a file that names its git directory. Rewritten, any plain git there (herdr's, the human's) would read a git
// directory, and so a config and its programs, of the agent's own making. No tool call may write, move, remove or replace it; no grant lifts that.
test('the .git file of a worktree is denied outright to every write, by a file tool and by a shell line, whatever was granted', () => {
  const POINTER = "The .git file of a worktree is drover's own: it names that worktree's git directory. The action is denied.";
  const lines = ['echo "gitdir: .cache/g" > .git', `rm ${wt}/.git`, 'mv .git .git2', 'ln -sf /tmp/x .git', `cp /tmp/g ${wt}/.git`, 'rm -f ./.git && mkdir .git', 'tee .git < /tmp/g', "sh -c 'echo x > .git'"];
  for (const p of [policy({ can: ['read_code', 'edit_code', 'run_tests', 'commit'] }), policy({ can: ['read_code', 'edit_code', 'run_tests'], grants: [...lines.map(sk), `write:${wt}/.git`] })]) {
    for (const c of lines) expect(evaluate(p, shell(c))).toEqual({ decision: 'deny', reason: 'hard', message: POINTER });
    for (const tool of ['Write', 'Edit']) expect(call('claude', tool, { file_path: `${wt}/.git`, content: 'gitdir: x' }, p)).toMatchObject({ decision: 'deny', reason: 'hard' });
    expect(call('codex', 'apply_patch', { command: `*** Begin Patch\n*** Update File: ${wt}/.git\n*** End Patch` }, p)).toMatchObject({ decision: 'deny', reason: 'hard' });
  }
  // Reading it, and a file that only has such a name further down, are judged as before.
  expect(evaluate(policy(), shell('cat .git'))).toMatchObject({ decision: 'allow' });
  expect(evaluate(policy({ can: ['read_code', 'edit_code', 'run_tests'] }), shell('echo x > src/notes.git'))).not.toMatchObject({ message: POINTER });
});

// Plan 5 Task 6 (P4): a decision record is the one write the pr stage's persona makes with no ask and outside the fence.
// `records` is set by `policyFor` for a pr run whose persona holds `edit_docs`, with the repos that have an approved important change.
const scribe = (over: Parameters<typeof policy>[0] = {}) => policy({ can: ['read_code', 'edit_docs'], records: { key: 'S-1', repos: ['api'] }, ...over });

test.each([
  ['docs/decisions/2026-11-24-S-1.md', 'allow'],
  ['docs/decisions/S-1-tax.md', 'allow'],
  ['docs/decisions/2026-11-24-other.md', 'deny'],          // no ticket key: ask_first, as today
  ['docs/decisions/sub/S-1.md', 'deny'], ['docs/decisions/S-1.txt', 'deny'], ['docs/decisions/../../S-1.md', 'deny'],
  ['ARCHITECTURE.md', 'deny'],                             // still ask-first
  ['src/S-1.md', 'deny'],                                  // outside powers (edit_code)
])('a decision record write of api:%s is %s', (rel, decision) => {
  expect(call('claude', 'Write', { file_path: `${wt}/${rel}`, content: 'x' }, scribe())).toMatchObject({ decision });
});

test('isRecord: docs/decisions/<name>.md, one level deep, a plain name that holds the ticket key as a word of its own', () => {
  for (const rel of ['docs/decisions/S-1.md', 'docs/decisions/2026-11-24-S-1.md', 'docs/decisions/S-1-tax.md', 'docs/decisions/0007.S-1.md', `docs/decisions/S-1-${'a'.repeat(96)}.md`]) expect(isRecord(rel, 'S-1')).toBe(true);
  for (const rel of ['docs/decisions/S-10.md', 'docs/decisions/XS-1.md', 'docs/decisions/S-1a.md', 'docs/decisions/2026-S-12-x.md', // another ticket's key
    'docs/decisions/s-1.md', 'Docs/decisions/S-1.md', 'docs/Decisions/S-1.md', 'docs/decisions/S-1.MD', // case
    'docs/decisions/S‐1.md', 'docs/decisions/Ѕ-1.md', 'docs/decisions/S-1​.md', 'docs/decisions/Ｓ-1.md', // look-alikes, a zero-width mark
    'docs/decisions/S-1 .md', 'docs/decisions/.S-1.md', 'docs/decisions/-S-1.md', 'docs/decisions/S-1.md/', 'docs/decisions//S-1.md', 'docs/decisions/a/S-1.md',
    'docs/decisions/../decisions/S-1.md', 'docs/decisions/S-1.md\n', 'docs/decisions/S-1\n.md', `docs/decisions/S-1-${'a'.repeat(97)}.md`,
    'docs/decisions/.md', 'docs/decisions/S-1', 'docs/S-1.md', 'x/docs/decisions/S-1.md', 'docs/decisions.md', 'ARCHITECTURE.md', 'S-1.md']) expect([rel, isRecord(rel, 'S-1')]).toEqual([rel, false]);
});

test('the exemption is the repo\'s with an approved change, never a removal\'s, and no policy without `records` has it', () => {
  const at = { repo: 'api', path: 'docs/decisions/S-1.md' };
  expect(evaluate(scribe(), write(at.path))).toEqual({ decision: 'allow' });
  expect(evaluate(scribe({ fence: { api: ['src'] } }), write('docs/decisions/new-S-1.md'))).toEqual({ decision: 'allow' }); // outside the fence
  expect(evaluate(scribe({ records: { key: 'S-1', repos: ['web'] } }), write(at.path))).toMatchObject({ decision: 'deny', reason: 'ask_first', ...at });   // a repo with no approved change
  expect(evaluate(scribe({ records: undefined }), write(at.path))).toMatchObject({ decision: 'deny', reason: 'ask_first', ...at });   // a builder's run, a spec run
  expect(evaluate(scribe({ records: { key: 'S-2', repos: ['api'] } }), write(at.path))).toMatchObject({ decision: 'deny', reason: 'ask_first' });   // another ticket's record
  expect(evaluate(scribe(), write(at.path, true))).toMatchObject({ decision: 'deny', reason: 'ask_first' });
  expect(evaluate(scribe({ can: ['read_code', 'edit_docs', 'run_tests'] }), shell('rm docs/decisions/S-1.md'))).toMatchObject({ decision: 'deny', reason: 'ask_first' });
  expect(evaluate(scribe({ can: ['read_code', 'edit_docs', 'run_tests'] }), shell('echo x > docs/decisions/S-1.md'))).toMatchObject({ decision: 'allow' });
  // the rule lifts the ask and the fence, not the power: a persona without edit_docs writes no record
  expect(evaluate(scribe({ can: ['read_code'] }), write(at.path))).toMatchObject({ decision: 'deny', reason: 'power', title: expect.stringContaining('(edit_docs)') });
  // and nothing else it writes is judged otherwise than before
  expect(evaluate(scribe(), write('ARCHITECTURE.md'))).toMatchObject({ decision: 'deny', reason: 'ask_first', category: 'architecture' });
  expect(evaluate(scribe(), write('docs/decisions/0001.md'))).toMatchObject({ decision: 'deny', reason: 'ask_first' });
  expect(evaluate(scribe(), write('docs/decisions/S-1/x.md'))).toMatchObject({ decision: 'deny', reason: 'ask_first' });
  expect(evaluate(scribe(), write('README.md'))).toMatchObject({ decision: 'deny', reason: 'power' });
  expect(evaluate(scribe(), write('CLAUDE.md'))).toMatchObject({ decision: 'deny', reason: 'never_auto' });
  // another case: the name is compared as written (so is the key), and a folder is taken by its real path, which on a volume that ignores case is the same folder
  expect(evaluate(scribe(), write('docs/decisions/s-1.md'))).toMatchObject({ decision: 'deny', reason: 'ask_first' });
  expect(evaluate(scribe(), write('DOCS/DECISIONS/S-1.md'))).toMatchObject(caseBlind ? { decision: 'allow' } : { decision: 'deny', reason: 'power' });
  expect(evaluate(scribe(), write('DOCS/DECISIONS/s-1.md'))).toMatchObject({ decision: 'deny' });
});

test('a record that is a symlink, or lies behind one, is judged by where it leads', () => {
  const r = layout();
  try {
    const p = r.policy({ can: ['read_code', 'edit_docs'], records: { key: 'S-1', repos: ['api'] } });
    const at = (rel: string) => ({ kind: 'write' as const, path: join(r.wt, rel) });
    symlinkSync('../../src/a.ts', join(r.wt, 'docs/decisions/S-1.md')); // docs/decisions/S-1.md -> ../../src/a.ts
    expect(evaluate(p, at('docs/decisions/S-1.md'))).toMatchObject({ decision: 'deny', reason: 'power' });
    symlinkSync('../../ARCHITECTURE.md', join(r.wt, 'docs/decisions/S-1-arch.md'));
    expect(evaluate(p, at('docs/decisions/S-1-arch.md'))).toMatchObject({ decision: 'deny', reason: 'ask_first', path: 'ARCHITECTURE.md' });
    symlinkSync(join(r.outsideDir, 'f.txt'), join(r.wt, 'docs/decisions/S-1-out.md'));
    expect(evaluate(p, at('docs/decisions/S-1-out.md'))).toMatchObject({ decision: 'deny', reason: 'fence', repo: null });
    // a symlinked docs/decisions, and a symlinked docs: the record's real path is elsewhere
    mkdirSync(join(r.wt, 'notes/decisions'), { recursive: true });
    symlinkSync('../src', join(r.wt, 'notes/decisions/link'));
    renameSync(join(r.wt, 'docs'), join(r.wt, 'docs-real'));
    mkdirSync(join(r.wt, 'docs'));
    symlinkSync('../src', join(r.wt, 'docs/decisions'));
    expect(evaluate(p, at('docs/decisions/S-1.md'))).toMatchObject({ decision: 'deny', reason: 'power' }); // src/S-1.md
    rmSync(join(r.wt, 'docs'), { recursive: true });
    symlinkSync(r.outsideDir, join(r.wt, 'docs'));
    expect(evaluate(p, at('docs/decisions/S-1.md'))).toMatchObject({ decision: 'deny', reason: 'fence', repo: null });
    // the other way round: a path that only normalises there is the record, and one that leaves is not
    rmSync(join(r.wt, 'docs'));
    renameSync(join(r.wt, 'docs-real'), join(r.wt, 'docs'));
    rmSync(join(r.wt, 'docs/decisions/S-1.md'));
    expect(call('claude', 'Write', { file_path: `${r.wt}/src/../docs/decisions/S-1.md`, content: '' }, p, r.wt)).toMatchObject({ decision: 'allow' });
    expect(call('claude', 'Write', { file_path: `${r.wt}/docs/decisions/x/../../../S-1.md`, content: '' }, p, r.wt)).toMatchObject({ decision: 'deny' });
  } finally {
    r.remove();
  }
});

// ---- plan 5, Task 9: the vault, a keeper seat's one place to write beside its own directory ----
const vault = join(root, 'the-vault');
const seatRun = join(ticketDir, 'seat-3');
const dirtyFile = join(ticketDir, 'vault/dirty.json');
for (const f of ['AGENTS.md', 'notes/a.md', 'mine.md', 'projects/shop.md', '.git/config', 'sub/.git/config']) l.file(join(vault, f));
for (const f of [join(seatRun, 'x.txt'), dirtyFile, join(ticketDir, 'brief.md')]) l.file(f);
const keeper = (over: Partial<Parameters<typeof policy>[0]> = {}) => policy({
  can: ['read_code', 'write_vault'], cwd: seatRun, runDir: seatRun, fence: {}, askFirst: {}, vault, vaultDirty: { paths: [], file: dirtyFile }, ...over,
});

test.each([
  ['notes/a.md', 'allow'], ['projects/shop/status.md', 'allow'], ['notes/new/deep.md', 'allow'],
  ['.git/hooks/pre-commit', 'deny'], ['.git/config', 'deny'], ['sub/.git/config', 'deny'], ['new/.GIT/config', 'deny'], ['AGENTS.md', 'deny'], ['CLAUDE.md', 'deny'], ['.claude/settings.json', 'deny'], ['.env', 'deny'], ['keys/id_rsa', 'deny'],
  ['notes/HEAD', 'deny'], ['notes/x/head', 'deny'], ['Head', 'deny'],
  ['a/.g\u200cit/config', 'deny'], ['a/.gi\ufefft/hooks/x', 'deny'], ['notes/HE\u200dAD', 'deny'], ['notes/.git\u200eignore', 'deny'], // names HFS+ takes for those: its ignorable code points taken out
  ['.gitignore', 'deny'], ['notes/q/.gitignore', 'deny'], ['notes/.GitIgnore', 'deny'], ['notes/gitignore.md', 'allow'], ['notes/HEAD.md', 'allow'],
])('a keeper seat\'s write of <vault>/%s is %s', (rel, decision) => {
  expect(evaluate(keeper(), { kind: 'write', path: join(vault, rel) })).toMatchObject({ decision });
  expect(call('claude', 'Write', { file_path: join(vault, rel), content: 'x' }, keeper(), seatRun)).toMatchObject({ decision });
});

test('a keeper seat writes nowhere else, and nobody else writes the vault', () => {
  for (const path of [vault, join(root, 'x.md'), join(wt, 'src/a.ts'), join(ticketDir, 'evidence.md'), dirtyFile, join(outsideDir, 'f.txt')]) {
    expect(evaluate(keeper(), { kind: 'write', path })).toMatchObject({ decision: 'deny' });
  }
  expect(evaluate(keeper(), { kind: 'write', path: join(seatRun, 'scratch.md') })).toMatchObject({ decision: 'allow' });
  // a seat that only reads, a builder, and a persona given the power's name without the vault (the access is the seat's role, not the word)
  for (const p of [policy({ can: ['read_code'], cwd: seatRun, runDir: seatRun }), policy(), policy({ can: ['read_code', 'write_vault'] }), policy({ can: ['read_code'], vault })]) {
    expect(evaluate(p, { kind: 'write', path: join(vault, 'notes/a.md') })).toMatchObject({ decision: 'deny' });
  }
  symlinkSync('/etc/hosts', join(vault, 'out.md'));
  expect(evaluate(keeper(), { kind: 'write', path: join(vault, 'out.md') })).toMatchObject({ decision: 'deny' });
  symlinkSync(outsideDir, join(vault, 'away'));
  expect(evaluate(keeper(), { kind: 'write', path: join(vault, 'away/f.txt') })).toMatchObject({ decision: 'deny' });
});

test('a note its owner has uncommitted is a hard denial with the fixed text, for a file tool and for a command', () => {
  const p = keeper({ vaultDirty: { paths: [join(vault, 'mine.md'), join(vault, 'projects/shop.md'), join(vault, 'inner/')], file: dirtyFile } });
  const fixed: Verdict = { decision: 'deny', reason: 'hard', message: VAULT_DIRTY(dirtyFile) };
  expect(VAULT_DIRTY('/t/vault/dirty.json')).toBe('This note has changes of its owner\'s that are not committed yet, so it cannot be written in this run. The notes this holds for are listed in /t/vault/dirty.json. Write a new note, or leave it.');
  expect(evaluate(p, { kind: 'write', path: join(vault, 'projects/shop.md') })).toEqual(fixed);
  expect(call('claude', 'Edit', { file_path: join(vault, 'mine.md') }, p, seatRun)).toEqual(fixed);
  expect(evaluate(p, shell(`echo x >> ${join(vault, 'mine.md')}`))).toEqual(fixed);
  expect(evaluate(p, { kind: 'write', path: join(vault, 'inner/deep/x.md') })).toEqual(fixed); // a repository inside, listed as a folder: all of it
  expect(evaluate(p, { kind: 'write', path: join(vault, 'notes/a.md') })).toMatchObject({ decision: 'allow' });
  expect(evaluate(p, { kind: 'read', path: dirtyFile })).toMatchObject({ decision: 'allow' });
  expect(evaluate(p, { kind: 'read', path: join(vault, 'mine.md') })).toMatchObject({ decision: 'allow' });
  expect(evaluate(p, { kind: 'write', path: dirtyFile })).toMatchObject({ decision: 'deny', reason: 'hard' });
  // another case of its name, another unicode form of it, and a link in the vault that leads to it
  expect(evaluate(p, { kind: 'write', path: join(vault, 'MINE.md') })).toEqual(fixed);
  const q = keeper({ vaultDirty: { paths: [join(vault, 'café.md')], file: dirtyFile } });
  expect(evaluate(q, { kind: 'write', path: join(vault, 'café.md') })).toEqual(fixed);
  symlinkSync(join(vault, 'mine.md'), join(vault, 'alias.md'));
  expect(evaluate(p, { kind: 'write', path: join(vault, 'alias.md') })).toEqual(fixed);
});

test('a command of a keeper seat cannot reach the vault\'s .git, a file named HEAD or a .gitignore', () => {
  for (const c of [`echo x > ${join(vault, '.git/hooks/pre-commit')}`, `cp ${join(seatRun, 'x.txt')} ${join(vault, 'sub/.git/config')}`, `echo x > ${join(vault, 'notes/HEAD')}`, `echo HEAD > ${join(vault, 'notes/q/.gitignore')}`, `cp ${join(seatRun, 'x.txt')} ${join(vault, '.GITIGNORE')}`]) {
    expect(evaluate(keeper(), shell(c))).toMatchObject({ decision: 'deny', reason: 'hard' });
  }
});

test('Keeper may read the review\'s brief.md and the vault folder of its ticket, and write neither', () => {
  for (const path of [join(ticketDir, 'brief.md'), dirtyFile, join(ticketDir, 'vault/written.json')]) {
    expect(evaluate(keeper(), { kind: 'read', path })).toMatchObject({ decision: 'allow' });
    expect(evaluate(keeper(), { kind: 'write', path })).toMatchObject({ decision: 'deny', reason: 'hard' });
  }
  expect(evaluate(policy(), { kind: 'read', path: join(ticketDir, 'brief.md') })).toMatchObject({ decision: 'allow' });
});

test('under test the hook refuses the guarded folder to every agent kind, Codex included', () => {
  const stand = join(root, 'stand-in'); // never made: the rule compares strings and asks the disk nothing
  for (const p of [policy({ agent: 'codex', can: ['read_code'] }), policy(), keeper()]) {
    for (const kind of ['read', 'write'] as const) {
      for (const path of [stand, join(stand, 'notes/a.md'), join(stand.toUpperCase(), 'notes/a.md'), `${stand}/x/../notes/a.md`]) {
        expect(evaluate({ ...p, guarded: stand }, { kind, path })).toEqual({ decision: 'deny', reason: 'hard', message: GUARDED });
      }
    }
    expect(evaluate({ ...p, guarded: stand }, shell(`cat ${stand}/notes/a.md`))).toEqual({ decision: 'deny', reason: 'hard', message: GUARDED });
    expect(evaluate({ ...p, guarded: stand }, { kind: 'read', path: `${stand}-other/a.md` })).not.toMatchObject({ message: GUARDED });
  }
  expect(existsSync(stand)).toBe(false);
  // left out, the guarded folder is the real vault: named here only as a string, from the function that spells it
  expect(evaluate(policy(), { kind: 'read', path: join(realVault(), 'x.md') })).toEqual({ decision: 'deny', reason: 'hard', message: GUARDED });
  const mode = [process.env.NODE_ENV, process.env.DROVER_TEST];
  try {
    delete process.env.NODE_ENV; delete process.env.DROVER_TEST; // outside a test the rule is not there
    expect(evaluate({ ...policy(), guarded: stand }, { kind: 'read', path: join(stand, 'a.md') })).not.toMatchObject({ message: GUARDED });
  } finally {
    [process.env.NODE_ENV, process.env.DROVER_TEST] = mode as [string, string];
    if (mode[1] === undefined) delete process.env.DROVER_TEST;
  }
});

// plan 5, Task 10: a stage's kept outputs and its panel's checked findings (`<ticket>/outputs/<NN-stage>/`).
test('the outputs folder is readable by the ticket\'s agents and written by none', () => {
  expect(TICKET_FILES).toContain('outputs/**');
  const spec = join(ticketDir, 'outputs', '02-spec', 'spec.md');
  const findings = join(ticketDir, 'outputs', '02-spec', 'findings.readiness.json');
  l.file(spec, 'the spec\n');
  l.file(findings, '[]\n');
  const seat = join(ticketDir, 'seat-3');
  mkdirSync(seat, { recursive: true });
  // A reviewer seat (it reads, and writes in its own directory), the stage's next agent, and a builder with every power and a grant.
  const readers = [policy({ can: ['read_code'], runDir: seat, cwd: seat }), policy({ can: ['read_code', 'edit_docs', 'comment', 'reject_stage'] }), policy({ can: ['read_code', 'edit_code', 'edit_docs', 'run_tests', 'commit'], grants: [`write:${spec}`] })];
  for (const p of readers) {
    for (const at of [spec, findings, unreal(spec)]) {
      expect(call('claude', 'Read', { file_path: at }, p, p.cwd)).toMatchObject({ decision: 'allow' });
      expect(evaluate(p, shell(`cat ${at}`))).toMatchObject({ decision: 'allow' });
      expect(call('claude', 'Edit', { file_path: at }, p, p.cwd)).toMatchObject({ decision: 'deny', reason: 'hard', message: expect.stringContaining("drover's own files are not yours to touch") });
      expect(call('claude', 'Write', { file_path: at, content: '' }, p, p.cwd)).toMatchObject({ decision: 'deny', reason: 'hard' });
      expect(call('codex', 'apply_patch', { command: `*** Begin Patch\n*** Update File: ${at}\n*** End Patch` }, p, p.cwd)).toMatchObject({ decision: 'deny', reason: 'hard' });
      for (const c of [`echo x > ${at}`, `rm ${at}`, `mv ${at} ${at}.old`, `ln -sf /etc/hosts ${at}`]) expect(evaluate(p, shell(c))).toMatchObject({ decision: 'deny', reason: 'hard' });
    }
    expect(call('claude', 'Write', { file_path: join(ticketDir, 'outputs', '03-other', 'spec.md'), content: '' }, p, p.cwd)).toMatchObject({ decision: 'deny', reason: 'hard' });
  }
  expect(evaluate(readers[0]!, { kind: 'write', path: join(seat, 'findings.readiness.json') }).decision).toBe('allow'); // its own file, in its own directory
  expect(call('claude', 'Read', { file_path: join(stateDir, 'tickets', 'OTHER', 'outputs', '02-spec', 'spec.md') }, readers[0]!, seat)).toMatchObject({ decision: 'deny' }); // another ticket's
  expect(readers[0]!.runDir).toBe(seat);
});

test('a file the vault ignores is a hard denial of its own, by its exact path and under another case or with ignorable characters', () => { // fix round 1, M4
  const p = keeper({ vaultIgnored: [join(vault, 'cache/old.md')] });
  const fixed: Verdict = { decision: 'deny', reason: 'hard', message: VAULT_IGNORED };
  for (const rel of ['cache/old.md', 'CACHE/Old.md', 'cache/o\u200cld.md']) expect(evaluate(p, { kind: 'write', path: join(vault, rel) })).toEqual(fixed);
  expect(evaluate(p, shell(`echo x > ${join(vault, 'cache/old.md')}`))).toEqual(fixed);
  expect(evaluate(p, { kind: 'write', path: join(vault, 'cache/new.md') })).toMatchObject({ decision: 'allow' }); // only the files that were there
  expect(evaluate(p, { kind: 'read', path: join(vault, 'cache/old.md') })).toMatchObject({ decision: 'allow' });
});
