export interface Request { id: string; method: string; params: Record<string, unknown>; key?: string }
export type Response = { id: string; result: unknown } | { id: string; error: { code: string; message: string } };

export const MAX_LINE = 1024 * 1024;

/** An error the daemon reported (or `daemon_unavailable` when there is no daemon to ask). */
export class RpcError extends Error {
  constructor(public code: string, message: string) {
    super(message);
    this.name = 'RpcError';
  }
}
