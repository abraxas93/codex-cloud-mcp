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
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import type { Logger } from '../logger.js';
import type { ModelService, ThreadSettings } from './ModelService.js';
import {
  progressOf,
  readReport,
  writeInstructions,
  type Progress,
} from './Outcome.js';
import {
  identify,
  isRunning,
  terminate,
  workingIn,
  type ProcessId,
} from './Processes.js';
import {
  diagnostic,
  disconnected,
  ensureDirectory,
  environmentWarning,
  findThread,
  page,
  requestStop,
  runIdSchema,
  save,
  stopRequest,
  textFile,
  threadIsBusy,
  type Run,
  type Sandbox,
  type Target,
} from './RunFiles.js';
import { RunLimits } from './RunLimits.js';
import { identifyRequest, RunRegistry, type RequestId } from './RunRegistry.js';
import {
  createWorktree,
  discardWorktree,
  reuseWorktree,
  saveWork,
  type Worktree,
} from './Worktree.js';

export interface StartRequest {
  prompt: string;
  target?: Target;
  env?: string;
  cwd?: string;
  model?: string;
  effort?: string;
  sandbox?: Sandbox;
  /** Where the new branch of a workspace-write run starts. */
  base?: string;
  branch?: string;
  task?: string;
  requestKey?: string;
  maxMinutes?: number;
}

/** `reused` marks the run of an earlier call with the same requestKey. */
export type Submitted = Run & { reused?: true };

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
  | 'previousSettings'
  | 'sandbox'
  | 'worktree'
  | 'task'
  | 'maxMinutes'
  | 'addedToPrompt'
>;

/** `leftovers` are PIDs that still work in the worktree of a stopped run. */
export type StopResult = Run & { leftovers?: number[] };

// Codex may write only to the worktree and to a private temporary directory.
// The user configuration could add directories, MCP servers, plugins and rules
// that work outside of the sandbox, so these runs do not load it.
const isolation = [
  ...['--ignore-user-config', '--ignore-rules'],
  ...['--disable', 'apps', '--disable', 'plugins'],
  ...[
    'sandbox_workspace_write.writable_roots=[]',
    'sandbox_workspace_write.network_access=false',
    'sandbox_workspace_write.exclude_slash_tmp=true',
    'developer_instructions=' + JSON.stringify(writeInstructions),
  ].flatMap((entry) => ['-c', entry]),
];

function cliArguments(directory: string, options: Options): string[] {
  const { target, threadId, env, cwd, model, effort, sandbox } = options;
  const args = ['exec'];
  if (target === 'local') {
    // Always pass the sandbox, so config.toml or a resumed thread cannot widen
    // it. `never` stops Codex from asking to run a command outside of it.
    args.push('--sandbox', sandbox ?? 'read-only');
    args.push('-c', 'approval_policy="never"');
    if (sandbox === 'workspace-write') args.push(...isolation);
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

function launch(
  directory: string,
  options: Options,
  again = false,
): ChildProcess {
  // Child stdout/stderr go directly to disk, separate from the MCP transport.
  const streams: number[] = [];
  const env = { ...process.env };
  if (options.worktree) {
    env.TMPDIR = join(directory, 'tmp');
    mkdirSync(env.TMPDIR, { mode: 0o700 });
  }
  // An answer must come from this attempt.
  if (again) rmSync(join(directory, 'result.md'), { force: true });
  try {
    for (const file of ['events.jsonl', 'stderr.log']) {
      streams.push(openSync(join(directory, file), again ? 'w' : 'wx', 0o600));
    }
    return spawn(
      process.env.CODEX_BIN || 'codex',
      cliArguments(directory, options),
      {
        cwd: options.cwd ?? defaultCwd(),
        env,
        // A process group of its own, so that `stop` can end all of it.
        detached: true,
        stdio: ['pipe', ...streams],
      },
    );
  } finally {
    for (const fd of streams) closeSync(fd);
  }
}

interface Branch {
  base?: string;
  branch?: string;
}

function checkBranchOptions({
  sandbox,
  base,
  branch,
}: Omit<StartRequest, 'prompt'>): void {
  if ((base || branch) && sandbox !== 'workspace-write')
    throw new Error('base and branch apply only to sandbox "workspace-write"');
}

function contains(parent: string, path: string): boolean {
  if (!existsSync(path)) return false;
  const way = relative(parent, realpathSync(path));
  return !way.startsWith('..') && !isAbsolute(way);
}

function defaultCwd(): string {
  return process.env.CODEX_CWD || process.cwd();
}

function checkDirectory(path: string): void {
  if (!isAbsolute(path)) throw new Error('cwd must be an absolute path');
  if (!statSync(path, { throwIfNoEntry: false })?.isDirectory())
    throw new Error('cwd is not an existing directory: ' + path);
}

// Seen with CLI 0.180.0: an interrupted CLI passes the interrupt on to the
// cloud, but it prints nothing that would confirm it.
const cloudStopped =
  'Codex Cloud was asked to interrupt the turn, but the CLI does not confirm that. A command that already started there may still finish.';

/** Creates a lock file with the PID of its owner. A dead owner loses it. */
function acquire(path: string): boolean {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      writeFileSync(path, String(process.pid), { flag: 'wx', mode: 0o600 });
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      const owner = Number(readFileSync(path, 'utf8'));
      if (owner === process.pid || !owner || isAlive(owner)) return false;
      rmSync(path, { force: true });
    }
  }
  return false;
}

