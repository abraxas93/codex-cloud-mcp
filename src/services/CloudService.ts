import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import {
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import type { Logger } from '../logger.js';
import {
  diagnostic,
  ensureDirectory,
  findThread,
  page,
  runIdSchema,
  save,
  textFile,
  type Run,
} from './RunFiles.js';

interface Request {
  prompt: string;
  threadId?: string;
  env?: string;
}

function launch(directory: string, { threadId, env }: Request): ChildProcess {
  const args = ['exec'];
  if (threadId) args.push('resume');
  args.push('--cloud', '--json', '-o', join(directory, 'result.md'));
  if (env) args.push('--env', env);
  if (threadId) args.push(threadId);
  args.push('-');

  // Child stdout/stderr go directly to disk, separate from the MCP transport.
  const streams: number[] = [];
  try {
    for (const file of ['events.jsonl', 'stderr.log']) {
      streams.push(openSync(join(directory, file), 'wx', 0o600));
    }
    return spawn(process.env.CODEX_BIN || 'codex', args, {
      cwd: process.env.CODEX_CWD || process.cwd(),
      stdio: ['pipe', ...streams],
    });
  } finally {
    for (const fd of streams) closeSync(fd);
  }
}

export class CloudService {
  private readonly root = resolve(
    process.env.CODEX_CLOUD_DIR || join(homedir(), '.codex-cloud-mcp'),
  );
  private readonly active = new Map<string, ChildProcess>();
  private closing = false;

  constructor(private readonly logger: Logger) {}

  async start(request: Request): Promise<Run> {
    if (this.closing) throw new Error('Server is shutting down');
    ensureDirectory(this.root);
    const runId = randomUUID();
    const directory = join(this.root, runId);
    mkdirSync(directory, { mode: 0o700 });
    const run: Run = {
      runId,
      directory,
      threadId: request.threadId,
      env: request.env,
      ownerPid: process.pid,
      startedAt: new Date().toISOString(),
      status: 'running',
    };
    save(run);
    let child: ChildProcess;
    try {
      child = launch(directory, request);
      this.active.set(runId, child);
      await once(child, 'spawn');
    } catch (error) {
      this.active.delete(runId);
      run.status = 'failed';
      run.error = String(error);
      run.finishedAt = new Date().toISOString();
      save(run);
      throw new Error(
        `Unable to run Codex (${runId}). Check CODEX_BIN and CODEX_CWD. ${error}`,
        { cause: error },
      );
    }

    child.on('error', (error) => {
      run.error = error.message;
    });
    child.once('close', (code, signal) => {
      this.active.delete(runId);
      run.exitCode = code;
      run.finishedAt = new Date().toISOString();
      run.status = this.closing ? 'interrupted' : 'failed';
      try {
        if (this.closing) {
          run.error =
            'Local CLI interrupted during server shutdown. Check Codex Cloud before retrying.';
        } else if (code !== 0) {
          run.error = `Codex exited (${signal ?? code}): ${diagnostic(directory) || run.error || 'see events.jsonl'}`;
        } else {
          const output = lstatSync(join(directory, 'result.md'), {
            throwIfNoEntry: false,
          });
          if (output?.isFile() && output.size > 0) run.status = 'completed';
          else run.error = 'Codex exited without writing result.md';
        }
        findThread(run);
        save(run);
      } catch (error) {
        this.logger.error('Cannot finalize run', {
          runId,
          error: String(error),
        });
      }
    });
    // The CLI may close stdin early on authentication or argument errors.
    child.stdin?.on('error', () => {}).end(request.prompt);
    return run;
  }

  status(runId: string): Run {
    const directory = join(this.root, runIdSchema.parse(runId));
    if (!existsSync(directory) || !lstatSync(directory).isDirectory())
      throw new Error('Unknown run: ' + runId);
    const run: Run = JSON.parse(textFile(join(directory, 'run.json')));
    run.directory = directory;
    if (run.status === 'running') {
      findThread(run);
      // Signal 0 only checks whether another MCP process still owns this run.
      if (
        !this.active.has(runId) &&
        (run.ownerPid === process.pid || !isAlive(run.ownerPid))
      ) {
        run.status = 'interrupted';
        run.error =
          'Lost contact with the local CLI. Check Codex Cloud before retrying.';
      }
    }
    return run;
  }

  list(): { runs: Run[] } {
    ensureDirectory(this.root);
    const runs: Run[] = [];
    for (const entry of readdirSync(this.root, { withFileTypes: true })) {
      if (!entry.isDirectory() || !runIdSchema.safeParse(entry.name).success)
        continue;
      if (existsSync(join(this.root, entry.name, 'run.json')))
        runs.push(this.status(entry.name));
    }
    return {
      runs: runs.sort((a, b) => b.startedAt.localeCompare(a.startedAt)),
    };
  }

  events(runId: string, offset = 0, limit = 50): ReturnType<typeof page> {
    const run = this.status(runId);
    return page(run.directory, offset, limit, run.status === 'running');
  }

  result(runId: string): Run & { result: string | null } {
    const run = this.status(runId);
    return {
      ...run,
      result:
        run.status === 'completed'
          ? textFile(join(run.directory, 'result.md'))
          : null,
    };
  }

  async close(): Promise<void> {
    this.closing = true;
    await Promise.all(
      [...this.active.values()].map(async (child): Promise<void> => {
        const done = new Promise<void>((resolve) =>
          child.once('close', () => resolve()),
        );
        child.kill('SIGTERM');
        const force = setTimeout(() => child.kill('SIGKILL'), 1500);
        await done;
        clearTimeout(force);
      }),
    );
  }
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}
