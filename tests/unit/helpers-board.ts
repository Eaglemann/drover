import type { BoardAsk, BoardProject, BoardReview, BoardTicket, BoardView, Ui } from '../../src/board/keys';

export const ui = (extra: Partial<Ui> = {}): Ui => ({ project: 0, focus: 'board', row: 0, mode: 'list', status: null, ...extra });

export const ticket = (key: string, stageId: string, mark: BoardTicket['mark'], extra: Partial<BoardTicket> = {}): BoardTicket =>
  ({ key, title: `Title ${key}`, stageId, mark, takenOver: false, auto: null, prs: [], seats: 0, held: null, vaultFailed: false, ...extra });

export const review = (key: string, stageId: string, mark: BoardReview['mark'], url = `https://github.com/acme/api/pull/${key.split('-').at(-1)}`): BoardReview =>
  ({ key, title: `Title ${key}`, stageId, mark, url, takenOver: false, auto: null });

export const ask = (id: number, key: string, type: BoardAsk['type'], title: string, extra: Partial<BoardAsk> = {}): BoardAsk =>
  ({ id, ticket: key, type, title, body: '', options: [], kind: 'agent', mark: '^', proposal: null, audience: 'engineering', ...extra });

export const project = (extra: Partial<BoardProject> = {}): BoardProject => ({
  name: 'shop', active: 3, maxActive: 5, agents: 2, maxAgents: 8, auto: false,
  supervisor: { persona: 'dispatcher', working: false, over: false, tokens: null, cap: 2_000_000 },
  columns: ['intake', 'spec', 'build', 'review', 'test', 'pr', 'watch'], tickets: [], flows: [], reviews: [], inbox: [], limits: [], ...extra,
});

/** The spec's sketch: shop at 3/5 active, SHOP-150 ^ in spec, SHOP-142 * in build, three asks, one with a proposal. */
export const sketch = (): BoardView => ({
  projects: [project({
    tickets: [
      ticket('SHOP-150', 'spec', '^'), ticket('SHOP-142', 'build', '*'), ticket('SHOP-147', 'build', '*'),
      ticket('SHOP-139', 'review', '^'), ticket('SHOP-131', 'test', '^'), ticket('SHOP-120', 'watch', ' '),
    ],
    inbox: [
      ask(1, 'SHOP-131', 'task', 'Test checkout on a real iPhone', { kind: 'human_stage' }),
      ask(2, 'SHOP-150', 'approve', 'Spec ready, 2 open questions', { kind: 'gate' }),
      ask(3, 'SHOP-139', 'choice', 'Cache in Redis or in-process?', {
        options: ['Redis', 'in-process'], body: 'We need a cache.\nWhich one?', proposal: { id: 9, answer: 'in-process', source: 'notes/cache.md', sourceOk: true },
      }),
    ],
  })],
});

/** The sketch with what plan 4 added: SHOP-120 watching its pull request, a review of someone else's at its panel, and that review's ticket-less neighbours left as they were. */
export const reviewing = (): BoardView => {
  const v = sketch();
  const p = v.projects[0]!;
  p.tickets[5] = ticket('SHOP-120', 'watch', '~', { prs: ['https://github.com/acme/api/pull/1'] });
  p.reviews = [review('api-pr-17', 'review', '*')];
  return v;
};