/**
 * Codex starts a thread before its saved environment is ready, in the parent
 * directory of the repositories. Some models give up or report no files.
 */
const environmentNote = `Note from codex-cloud-mcp: the cloud environment may still be starting. If it is reported as starting, pending or unavailable, wait and check again for up to two minutes before you give up. Repositories may be in subdirectories of the first working directory, so locate the one you need before you begin. If the environment is still not ready, stop and say so and do not guess the answer.`;

const lostConnection =
  'The connection to Codex Cloud was lost, but Codex may still be working there. Its messages so far are in `partial` of result.';

const howToContinue =
  'Call resume with this threadId and ask for the full final answer: the prompt is delivered when the current turn ends.';

const unknownThread =
  'The CLI did not report a threadId, so look for the task in Codex Cloud before you start it again.';

const threadBusy =
  'Codex still works on the previous turn of this thread. The prompt is sent again until that turn ends. This wait counts toward maxMinutes.';

const neverSent =
  'The prompt was never sent, because the thread was still busy. Its previous turn was not stopped.';

const interrupted: Record<Target, string> = {
  cloud: 'Check Codex Cloud before retrying.',
  local:
    'The local task stopped. Resume its threadId if present, or start again.',
};

/** How the CLI ended. */
interface Exit {
  code: number | null;
  signal: NodeJS.Signals | null;
}

function hasAnswer(run: Run): boolean {
  return run.status === 'completed' || run.status === 'needs_input';
}

export class RunService {
  private readonly root = resolve(
    process.env.CODEX_CLOUD_DIR || join(homedir(), '.codex-cloud-mcp'),
  );
  private readonly active = new Map<string, ChildProcess>();
  // Runs that ended, but whose Git state and model are still being recorded.
  private readonly settling = new Map<string, Promise<void>>();
  // Runs between two attempts to reach a busy cloud thread.
  private readonly pausing = new Set<Promise<void>>();
  private readonly registry: RunRegistry;
  private closing = false;
  private self?: ProcessId;

  constructor(
    private readonly logger: Logger,
    private readonly models: ModelService,
    private readonly limits: RunLimits = new RunLimits(),
  ) {
    this.registry = new RunRegistry(this.root, limits);
  }

  async start({
    prompt,
    requestKey,
    ...request
  }: StartRequest): Promise<Submitted> {
    const target = request.target ?? 'cloud';
    if (target === 'cloud' && request.sandbox)
      throw new Error('sandbox applies only to target "local"');
    if (target === 'local' && request.env)
      throw new Error('env applies only to target "cloud"');
    checkBranchOptions(request);
    const cwd = request.cwd ?? defaultCwd();
    const id = identifyRequest(requestKey, { prompt, ...request, target, cwd });
    const existing = this.registry.find(id);
    if (existing) return this.reuse(existing);
    checkDirectory(cwd);
    if (request.model) {
      this.limits.checkModel(request.model);
      await this.models.check(request.model, request.effort);
    } else {
      if (
        request.sandbox === 'workspace-write' ||
        (target === 'local' && this.limits.models)
      )
        Object.assign(request, await this.configuredSettings(request.effort));
      this.limits.checkModel(request.model);
    }
    return this.run(
      prompt,
      {
        ...request,
        target,
        cwd,
        // Goes last, so the task still opens the thread in the Codex app.
        addedToPrompt: request.env ? environmentNote : undefined,
      },
      id,
    );
  }

