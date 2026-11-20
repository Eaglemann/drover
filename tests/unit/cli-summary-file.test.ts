import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { main } from '../../src/cli/main';

// `drover done --summary-file`: long text without quoting it on the command line. No daemon here: the
// request an agent's command writes into its run directory is read back, and the call is left to time out.
const ENV = ['DROVER_RUN_DIR', 'DROVER_CTL_DIR', 'DROVER_TEST', 'DROVER_AGENT_TIMEOUT_MS'] as const;
const saved = Object.fromEntries(ENV.map(k => [k, process.env[k]]));
let root: string;
let runDir: string;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'drover-summary-')));
  runDir = join(root, 'ticket', '01-build');
  mkdirSync(join(runDir, '.rpc'), { recursive: true });
  mkdirSync(join(root, 'ctl'));
  Object.assign(process.env, { DROVER_RUN_DIR: runDir, DROVER_CTL_DIR: join(root, 'ctl'), DROVER_TEST: '1', DROVER_AGENT_TIMEOUT_MS: '60' });
});
afterEach(() => {
  for (const k of ENV) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  rmSync(root, { recursive: true, force: true });
});

async function done(...argv: string[]) {
  let err = '';
  const code = await main(['done', '--status', 'pass', ...argv], { out: () => {}, err: s => (err += s) });
  const sent = readdirSync(join(runDir, '.rpc')).map(f => JSON.parse(readFileSync(join(runDir, '.rpc', f), 'utf8')));
  return { code, err, sent };
}

test('the summary is read from a file in the run directory', async () => {
  const text = 'It\'s done: "all" of it; $(nothing) ran\nsecond line\n';
  writeFileSync(join(runDir, 'summary.md'), text);
  const r = await done('--summary-file', join(runDir, 'summary.md'));
  expect(r.sent).toEqual([{ method: 'done', params: { status: 'pass', summary: text } }]);
  expect(r).toMatchObject({ code: 1, err: expect.stringContaining('did not answer') }); // sent; no daemon in this test
});

test('--summary still works, and one of the two is needed', async () => {
  expect((await done('--summary', 'ok')).sent).toEqual([{ method: 'done', params: { status: 'pass', summary: 'ok' } }]);
  for (const argv of [[], ['--summary', 'x', '--summary-file', join(runDir, 'x')]]) {
    expect(await done(...argv)).toMatchObject({ code: 2, err: 'error: give --summary or --summary-file, one of them\n' });
  }
});

test('a file that is not a regular file inside the run directory is refused, and nothing is sent', async () => {
  writeFileSync(join(root, 'ticket', 'scope.json'), '{}');
  writeFileSync(join(root, 'secret.env'), 'TOKEN=1');
  writeFileSync(join(runDir, 'empty.md'), '  \n');
  writeFileSync(join(runDir, 'big.md'), 'x'.repeat(64 * 1024 + 1));
  symlinkSync(join(root, 'secret.env'), join(runDir, 'link.md'));
  symlinkSync(root, join(runDir, 'out'));
  mkdirSync(join(runDir, 'dir'));
  for (const file of [join(root, 'secret.env'), join(root, 'ticket', 'scope.json'), join(runDir, '..', 'scope.json'), join(runDir, 'link.md'), join(runDir, 'out', 'secret.env'),
    join(runDir, 'missing.md'), join(runDir, 'dir'), runDir, join(runDir, 'empty.md'), join(runDir, 'big.md'), '/etc/hosts', '-', '']) {
    const r = await done('--summary-file', file);
    expect(r).toMatchObject({ code: 2, err: `error: --summary-file must name a file with text in it, of at most 64 KiB, inside ${runDir}\n` });
    expect(r.sent).toEqual([]);
  }
  delete process.env.DROVER_RUN_DIR;
  expect((await done('--summary-file', join(runDir, 'big.md'))).code).toBe(2); // not an agent's command: no run directory to read from
});

test('ask --body-file reads the same way: a file of the run directory, or - for standard input', async () => {
  const ask = async (file: string, stdin?: () => string) => {
    let err = '';
    const code = await main(['ask', '--type', 'question', '--title', 'Q?', '--body-file', file], { out: () => {}, err: s => (err += s), stdin });
    const sent = readdirSync(join(runDir, '.rpc')).map(f => JSON.parse(readFileSync(join(runDir, '.rpc', f), 'utf8')));
    for (const f of readdirSync(join(runDir, '.rpc'))) rmSync(join(runDir, '.rpc', f));
    return { code, err, sent };
  };
  writeFileSync(join(runDir, 'body.md'), 'why I ask');
  writeFileSync(join(root, 'secret.env'), 'TOKEN=1');
  symlinkSync(join(root, 'secret.env'), join(runDir, 'link.md'));
  expect((await ask(join(runDir, 'body.md'))).sent).toEqual([{ method: 'ask', params: { type: 'question', title: 'Q?', body: 'why I ask' } }]);
  expect((await ask('-', () => 'from stdin')).sent).toEqual([{ method: 'ask', params: { type: 'question', title: 'Q?', body: 'from stdin' } }]);
  for (const file of [join(root, 'secret.env'), join(runDir, 'link.md'), '/etc/hosts', join(runDir, 'missing.md')]) {
    expect(await ask(file)).toEqual({ code: 2, err: `error: --body-file must name a file with text in it, of at most 64 KiB, inside ${runDir}\n`, sent: [] });
  }
});
