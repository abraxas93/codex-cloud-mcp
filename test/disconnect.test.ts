import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { expect, test, vi } from 'vitest';
import { ModelService } from '../src/services/ModelService.js';
import { RunService } from '../src/services/RunService.js';
import { call, client, connect, failure, root, waitFor } from './client.js';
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
      { stderr: 'Warning: upstream disconnected: stream disconnected\n' },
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

test('recognizes a lost connection in each known form', async () => {
  for (const stderr of [
    'Error: Cloud stream ended\n',
    'Error: app-server stream disconnected\n',
    lost + 'note: more output\n'.repeat(3000),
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

  // On a slow computer the time can be up before the first refusal.
  const late = await call('resume', { ...resume, maxMinutes: 0.1 });
  expect(await call('wait', { runId: late.runId })).toMatchObject({
    status: 'stopped',
    stop: { reason: expect.stringContaining('Time limit') },
  });

  const open = await call('resume', resume);
  await waitFor(open.runId, { waiting: true });
  await client.close();
  await connect();
  const after = await call('status', { runId: open.runId });
  expect(after.status).toBe('interrupted');
  expect(after.error).toContain('never sent');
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

const luna = { model: 'gpt-6-luna', effort: 'low' };
const refusal = 'Error: remote thread already has an active turn\n';
const started = '{"type":"thread.started","thread_id":"' + threadId + '"}\n';

test('waits only after a refusal that left no trace of a turn', async () => {
  await restart({ CODEX_RETRY_SECONDS: '0.2' });
  const resume = { threadId, prompt: 'echo', target: 'cloud' };
  for (const refused of [
    { stdout: started },
    { stdout: '\n' },
    { stderr: 'x'.repeat(5000) + '\n' + refusal + 'note\n'.repeat(3000) },
  ]) {
    writeFileSync(busy(), JSON.stringify(refused));
    const { runId } = await call('resume', resume);
    await waitFor(runId, { status: 'running', waiting: true });
    rmSync(busy());
    expect(await call('wait', { runId })).toMatchObject({
      status: 'completed',
    });
  }
  for (const other of [
    { stderr: refusal + 'Error: quota exceeded\n' },
    { stderr: refusal, signal: 'SIGTERM' },
    { stdout: started + '{"type":"turn.started"}\n' },
    { stdout: started + '{"type":"turn.' },
    { answer: 'real' },
  ]) {
    writeFileSync(busy(), JSON.stringify(other));
    const { runId } = await call('resume', resume);
    const run = await call('wait', { runId });
    expect(run.status, JSON.stringify(other)).toBe('failed');
    expect(run).not.toHaveProperty('waiting');
  }
  rmSync(busy());
  // Neither a new thread nor a local one waits.
  const prompt = script({ stderr: refusal, exit: 1 });
  for (const target of ['cloud', 'local']) {
    const { runId } = await call('start', { prompt, target });
    expect((await call('wait', { runId })).status).toBe('failed');
  }
  writeFileSync(busy(), '');
  const fresh = await call('start', { prompt: 'refuse' });
  expect((await call('wait', { runId: fresh.runId })).status).toBe('failed');
  const local = await call('resume', { ...resume, target: 'local', ...luna });
  const { runId } = local;
  expect((await call('wait', { runId })).status).toBe('failed');
});

test('never takes the answer of an earlier attempt', async () => {
  await restart({ CODEX_RETRY_SECONDS: '1' });
  writeFileSync(busy(), '');
  const prompt = script({ exit: 0 });
  const { runId, directory } = await call('resume', {
    ...{ threadId, prompt, target: 'cloud' },
  });
  await waitFor(runId, { waiting: true });
  writeFileSync(join(String(directory), 'result.md'), 'old');
  rmSync(busy());
  expect(await call('wait', { runId })).toMatchObject({
    status: 'failed',
    error: expect.stringContaining('result.md'),
  });
});

test('drops the note about the wait when the new turn runs', async () => {
  await restart({ CODEX_RETRY_SECONDS: '0.2' });
  writeFileSync(busy(), '');
  const { runId } = await call('resume', {
    ...{ threadId, target: 'cloud' },
    prompt: script(say('working'), { hang: true }),
  });
  await waitFor(runId, { waiting: true });
  rmSync(busy());
  await vi.waitFor(
    async () => {
      const run = await call('result', { runId });
      expect(run).toMatchObject({ status: 'running', partial: 'working' });
      expect(run).not.toHaveProperty('waiting');
      expect(run).not.toHaveProperty('warning');
    },
    { timeout: 60_000 },
  );
  expect(await call('stop', { runId })).toMatchObject({
    status: 'stopped',
    warning: expect.stringContaining('does not confirm'),
  });
});

test('finishes a waiting run whose server and process are unknown', async () => {
  writeFileSync(busy(), '');
  const { client: other, pid } = await peer();
  const { runId, directory } = await call(
    'resume',
    { threadId, prompt: 'echo', target: 'cloud' },
    other,
  );
  await waitFor(runId, { waiting: true });
  process.kill(pid, 'SIGKILL');
  const file = join(String(directory), 'run.json');
  const saved = JSON.parse(readFileSync(file, 'utf8')) as object;
  // As if the first process had ended before it could be identified.
  writeFileSync(file, JSON.stringify({ ...saved, cli: undefined }));
  await waitFor(runId, {
    status: 'interrupted',
    error: expect.stringContaining('never sent'),
  });
  const after = JSON.parse(readFileSync(file, 'utf8')) as object;
  expect(after).toMatchObject({ status: 'interrupted' });
  expect(after).not.toHaveProperty('waiting');
  expect(after).not.toHaveProperty('warning');
});

test('cancels the time limit when the wait is stopped', async () => {
  writeFileSync(busy(), '');
  vi.stubEnv('CODEX_BIN', resolve('test/fake-codex.mjs'));
  vi.stubEnv('CODEX_CWD', root);
  vi.stubEnv('CODEX_CLOUD_DIR', join(root, 'runs'));
  const set = vi.spyOn(globalThis, 'setTimeout');
  const clear = vi.spyOn(globalThis, 'clearTimeout');
  const log = vi.fn();
  const logger = { info: log, warn: log, error: log, debug: log };
  const runs = new RunService(logger, new ModelService());
  try {
    const { runId } = await runs.resume({
      ...{ threadId, prompt: 'echo', target: 'cloud', maxMinutes: 77 },
    });
    await waitFor(runId, { waiting: true });
    const index = set.mock.calls.findIndex(([, ms]) => ms === 77 * 60_000);
    const timer: unknown = set.mock.results[index]?.value;
    expect(timer).toBeDefined();
    await runs.stop(runId);
    expect(clear.mock.calls.map(([first]) => first)).toContain(timer);
  } finally {
    await runs.close();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  }
});