  /** Continues where the thread lives. The history knows that for own runs. */
  async resume({
    prompt,
    requestKey,
    ...request
  }: ResumeRequest): Promise<Submitted> {
    const id = identifyRequest(requestKey, { prompt, ...request });
    const existing = this.registry.find(id);
    if (existing) return this.reuse(existing);
    const history = (await this.history()).filter(
      (run) => run.threadId === request.threadId,
    );
    const known = history[0];
    // A rejected resume already has a threadId and the requested settings
    // on disk, even if the CLI never started a turn.
    const answered = history.filter(hasAnswer);
    if (known && request.target && request.target !== known.target)
      throw new Error(`This thread belongs to target "${known.target}"`);
    const target = request.target ?? known?.target ?? 'cloud';
    const task = request.task ?? known?.task;
    if (target === 'cloud' && (request.model || request.cwd || request.sandbox))
      throw new Error(
        'A cloud thread keeps its model and environment. resume accepts model, cwd and sandbox only for local threads',
      );
    checkBranchOptions(request);
    if (target === 'cloud') {
      // The cloud keeps both settings itself. Record them without sending them.
      // A turn that lost its connection had started, so its settings count.
      const accepted = history.filter(
        (run) => hasAnswer(run) || run.disconnected,
      );
      const inherited = {
        model: accepted.find((run) => run.model)?.model,
        effort: accepted.find((run) => run.effort)?.effort,
      };
      this.limits.checkModel(inherited.model);
      // A typo in the setting must fail here and not in the middle of a run.
      void this.limits.retryMs;
      // Codex may have to start the environment again, for example after a stop.
      const addedToPrompt = history.some((run) => run.env)
        ? environmentNote
        : undefined;
      return this.run(
        prompt,
        { ...request, target, task, addedToPrompt },
        id,
        inherited,
      );
    }
    const cwd = request.cwd ?? known?.cwd;
    if (cwd) checkDirectory(cwd);
    if (request.model) await this.models.check(request.model, request.effort);
    const settings = await this.localSettings(request, known, answered[0]);
    this.limits.checkModel(settings.model);
    // A thread keeps its branch, unless it now has to work somewhere else.
    const previous = history.find((run) => run.worktree)?.worktree;
    let worktree: Worktree | undefined;
    if (request.sandbox === 'workspace-write' && previous && cwd)
      if (contains(previous.path, cwd)) {
        if (request.base || request.branch)
          throw new Error(
            `This thread already has the branch ${previous.branch}. Omit base and branch, or pass another cwd`,
          );
        await this.checkIdle(previous);
        worktree = await reuseWorktree(previous);
      }
    return this.run(
      prompt,
      { ...request, ...settings, target, cwd, worktree, task },
      id,
    );
  }

  private async checkIdle(worktree: Worktree): Promise<void> {
    const busy = (await this.history()).find(
      (run) => run.status === 'running' && run.worktree?.path === worktree.path,
    );
    if (busy)
      throw new Error(`Run ${busy.runId} still works in ${worktree.path}`);
  }

  /** Write runs skip config.toml, so its model has to be passed on. */
  private async configuredSettings(effort?: string): Promise<ThreadSettings> {
    const configured = await this.models.configured();
    return {
      model: configured.model,
      effort: effort ?? configured.effort,
    };
  }

