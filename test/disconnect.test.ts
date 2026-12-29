import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test, vi } from 'vitest';
import { call, root, waitFor } from './client.js';
import { peer, restart } from './peers.js';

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

test('does not suggest resume without a thread ID', async () => {
  const { runId } = await call('start', {
    prompt: script({ anonymous: true }, { stderr: lost, exit: 1 }),
  });
  const run = await call('wait', { runId });
  expect(run).toMatchObject({ status: 'interrupted', disconnected: true });
  expect(run.error).toContain('did not report a threadId');
  expect(run.error).not.toContain('resume');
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
    // The stream recovered, and something else ended the CLI.
    ...[
      { stderr: lost + 'Error: quota exceeded\n', exit: 1 },
      { stderr: lost + '  Error: quota exceeded\n' },
      { stderr: lost + '\u001b[31mError: quota exceeded\u001b[0m\n' },
      { stderr: lost + 'error: quota exceeded\n' },
      { stderr: 'Error: cannot parse:\n' + lost },
      { stderr: `Error: cannot parse "${lost.trim()}"\n` },
      { stderr: 'Error: upstream disconnected\n' },
      { stderr: 'Error: Cloud stream ended\n' },
      { stderr: 'Warning: ' + lost },
      { stderr: lost, exit: 0 },
      { stderr: lost, exit: 2 },
      { stderr: lost, signal: 'SIGTERM' },
    ].map((step) => ({ prompt: script({ exit: 1, ...step }) })),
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

test('recognizes a lost connection among other output', async () => {
  for (const stderr of [
    lost,
    lost.trimEnd(),
    lost.replace('\n', '\r\n'),
    `\u001b[31mError:\u001b[0m${lost.slice('Error:'.length)}`,
    'Warning: slow network\n' + lost,
    lost + 'note: more output\n'.repeat(100_000),
  ]) {
    const { runId } = await call('start', {
      prompt: script({ stderr, exit: 1 }),
    });
    expect(await call('wait', { runId })).toMatchObject({
      status: 'interrupted',
      disconnected: true,
    });
    // Nothing was written yet, but the field is there.
    expect(await call('result', { runId })).toMatchObject({ partial: '' });
  }
});

test('returns the newest progress within its limit', async () => {
  const progress = async (
    ...texts: unknown[]
  ): Promise<Record<string, unknown>> => {
    const steps = texts.map((text) => say(text as string));
    // Not a message, so it does not belong to the progress.
    steps.push({ item: { type: 'reasoning', text: 'hidden' } });
    steps.push({ event: { type: 'item.started', ...say('hidden') } });
    const { runId } = await call('start', {
      prompt: script(...steps, { exit: 1 }),
    });
    await call('wait', { runId });
    return call('result', { runId });
  };
  const whole = await progress('One', 2, 'Two');
  expect(whole.partial).toBe('One\n\nTwo');
  expect(whole).not.toHaveProperty('partialTruncated');

  const cut = await progress('old', '😀' + 'a'.repeat(199_999));
  expect(cut.partial).toBe('a'.repeat(199_999));
  expect(cut.partialTruncated).toBe(true);

  // The limit counts what is sent, and this character is sent as six.
  const escaped = await progress('\u0001'.repeat(90_000));
  expect(escaped.partial).toHaveLength(33_333);

  const many = await progress(...Array<string>(9).fill('b'.repeat(99_999)));
  // The line breaks between two messages are sent as four.
  expect(many.partial).toHaveLength(199_998);
  expect(many.partialTruncated).toBe(true);
});

test('returns the run when its event log is gone', async () => {
  const { runId, directory } = await call('start', { prompt: 'fail' });
  await call('wait', { runId });
  rmSync(join(String(directory), 'events.jsonl'));
  expect(await call('result', { runId })).toMatchObject({
    status: 'failed',
    result: null,
    partial: '',
  });
});

test('keeps the settings of a thread whose first turn lost its connection', async () => {
  await restart({ CODEX_ALLOWED_MODELS: 'gpt-6-luna' });
  const settings = { model: 'gpt-6-luna', effort: 'high' };
  const { runId } = await call('start', { prompt: drop, ...settings });
  await call('wait', { runId });
  const next = await call('resume', { threadId, prompt: 'echo' });
  expect(next).toMatchObject(settings);
});

test('refuses a prompt for a busy thread and never sends it again', async () => {
  const first = await call('start', { prompt: drop });
  await call('wait', { runId: first.runId });
  writeFileSync(busy(), '');
  const { runId } = await call('resume', { threadId, prompt: 'echo again' });
  const refused = await call('wait', { runId });
  expect(refused).toMatchObject({
    status: 'failed',
    exitCode: 1,
    error: expect.stringContaining('already has an active turn'),
  });
  expect(refused).not.toHaveProperty('disconnected');
  rmSync(busy());
  const next = await call('resume', { threadId, prompt: 'echo again' });
  expect(await call('wait', { runId: next.runId })).toMatchObject({
    status: 'completed',
  });
  expect((await call('status', { runId })).status).toBe('failed');
});

test('does not claim a lost connection when the exit code is unknown', async () => {
  const { client: other, pid } = await peer();
  const { runId, directory } = await call(
    'start',
    { prompt: script(say('Half'), { stderr: lost }, { hang: true }) },
    other,
  );
  await vi.waitFor(
    async () => {
      const run = await call('result', { runId });
      expect(run).toMatchObject({
        partial: 'Half',
        cli: { pid: expect.any(Number) },
      });
      const path = join(String(directory), 'stderr.log');
      expect(readFileSync(path, 'utf8')).toBe(lost);
    },
    { timeout: 60_000 },
  );
  const { cli } = await call('status', { runId });
  process.kill(pid, 'SIGKILL');
  // Codex still runs, so the run must not end.
  await waitFor(runId, {
    status: 'running',
    warning: expect.stringContaining('still works'),
  });
  process.kill((cli as { pid: number }).pid, 'SIGKILL');
  await waitFor(runId, { status: 'interrupted' });
  expect(await call('status', { runId })).not.toHaveProperty('disconnected');
});
