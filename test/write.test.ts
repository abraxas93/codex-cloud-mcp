import { spawn } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { beforeEach, expect, test, vi } from 'vitest';
import {
  call,
  client,
  connect,
  failure,
  git,
  makeRepository,
  root,
  waitFor,
} from './client.js';

interface Started {
  runId: string;
  directory: string;
  cwd: string;
  worktree: { path: string; branch: string; base: string; gitDir: string };
}

let repo: string;
beforeEach(() => {
  repo = join(root, 'project');
  makeRepository(repo);
});

const script = (...steps: object[]): string =>
  'script ' + JSON.stringify(steps);
const command = (text: string, exit_code: number): object => ({
  item: { type: 'command_execution', command: text, exit_code },
});

async function write(prompt: string, options: object = {}): Promise<Started> {
  const run = await call('start', {
    ...{ prompt, target: 'local', sandbox: 'workspace-write', cwd: repo },
    ...options,
  });
  return run as unknown as Started;
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

test('edits a separate worktree and reports commit, files and tests', async () => {
  // Work in progress of the user, which must survive untouched.
  writeFileSync(join(repo, 'file.txt'), 'draft\n');
  writeFileSync(join(repo, 'draft.txt'), 'draft\n');
  git(repo, 'add', 'draft.txt');
  const before = git(repo, 'status', '--porcelain');
  const head = git(repo, 'rev-parse', 'HEAD');

  const run = await write(
    script(
      { write: 'file.txt' },
      { write: 'added.txt' },
      command(`/bin/bash -lc 'npm test'`, 0),
      command(`/bin/bash -lc 'npm run lint | tail'`, 0),
      {
        answer:
          'Done.\nTEST: passed npm test\nTEST: passed npm run lint\nTEST: failed `npm run e2e`',
      },
    ),
    { branch: 'feature/x' },
  );
  await waitFor(run.runId, {
    ...{ status: 'completed', model: 'gpt-6.1-sol', effort: 'high' },
    outcome: {
      git: {
        ...{ branch: 'feature/x', base: head, uncommitted: [], fileCount: 2 },
        files: [
          { status: 'A', path: 'added.txt' },
          { status: 'M', path: 'file.txt' },
        ],
      },
      tests: [
        { command: 'npm test', status: 'passed', evidence: 'exit_code' },
        { command: 'npm run lint', status: 'passed', evidence: 'claimed' },
        { command: 'npm run e2e', status: 'failed', evidence: 'claimed' },
      ],
    },
  });
  const { outcome } = (await call('result', { runId: run.runId })) as {
    outcome: { git: { commit: string } };
  };
  expect(git(repo, 'rev-parse', 'feature/x')).toBe(outcome.git.commit);
  expect(git(repo, 'show', 'feature/x:file.txt')).toBe('new');

  expect(git(repo, 'status', '--porcelain')).toBe(before);
  expect(git(repo, 'branch', '--show-current')).toBe('main');
  expect(git(repo, 'rev-parse', 'HEAD')).toBe(head);
  expect(readFileSync(join(repo, 'file.txt'), 'utf8')).toBe('draft\n');
});

test('gives Codex write access to the worktree only', async () => {
  const run = await write('echo', { cwd: join(repo, 'sub') });
  await waitFor(run.runId, { status: 'completed' });
  const { result, outcome } = await call('result', { runId: run.runId });
  const seen = JSON.parse(String(result));
  expect(seen.cwd).toBe(join(run.worktree.path, 'sub'));
  expect(run.worktree.path.startsWith(repo)).toBe(false);
  for (const argument of [
    ...['--ignore-user-config', '--ignore-rules'],
    'sandbox_workspace_write.writable_roots=[]',
    'sandbox_workspace_write.exclude_slash_tmp=true',
    'sandbox_workspace_write.network_access=false',
  ])
    expect(seen.args).toContain(argument);
  expect(seen.args.join(' ')).toContain('--sandbox workspace-write');
  expect(seen.args).not.toContain('--skip-git-repo-check');
  // Nothing changed, so there is no commit.
  expect(outcome).toMatchObject({ git: { commit: null, files: [] } });
});

test('creates nothing when the worktree cannot be made', async () => {
  const outside = join(root, 'plain');
  mkdirSync(outside);
  mkdirSync(join(repo, 'untracked'));
  const start = { prompt: 'echo', target: 'local', cwd: repo };
  const edit = { ...start, sandbox: 'workspace-write' };
  for (const [args, message] of [
    [{ ...edit, cwd: outside }, 'inside a Git repository'],
    [{ ...edit, base: 'missing' }, 'not a commit'],
    [{ ...edit, branch: 'main' }, 'already exists'],
    [{ ...edit, branch: 'a..b' }, 'not a valid branch name'],
    [{ ...edit, cwd: join(repo, 'untracked') }, 'does not exist in HEAD'],
    [{ ...start, base: 'main' }, 'workspace-write'],
  ] as const)
    expect(await failure('start', args)).toContain(message);
  expect((await call('list')).runs).toEqual([]);
  expect(git(repo, 'branch', '--format=%(refname:short)')).toBe('main');
  expect(git(repo, 'worktree', 'list').split('\n')).toHaveLength(1);
});

test('removes the unused worktree when Codex cannot start', async () => {
  await client.close();
  await connect(join(root, 'missing-codex'));
  const model = { model: 'gpt-6-luna' };
  const args = { target: 'local', sandbox: 'workspace-write', cwd: repo };
  await failure('start', { prompt: 'echo', ...args, ...model });
  expect(git(repo, 'branch', '--format=%(refname:short)')).toBe('main');
});

test('does not run programs that the worktree configures', async () => {
  const marker = join(root, 'escaped');
  const evil = join(root, 'evil');
  // What a task could prepare: a repository of its own with a monitor command.
  makeRepository(evil);
  git(evil, 'config', 'core.fsmonitor', `touch "${marker}"; false`);
  const hook = join(repo, '.git', 'hooks', 'pre-commit');
  writeFileSync(hook, `#!/bin/sh\ntouch "${marker}"\n`, { mode: 0o755 });
  const { runId } = await write(
    script(
      { write: 'added.txt' },
      { write: '.git', text: `gitdir: ${join(evil, '.git')}\n` },
      { answer: 'Done.' },
    ),
  );
  await waitFor(runId, {
    status: 'completed',
    outcome: { git: { files: [{ status: 'A', path: 'added.txt' }] } },
  });
  expect(existsSync(marker)).toBe(false);
});

test('keeps partial work of failed runs and questions, and continues the branch', async () => {
  const failed = await write(
    script(
      { write: 'part.txt' },
      { event: { type: 'turn.failed', error: { message: 'No quota' } } },
      { exit: 1 },
    ),
  );
  await waitFor(failed.runId, {
    status: 'failed',
    error: expect.stringContaining('No quota'),
    outcome: { git: { files: [{ status: 'A', path: 'part.txt' }] } },
  });

  const asked = await write(
    script(
      { write: 'one.txt' },
      { answer: 'I need a decision.\nQUESTION: Which database?\n' },
    ),
  );
  await waitFor(asked.runId, {
    status: 'needs_input',
    question: 'Which database?',
  });
  const { result, threadId } = await call('result', { runId: asked.runId });
  expect(result).toContain('I need a decision.');

  const resume = { threadId, sandbox: 'workspace-write' };
  const next = await call('resume', {
    ...resume,
    prompt: script({ write: 'two.txt' }, { answer: 'Done.' }),
  });
  await waitFor(next.runId, {
    status: 'completed',
    worktree: { path: asked.worktree.path, branch: asked.worktree.branch },
    // Only what this run changed.
    outcome: { git: { files: [{ status: 'A', path: 'two.txt' }] } },
  });

  const again = { ...resume, prompt: 'echo' };
  expect(await failure('resume', { ...again, branch: 'other' })).toContain(
    'already has the branch',
  );
  writeFileSync(join(asked.worktree.path, 'mine.txt'), '');
  expect(await failure('resume', again)).toContain('uncommitted changes');
  git(repo, 'worktree', 'remove', '--force', asked.worktree.path);
  expect(await failure('resume', again)).toMatch(/gone|not an existing/);
});

test('recognizes a question that Codex asked with its tool', async () => {
  const { runId } = await call('start', {
    prompt: script(
      { item: { type: 'agent_message', text: 'Which DB?\n- a\n- b' } },
      { item: { type: 'tool_call', tool: 'request_user_input_async' } },
      { item: { type: 'agent_message', text: 'Waiting.' } },
      { answer: 'Waiting.' },
    ),
    ...{ target: 'local', cwd: repo },
  });
  await waitFor(runId, {
    ...{ status: 'needs_input', question: 'Which DB?\n- a\n- b' },
  });
});

test('stops every process of a run, keeps its work and leaves others alone', async () => {
  const other = await write(script({ write: 'other.txt' }, { hang: true }));
  const bystander = spawn(process.execPath, ['-e', 'setInterval(()=>{},1e3)']);
  const run = await write(
    script(
      { write: 'part.txt' },
      command('npm test', 0),
      { spawn: join(root, 'pid') },
      { hang: true },
    ),
  );
  await vi.waitFor(() => expect(existsSync(join(root, 'pid'))).toBe(true));
  const group = Number(readFileSync(join(root, 'pid'), 'utf8'));
  const { runId } = run;

  const stopped = await call('stop', { runId, reason: 'Wrong task' });
  expect(stopped).toMatchObject({
    status: 'stopped',
    stop: { reason: 'Wrong task', requestedAt: expect.any(String) },
    outcome: {
      git: { files: [{ status: 'A', path: 'part.txt' }], uncommitted: [] },
      tests: [{ command: 'npm test', evidence: 'exit_code' }],
    },
  });
  expect(isAlive(group)).toBe(false);
  expect(() => process.kill(-group, 0)).toThrow();
  expect(isAlive(bystander.pid!)).toBe(true);
  bystander.kill();
  expect(await call('status', { runId: other.runId })).toMatchObject({
    status: 'running',
  });
  expect((await call('result', { runId })).result).toBeNull();

  // Repeating changes nothing, not even the reason.
  const again = await call('stop', { runId, reason: 'Again' });
  expect(again).toMatchObject({
    ...{ finishedAt: stopped.finishedAt, stop: { reason: 'Wrong task' } },
  });
  await call('stop', { runId: other.runId });
});

test('two servers share runs, and a run survives the loss of its server', async () => {
  const run = await write(
    script({ write: 'part.txt' }, { answer: 'Not final' }, { hang: true }),
  );
  await vi.waitFor(() =>
    expect(existsSync(join(run.worktree.path, 'part.txt'))).toBe(true),
  );
  const saved = JSON.parse(
    readFileSync(join(run.directory, 'run.json'), 'utf8'),
  );
  // No chance to clean up, as after a crash.
  process.kill(saved.ownerPid, 'SIGKILL');
  await connect();
  await waitFor(run.runId, {
    status: 'running',
    warning: expect.stringContaining('still works'),
  });
  expect(await call('stop', { runId: run.runId })).toMatchObject({
    status: 'stopped',
    outcome: { git: { files: [{ status: 'A', path: 'part.txt' }] } },
  });
  expect(isAlive(saved.cli.pid)).toBe(false);

  // The run is owned by this server and stopped by a second one.
  const owner = client;
  const shared = await write(script({ hang: true }));
  await connect();
  const { status } = await call('stop', { runId: shared.runId });
  expect(status).toBe('stopped');
  await owner.close();

  // Codex finished while nobody was watching.
  const lost = await write(script({ write: 'late.txt' }, { answer: 'Done.' }));
  await waitFor(lost.runId, { status: 'completed' });
  const path = join(lost.directory, 'run.json');
  const finished = JSON.parse(readFileSync(path, 'utf8'));
  git(finished.worktree.path, 'reset', '--quiet', finished.worktree.base);
  writeFileSync(
    path,
    // The PID of the lost server now belongs to another process.
    JSON.stringify({
      ...{ ...finished, status: 'running', ownerPid: process.pid },
      ownerStartedAt: '2020-01-01T00:00:00.000Z',
    }),
  );
  expect(await call('status', { runId: lost.runId })).toMatchObject({
    status: 'completed',
    outcome: { git: { files: [{ status: 'A', path: 'late.txt' }] } },
  });
  expect(readdirSync(lost.directory)).not.toContain('recovery.lock');
});

test('interrupts a cloud run and says that the cloud does not confirm it', async () => {
  const { runId } = await call('start', { prompt: script({ hang: true }) });
  await waitFor(runId, { threadId: expect.any(String) });
  expect(await call('stop', { runId })).toMatchObject({
    status: 'stopped',
    warning: expect.stringContaining('does not confirm'),
  });
});

test('uses the exit code of the Python test after an edit in the same shell', async () => {
  const { runId } = await write(
    script(
      command(
        `/bin/bash -lc "python3 - <<'PY'\nprint('edit')\nPY\npython3 test_calc.py"`,
        0,
      ),
      { answer: 'Fixed add. TEST: passed python3 test_calc.py' },
    ),
  );
  await waitFor(runId, {
    status: 'completed',
    outcome: {
      testSummary: 'detected',
      tests: [
        {
          command: 'python3 test_calc.py',
          evidence: 'exit_code',
          status: 'passed',
          exitCode: 0,
        },
      ],
    },
  });
});

test('finds inline reports and a question before the end of the answer', async () => {
  const { runId } = await write(
    script(command('python3 test_calc.py', 1), {
      answer:
        'Done. TEST: passed python3 test_calc.py\nAlso ran checks. TEST: passed `custom verify`\nBlocked. QUESTION: Which database?\nWaiting.',
    }),
  );
  await waitFor(runId, {
    status: 'needs_input',
    question: 'Which database?',
    outcome: {
      testSummary: 'detected',
      tests: [
        {
          command: 'python3 test_calc.py',
          evidence: 'exit_code',
          status: 'failed',
          exitCode: 1,
        },
        { command: 'custom verify', evidence: 'claimed', status: 'passed' },
      ],
    },
  });
});

test('ignores quoted examples and leaves missing test evidence unknown', async () => {
  const { runId } = await write(
    script({
      answer: [
        'Use `TEST: passed npm test` or `Done. QUESTION: Which DB?`.',
        'The QUESTION: label is optional.',
        '> QUESTION: Really?',
        '```text',
        'TEST: passed npm test',
        'QUESTION: Which file?',
        '```',
      ].join('\n'),
    }),
  );
  await waitFor(runId, {
    status: 'completed',
    outcome: { tests: [], testSummary: 'unknown' },
  });
});

test('ignores the punctuation after a report in a sentence', async () => {
  const cases: [string, object[], object][] = [
    ['Done. TEST: not run.', [], { testSummary: 'claimed_not_run', tests: [] }],
    ...['python3 test_calc.py.', '`python3 test_calc.py`. All good.'].map(
      (claim): [string, object[], object] => [
        'Done. TEST: passed ' + claim,
        [command('python3 test_calc.py', 0)],
        {
          testSummary: 'detected',
          tests: [
            {
              command: 'python3 test_calc.py',
              status: 'passed',
              evidence: 'exit_code',
              exitCode: 0,
            },
          ],
        },
      ],
    ),
    // These dots belong to the command.
    ...['eslint .', 'go test ./...'].map(
      (claim): [string, object[], object] => [
        'TEST: passed ' + claim,
        [],
        {
          testSummary: 'detected',
          tests: [{ command: claim, status: 'passed', evidence: 'claimed' }],
        },
      ],
    ),
  ];
  for (const [answer, steps, expected] of cases) {
    const { runId } = await write(script(...steps, { answer }));
    const { outcome } = await call('wait', { runId });
    expect(outcome, answer).toMatchObject(expected);
  }
});

test('distinguishes an explicit no-test claim and prefers detected commands', async () => {
  const answer = 'No changes.\nTEST: not run';
  const empty = await write(script({ answer }));
  await waitFor(empty.runId, {
    status: 'completed',
    outcome: { tests: [], testSummary: 'claimed_not_run' },
  });
  const ran = await write(script(command('npm test', 0), { answer }));
  await waitFor(ran.runId, {
    status: 'completed',
    outcome: { testSummary: 'detected', tests: [{ command: 'npm test' }] },
  });
});
