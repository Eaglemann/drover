// A judge worker for tests: a tool named Spin never answers, Block waits in a system call (a read of the FIFO its input names), Throw fails, anything else is allowed.
import { readFileSync } from 'node:fs';
import { parentPort } from 'node:worker_threads';

parentPort!.on('message', (job: { tool: string; input: { fifo?: string } }) => {
  if (job.tool === 'Block') readFileSync(job.input.fifo!);
  if (job.tool === 'Spin') for (;;) { /* a policy call that never returns */ }
  if (job.tool === 'Throw') throw new Error('the policy threw');
  parentPort!.postMessage({ verdict: { decision: 'allow' }, uses: [], transcript: null });
});
