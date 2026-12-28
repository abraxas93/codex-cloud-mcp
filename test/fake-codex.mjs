#!/usr/bin/env node
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import process from 'node:process';
import { createInterface } from 'node:readline';
import { setTimeout } from 'node:timers/promises';

const args = process.argv.slice(2);
if (args[0] === 'app-server') {
  await serveLogin();
  process.exit();
}
const prompt = readFileSync(0, 'utf8');
const threadId = '01900000-0000-7000-8000-000000000001';
const output = args[args.indexOf('-o') + 1];
const resume = prompt === 'continue';
assert.equal(process.cwd(), process.env.CODEX_CWD);
assert.deepEqual(args, [
  'exec',
  ...(resume ? ['resume'] : []),
  '--cloud',
  '--json',
  '-o',
  output,
  ...(prompt.startsWith('Реализуй') ? ['--env', 'env_1'] : []),
  ...(prompt === 'shared' ? ['--env', 'ws~asenvcfg_team'] : []),
  ...(resume ? [threadId] : []),
  '-',
]);
writeFileSync(output, '');
process.stdout.write(
  JSON.stringify({ type: 'thread.started', thread_id: threadId }) + '\n',
);
if (prompt === 'fail') {
  process.stderr.write('Sign in with ChatGPT\n');
  process.exitCode = 1;
} else if (prompt !== 'empty') {
  process.stderr.write('diagnostic\n');
  process.stdout.write('{"type":"turn.');
  if (prompt === 'wait') {
    while (!existsSync(join(dirname(output), 'continue'))) await setTimeout(20);
  }
  process.stdout.write('started"}\n');
  writeFileSync(output, '## ' + prompt + '\n');
  process.stdout.write('{"type":"turn.completed"}\n');
}

// Answers the login request like `codex app-server`. A `login` file in the
// working directory overrides the reported status.
/* eslint-disable @typescript-eslint/explicit-function-return-type */
async function serveLogin() {
  assert.deepEqual(args, ['app-server']);
  const send = (message) => {
    process.stdout.write(JSON.stringify(message) + '\n');
  };
  const received = [];
  for await (const line of createInterface({ input: process.stdin })) {
    const { id, method, params } = JSON.parse(line);
    received.push(method);
    if (method === 'initialize') {
      assert.equal(params.clientInfo.name, 'codex-cloud-mcp');
      send({ id, result: { userAgent: 'fake' } });
      send({ method: 'remoteControl/status/changed', params: {} });
    } else if (method === 'getAuthStatus') {
      assert.deepEqual(received, ['initialize', 'initialized', method]);
      assert.deepEqual(params, { includeToken: true, refreshToken: false });
      if (existsSync('login')) {
        process.stdout.write(readFileSync('login', 'utf8') + '\n');
        continue;
      }
      const claims = {
        'https://api.openai.com/auth': { chatgpt_account_id: 'account-1' },
      };
      const payload = Buffer.from(JSON.stringify(claims)).toString('base64url');
      send({
        id,
        result: { authMethod: 'chatgpt', authToken: `e30.${payload}.secret` },
      });
    }
  }
}
