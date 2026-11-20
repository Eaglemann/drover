// A judge worker for tests: a tool named Spin never answers, one named Throw fails, anything else is allowed.
import { parentPort } from 'node:worker_threads';

parentPort!.on('message', (job: { tool: string }) => {
  if (job.tool === 'Spin') for (;;) { /* a policy call that never returns */ }
  if (job.tool === 'Throw') throw new Error('the policy threw');
  parentPort!.postMessage({ verdict: { decision: 'allow' }, uses: [] });
});
