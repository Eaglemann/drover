export interface Request { id: string; method: string; params: Record<string, unknown>; key?: string }
export type Response = { id: string; result: unknown } | { id: string; error: { code: string; message: string } };

export const MAX_LINE = 1024 * 1024;

/**
 * The version of what goes over the socket. Raise it by one whenever the shape of a method's answer or of its params changes (a field
 * added, removed or given another meaning; a method added that a client relies on): a client and a daemon from different checkouts then
 * tell each other apart by `ping`, which carries it, instead of reading each other's answers wrongly. 1: the first numbered one
 * (the board view's `reviews`, `ticket.show`'s `prs` and `seats`); a daemon from before answers `ping` without the field. 2: named flows
 * (the board view's `flows`; `flow` in the params of `ticket.add` and `ticket.start`). 3: a project's stored default flow (`defaultFlow` in
 * `project.list`; `otherFlow` on the ticket of `ticket.add`, `ticket.list` and `ticket.show`). 4: kept rounds and reject notes (`notes` in
 * the params of `ask.answer`; `rounds` in those of `ticket.diff`; the methods `ticket.rounds` and `ask.notes`). 5: `warning` in the
 * answer of `ask.answer`, when a reject could not take its ask's notes file. 6: plan limits (the board view's `limits` and each ticket's
 * `held`, the mark `z`; the methods `limits` and `limits.clear`). 7: `why` and `answeredAt` on every ask a view sends. 8: `why` in the params of
 * `ask.answer` (a client from before would approve with no reason, and a daemon from before would drop one). 9: `evidence` in the params of
 * `ticket.show`, which then answers `{ evidence }` and nothing else. 10: `offers` in the answer of `project.add`; the method `project.onboard`. 11: each board ticket's `vaultFailed`; the ask kind `vault`.
 * 12: the method `drift.start`; the ticket kind `drift`. 13: `remember` in the params of `ask.answer`; `rememberable` on each inbox ask; the
 * methods `rules.list` and `rules.remove`. 14: the method `health`. 15: `rule` in the answer of `ask.answer` (the standing rule kept, or kept
 * already); `lifts`, `root` and `applies` on each rule of `rules.list`.
 * 16: `audience` on each ask of `inbox`, `board` and `ticket.show`; `audience` in the params of the agent method `ask`.
 */
export const PROTOCOL = 16;
/** What a client says of a daemon whose `ping` gives another `PROTOCOL`, or none. */
export const WRONG_VERSION = 'the running daemon is from another version of drover: run drover daemon stop, then try again';

/** An error the daemon reported (or `daemon_unavailable` when there is no daemon to ask). */
export class RpcError extends Error {
  constructor(public code: string, message: string) {
    super(message);
    this.name = 'RpcError';
  }
}
