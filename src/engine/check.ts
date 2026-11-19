export type CheckRunner = (command: string, cwd: string, timeoutMs: number) => Promise<{ code: number; output: string; timedOut: boolean }>;
