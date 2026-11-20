import { expect, test } from 'bun:test';
import { globBase, matches } from '../../src/policy/glob';

// V2 of the plan: Bun.Glob matches `**/x/**` against `x/a`, and dotfiles.
test.each([
  ['**/migrations/**', 'migrations/001.sql', true], ['**/migrations/**', 'db/migrations/x/001.sql', true],
  ['**/schema.*', 'schema.prisma', true], ['.github/**', '.github/workflows/ci.yml', true], ['.github/**', 'x/.github/a', false],
  ['ARCHITECTURE.md', 'ARCHITECTURE.md', true], ['ARCHITECTURE.md', 'docs/ARCHITECTURE.md', false],
  ['**/Dockerfile*', 'Dockerfile.dev', true], ['**/.env.*', 'api/.env.local', true], ['**/*.proto', 'a/b.proto', true],
  // dotfiles and dot folders
  ['**/.env', '.env', true], ['**/.env', 'a/b/.env', true], ['**/.env', '.envrc', false], ['**/.claude/**', '.claude/settings.json', true],
  ['**/.claude/**', 'a/.claude/x/y', true], ['**/*.pem', '.hidden.pem', true], ['*', '.env', true], ['.e*', '.env', true],
  ['.en?', '.env', true], ['.[e]nv', '.env', true], ['{.env,x}', '.env', true], ['*.{ts,tsx}', '.env', false],
  // `**` spans no directory, one, or many; `*` stays within one
  ['**/tests/**', 'tests/x', true], ['**/tests/**', 'a/b/tests/c/d', true], ['**/tests/**', 'tests', false],
  ['**/package.json', 'package.json', true], ['**/package.json', 'a/b/package.json', true], ['**/package.json', 'package.json.bak', false],
  ['docs/decisions/**', 'docs/decisions/0001.md', true], ['docs/decisions/**', 'docs/decisions.md', false],
  ['*.ts', 'src/a.ts', false], ['src/*', 'src/a/b.ts', false], ['**/.git', '.git', true], ['**/.git/**', 'a/.git/hooks/pre-commit', true],
  ['**/.git', '.gitignore', false],
  // a wildcard character in the path itself is an ordinary character
  ['**/*.test.*', 'src/*.test.ts', true], ['**/*.pem', 'config/*.pem', true],
] as [string, string, boolean][])('%s vs %s', (p, path, want) => expect(matches(p, path)).toBe(want));

test('the same pattern gives the same answer however often it is asked', () => {
  for (let i = 0; i < 1200; i++) matches(`**/x${i}.*`, 'a');
  expect(matches('**/.env', 'a/.env')).toBe(true);
  expect(matches('**/.env', 'a/env')).toBe(false);
});

test.each([
  ['/a/b/c.ts', null], ['/a/b/*.ts', '/a/b'], ['/a/*/c', '/a'], ['/*', '/'], ['/a/b/**', '/a/b'], ['/a/x?/c', '/a'],
  ['/a/[bc]/d', '/a'], ['/a/{b,c}', '/a'], ['/a/b/', null],
] as [string, string | null][])('everything %s can match lies under %s', (path, base) => expect(globBase(path)).toBe(base));
