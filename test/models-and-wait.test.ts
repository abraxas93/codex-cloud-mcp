import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { call, client, failure, root } from './client.js';
import { letFinish, peer, restart, runCount } from './peers.js';

test('allows only the listed models', async () => {
  const luna = { model: 'gpt-6-luna' };
  const open = await call('start', { prompt: 'echo' });
  await call('wait', { runId: open.runId });
  const { threadId } = await call('status', { runId: open.runId });

  await restart({ CODEX_ALLOWED_MODELS: ' gpt-6-luna , gpt-7' });
  expect((await call('models')).models).toMatchObject([{ id: 'gpt-6-luna' }]);
  for (const target of ['cloud', 'local']) {
    const request = { prompt: 'echo', target };
    expect(
      await failure('start', { ...request, model: 'gpt-6.1-sol' }),
    ).toContain('not allowed');
    // Only the local default model can be looked up.
    expect(await failure('start', request)).toContain(
      target === 'cloud' ? 'Pass model' : '"gpt-6.1-sol\\" is not allowed',
    );
  }
  // The cloud does not tell which model this thread uses.
  expect(await failure('resume', { prompt: 'echo', threadId })).toContain(
    'is unknown',
  );
  expect(await runCount()).toBe(1);

  const run = await call('start', { prompt: 'echo', target: 'local', ...luna });
  await call('wait', { runId: run.runId });
  // The thread switched to a forbidden model outside of this server.
  writeFileSync(
    join(root, 'thread.json'),
    JSON.stringify({ model: 'gpt-6.1-sol', reasoningEffort: 'low' }),
  );
  const resume = { prompt: 'echo', threadId, target: 'local' };
  rmSync(join(root, 'runs', String(open.runId)), { recursive: true });
  expect(await failure('resume', resume)).toContain('not allowed');
  await call('resume', { ...resume, ...luna });
});

test('waits for the end, or says that the run still works', async () => {
  const run = await call('start', { prompt: 'wait' });
  const { runId } = run;
  const before = Date.now();
  expect(await call('wait', { runId, timeoutSeconds: 1 })).toMatchObject({
    status: 'running',
  });
  expect(Date.now() - before).toBeGreaterThanOrEqual(950);

  // A run can also be awaited from a process that did not start it.
  const other = await peer();
  const waiting = [client, other.client].map((on) =>
    call('wait', { runId }, on),
  );
  letFinish(run);
  for (const result of await Promise.all(waiting))
    expect(result).toMatchObject({ status: 'completed', exitCode: 0 });

  const failed = await call('start', { prompt: 'fail' });
  expect(await call('wait', { runId: failed.runId })).toMatchObject({
    status: 'failed',
    error: expect.stringContaining('Sign in'),
  });
  expect(
    await failure('wait', { runId: '01900000-0000-4000-8000-000000000009' }),
  ).toContain('Unknown run');
});

test('stops waiting when Codex ends with a question', async () => {
  const steps = [{ answer: 'QUESTION: Which file?' }];
  const { runId } = await call('start', {
    prompt: 'script ' + JSON.stringify(steps),
    target: 'local',
  });
  expect(await call('wait', { runId })).toMatchObject({
    status: 'needs_input',
    question: expect.stringContaining('Which file?'),
  });
});
