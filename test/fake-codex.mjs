#!/usr/bin/env node
import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import process from 'node:process';
import { setTimeout } from 'node:timers/promises';

const args = process.argv.slice(2);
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