  /**
   * `codex exec resume` falls back to the default model of config.toml, not to
   * the model of the thread. So a local resume always names the model.
   * Codex reports the settings of the last turn, also if the API rejected it.
   */
  private async localSettings(
    { threadId, model, effort }: Omit<ResumeRequest, 'prompt'>,
    latest?: Run,
    known?: Run,
  ): Promise<Pick<Run, 'model' | 'effort' | 'previousSettings'>> {
    const rejected =
      latest?.status === 'failed' ? latest.previousSettings : undefined;
    if (model && effort) {
      // No need to ask Codex. The history is enough to undo a failure.
      const source = latest?.model ? latest : known;
      const previousSettings =
        rejected ??
        (source?.model
          ? { model: source.model, effort: source.effort }
          : undefined);
      return { model, effort, previousSettings };
    }
    let saved: ThreadSettings = {};
    try {
      const { updatedAt, ...current } = await this.models.ofThread(threadId);
      saved = current;
      // A later turn outside of this server has settings of its own.
      if (
        rejected &&
        !(
          updatedAt !== undefined &&
          latest?.finishedAt &&
          updatedAt * 1000 > Date.parse(latest.finishedAt)
        )
      )
        saved = rejected;
    } catch (error) {
      this.logger.warn('Cannot read thread settings', {
        threadId,
        error: String(error),
      });
      if (rejected) saved = rejected;
    }
    const previous = saved.model ?? known?.model;
    const selected = model ?? previous;
    if (!selected)
      throw new Error(
        'Cannot tell which model this thread used. Pass model to resume it',
      );
    // Codex can report either field independently. Only fill in a missing
    // effort from history when the previous model still matches.
    const inherited =
      saved.effort ?? (previous === known?.model ? known?.effort : undefined);
    const previousSettings =
      model || effort ? { model: previous, effort: inherited } : undefined;
    if (effort) return { model: selected, effort, previousSettings };
    const effortModel = saved.effort ? saved.model : known?.model;
    if (
      inherited &&
      (model || selected !== effortModel) &&
      !(await this.models.supports(selected, inherited))
    )
      return { model: selected, previousSettings };
    return { model: selected, effort: inherited, previousSettings };
  }

  private async reuse(runId: string): Promise<Submitted> {
    return { ...(await this.status(runId)), reused: true };
  }

  /** `inherited` settings are only recorded, not passed to the CLI. */
  private async run(
    prompt: string,
    { base, branch, ...options }: Options & Branch,
    id: RequestId | undefined,
    inherited: ThreadSettings = {},
  ): Promise<Submitted> {
    options.maxMinutes = this.limits.minutes(options.maxMinutes);
    if (options.target === 'local') options.sandbox ??= 'read-only';
    const runId = randomUUID();
    const directory = join(this.root, runId);
    const run: Run = {
      ...options,
      ...id,
      model: options.model ?? inherited.model,
      effort: options.effort ?? inherited.effort,
      runId,
      directory,
      ownerPid: process.pid,
      startedAt: new Date().toISOString(),
      status: 'running',
    };
    const existing = await this.registry.lock.hold(() =>
      this.registry.reserve(run, id),
    );
    if (existing) return this.reuse(existing);
    let created: Awaited<ReturnType<typeof createWorktree>> | undefined;
    try {
      if (options.sandbox === 'workspace-write' && !options.worktree)
        created = await createWorktree(
          options.cwd ?? defaultCwd(),
          join(this.root, 'worktrees', runId),
          branch ?? 'codex/' + runId.slice(0, 8),
          base,
        );
      // Nothing between this check and the launch lets a shutdown in.
      if (this.closing) throw new Error('Server is shutting down');
      Object.assign(options, created);
      Object.assign(run, created);
      save(run);
    } catch (error) {
      if (created) await discardWorktree(created.worktree);
      this.registry.cancel(run);
      throw error;
    }
    let child: ChildProcess;
    try {
      child = launch(directory, options);
      this.active.set(runId, child);
      await once(child, 'spawn');
    } catch (error) {
      this.active.delete(runId);
      this.registry.release(runId);
      // Codex never saw the request, so the same key may try again.
      delete run.requestKey;
      delete run.requestHash;
      if (created) {
        await discardWorktree(created.worktree);
        delete run.worktree;
      }
      run.status = 'failed';
      run.error = String(error);
      run.finishedAt = new Date().toISOString();
      save(run);
      throw new Error(
        `Unable to run Codex (${runId}). Check CODEX_BIN and CODEX_CWD. ${error}`,
        { cause: error },
      );
    }

    const cancelLimit = this.limitTime(run);
    const text = options.addedToPrompt
      ? `${prompt}\n\n${options.addedToPrompt}`
      : prompt;
    const end = (exit: Exit): void => {
      cancelLimit();
      this.settle(run, exit);
    };
    const follow = (current: ChildProcess): void => {
      current.on('error', (error) => {
        run.error = error.message;
      });
      current.once('close', (code, signal) => {
        // The CLI reports a refusal with exit code 1. A signal is no refusal.
        if (code === 1 && options.threadId && this.mustWait(run)) {
          const retried = this.retry(run, options, follow, end).finally(() =>
            this.pausing.delete(retried),
          );
          this.pausing.add(retried);
          return;
        }
        end({ code, signal });
      });
      // The CLI may close stdin early on authentication or argument errors.
      current.stdin?.on('error', () => {}).end(text);
    };
    follow(child);
    // A short run can end below. The answer still describes the start.
    const started = { ...run };
    // Without its identity the run works, but it cannot be stopped.
    try {
      run.cli = await identify(child.pid!);
      this.self ??= await identify(process.pid);
      run.ownerStartedAt = this.self?.startedAt;
    } catch (error) {
      this.logger.warn('Cannot identify the Codex process', {
        runId,
        error: String(error),
      });
    }
    // After the end, only the final state may be saved.
    if (run.status === 'running') save(run);
    return { ...started, cli: run.cli };
  }

