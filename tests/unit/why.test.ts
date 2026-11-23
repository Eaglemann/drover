import { expect, test } from 'bun:test';
import { BAD_WHY, cleanWhy, MAX_WHY, needsWhy, WHY_KINDS, WHY_REQUIRED } from '../../src/engine/why';

test.each([
  ['', null], ['   ', null], ['\n\t ', null], ['x'.repeat(301), null], ['x'.repeat(300), 'x'.repeat(300)], [` ${'x'.repeat(300)}\n`, 'x'.repeat(300)],
  ['a\nb', 'a b'], ['a\r\nb', 'a b'], ['  two   spaces ', 'two spaces'], ['bell\u0007here', 'bell?here'], ['rtl‮here', 'rtl?here'],
  ['é'.repeat(300), 'é'.repeat(300)], ['😀'.repeat(300), '😀'.repeat(300)], ['😀'.repeat(301), null],
])('cleanWhy(%j)', (text, out) => expect(cleanWhy(text)).toBe(out));

test('only approving a grant, a diff or a budget ask needs a reason', () => {
  expect(WHY_KINDS).toEqual(['grant', 'diff', 'budget']);
  expect(MAX_WHY).toBe(300);
  for (const kind of WHY_KINDS) expect(needsWhy({ type: 'approve', kind }, 'approve')).toBe(true);
  for (const [kind, answer] of [['diff', 'reject'], ['diff', 'look again'], ['gate', 'approve'], ['vault', 'approve'], ['reviewer', 'approve']] as const) expect(needsWhy({ type: 'approve', kind }, answer)).toBe(false);
});

test('the two refusals are fixed texts', () => {
  expect(WHY_REQUIRED).toBe('This approval needs your reason: drover answer <ask-id> approve --why "<one line>". It is kept with the approval.');
  expect(BAD_WHY).toBe('a reason is one line of 1 to 300 characters, and goes with approve on an approve ask');
});
