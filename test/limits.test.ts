import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test, vi } from 'vitest';
import { call, client, failure, root, waitFor } from './client.js';
import { letFinish, peer, restart, runCount } from './peers.js';

test('shares the limit of active runs between processes', async () => {
  const env = { CODEX_MAX_RUNS: '2' };
  await restart(env);
  const other = await peer(env);
  const results = await Promise.all(
    [client, other.client, client, other.client].map((on, index) =>
      on.callTool({
        name: 'start',
        arguments: { prompt: 'wait', task: `task ${index}` },
      }),
    ),
  );
  const started = results.filter((result) => !result.isError);
  expect(started).toHaveLength(2);
  const run = started[0]!.structuredContent as Record<string, unknown>;
  const message = await failure('start', { prompt: 'echo' });
  expect(message).toContain('the limit is 2');
  expect(message).toContain(`${String(run.runId)} (task `);
  expect(await runCount()).toBe(2);

  letFinish(run);
  await waitFor(run.runId, { status: 'completed' });
  await call('start', { prompt: 'echo' });
});

test('keeps the slot of a crashed process only while its Codex runs', async () => {
  const env = { CODEX_MAX_RUNS: '1' };
  await restart(env);
  const other = await peer(env);
  const run = await call('start', { prompt: 'wait' }, other.client);
  await waitFor(run.runId, { threadId: expect.any(String) });
  process.kill(other.pid, 'SIGKILL');
  // Codex outlived its server and still uses the quota.
  await waitFor(run.runId, {
    status: 'running',
    warning: expect.stringContaining('still works'),
  });
  expect(await failure('start', { prompt: 'echo' })).toContain('limit is 1');
  letFinish(run);
  expect(await call('wait', { runId: run.runId })).toMatchObject({
    status: 'completed',
  });
  await vi.waitFor(() => call('start', { prompt: 'echo' }), {
    timeout: 60_000,
  });
});

test('ignores a stale record whose process ID now belongs to another process', async () => {
  await restart({ CODEX_MAX_RUNS: '1' });
  const runId = '01900000-0000-4000-8000-000000000002';
  const directory = join(root, 'runs', runId);
  mkdirSync(directory, { recursive: true });
  const stale = {
    ...{ runId, directory, target: 'local', status: 'running' },
    ...{ startedAt: '2020-01-01T00:00:00.000Z' },
    ...{ ownerPid: process.pid, codexPid: process.pid },
  };
  writeFileSync(join(directory, 'run.json'), JSON.stringify(stale));
  writeFileSync(join(directory, 'events.jsonl'), '');
  expect((await call('status', { runId })).status).toBe('interrupted');
  await call('start', { prompt: 'echo' });
});

test('applies the default limit, turns it off with 0 and rejects typos', async () => {
  const start = (): Promise<unknown> => call('start', { prompt: 'wait' });
  await Promise.all([start(), start(), start(), start()]);
  expect(await failure('start', { prompt: 'wait' })).toContain('limit is 4');
  const unlimited = await peer({ CODEX_MAX_RUNS: '0' });
  await call('start', { prompt: 'wait' }, unlimited.client);
  const typo = await peer({ CODEX_MAX_RUNS: 'two' });
  expect(await failure('start', { prompt: 'wait' }, typo.client)).toContain(
    'CODEX_MAX_RUNS must be',
  );
});

test('stops a run at its time limit and says why', async () => {
  const hang = { prompt: 'script [{"hang":true}]', target: 'local' };
  const own = await call('start', { ...hang, maxMinutes: 0.02 });
  expect(await call('wait', { runId: own.runId })).toMatchObject({
    status: 'stopped',
    stop: { reason: 'Time limit of 0.02 min reached' },
  });

  await restart({ CODEX_MAX_MINUTES: '0.02' });
  expect(await failure('start', { ...hang, maxMinutes: 1 })).toContain(
    'cannot exceed the server limit of 0.02',
  );
  const { runId } = await call('start', hang);
  expect(await call('wait', { runId })).toMatchObject({ status: 'stopped' });
  // The CLI does not confirm that the cloud stopped as well.
  const cloud = await call('start', { prompt: hang.prompt });
  expect(await call('wait', { runId: cloud.runId })).toMatchObject({
    status: 'stopped',
    warning: expect.stringContaining('does not confirm'),
  });
  expect(await runCount()).toBe(3);

  await restart({ CODEX_MAX_MINUTES: '0' });
  expect(await call('start', { prompt: 'echo' })).not.toHaveProperty(
    'maxMinutes',
  );
  await restart({});
  expect((await call('start', { prompt: 'echo' })).maxMinutes).toBe(120);
});
