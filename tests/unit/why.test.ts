import { expect, test } from 'bun:test';
import { BAD_WHY, cleanWhy, MAX_WHY, needsWhy, WHY_KINDS, WHY_REQUIRED } from '../../src/engine/why';

test.each([
  ['', null], ['   ', null], ['\n\t ', null], ['x'.repeat(301), null], ['x'.repeat(300), 'x'.repeat(300)], [` ${'x'.repeat(300)}\n`, 'x'.repeat(300)],
  ['a\nb', 'a b'], ['a\r\nb', 'a b'], ['  two   spaces ', 'two spaces'], ['bell\u0007here', 'bell?here'], ['rtl‮here', 'rtl?here'],
  ['a\ud83db', 'a\ufffdb'], ['\udc00', '\ufffd'], [`${'x'.repeat(299)}\ud83d`, `${'x'.repeat(299)}\ufffd`],
  ['é'.repeat(300), 'é'.repeat(300)], ['😀'.repeat(300), '😀'.repeat(300)], ['😀'.repeat(301), null],
])('cleanWhy(%j)', (text, out) => expect(cleanWhy(text)).toBe(out));

test('only approving a grant, a diff or a budget ask needs a reason', () => {
  expect(WHY_KINDS).toEqual(['grant', 'diff', 'budget']);
  expect(MAX_WHY).toBe(300);
  for (const kind of WHY_KINDS) expect(needsWhy({ type: 'approve', kind, subject: null }, 'approve')).toBe(true);
  for (const [kind, answer] of [['diff', 'reject'], ['diff', 'look again'], ['gate', 'approve'], ['vault', 'approve'], ['reviewer', 'approve']] as const) expect(needsWhy({ type: 'approve', kind, subject: null }, answer)).toBe(false);
});

test('approving a vault ask that restores a reverted write needs a reason; a look-only vault ask and a reject do not', () => { // V-M10
  expect(needsWhy({ type: 'approve', kind: 'vault', subject: 'a'.repeat(40) }, 'approve')).toBe(true);
  expect(needsWhy({ type: 'approve', kind: 'vault', subject: 'a'.repeat(40) }, 'reject')).toBe(false);
  expect(needsWhy({ type: 'approve', kind: 'vault', subject: null }, 'approve')).toBe(false);
});

test('the two refusals are fixed texts', () => {
  expect(WHY_REQUIRED).toBe('This approval needs your reason: drover answer <ask-id> approve --why "<one line>". It is kept with the approval.');
  expect(BAD_WHY).toBe('a reason is one line of 1 to 300 characters, and goes with approve on an approve ask');
});

test('what is kept is well formed: a lone surrogate never reaches the store', () => {
  for (const text of ['a\ud83db', '\udc00', 'ok \ud83d\ude00 \ude00']) expect(cleanWhy(text)!.isWellFormed()).toBe(true);
  expect(cleanWhy('ok \ud83d\ude00')).toBe('ok \ud83d\ude00'); // a pair is a character and stays
});