  private settle(run: Run, exit: Exit): void {
    const { runId } = run;
    const finished = this.finish(run, exit)
      // After a failure here, the next status request tries again.
      .finally(() => {
        this.active.delete(runId);
        this.registry.release(runId);
      })
      .then(() => this.recordModel(run))
      .catch((error: unknown) => {
        this.logger.error('Cannot finalize run', {
          runId,
          error: String(error),
        });
      })
      .finally(() => this.settling.delete(runId));
    this.settling.set(runId, finished);
  }

  /** A cloud thread accepts no prompt while its previous turn still runs. */
  private mustWait({ target, directory }: Run): boolean {
    return (
      target === 'cloud' &&
      !this.closing &&
      !stopRequest(directory) &&
      threadIsBusy(directory)
    );
  }

  /** Starts the CLI again after a pause, unless the run was stopped. */
  private async retry(
    run: Run,
    options: Options,
    follow: (child: ChildProcess) => void,
    end: (exit: Exit) => void,
  ): Promise<void> {
    const { runId, directory } = run;
    let child: ChildProcess;
    try {
      run.waiting = true;
      run.warning = threadBusy;
      save(run);
      const next = Date.now() + this.limits.retryMs;
      while (Date.now() < next && !this.closing && !stopRequest(directory))
        await sleep(Math.min(250, this.limits.retryMs));
      if (this.closing || stopRequest(directory))
        return end({ code: 1, signal: null });
      child = launch(directory, options, true);
      this.active.set(runId, child);
      await once(child, 'spawn');
    } catch (error) {
      run.error = String(error);
      return end({ code: 1, signal: null });
    }
    follow(child);
    // The note stays on disk until `stop` can find the new process.
    const cli = await identify(child.pid!).catch(() => undefined);
    // After the end, only the final state may be saved.
    if (run.status !== 'running' || this.active.get(runId) !== child) return;
    run.cli = cli;
    delete run.waiting;
    delete run.warning;
    save(run);
    // A stop request that came during the launch found no process to end.
    if (run.cli && stopRequest(directory)) await terminate(run.cli, 10_000);
  }

  /** Stops the run when its time is up. Returns a function that cancels it. */
  private limitTime({ runId, maxMinutes }: Run): () => void {
    if (!maxMinutes) return () => {};
    const expire = (): void => {
      this.stop(runId, `Time limit of ${maxMinutes} min reached`).catch(
        (error: unknown) => {
          this.logger.error('Cannot stop a run at its time limit', {
            runId,
            error: String(error),
          });
          if (this.active.has(runId)) timer = setTimeout(expire, 5000);
        },
      );
    };
    let timer = setTimeout(expire, maxMinutes * 60_000);
    return () => clearTimeout(timer);
  }

