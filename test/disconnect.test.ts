import { existsSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { call, client, connect, failure, root, waitFor } from './client.js';
import { restart } from './peers.js';

const threadId = '01900000-0000-7000-8000-000000000001';
const lost =
  'Error: app-server stream disconnected: Cloud stream ended. Reopen the conversation to reconnect.\n';
const say = (text: string): object => ({
  item: { type: 'agent_message', text },
});
const script = (...steps: object[]): string =>
  'script ' + JSON.stringify(steps);
const drop = script(say('First finding'), say('Second finding'), {
  stderr: lost,
  exit: 1,
});
const busy = (): string => join(root, 'busy');

test('reports a lost cloud connection and keeps what Codex wrote', async () => {
  const { runId } = await call('start', { prompt: drop });
  expect(await call('wait', { runId })).toMatchObject({
    status: 'interrupted',
    disconnected: true,
    threadId,
    error: expect.stringContaining('resume'),
  });
  expect(await call('result', { runId })).toMatchObject({
    result: null,
    partial: 'First finding\n\nSecond finding',
  });
});

test('does not call other failures a lost connection', async () => {
  const cases = [
    // The same text from a local run, after an error, and before the turn.
    { prompt: drop, target: 'local' },
    {
      prompt: script(
        { event: { type: 'turn.failed', error: { message: 'flagged' } } },
        { stderr: lost, exit: 1 },
      ),
    },
    { prompt: 'fail' },
    { prompt: script(say('Half'), { stderr: 'Out of quota\n', exit: 1 }) },
  ];
  for (const request of cases) {
    const { runId } = await call('start', request);
    const run = await call('wait', { runId });
    expect(run.status).toBe('failed');
    expect(run).not.toHaveProperty('disconnected');
  }
  const { runId } = await call('start', { prompt: 'echo' });
  await call('wait', { runId });
  expect(await call('result', { runId })).not.toHaveProperty('partial');
});

test('keeps the settings of a thread whose first turn lost its connection', async () => {
  await restart({ CODEX_ALLOWED_MODELS: 'gpt-6-luna' });
  const settings = { model: 'gpt-6-luna', effort: 'high' };
  const { runId } = await call('start', { prompt: drop, ...settings });
  await call('wait', { runId });
  const next = await call('resume', { threadId, prompt: 'echo' });
  expect(next).toMatchObject(settings);
});

test('sends a prompt to a busy cloud thread when its turn ends', async () => {
  await restart({ CODEX_RETRY_SECONDS: '0.3' });
  const first = await call('start', { prompt: drop });
  await call('wait', { runId: first.runId });
  writeFileSync(busy(), '');
  const { runId } = await call('resume', { threadId, prompt: 'echo again' });
  await waitFor(runId, {
    status: 'running',
    waiting: true,
    warning: expect.stringContaining('previous turn'),
  });
  expect(await call('wait', { runId, timeoutSeconds: 2 })).toMatchObject({
    status: 'running',
  });
  rmSync(busy());
  const run = await call('wait', { runId });
  expect(run.status).toBe('completed');
  expect(run).not.toHaveProperty('waiting');
  expect(run).not.toHaveProperty('warning');
  const { result } = await call('result', { runId });
  expect(JSON.parse(String(result))).toMatchObject({ input: 'echo again' });
});

test('ends the wait for a busy thread on stop, time limit and shutdown', async () => {
  writeFileSync(busy(), '');
  const resume = { threadId, prompt: 'echo', target: 'cloud' };
  const stopped = await call('resume', resume);
  await waitFor(stopped.runId, { waiting: true });
  const expected = {
    status: 'stopped',
    warning: expect.stringContaining('never sent'),
  };
  expect(await call('stop', { runId: stopped.runId })).toMatchObject(expected);

  const late = await call('resume', { ...resume, maxMinutes: 0.03 });
  expect(await call('wait', { runId: late.runId })).toMatchObject(expected);

  const open = await call('resume', resume);
  await waitFor(open.runId, { waiting: true });
  await client.close();
  await connect();
  const after = await call('status', { runId: open.runId });
  expect(after.status).toBe('interrupted');
  expect(after).not.toHaveProperty('waiting');
  expect(existsSync(busy())).toBe(true);
});

test('rejects a wrong pause before it creates a run', async () => {
  await restart({ CODEX_RETRY_SECONDS: 'soon' });
  expect(await failure('resume', { threadId, prompt: 'echo' })).toContain(
    'CODEX_RETRY_SECONDS must be',
  );
  expect((await call('list')).runs).toEqual([]);
});
