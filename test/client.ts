import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, expect, vi } from 'vitest';

// Importing this module gives every test its own server and directory.
export let client: Client;
export let root: string;

export async function connect(
  bin = resolve('test/fake-codex.mjs'),
  env: Record<string, string> = {},
): Promise<void> {
  ({ client } = await open(bin, env));
}

/** Starts one more MCP process that shares the run directory. */
export async function open(
  bin = resolve('test/fake-codex.mjs'),
  env: Record<string, string> = {},
): Promise<{ client: Client; pid: number }> {
  const client = new Client({ name: 'test', version: '1' });
  const transport = new StdioClientTransport({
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
      ...env,
    },
    stderr: 'pipe',
  });
  await client.connect(transport);
  return { client, pid: transport.pid! };
}

beforeEach(async () => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'codex cloud ')));
  await connect();
});
afterEach(async () => {
  await client.close();
  rmSync(root, { recursive: true, force: true });
});

export async function call(
  name: string,
  args: Record<string, unknown> = {},
  on = client,
): Promise<Record<string, unknown>> {
  const res = await on.callTool({ name, arguments: args });
  expect(res.isError, JSON.stringify(res.content)).toBeFalsy();
  return res.structuredContent as Record<string, unknown>;
}

export async function waitFor(runId: unknown, expected: object): Promise<void> {
  await vi.waitFor(
    async () => {
      expect(await call('status', { runId })).toMatchObject(expected);
    },
    { timeout: 3000 },
  );
}

/** Returns the message of a call that must fail. */
export async function failure(
  name: string,
  args: Record<string, unknown> = {},
  on = client,
): Promise<string> {
  const res = await on.callTool({ name, arguments: args });
  expect(res.isError).toBe(true);
  return JSON.stringify(res.content);
}