  /** Saves the final state. `exit` is unknown after the owner was lost. */
  private async finish(run: Run, exit?: Exit): Promise<void> {
    const { runId, directory, worktree } = run;
    const report = await readReport(directory);
    const done =
      report.answered && (exit ? exit.code === 0 : report.turn === 'completed');
    const unsent = run.target === 'cloud' && threadIsBusy(directory);
    findThread(run);
    run.stop = stopRequest(directory);
    run.exitCode = exit?.code;
    // The note about a busy thread ends with the wait.
    delete run.warning;
    delete run.waiting;
    if (done) {
      run.status = report.question ? 'needs_input' : 'completed';
      run.question = report.question;
      run.warning =
        run.target === 'cloud' ? environmentWarning(directory) : undefined;
    } else if (run.stop) {
      run.status = 'stopped';
      if (run.target === 'cloud')
        run.warning = unsent ? neverSent : cloudStopped;
    } else if (
      run.target === 'cloud' &&
      report.turn === 'started' &&
      (!exit || exit.code === 1) &&
      disconnected(directory)
    ) {
      run.status = 'interrupted';
      run.disconnected = true;
      run.error = `${lostConnection} ${run.threadId ? howToContinue : unknownThread}`;
    } else if (exit ? this.closing : report.turn !== 'failed') {
      run.status = 'interrupted';
      run.error = unsent
        ? `The server ended during the wait. ${neverSent}`
        : `Local CLI interrupted during server shutdown. ${interrupted[run.target]}`;
    } else {
      run.status = 'failed';
      run.error =
        exit?.code === 0
          ? 'Codex exited without writing result.md'
          : `Codex exited (${exit?.signal ?? exit?.code ?? 'unknown code'}): ${report.error || diagnostic(directory) || run.error || 'see events.jsonl'}`;
    }
    run.outcome = { tests: report.tests, testSummary: report.testSummary };
    if (worktree)
      run.outcome.git = await saveWork(
        worktree,
        `Save the work of Codex run ${runId}\n\nStatus: ${run.status}`,
      );
    run.finishedAt = new Date().toISOString();
    save(run);
    rmSync(join(directory, 'tmp'), { recursive: true, force: true });
  }

  /**
   * Adds the model that Codex chose itself. The run is already saved, so a
   * failure or a shutdown here loses only this detail.
   */
  private async recordModel(run: Run): Promise<void> {
    const { runId, target, threadId } = run;
    if (!hasAnswer(run)) return;
    if (target !== 'local' || !threadId || this.closing) return;
    if (run.model && run.effort) return;
    try {
      const { model, effort, updatedAt } = await this.models.ofThread(threadId);
      // thread/read reports the current thread, which can already be on a
      // later turn in another MCP process or outside this run directory.
      if (
        updatedAt !== undefined &&
        run.finishedAt &&
        updatedAt * 1000 > Date.parse(run.finishedAt)
      )
        return;
      if (this.registry.hasLaterRun(run)) return;
      run.model ??= model;
      if (run.model === model) run.effort ??= effort;
      save(run);
    } catch (error) {
      this.logger.warn('Cannot record the model of a run', {
        runId,
        error: String(error),
      });
    }
  }

  async status(runId: string): Promise<Run> {
    await this.settling.get(runId);
    return this.load(runId);
  }

  private read(runId: string): Run {
    const directory = join(this.root, runIdSchema.parse(runId));
    if (!existsSync(directory) || !lstatSync(directory).isDirectory())
      throw new Error('Unknown run: ' + runId);
    const run: Run = JSON.parse(textFile(join(directory, 'run.json')));
    run.directory = directory;
    // Runs saved before local runs existed have no target.
    run.target ??= 'cloud';
    return run;
  }

  private async load(runId: string): Promise<Run> {
    const run = this.read(runId);
    if (run.status !== 'running') return run;
    findThread(run);
    if (await this.registry.hasOwner(run)) return run;
    // A waiting run has no process, so its record can be finished right away.
    if (!run.cli && run.waiting) return this.recover(run);
    if (!run.cli) {
      run.status = 'interrupted';
      run.error = `Lost contact with the local CLI. ${interrupted[run.target]}`;
      return run;
    }
    if (await isRunning(run.cli)) {
      run.warning =
        'The MCP server that started this run has ended, but Codex still works. The result is saved when somebody asks for the status after it finishes.';
      return run;
    }
    return this.recover(run);
  }

