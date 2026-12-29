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
import type { ModelService, ThreadSettings } from './ModelService.js';
import {
  diagnostic,
  ensureDirectory,
  environmentWarning,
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
  | 'target'
  | 'threadId'
  | 'env'
  | 'cwd'
  | 'model'
  | 'effort'
  | 'sandbox'
  | 'addedToPrompt'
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

/**
 * Codex starts a thread before its saved environment is ready, in the parent
 * directory of the repositories. Some models give up or report no files.
 */
const environmentNote = `Note from codex-cloud-mcp: the cloud environment may still be starting. If it is reported as starting, pending or unavailable, wait and check again for up to two minutes before you give up. Repositories may be in subdirectories of the first working directory, so locate the one you need before you begin. If the environment is still not ready, stop and say so and do not guess the answer.`;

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
  // Runs that ended, but whose model is still being looked up.
  private readonly settling = new Map<string, Promise<void>>();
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
    const cwd = request.cwd ?? defaultCwd();
    checkDirectory(cwd);
    if (request.model) await this.models.check(request.model, request.effort);
    return this.run(prompt, {
      ...request,
      target,
      cwd,
      // Goes last, so the task still opens the thread in the Codex app.
      addedToPrompt: request.env ? environmentNote : undefined,
    });
  }

  /** Continues where the thread lives. The history knows that for own runs. */
  async resume({ prompt, ...request }: ResumeRequest): Promise<Run> {
    const history = this.history().filter(
      (run) => run.threadId === request.threadId,
    );
    const known = history[0];
    // A rejected resume already has a threadId and the requested settings
    // on disk, even if the CLI never started a turn.
    const completed = history.filter((run) => run.status === 'completed');
    if (known && request.target && request.target !== known.target)
      throw new Error(`This thread belongs to target "${known.target}"`);
    const target = request.target ?? known?.target ?? 'cloud';
    if (target === 'cloud' && (request.model || request.cwd || request.sandbox))
      throw new Error(
        'A cloud thread keeps its model and environment. resume accepts model, cwd and sandbox only for local threads',
      );
    if (target === 'cloud')
      // The cloud keeps both settings itself. Record them without sending them.
      return this.run(
        prompt,
        { ...request, target },
        {
          model: completed.find((run) => run.model)?.model,
          effort: completed.find((run) => run.effort)?.effort,
        },
      );
    const cwd = request.cwd ?? known?.cwd;
    if (cwd) checkDirectory(cwd);
    if (request.model) await this.models.check(request.model, request.effort);
    return this.run(prompt, {
      ...request,
      ...(await this.localSettings(request, completed[0])),
      target,
      cwd,
    });
  }

  /**
   * `codex exec resume` falls back to the default model of config.toml, not to
   * the model of the thread. So a local resume always names the model.
   */
  private async localSettings(
    { threadId, model, effort }: Omit<ResumeRequest, 'prompt'>,
    known?: Run,
  ): Promise<ThreadSettings> {
    if (model && effort) return { model, effort };
    let saved: ThreadSettings = {};
    try {
      saved = await this.models.ofThread(threadId);
    } catch (error) {
      this.logger.warn('Cannot read thread settings', {
        threadId,
        error: String(error),
      });
    }
    const previous = saved.model ?? known?.model;
    const selected = model ?? previous;
    if (!selected)
      throw new Error(
        'Cannot tell which model this thread used. Pass model to resume it',
      );
    if (effort) return { model: selected, effort };
    // Codex can report either field independently. Only fill in a missing
    // effort from history when the previous model still matches.
    const inherited =
      saved.effort ?? (previous === known?.model ? known?.effort : undefined);
    const effortModel = saved.effort ? saved.model : known?.model;
    if (
      inherited &&
      (model || selected !== effortModel) &&
      !(await this.models.supports(selected, inherited))
    )
      return { model: selected };
    return { model: selected, effort: inherited };
  }

  /** `inherited` settings are only recorded, not passed to the CLI. */
  private async run(
    prompt: string,
    options: Options,
    inherited: ThreadSettings = {},
  ): Promise<Run> {
    if (this.closing) throw new Error('Server is shutting down');
    if (options.target === 'local') options.sandbox ??= 'read-only';
    ensureDirectory(this.root);
    const runId = randomUUID();
    const directory = join(this.root, runId);
    mkdirSync(directory, { mode: 0o700 });
    const run: Run = {
      ...options,
      model: options.model ?? inherited.model,
      effort: options.effort ?? inherited.effort,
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
          if (output?.isFile() && output.size > 0) {
            run.status = 'completed';
            if (run.target === 'cloud')
              run.warning = environmentWarning(directory);
          } else run.error = 'Codex exited without writing result.md';
        }
        findThread(run);
        save(run);
        if (run.status === 'completed') this.settle(run);
      } catch (error) {
        this.logger.error('Cannot finalize run', {
          runId,
          error: String(error),
        });
      }
    });
    // The CLI may close stdin early on authentication or argument errors.
    child.stdin
      ?.on('error', () => {})
      .end(
        options.addedToPrompt
          ? `${prompt}\n\n${options.addedToPrompt}`
          : prompt,
      );
    return run;
  }

  /**
   * Adds the model that Codex chose itself. The run is already saved, so a
   * failure or a shutdown here loses only this detail.
   */
  private settle(run: Run): void {
    const { runId, target, threadId } = run;
    if (target !== 'local' || !threadId || this.closing) return;
    if (run.model && run.effort) return;
    const lookup = this.models
      .ofThread(threadId)
      .then(({ model, effort, updatedAt }) => {
        // thread/read describes the current thread. A second MCP process can
        // already have resumed it. Each run is saved before its CLI starts.
        if (
          updatedAt !== undefined &&
          run.finishedAt &&
          updatedAt * 1000 > Date.parse(run.finishedAt)
        )
          return;
        if (
          this.history().some(
            (other) =>
              other.threadId === threadId &&
              other.runId !== runId &&
              other.startedAt >= run.startedAt,
          )
        )
          return;
        run.model ??= model;
        if (run.model === model) run.effort ??= effort;
        save(run);
      })
      .catch((error: unknown) => {
        this.logger.warn('Cannot record the model of a run', {
          runId,
          error: String(error),
        });
      })
      .finally(() => this.settling.delete(runId));
    this.settling.set(runId, lookup);
  }

  async status(runId: string): Promise<Run> {
    await this.settling.get(runId);
    return this.load(runId);
  }

  private load(runId: string): Run {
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

  async list(): Promise<{ runs: Run[] }> {
    await Promise.all(this.settling.values());
    return { runs: this.history() };
  }

  /** Saved runs, newest first. */
  private history(): Run[] {
    ensureDirectory(this.root);
    const runs: Run[] = [];
    for (const entry of readdirSync(this.root, { withFileTypes: true })) {
      if (!entry.isDirectory() || !runIdSchema.safeParse(entry.name).success)
        continue;
      if (existsSync(join(this.root, entry.name, 'run.json')))
        runs.push(this.load(entry.name));
    }
    return runs.sort((a, b) => b.startedAt.localeCompare(a.startedAt));
  }

  events(runId: string, offset = 0, limit = 50): ReturnType<typeof page> {
    const run = this.load(runId);
    return page(run.directory, offset, limit, run.status === 'running');
  }

  async result(runId: string): Promise<Run & { result: string | null }> {
    const run = await this.status(runId);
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
