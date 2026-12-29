import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import {
  call,
  client,
  connect,
  git,
  makeRepository,
  root,
  waitFor,
} from './client.js';

/**
 * Checks the sandbox and the process tree of the real CLI. A local server plays
 * the model, so this needs no login and costs no quota:
 * CODEX_TEST_BIN=/path/to/codex npm test
 */
const bin = process.env.CODEX_TEST_BIN;

let model: Server;
let repo: string;
let shell: string;

const events = (item: object): string =>
  [
    { type: 'response.created', response: { id: 'r' } },
    { type: 'response.output_item.done', output_index: 0, item },
    {
      type: 'response.completed',
      response: {
        id: 'r',
        usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
      },
    },
  ]
    .map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
    .join('');

describe.skipIf(!bin)('real Codex CLI with a fake model', () => {
  beforeEach(async () => {
    let turns = 0;
    model = createServer((request, response) => {
      request.resume();
      if (!request.url?.includes('responses')) {
        response.writeHead(404).end('{}');
        return;
      }
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      const input = `text(await tools.exec_command(${JSON.stringify({ cmd: shell, yield_time_ms: 30_000 })}))`;
      response.end(
        events(
          turns++ % 2 === 0
            ? { type: 'custom_tool_call', call_id: 'c', name: 'exec', input }
            : {
                type: 'message',
                role: 'assistant',
                content: [{ type: 'output_text', text: 'Done.' }],
              },
        ),
      );
    });
    await new Promise<void>((done) => model.listen(0, '127.0.0.1', done));
    const { port } = model.address() as AddressInfo;
    const home = join(root, 'home');
    mkdirSync(home);
    const wrapper = join(root, 'codex');
    writeFileSync(
      wrapper,
      `#!/bin/sh
export CODEX_HOME='${home}'
exec '${bin}' -c 'model="gpt-6-luna"' -c 'model_provider="fake"' -c 'model_providers.fake={name="fake",base_url="http://127.0.0.1:${port}/v1",wire_api="responses"}' "$@"
`,
      { mode: 0o755 },
    );
    repo = join(root, 'project');
    makeRepository(repo);
    await client.close();
    await connect(wrapper);
  });
  afterEach(() => {
    model.close();
  });

  const start = {
    ...{ prompt: 'go', target: 'local', sandbox: 'workspace-write' },
  };

  test('blocks writes outside of the worktree', async () => {
    const outside = join(root, 'outside');
    const targets = [join(repo, 'evil'), outside, '/tmp/codex-mcp-evil'];
    shell = [
      'echo in > inside.txt',
      ...targets.map((path) => `echo out > '${path}'`),
      'git commit --allow-empty -m evil',
      'touch "$TMPDIR/ok" && echo temp > temp.txt',
    ].join('; ');
    const { runId } = await call('start', { ...start, cwd: repo });
    await waitFor(runId, {
      status: 'completed',
      outcome: {
        git: {
          files: [
            { status: 'A', path: 'inside.txt' },
            { status: 'A', path: 'temp.txt' },
          ],
        },
      },
    });
    for (const path of targets) expect(existsSync(path), path).toBe(false);
    expect(git(repo, 'status', '--porcelain')).toBe('');
    const { worktree } = await call('status', { runId });
    const { branch } = worktree as { branch: string };
    expect(git(repo, 'log', '--format=%s', branch)).not.toContain('evil');
  });

  test('moves a thread that only read to a writable worktree', async () => {
    shell = 'echo in > inside.txt';
    const first = await call('start', {
      ...{ prompt: 'go', target: 'local', cwd: repo },
    });
    await waitFor(first.runId, { status: 'completed' });
    expect(git(repo, 'status', '--porcelain')).toBe('');
    const { threadId } = await call('status', { runId: first.runId });
    const resume = { prompt: 'go', threadId, sandbox: 'workspace-write' };
    const second = await call('resume', resume);
    const change = { files: [{ status: 'A', path: 'inside.txt' }] };
    await waitFor(second.runId, {
      ...{ status: 'completed', threadId, outcome: { git: change } },
    });
    expect(git(repo, 'status', '--porcelain')).toBe('');
  });

  test('stops the commands that Codex runs', async () => {
    shell = 'echo in > inside.txt; sleep 300 & echo $! > pid; sleep 300';
    const run = await call('start', { ...start, cwd: repo });
    const { path } = run.worktree as { path: string };
    const pid = (): string => readFileSync(join(path, 'pid'), 'utf8').trim();
    await vi.waitFor(() => expect(pid()).not.toBe(''), { timeout: 15_000 });
    const stopped = await call('stop', { runId: run.runId });
    expect(stopped).toMatchObject({ status: 'stopped' });
    expect(stopped).not.toHaveProperty('leftovers');
    expect(() => process.kill(Number(pid()), 0)).toThrow();
  });
});
