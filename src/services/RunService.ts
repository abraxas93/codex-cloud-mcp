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
  statSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import type { Logger } from '../logger.js';
import type { ModelService } from './ModelService.js';
import {
  diagnostic,
  ensureDirectory,
  findThread,
  page,
  runIdSchema,
  save,
  textFile,
  type Run,
  type Sandbox,
  type Target,
} from './RunFiles.js';

export interface StartRequest {
  prompt: string;
  target?: Target;
  env?: string;
  cwd?: string;
  model?: string;
  effort?: string;
  sandbox?: Sandbox;
}

export interface ResumeRequest extends Omit<StartRequest, 'env'> {
  threadId: string;
}

type Options = Pick<
  Run,
  'target' | 'threadId' | 'env' | 'cwd' | 'model' | 'effort' | 'sandbox'
>;

function cliArguments(directory: string, options: Options): string[] {
  const { target, threadId, env, cwd, model, effort, sandbox } = options;
  const args = ['exec'];
  if (target === 'local') {
    // Always pass the sandbox, so config.toml or a resumed thread cannot widen
    // it. `never` stops Codex from asking to run a command outside of it.
    args.push('--sandbox', sandbox ?? 'read-only');
    args.push('-c', 'approval_policy="never"');
    if (cwd) args.push('--cd', cwd);
  }
  if (threadId) args.push('resume');
  if (target === 'cloud') args.push('--cloud');
  args.push('--json', '-o', join(directory, 'result.md'));
  // The Git check protects local edits and finds the cloud project. Nothing
  // else depends on it.
  if (target === 'cloud' ? threadId || env : sandbox !== 'workspace-write')
    args.push('--skip-git-repo-check');
  if (env) args.push('--env', env);
  if (model) args.push('--model', model);
  if (effort) args.push('--effort', effort);
  if (threadId) args.push(threadId);
  args.push('-');
  return args;
}

function launch(directory: string, options: Options): ChildProcess {
  // Child stdout/stderr go directly to disk, separate from the MCP transport.
  const streams: number[] = [];
  try {
    for (const file of ['events.jsonl', 'stderr.log']) {
      streams.push(openSync(join(directory, file), 'wx', 0o600));
    }
    return spawn(
      process.env.CODEX_BIN || 'codex',
      cliArguments(directory, options),
      {
        cwd: options.cwd ?? defaultCwd(),
        stdio: ['pipe', ...streams],
      },
    );
  } finally {
    for (const fd of streams) closeSync(fd);
  }
}

function defaultCwd(): string {
  return process.env.CODEX_CWD || process.cwd();
}

function checkDirectory(path: string): void {
  if (!isAbsolute(path)) throw new Error('cwd must be an absolute path');
  if (!statSync(path, { throwIfNoEntry: false })?.isDirectory())
    throw new Error('cwd is not an existing directory: ' + path);
}

const interrupted: Record<Target, string> = {
  cloud: 'Check Codex Cloud before retrying.',
  local:
    'The local task stopped. Resume its threadId if present, or start again.',
};

export class RunService {
  private readonly root = resolve(
    process.env.CODEX_CLOUD_DIR || join(homedir(), '.codex-cloud-mcp'),
  );
  private readonly active = new Map<string, ChildProcess>();
  private closing = false;

  constructor(
    private readonly logger: Logger,
    private readonly models: ModelService,
  ) {}

  async start({ prompt, ...request }: StartRequest): Promise<Run> {
    const target = request.target ?? 'cloud';
    if (target === 'cloud' && request.sandbox)
      throw new Error('sandbox applies only to target "local"');
    if (target === 'local' && request.env)
      throw new Error('env applies only to target "cloud"');
    return this.run(prompt, {
      ...request,
      target,
      cwd: request.cwd ?? defaultCwd(),
    });
  }

  /** Continues where the thread lives. The history knows that for own runs. */
  async resume({ prompt, ...request }: ResumeRequest): Promise<Run> {
    const known = this.list().runs.find(
      (run) => run.threadId === request.threadId,
    );
    if (known && request.target && request.target !== known.target)
      throw new Error(`This thread belongs to target "${known.target}"`);
    const target = request.target ?? known?.target ?? 'cloud';
    if (target === 'cloud' && (request.model || request.cwd || request.sandbox))
      throw new Error(
        'A cloud thread keeps its model and environment. resume accepts model, cwd and sandbox only for local threads',
      );
    return this.run(prompt, {
      ...request,
      target,
      cwd: request.cwd ?? (target === 'local' ? known?.cwd : undefined),
    });
  }

  private async run(prompt: string, options: Options): Promise<Run> {
    if (options.cwd) checkDirectory(options.cwd);
    if (options.model) await this.models.check(options.model, options.effort);
    if (this.closing) throw new Error('Server is shutting down');
    if (options.target === 'local') options.sandbox ??= 'read-only';
    ensureDirectory(this.root);
    const runId = randomUUID();
    const directory = join(this.root, runId);
    mkdirSync(directory, { mode: 0o700 });
    const run: Run = {
      ...options,
      runId,
      directory,
      ownerPid: process.pid,
      startedAt: new Date().toISOString(),
      status: 'running',
    };
    save(run);
    let child: ChildProcess;
    try {
      child = launch(directory, options);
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
          run.error = `Local CLI interrupted during server shutdown. ${interrupted[run.target]}`;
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
    child.stdin?.on('error', () => {}).end(prompt);
    return run;
  }

  status(runId: string): Run {
    const directory = join(this.root, runIdSchema.parse(runId));
    if (!existsSync(directory) || !lstatSync(directory).isDirectory())
      throw new Error('Unknown run: ' + runId);
    const run: Run = JSON.parse(textFile(join(directory, 'run.json')));
    run.directory = directory;
    // Runs saved before local runs existed have no target.
    run.target ??= 'cloud';
    if (run.status === 'running') {
      findThread(run);
      // Signal 0 only checks whether another MCP process still owns this run.
      if (
        !this.active.has(runId) &&
        (run.ownerPid === process.pid || !isAlive(run.ownerPid))
      ) {
        run.status = 'interrupted';
        run.error = `Lost contact with the local CLI. ${interrupted[run.target]}`;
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
