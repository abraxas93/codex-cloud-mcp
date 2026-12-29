#!/usr/bin/env node
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { spawn } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import process from 'node:process';
import { createInterface } from 'node:readline';
import { setTimeout } from 'node:timers/promises';

const args = process.argv.slice(2);
const threadId = '01900000-0000-7000-8000-000000000001';
if (args[0] === 'app-server') {
  await serveAppServer();
  process.exit();
}
// A synchronous read fails with EAGAIN if the prompt has not arrived yet.
let input = '';
for await (const chunk of process.stdin.setEncoding('utf8')) input += chunk;
// The server adds a note to prompts for a saved environment.
const [prompt] = input.split('\n\nNote from codex-cloud-mcp:');
if (
  (args.includes('resume') || prompt === 'refuse') &&
  existsSync(join(process.env.CODEX_CWD, 'busy'))
) {
  // The file can describe an unusual refusal.
  const text = readFileSync(join(process.env.CODEX_CWD, 'busy'), 'utf8');
  const { stdout, stderr, answer, signal } = JSON.parse(text || '{}');
  if (stdout) process.stdout.write(stdout);
  if (answer) writeFileSync(args[args.indexOf('-o') + 1], answer);
  process.stderr.write(
    stderr ?? 'Error: remote thread already has an active turn\n',
  );
  if (signal) {
    process.kill(process.pid, signal);
    await setTimeout(60_000);
  }
  process.exit(1);
}
if (prompt === 'reject before turn') process.exit(1);
if (prompt === 'reject after turn started') {
  // Like the CLI when the API rejects a turn: its settings stay in the thread.
  writeFileSync(
    join(process.env.CODEX_CWD, 'thread.json'),
    JSON.stringify({
      model: args[args.indexOf('--model') + 1],
      reasoningEffort: args[args.indexOf('--effort') + 1],
      updatedAt: Math.floor(Date.now() / 1000),
    }),
  );
  process.exit(1);
}
const output = args[args.indexOf('-o') + 1];
const resume = prompt === 'continue';
if (prompt.startsWith('echo')) {
  // Reports how it was called instead of checking a fixed command line.
  process.stdout.write(
    JSON.stringify({ type: 'thread.started', thread_id: threadId }) + '\n',
  );
  writeFileSync(
    output,
    JSON.stringify({
      cwd: process.cwd(),
      input,
      args: args.map((arg) => (arg === output ? 'OUTPUT' : arg)),
    }),
  );
  // Like the CLI, stores the settings of the last local turn and falls back to
  // the configured default instead of the previous turn.
  // eslint-disable-next-line @typescript-eslint/explicit-function-return-type
  const option = (name, fallback) =>
    args.includes(name) ? args[args.indexOf(name) + 1] : fallback;
  if (!args.includes('--cloud'))
    writeFileSync(
      join(process.env.CODEX_CWD, 'thread.json'),
      JSON.stringify({
        model: option('--model', 'gpt-6.1-sol'),
        reasoningEffort: option('--effort', 'high'),
      }),
    );
  process.exit();
}
if (prompt.startsWith('script ')) {
  // Runs a list of steps: what Codex would do and what it would report.
  // eslint-disable-next-line @typescript-eslint/explicit-function-return-type
  const send = (event) => process.stdout.write(JSON.stringify(event) + '\n');
  send({ type: 'thread.started', thread_id: threadId });
  send({ type: 'turn.started' });
  for (const step of JSON.parse(prompt.slice(7))) {
    if (step.write) writeFileSync(step.write, step.text ?? 'new\n');
    if (step.item) send({ type: 'item.completed', item: step.item });
    if (step.spawn) {
      // Like a Codex command: a new process group that ignores soft signals.
      const code = `process.on('SIGTERM',()=>{});process.on('SIGINT',()=>{});
        require('child_process').spawn(process.execPath,['-e','setInterval(()=>{},1e3)'],{stdio:'ignore'});
        setInterval(()=>{},1e3)`;
      const child = spawn(process.execPath, ['-e', code], {
        detached: true,
        stdio: 'ignore',
      });
      writeFileSync(step.spawn, String(child.pid));
    }
    if (step.event) send(step.event);
    if (step.stderr) process.stderr.write(step.stderr);
    if (step.answer) writeFileSync(output, step.answer);
    if (step.hang)
      await new Promise((done) => globalThis.setTimeout(done, 60_000));
    if (step.signal) {
      process.kill(process.pid, step.signal);
      await setTimeout(60_000);
    }
    if (step.exit !== undefined) process.exit(step.exit);
  }
  send({ type: 'turn.completed' });
  process.exit();
}
if (prompt.startsWith('say ')) {
  // Codex Cloud reports an unavailable environment as a normal answer.
  const texts = prompt.slice(4).split('|');
  const events = [
    { type: 'thread.started', thread_id: threadId },
    { type: 'turn.started' },
    ...texts.map((text) => ({
      type: 'item.completed',
      item: { type: 'agent_message', text },
    })),
    { type: 'turn.completed' },
  ];
  process.stdout.write(events.map((e) => JSON.stringify(e) + '\n').join(''));
  writeFileSync(output, texts.at(-1));
  process.exit();
}
assert.equal(process.cwd(), process.env.CODEX_CWD);
assert.deepEqual(args, [
  'exec',
  ...(resume ? ['resume'] : []),
  '--cloud',
  '--json',
  '-o',
  output,
  ...(resume || prompt.startsWith('Реализуй') || prompt === 'shared'
    ? ['--skip-git-repo-check']
    : []),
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

// Answers login, model and thread requests like `codex app-server`. A `login` file in the
// working directory overrides the reported status.
/* eslint-disable @typescript-eslint/explicit-function-return-type */
async function serveAppServer() {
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
    } else if (method === 'model/list') {
      assert.deepEqual(received, ['initialize', 'initialized', method]);
      const model = (name, hidden = false) => ({
        id: name,
        model: name,
        displayName: name.toUpperCase(),
        description: 'About ' + name,
        hidden,
        supportedReasoningEfforts: [
          { reasoningEffort: 'low', description: '' },
          { reasoningEffort: 'high', description: '' },
        ],
        defaultReasoningEffort: 'low',
      });
      const data = [model('gpt-6-luna'), model('gpt-6.1-sol')];
      data.push(model('internal', true));
      send({ id, result: { data, nextCursor: null } });
    } else if (method === 'config/read') {
      const config = { model: 'gpt-6.1-sol', model_reasoning_effort: 'high' };
      send({ id, result: { config } });
    } else if (method === 'thread/read') {
      assert.deepEqual(received, ['initialize', 'initialized', method]);
      assert.deepEqual(params, { threadId });
      if (existsSync('thread.json')) {
        if (existsSync('pause-read')) {
          writeFileSync('read-started', '');
          while (existsSync('pause-read')) await setTimeout(10);
        }
        // Long enough for a poll to arrive before the answer.
        await setTimeout(200);
        const thread = JSON.parse(readFileSync('thread.json', 'utf8'));
        send({ id, result: { thread: { id: threadId, ...thread } } });
      } else send({ id, error: { message: 'thread not loaded' } });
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
