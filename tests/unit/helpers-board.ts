import type { BoardAsk, BoardProject, BoardTicket, BoardView, Ui } from '../../src/board/keys';

export const ui = (extra: Partial<Ui> = {}): Ui => ({ project: 0, focus: 'board', row: 0, mode: 'list', status: null, ...extra });

export const ticket = (key: string, stageId: string, mark: BoardTicket['mark'], extra: Partial<BoardTicket> = {}): BoardTicket =>
  ({ key, title: `Title ${key}`, stageId, mark, takenOver: false, auto: null, ...extra });

export const ask = (id: number, key: string, type: BoardAsk['type'], title: string, extra: Partial<BoardAsk> = {}): BoardAsk =>
  ({ id, ticket: key, type, title, body: '', options: [], kind: 'agent', mark: '^', proposal: null, ...extra });

export const project = (extra: Partial<BoardProject> = {}): BoardProject => ({
  name: 'shop', active: 3, maxActive: 5, agents: 2, maxAgents: 8, auto: false,
  supervisor: { persona: 'dispatcher', working: false, over: false, tokens: null, cap: 2_000_000 },
  columns: ['intake', 'spec', 'build', 'review', 'test', 'pr', 'watch'], tickets: [], inbox: [], ...extra,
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
