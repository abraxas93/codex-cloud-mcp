import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import {
  call,
  client,
  connect,
  failure,
  git,
  makeRepository,
  root,
} from './client.js';
import { peer, restart, runCount } from './peers.js';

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

test('a repeated write request keeps one branch, a refused one leaves nothing', async () => {
  const cwd = join(root, 'repo');
  makeRepository(cwd);
  const write = {
    prompt: 'script [{"write":"file.txt"},{"answer":"Done"}]',
    ...{ target: 'local', sandbox: 'workspace-write', cwd },
    ...{ requestKey: 'write', branch: 'codex/once' },
  };
  await failure('start', { ...write, base: 'missing' });
  expect(await runCount()).toBe(0);
  const [first, second] = await Promise.all([
    call('start', write),
    call('start', write),
  ]);
  expect(first!.runId).toBe(second!.runId);
  expect(await call('wait', { runId: first!.runId })).toMatchObject({
    status: 'completed',
    outcome: { git: { branch: 'codex/once', files: [expect.anything()] } },
  });
  expect(git(cwd, 'branch', '--list', 'codex/*').split('\n')).toHaveLength(1);
});