  /** Finishes a run whose server is gone. Only one server may do that. */
  private async recover(run: Run): Promise<Run> {
    const lock = join(run.directory, 'recovery.lock');
    if (!acquire(lock)) return run;
    try {
      // Another server may have finished it before this one got the lock.
      const current = this.read(run.runId);
      if (current.status !== 'running') return current;
      await this.finish(current);
      return current;
    } finally {
      rmSync(lock, { force: true });
    }
  }

  /** Ends a run, also one of another MCP server. Safe to repeat. */
  async stop(runId: string, reason?: string): Promise<StopResult> {
    let run = await this.status(runId);
    if (run.status !== 'running') return run;
    if (!run.cli && !run.waiting)
      throw new Error(
        'Cannot identify the Codex process of this run, so nothing was stopped. It was started by an older version of this server or has just started',
      );
    requestStop(run.directory, reason);
    // The cloud needs the CLI long enough to receive the interrupt.
    if (run.cli)
      await terminate(run.cli, run.target === 'cloud' ? 10_000 : 4000);
    const deadline = Date.now() + 20_000;
    while ((run = await this.status(runId)).status === 'running') {
      if (Date.now() > deadline)
        throw new Error(
          'Codex was told to stop, but its result is not saved yet. Check status',
        );
      await sleep(100);
    }
    const leftovers = run.worktree ? await workingIn(run.worktree.path) : [];
    return { ...run, ...(leftovers.length > 0 && { leftovers }) };
  }

  /** Returns when the run ends, or still `running` when the time is up. */
  async wait(
    runId: string,
    seconds: number,
    signal?: AbortSignal,
  ): Promise<Run> {
    const deadline = Date.now() + seconds * 1000;
    const pause = (limit: number): Promise<void> =>
      sleep(Math.max(0, Math.min(limit, deadline - Date.now())), undefined, {
        signal,
      });
    let run = await this.load(runId);
    while (run.status === 'running' && Date.now() < deadline) {
      await pause(500);
      run = await this.load(runId);
    }
    const settling = this.settling.get(runId);
    if (!settling) return run;
    await Promise.race([settling, pause(Infinity)]);
    return this.load(runId);
  }

  async list(task?: string): Promise<{ runs: Run[] }> {
    await Promise.all(this.settling.values());
    const text = task?.toLowerCase();
    const runs = await this.history();
    return {
      runs: text
        ? runs.filter((run) => run.task?.toLowerCase().includes(text))
        : runs,
    };
  }

  /** Saved runs, newest first. */
  private async history(): Promise<Run[]> {
    ensureDirectory(this.root);
    const runs: Run[] = [];
    for (const entry of readdirSync(this.root, { withFileTypes: true })) {
      if (!entry.isDirectory() || !runIdSchema.safeParse(entry.name).success)
        continue;
      if (existsSync(join(this.root, entry.name, 'run.json')))
        runs.push(await this.load(entry.name));
    }
    return runs.sort((a, b) => b.startedAt.localeCompare(a.startedAt));
  }

  async events(
    runId: string,
    offset = 0,
    limit = 50,
  ): Promise<ReturnType<typeof page>> {
    const run = await this.load(runId);
    return page(run.directory, offset, limit, run.status === 'running');
  }

  /** `partial` holds the messages of a run that has no final answer. */
  async result(
    runId: string,
  ): Promise<Run & { result: string | null } & Partial<Progress>> {
    const run = await this.status(runId);
    if (hasAnswer(run))
      return { ...run, result: textFile(join(run.directory, 'result.md')) };
    return { ...run, result: null, ...(await progressOf(run.directory)) };
  }

  async close(): Promise<void> {
    this.closing = true;
    await Promise.all(
      [...this.active].map(async ([runId, child]): Promise<void> => {
        const run = this.read(runId);
        const done = new Promise<void>((resolve) =>
          child.once('close', () => resolve()),
        );
        if (child.exitCode === null && child.signalCode === null) {
          if (run.target === 'local' && run.cli)
            await terminate(run.cli, 1000).catch(() => child.kill('SIGKILL'));
          else {
            child.kill('SIGTERM');
            setTimeout(() => child.kill('SIGKILL'), 1500).unref();
          }
          await done;
        }
      }),
    );
    // A pause ends at once and hands its run over to `settling`.
    await Promise.all(this.pausing);
    await Promise.all(this.settling.values());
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
