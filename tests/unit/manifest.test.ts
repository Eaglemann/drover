import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';

test('the manifest parses and names startup, the board pane and the action', () => {
  const m = Bun.TOML.parse(readFileSync('herdr-plugin.toml', 'utf8')) as any;
  expect(m).toMatchObject({ id: 'drover', name: 'drover', min_herdr_version: '0.9.5', platforms: ['macos', 'linux'] });
  expect(m.startup[0].command.slice(-2)).toEqual(['daemon', 'ensure']);
  expect(m.panes).toEqual([expect.objectContaining({ id: 'board', placement: 'split' })]);
  expect(m.panes[0].command.slice(-1)).toEqual(['board']);
  expect(m.actions[0]).toMatchObject({ id: 'board', contexts: ['global'] });
  expect(m.actions[0].command.slice(-2)).toEqual(['board', '--open']);
  for (const c of [m.startup[0], m.panes[0], m.actions[0]]) {
    expect(c.command).toContain('--no-env-file');
    expect(c.command.slice(0, 4)).toEqual(['bun', '--no-env-file', '--config=/dev/null', 'src/cli/main.ts']);
  }
});
