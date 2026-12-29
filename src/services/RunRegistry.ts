import { createHash } from 'node:crypto';
import { mkdirSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { identify, isRunning } from './Processes.js';
import { ensureDirectory, runIdSchema, save, textFile } from './RunFiles.js';
import type { Run } from './RunFiles.js';
import type { RunLimits } from './RunLimits.js';
import { RunLock } from './RunLock.js';

export interface RequestId {
  requestKey: string;
  requestHash: string;
}

/** Identifies a request without storing its prompt. */
export function identifyRequest(
  requestKey: string | undefined,
  request: object,
): RequestId | undefined {
  if (!requestKey) return undefined;
  const fields = Object.entries(request)
    .filter(([, value]) => value !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : 1));
  const hash = createHash('sha256').update(JSON.stringify(fields));
  return { requestKey, requestHash: hash.digest('hex').slice(0, 32) };
}

/** What all MCP processes with the same run directory agree on. */
export class RunRegistry {
  readonly lock: RunLock;
  // Runs of this process from their reservation until they end.
  private readonly own = new Set<string>();

  constructor(
    private readonly root: string,
    private readonly limits: RunLimits,
  ) {
    this.lock = new RunLock(root);
  }

  /** Finds the run that an earlier call with the same key created. */
  find(id: RequestId | undefined): string | undefined {
    return id && this.match(this.saved(), id);
  }

  /**
   * Creates the run, or returns the ID of the run that already has its key.
   * Call it only while holding the lock.
   */
  async reserve(
    run: Run,
    id: RequestId | undefined,
  ): Promise<string | undefined> {
    const runs = this.saved();
    const existing = id && this.match(runs, id);
    if (existing) return existing;
    const active: Run[] = [];
    for (const other of runs)
      if (await this.occupiesSlot(other)) active.push(other);
    this.limits.checkSlots(active);
    mkdirSync(run.directory, { mode: 0o700 });
    save(run);
    this.own.add(run.runId);
    return undefined;
  }

  /** Resumes are saved before launch. Treat tied timestamps as ambiguous. */
  hasLaterRun(run: Run): boolean {
    return this.saved().some(
      (other) =>
        other.threadId === run.threadId &&
        other.runId !== run.runId &&
        other.startedAt >= run.startedAt,
    );
  }

  /** The run ended. */
  release(runId: string): void {
    this.own.delete(runId);
  }

  /** Forgets a run whose launch was not even attempted. */
  cancel(run: Run): void {
    this.release(run.runId);
    rmSync(run.directory, { recursive: true, force: true });
  }

  /** Whether the MCP process that started this run still looks after it. */
  async hasOwner(run: Run): Promise<boolean> {
    const { runId, ownerPid, ownerStartedAt, startedAt } = run;
    if (ownerPid === process.pid) return this.own.has(runId);
    if (!exists(ownerPid)) return false;
    try {
      if (ownerStartedAt)
        return await isRunning({ pid: ownerPid, startedAt: ownerStartedAt });
      const owner = await identify(ownerPid);
      // Older runs and runs that are just starting have no owner start time.
      // The system reuses PIDs, so a process that started after the run is a
      // different one. `ps` reports whole seconds.
      return (
        owner !== undefined &&
        Date.parse(owner.startedAt) <= Date.parse(startedAt) + 2000
      );
    } catch {
      // Without a suitable `ps`, the PID is all there is.
      return true;
    }
  }

  /** Codex can outlive a crashed MCP process and keep using the quota. */
  private async occupiesSlot(run: Run): Promise<boolean> {
    if (run.status !== 'running') return false;
    if (await this.hasOwner(run)) return true;
    if (!run.cli) return false;
    const { pid } = run.cli;
    return isRunning(run.cli).catch(() => exists(pid));
  }

  private match(runs: Run[], id: RequestId): string | undefined {
    const run = runs.find((other) => other.requestKey === id.requestKey);
    if (run && run.requestHash !== id.requestHash)
      throw new Error(
        `requestKey "${id.requestKey}" already belongs to run ${run.runId} with other parameters. No run was created. Use a new key for a new request`,
      );
    return run?.runId;
  }

  /** Metadata as saved. One damaged record must not block new runs. */
  private saved(): Run[] {
    ensureDirectory(this.root);
    return readdirSync(this.root, { withFileTypes: true }).flatMap((entry) => {
      if (!entry.isDirectory() || !runIdSchema.safeParse(entry.name).success)
        return [];
      try {
        const file = join(this.root, entry.name, 'run.json');
        return [JSON.parse(textFile(file)) as Run];
      } catch {
        return [];
      }
    });
  }
}

function exists(pid: number): boolean {
  try {
    // Signal 0 only checks whether the process exists.
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}
