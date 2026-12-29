import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { expect, test, vi } from 'vitest';
import {
  call,
  client,
  connect,
  failure,
  makeRepository,
  root,
  waitFor,
} from './client.js';
import { peer } from './peers.js';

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
): Promise<{
  run: Record<string, unknown>;
  cwd: string;
  input: string;
  args: string[];
}> {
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
    [{ ...local, branch: 'x' }, 'workspace-write'],
    [{ ...local, sandbox: 'workspace-write' }, 'inside a Git repository'],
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
  makeRepository(cwd);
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
  // Writing moves the thread to a worktree of its own.
  const { worktree } = next.run as { worktree: { path: string } };
  expect(next.cwd).toBe(worktree.path);
  expect(next.args.slice(0, 3)).toEqual([
    ...['exec', '--sandbox', 'workspace-write'],
  ]);
  expect(next.args.slice(-12)).toEqual([
    ...['--cd', worktree.path, 'resume', '--json', '-o', 'OUTPUT'],
    ...['--model', 'gpt-6.1-sol', '--effort', 'high', threadId, '-'],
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

const usedModel = (args: string[]): string[] =>
  args.slice(args.indexOf('--model'), args.indexOf('--model') + 4);

test('resumes a local thread with its own model instead of the default', async () => {
  const local = { prompt: 'echo', target: 'local' };
  const luna = { model: 'gpt-6-luna', effort: 'low' };
  const first = await commandOf('start', { ...local, ...luna });
  const { threadId } = first.run;
  const resume = { prompt: 'echo', threadId };

  const next = await commandOf('resume', resume);
  expect(next.run).toMatchObject(luna);
  expect(usedModel(next.args)).toEqual([
    ...['--model', 'gpt-6-luna', '--effort', 'low'],
  ]);

  // An explicit choice wins and becomes the setting of the thread.
  const changed = await commandOf('resume', { ...resume, effort: 'high' });
  expect(changed.run).toMatchObject({ model: 'gpt-6-luna', effort: 'high' });
  const last = await commandOf('resume', { ...resume, model: 'gpt-6.1-sol' });
  expect(last.run).toMatchObject({ model: 'gpt-6.1-sol', effort: 'high' });

  // An effort that the new model lacks is not carried over.
  writeFileSync(
    join(root, 'thread.json'),
    JSON.stringify({ model: 'gpt-6.1-sol', reasoningEffort: 'ultra' }),
  );
  const { args } = await commandOf('resume', {
    ...resume,
    model: 'gpt-6-luna',
  });
  expect(args).not.toContain('--effort');
});

test('names the model that Codex chose and resumes runs saved without one', async () => {
  const { run } = await commandOf('start', { prompt: 'echo', target: 'local' });
  const chosen = { model: 'gpt-6.1-sol', effort: 'high' };
  expect(run).toMatchObject(chosen);
  expect((await call('list')).runs).toMatchObject([chosen]);

  const path = join(String(run.directory), 'run.json');
  const saved = JSON.parse(readFileSync(path, 'utf8'));
  delete saved.model;
  delete saved.effort;
  writeFileSync(path, JSON.stringify(saved));
  writeFileSync(
    join(root, 'thread.json'),
    JSON.stringify({ model: 'gpt-6-luna', reasoningEffort: 'low' }),
  );
  const resume = { prompt: 'echo', threadId: run.threadId };
  const { args } = await commandOf('resume', resume);
  expect(usedModel(args)).toEqual([
    ...['--model', 'gpt-6-luna', '--effort', 'low'],
  ]);
});

test('never resumes with an unknown model silently', async () => {
  const { run } = await commandOf('start', {
    ...{ prompt: 'echo', target: 'local' },
    ...{ model: 'gpt-6-luna', effort: 'low' },
  });
  const resume = { prompt: 'echo', threadId: run.threadId };
  // Codex has no record, but the history of this server does.
  rmSync(join(root, 'thread.json'));
  const next = await commandOf('resume', resume);
  expect(next.run).toMatchObject({ model: 'gpt-6-luna', effort: 'low' });

  rmSync(join(root, 'thread.json'));
  rmSync(join(root, 'runs'), { recursive: true });
  const local = { ...resume, target: 'local' };
  expect(await failure('resume', local)).toContain('Pass model');
  expect((await call('list')).runs).toEqual([]);
  await commandOf('resume', { ...local, model: 'gpt-6-luna' });
});

test.each(['local', 'cloud'])(
  'ignores a rejected %s resume when inheriting settings',
  async (target) => {
    const original = { model: 'gpt-6-luna', effort: 'low' };
    const { run } = await commandOf('start', {
      target,
      prompt: 'echo',
      ...original,
    });
    const { threadId } = run;
    const rejected = await call('resume', {
      threadId,
      prompt: 'reject before turn',
      ...(target === 'local' ? { model: 'gpt-6.1-sol' } : {}),
      effort: 'high',
    });
    await waitFor(rejected.runId, { status: 'failed' });
    if (target === 'local') rmSync(join(root, 'thread.json'));
    const retry = await commandOf('resume', { threadId, prompt: 'echo' });
    expect(retry.run).toMatchObject(original);
    if (target === 'local')
      expect(usedModel(retry.args)).toEqual([
        '--model',
        original.model,
        '--effort',
        original.effort,
      ]);
    else expect(retry.args).not.toContain('--effort');
  },
);

test.each([
  { effort: 'bogus' },
  { model: 'gpt-6.1-sol' },
  { model: 'gpt-6.1-sol', effort: 'high' },
])(
  'returns to the settings before a local turn that Codex recorded and failed: %o',
  async (override) => {
    const original = { model: 'gpt-6-luna', effort: 'low' };
    const { run } = await commandOf('start', {
      target: 'local',
      prompt: 'echo',
      ...original,
    });
    const { threadId } = run;
    const fail = async (options: object): Promise<void> => {
      const { runId } = await call('resume', {
        threadId,
        prompt: 'reject after turn started',
        ...options,
      });
      await waitFor(runId, { status: 'failed' });
    };
    // The second failure must not take the settings of the first one.
    await fail(override);
    await fail(override);
    const thread = JSON.parse(readFileSync(join(root, 'thread.json'), 'utf8'));
    expect(thread).toMatchObject({
      model: override.model ?? original.model,
      reasoningEffort: override.effort ?? original.effort,
    });
    const retry = await commandOf('resume', { threadId, prompt: 'echo' });
    expect(retry.run).toMatchObject(original);
    expect(usedModel(retry.args)).toEqual([
      '--model',
      original.model,
      '--effort',
      original.effort,
    ]);
  },
);

test('keeps settings that were chosen outside of MCP around a failed resume', async () => {
  const { run } = await commandOf('start', {
    target: 'local',
    prompt: 'echo',
    model: 'gpt-6-luna',
    effort: 'low',
  });
  const { threadId } = run;
  const path = join(root, 'thread.json');
  const outside = { model: 'gpt-6.1-sol', reasoningEffort: 'high' };
  const expected = ['--model', 'gpt-6.1-sol', '--effort', 'high'];
  const fail = async (options: object): Promise<void> => {
    const { runId } = await call('resume', {
      threadId,
      prompt: 'reject after turn started',
      ...options,
    });
    await waitFor(runId, { status: 'failed' });
  };

  writeFileSync(path, JSON.stringify(outside));
  await fail({ effort: 'bogus' });
  const before = await commandOf('resume', { threadId, prompt: 'echo' });
  expect(usedModel(before.args)).toEqual(expected);

  await commandOf('resume', {
    ...{ threadId, prompt: 'echo', model: 'gpt-6-luna', effort: 'low' },
  });
  await fail({ effort: 'bogus' });
  const updatedAt = Math.floor(Date.now() / 1000) + 60;
  writeFileSync(path, JSON.stringify({ ...outside, updatedAt }));
  const after = await commandOf('resume', { threadId, prompt: 'echo' });
  expect(usedModel(after.args)).toEqual(expected);
});

test('fills only missing settings from compatible local history', async () => {
  const model = 'gpt-6-luna';
  const { run } = await commandOf('start', {
    target: 'local',
    prompt: 'echo',
    model,
    effort: 'low',
  });
  const resume = { threadId: run.threadId, prompt: 'echo' };
  const path = join(root, 'thread.json');
  writeFileSync(path, JSON.stringify({ model: null, reasoningEffort: 'high' }));
  const next = await commandOf('resume', resume);
  expect(usedModel(next.args)).toEqual(['--model', model, '--effort', 'high']);

  writeFileSync(path, JSON.stringify({ model, reasoningEffort: null }));
  const same = await commandOf('resume', resume);
  expect(usedModel(same.args)).toEqual(['--model', model, '--effort', 'high']);

  writeFileSync(
    path,
    JSON.stringify({ model: 'gpt-6.1-sol', reasoningEffort: null }),
  );
  const changed = await commandOf('resume', resume);
  expect(changed.args).not.toContain('--effort');
});

test.each(['local', 'cloud'])(
  'inherits settings after a %s turn ends with a question',
  async (target) => {
    const settings = { model: 'gpt-6-luna', effort: 'low' };
    const { runId } = await call('start', {
      target,
      prompt: 'say QUESTION: Which file?',
      ...settings,
    });
    const { status, threadId } = await call('wait', { runId });
    expect(status).toBe('needs_input');
    const next = await commandOf('resume', { prompt: 'echo', threadId });
    expect(next.run).toMatchObject(settings);
    if (target === 'local')
      expect(usedModel(next.args)).toEqual([
        '--model',
        settings.model,
        '--effort',
        settings.effort,
      ]);
  },
);

test('a delayed lookup cannot copy a later turn from another MCP process', async () => {
  const owner = await peer();
  const pause = join(root, 'pause-read');
  writeFileSync(pause, '');
  const { runId } = await call(
    'start',
    { target: 'local', prompt: 'echo' },
    owner.client,
  );
  try {
    await vi.waitFor(
      () => expect(existsSync(join(root, 'read-started'))).toBe(true),
      { timeout: 60_000 },
    );
    const { threadId, status } = await call('status', { runId });
    expect(status).toBe('completed');
    const changed = { model: 'gpt-6-luna', effort: 'low' };
    const next = await commandOf('resume', {
      prompt: 'echo',
      threadId,
      ...changed,
    });
    expect(next.run).toMatchObject(changed);
  } finally {
    rmSync(pause, { force: true });
  }
  const original = await call('status', { runId }, owner.client);
  expect(original).toMatchObject({ status: 'completed' });
  expect(original).not.toHaveProperty('model');
  expect(original).not.toHaveProperty('effort');
});

test('skips a thread snapshot updated outside MCP after the run ended', async () => {
  writeFileSync(
    join(root, 'thread.json'),
    JSON.stringify({
      model: 'gpt-6-luna',
      reasoningEffort: 'low',
      updatedAt: Math.floor(Date.now() / 1000) + 60,
    }),
  );
  const { runId } = await call('start', { target: 'local', prompt: 'say OK' });
  await waitFor(runId, { status: 'completed' });
  const result = await call('result', { runId });
  expect(result.result).toBe('OK');
  expect(result).not.toHaveProperty('model');
  expect(result).not.toHaveProperty('effort');
});

test('records the known model of a cloud thread without sending it', async () => {
  const luna = { model: 'gpt-6-luna', effort: 'low' };
  const { run } = await commandOf('start', { prompt: 'echo', ...luna });
  const next = await commandOf('resume', {
    prompt: 'echo',
    threadId: run.threadId,
  });
  expect(next.run).toMatchObject(luna);
  expect(next.args).not.toContain('--model');
  expect(next.args).not.toContain('--effort');
});

test('asks Codex to wait only for a saved environment and says so', async () => {
  const first = await commandOf('start', { prompt: 'echo', env: 'env_1' });
  const { addedToPrompt } = first.run;
  expect(addedToPrompt).toContain('may still be starting');
  expect(first.input).toBe('echo\n\n' + addedToPrompt);
  for (const [name, args] of [
    ['start', {}],
    ['start', { target: 'local' }],
  ] as const) {
    const { run, input } = await commandOf(name, { prompt: 'echo', ...args });
    expect(input).toBe('echo');
    expect(run).not.toHaveProperty('addedToPrompt');
  }
});

test('asks Codex to wait again when a thread with a saved environment goes on', async () => {
  const { run } = await commandOf('start', { prompt: 'echo', env: 'env_1' });
  const { addedToPrompt, threadId } = run;
  // The environment can be off again, also after an earlier resume.
  for (let i = 0; i < 2; i++) {
    const next = await commandOf('resume', { prompt: 'echo', threadId });
    expect(next.run).toMatchObject({ addedToPrompt });
    expect(next.input).toBe('echo\n\n' + addedToPrompt);
    expect(next.args).not.toContain('--env');
  }
});

test.each(['cloud', 'local'] as const)(
  'resumes a %s thread without a saved environment with an unchanged prompt',
  async (target) => {
    const { run } = await commandOf('start', { prompt: 'echo', target });
    const next = await commandOf('resume', {
      prompt: 'echo',
      threadId: run.threadId,
    });
    expect(next.input).toBe('echo');
    expect(next.run).not.toHaveProperty('addedToPrompt');
  },
);

test('warns about an unavailable cloud environment but not about answers that mention it', async () => {
  const sentence =
    'I can’t list the files because the selected environment is unavailable.';
  const finish = async (args: object): Promise<Record<string, unknown>> => {
    const { runId } = await call('start', { ...args });
    await waitFor(runId, { status: 'completed' });
    return call('status', { runId });
  };
  expect(await finish({ prompt: 'say ' + sentence })).toMatchObject({
    status: 'completed',
    warning: expect.stringContaining('environment was unavailable'),
  });
  for (const args of [
    { prompt: 'say Done. All tests pass.' },
    { prompt: 'say I will look at the log.|' + sentence },
    {
      prompt: `say ${sentence} ${'This is how the log explains it. '.repeat(9)}`,
    },
    { prompt: 'say ' + sentence, target: 'local' },
  ])
    expect(await finish(args)).not.toHaveProperty('warning');
});
