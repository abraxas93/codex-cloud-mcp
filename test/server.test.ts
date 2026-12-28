import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import {
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

let client: Client;
let root: string;

async function connect(bin = resolve('test/fake-codex.mjs')): Promise<void> {
  client = new Client({ name: 'test', version: '1' });
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [
        '--import',
        'tsx',
        '--import',
        './test/fake-cloud.mjs',
        'src/index.ts',
      ],
      env: {
        PATH: process.env.PATH!,
        CODEX_BIN: bin,
        CODEX_CWD: root,
        CODEX_CLOUD_DIR: join(root, 'runs'),
      },
      stderr: 'pipe',
    }),
  );
}

beforeEach(async () => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'codex cloud ')));
  await connect();
});
afterEach(async () => {
  await client.close();
  rmSync(root, { recursive: true, force: true });
});

async function call(
  name: string,
  args: Record<string, unknown> = {},
): Promise<Record<string, unknown>> {
  const res = await client.callTool({ name, arguments: args });
  expect(res.isError, JSON.stringify(res.content)).toBeFalsy();
  return res.structuredContent as Record<string, unknown>;
}

async function waitFor(runId: unknown, expected: object): Promise<void> {
  await vi.waitFor(
    async () => {
      expect(await call('status', { runId })).toMatchObject(expected);
    },
    { timeout: 3000 },
  );
}

test('serves real stdio, stores separate CLI streams and resumes after restart', async () => {
  const { tools } = await client.listTools();
  expect(tools.map((t) => t.name).sort()).toEqual([
    'environments',
    'events',
    'list',
    'result',
    'resume',
    'start',
    'status',
  ]);
  const prompt = 'Реализуй модуль авторизации\n$(echo hello) "слово"';
  const { runId, directory, status } = await call('start', {
    prompt,
    env: 'env_1',
  });
  expect(status).toBe('running');
  await waitFor(runId, { status: 'completed', exitCode: 0 });
  const { threadId, result } = await call('result', { runId });
  expect(result).toBe('## ' + prompt + '\n');
  const read = (file: string): string =>
    readFileSync(join(String(directory), file), 'utf8');
  expect(read('result.md')).toBe(result);
  expect(read('stderr.log')).toBe('diagnostic\n');
  expect(
    read('events.jsonl')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line)),
  ).toEqual([
    { type: 'thread.started', thread_id: threadId },
    { type: 'turn.started' },
    { type: 'turn.completed' },
  ]);
  await client.close();
  await connect();
  const next = await call('resume', { threadId, prompt: 'continue' });
  expect(next.runId).not.toBe(runId);
  await waitFor(next.runId, { status: 'completed', threadId });
  expect(await call('list')).toMatchObject({
    runs: [{ runId: next.runId }, { runId }],
  });
  expect((await call('result', { runId })).result).toBe(result);
});

test('polls complete events by byte offset while a concurrent run fails', async () => {
  const { runId, directory } = await call('start', { prompt: 'wait' });
  const failed = await call('start', { prompt: 'fail' });
  await waitFor(failed.runId, {
    status: 'failed',
    exitCode: 1,
    threadId: expect.any(String),
    error: expect.stringContaining('Sign in'),
  });
  expect(await call('result', { runId: failed.runId })).toMatchObject({
    status: 'failed',
    result: null,
  });
  await waitFor(runId, { status: 'running', threadId: expect.any(String) });
  expect((await call('result', { runId })).result).toBeNull();
  const first = await call('events', { runId });
  expect(first.events).toHaveLength(1);
  expect(first.hasMore).toBe(false);
  writeFileSync(join(String(directory), 'continue'), '');
  await waitFor(runId, { status: 'completed' });
  const second = await call('events', {
    runId,
    offset: first.nextOffset,
    limit: 1,
  });
  expect(second).toMatchObject({
    events: [{ type: 'turn.started' }],
    hasMore: true,
  });
  expect(
    await call('events', { runId, offset: second.nextOffset }),
  ).toMatchObject({ events: [{ type: 'turn.completed' }], hasMore: false });
});

test('records interrupted CLI on stdio shutdown', async () => {
  const { runId } = await call('start', { prompt: 'wait' });
  await waitFor(runId, { threadId: expect.any(String) });
  await client.close();
  await connect();
  await waitFor(runId, {
    status: 'interrupted',
    finishedAt: expect.any(String),
  });
  const page = await call('events', { runId });
  expect(page).toMatchObject({
    events: [{ type: 'thread.started' }],
    hasMore: false,
  });
  expect(
    await call('events', { runId, offset: page.nextOffset }),
  ).toMatchObject({
    events: [],
    hasMore: false,
  });
});

test('rejects unsafe inputs and detects a missing answer', async () => {
  for (const [name, args] of [
    ['start', { prompt: '   ' }],
    ['resume', { threadId: '--last', prompt: 'test' }],
    ['result', { runId: '../outside' }],
    ['start', { prompt: 'x', env: '--help' }],
  ] as const) {
    const failed = await client.callTool({ name, arguments: args }).then(
      (res) => res.isError,
      () => true,
    );
    expect(failed).toBe(true);
  }
  expect((await call('list')).runs).toEqual([]);
  const { runId } = await call('start', { prompt: 'empty' });
  await waitFor(runId, {
    status: 'failed',
    error: expect.stringContaining('result.md'),
  });
});

test('lists saved environments whose IDs start accepts', async () => {
  const { environments } = await call('environments');
  expect(environments).toEqual([
    { id: 'asenvcfg_new', name: 'New', scope: 'user' },
    { id: 'asenvcfg_personal', name: 'Personal', scope: 'user' },
    { id: 'ws~asenvcfg_team', name: 'Team', scope: 'workspace' },
  ]);
  const { env } = await call('start', {
    prompt: 'shared',
    env: 'ws~asenvcfg_team',
  });
  expect(env).toBe('ws~asenvcfg_team');
});

test(
  'explains environment failures without leaking the login',
  { timeout: 15_000 },
  async () => {
    const login = (result: object): string => JSON.stringify({ id: 2, result });
    for (const [file, content, message] of [
      ['login', login({ authMethod: null, authToken: null }), 'not signed in'],
      [
        'login',
        login({ authMethod: 'apikey', authToken: 'secret' }),
        'account',
      ],
      ['login', login({ authMethod: 'agentIdentity' }), 'agentIdentity'],
      ['login', '{"id":2,"error":{"message":"secret"}}', 'rejected'],
      ['rejected', '', 'HTTP 401'],
      ['malformed', '', 'unknown environment format'],
    ] as const) {
      writeFileSync(join(root, file), content);
      const failed = await client.callTool({ name: 'environments' });
      rmSync(join(root, file));
      const text = JSON.stringify(failed.content);
      expect(failed.isError).toBe(true);
      expect(text).toContain(message);
      expect(text).not.toMatch(/secret|private detail/);
    }
    expect((await call('environments')).environments).toHaveLength(3);
  },
);

test('reports a missing executable and remains responsive', async () => {
  await client.close();
  await connect(join(root, 'missing-codex'));
  const failed = await client.callTool({
    name: 'start',
    arguments: { prompt: 'test' },
  });
  expect(failed.isError).toBe(true);
  expect(JSON.stringify(failed.content)).toContain('CODEX_BIN');
  expect(await call('list')).toMatchObject({ runs: [{ status: 'failed' }] });
  const environments = await client.callTool({ name: 'environments' });
  expect(environments.isError).toBe(true);
  expect(JSON.stringify(environments.content)).toContain('CODEX_BIN');
});
