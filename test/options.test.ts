import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { call, client, connect, failure, root, waitFor } from './client.js';

const localArgs = (sandbox: string, cwd: string): string[] => [
  'exec',
  '--sandbox',
  sandbox,
  '-c',
  'approval_policy="never"',
  '--cd',
  cwd,
];

async function commandOf(
  name: string,
  args: Record<string, unknown>,
): Promise<{ run: Record<string, unknown>; cwd: string; args: string[] }> {
  const { runId } = await call(name, args);
  await waitFor(runId, { status: 'completed' });
  const { result, ...run } = await call('result', { runId });
  return { run, ...JSON.parse(String(result)) };
}

test('lists models and passes a valid choice to Codex Cloud', async () => {
  const luna = {
    id: 'gpt-6-luna',
    name: 'GPT-6-LUNA',
    description: 'About gpt-6-luna',
    efforts: ['low', 'high'],
    defaultEffort: 'low',
  };
  const { models } = await call('models');
  expect(models).toEqual([
    luna,
    expect.objectContaining({ id: 'gpt-6.1-sol' }),
  ]);

  const cwd = join(root, 'project');
  mkdirSync(cwd);
  const options = { model: 'gpt-6-luna', effort: 'high', cwd };
  const started = await commandOf('start', { prompt: 'echo', ...options });
  expect(started.run).toMatchObject({ target: 'cloud', ...options });
  expect(started.cwd).toBe(cwd);
  expect(started.args).toEqual([
    ...['exec', '--cloud', '--json', '-o', 'OUTPUT'],
    ...['--model', 'gpt-6-luna', '--effort', 'high', '-'],
  ]);
});

test('explains bad options without creating a run', async () => {
  const file = join(root, 'file');
  writeFileSync(file, '');
  const start = { prompt: 'echo' };
  const local = { prompt: 'echo', target: 'local' };
  for (const [args, message] of [
    [{ ...start, model: 'luna-6' }, 'gpt-6-luna, gpt-6.1-sol'],
    [{ ...local, model: 'luna-6' }, 'gpt-6-luna, gpt-6.1-sol'],
    [{ ...start, model: 'gpt-6-luna', effort: 'max' }, 'low, high'],
    [{ ...start, sandbox: 'read-only' }, 'only to target'],
    [{ ...local, env: 'env_1' }, 'only to target'],
    [{ ...local, cwd: 'relative' }, 'absolute'],
    [{ ...local, cwd: join(root, 'missing') }, 'not an existing directory'],
    [{ ...local, cwd: file }, 'not an existing directory'],
  ] as const) {
    expect(await failure('start', args)).toContain(message);
  }
  await failure('start', { ...local, sandbox: 'danger-full-access' }).catch(
    () => {},
  );
  expect((await call('list')).runs).toEqual([]);
});

test('runs locally read-only by default and resumes in the same place', async () => {
  const cwd = join(root, 'project');
  mkdirSync(cwd);
  const first = await commandOf('start', {
    prompt: 'echo',
    target: 'local',
    cwd,
  });
  expect(first.run).toMatchObject({
    target: 'local',
    sandbox: 'read-only',
    cwd,
    threadId: expect.any(String),
  });
  expect(first.cwd).toBe(cwd);
  expect(first.args).toEqual([
    ...localArgs('read-only', cwd),
    ...['--json', '-o', 'OUTPUT', '--skip-git-repo-check', '-'],
  ]);

  // The history outlives the server and tells resume where the thread lives.
  await client.close();
  await connect();
  const { threadId } = first.run;
  const next = await commandOf('resume', {
    prompt: 'echo',
    threadId,
    model: 'gpt-6.1-sol',
    sandbox: 'workspace-write',
  });
  expect(next.args).toEqual([
    ...localArgs('workspace-write', cwd),
    ...['resume', '--json', '-o', 'OUTPUT', '--model', 'gpt-6.1-sol'],
    ...[threadId, '-'],
  ]);
  // Write access does not carry over to the next turn.
  const last = await commandOf('resume', { prompt: 'echo', threadId });
  expect(last.run).toMatchObject({ target: 'local', sandbox: 'read-only' });
  expect(
    await failure('resume', { prompt: 'echo', threadId, target: 'cloud' }),
  ).toContain('belongs to target');
});

test('keeps the model of a cloud thread and reads runs of older versions', async () => {
  const { run } = await commandOf('start', { prompt: 'echo' });
  const path = join(String(run.directory), 'run.json');
  const saved = JSON.parse(readFileSync(path, 'utf8'));
  delete saved.target;
  writeFileSync(path, JSON.stringify(saved));
  expect(await call('status', { runId: run.runId })).toMatchObject({
    target: 'cloud',
  });
  const resume = { prompt: 'echo', threadId: run.threadId };
  expect(await failure('resume', { ...resume, model: 'gpt-6-luna' })).toContain(
    'keeps its model',
  );
  const { args } = await commandOf('resume', { ...resume, effort: 'low' });
  expect(args).toEqual([
    ...['exec', 'resume', '--cloud', '--json', '-o', 'OUTPUT'],
    ...['--skip-git-repo-check', '--effort', 'low', run.threadId, '-'],
  ]);
});
