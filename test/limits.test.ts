import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import {
  call,
  client,
  connect,
  failure,
  open,
  root,
  waitFor,
} from './client.js';

type Peer = Awaited<ReturnType<typeof open>>;
const peers: Peer[] = [];
const peer = async (env: Record<string, string> = {}): Promise<Peer> => {
  const opened = await open(undefined, env);
  peers.push(opened);
  return opened;
};
afterEach(async () => {
  await Promise.all(peers.splice(0).map((other) => other.client.close()));
});

const restart = async (env: Record<string, string>): Promise<void> => {
  await client.close();
  await connect(undefined, env);
};
const letFinish = (run: Record<string, unknown>): void =>
  writeFileSync(join(String(run.directory), 'continue'), '');
const runCount = async (): Promise<number> =>
  ((await call('list')).runs as unknown[]).length;

test('labels runs, inherits the label on resume and finds runs by it', async () => {
  const task = 'cmsg_1 Fix Login';
  const { runId } = await call('start', { prompt: 'echo', task });
  expect(await call('wait', { runId })).toMatchObject({
    status: 'completed',
    task,
  });
  const { threadId } = await call('status', { runId });
  const next = await call('resume', { prompt: 'echo', threadId });
  expect(next.task).toBe(task);
  await call('wait', { runId: next.runId });
  const other = await call('start', { prompt: 'echo', task: 'cmsg_2' });
  await call('wait', { runId: other.runId });
  const plain = await call('start', { prompt: 'echo' });
  expect(plain).not.toHaveProperty('task');

  const { runs } = await call('list', { task: 'fix login' });
  expect(runs).toMatchObject([{ runId: next.runId }, { runId }]);
  expect(await runCount()).toBe(4);
});

test('returns the first run for a repeated key, also after a restart', async () => {
  const request = { prompt: 'echo', task: 'a', requestKey: 'key-1' };
  const first = await call('start', request);
  expect(first).not.toHaveProperty('reused');
  await call('wait', { runId: first.runId });
  await restart({});
  expect(await call('start', { target: 'cloud', ...request })).toMatchObject({
    runId: first.runId,
    status: 'completed',
    reused: true,
  });
  for (const change of [{ prompt: 'echo 2' }, { task: 'b' }, { effort: 'low' }])
    expect(await failure('start', { ...request, ...change })).toContain(
      `belongs to run ${String(first.runId)}`,
    );
  const { threadId } = await call('status', { runId: first.runId });
  const resume = { prompt: 'echo', threadId, requestKey: 'key-2' };
  expect(await failure('resume', { ...resume, requestKey: 'key-1' })).toContain(
    'other parameters',
  );
  const next = await call('resume', resume);
  expect((await call('resume', resume)).runId).toBe(next.runId);
  expect(await runCount()).toBe(2);

  const saved = readFileSync(join(String(first.directory), 'run.json'), 'utf8');
  expect(saved).not.toContain('echo');
});

test('creates one run for simultaneous calls with the same key', async () => {
  const other = await peer();
  const request = { prompt: 'wait', requestKey: 'same' };
  const runs = await Promise.all(
    [client, other.client, client, other.client].map((on) =>
      call('start', request, on),
    ),
  );
  expect(new Set(runs.map((run) => run.runId)).size).toBe(1);
  expect(runs.filter((run) => !run.reused)).toHaveLength(1);
  expect(await runCount()).toBe(1);
});

test('frees the key when Codex could not be launched', async () => {
  const request = { prompt: 'echo', requestKey: 'retry' };
  await client.close();
  await connect(join(root, 'missing-codex'));
  expect(await failure('start', request)).toContain('CODEX_BIN');
  await restart({});
  expect(await call('start', request)).not.toHaveProperty('reused');
});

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
  await waitFor(run.runId, { status: 'interrupted' });
  expect(await failure('start', { prompt: 'echo' })).toContain('limit is 1');
  letFinish(run);
  await vi.waitFor(() => call('start', { prompt: 'echo' }), { timeout: 5000 });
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
    expect(await failure('start', request)).toContain('Pass model');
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
