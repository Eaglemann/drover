export class EngineError extends Error {
  constructor(public code: string, message: string) {
    super(message);
    this.name = 'EngineError';
  }
}

export const message = (e: unknown): string => (e instanceof Error ? e.message : String(e));
