import { createHash } from 'node:crypto';
import { mkdirSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { isAlive } from './Processes.js';
import { ensureDirectory, runIdSchema, save, textFile } from './RunFiles.js';
import type { Run } from './RunFiles.js';
import type { RunLimits } from './RunLimits.js';
import { RunLock } from './RunLock.js';

export interface RequestId {
  requestKey: string;
  requestHash: string;
}

/** Identifies a request without storing its prompt. */
export function identify(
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
  reserve(run: Run, id: RequestId | undefined): string | undefined {
    const runs = this.saved();
    const existing = id && this.match(runs, id);
    if (existing) return existing;
    this.limits.checkSlots(runs.filter((other) => this.occupiesSlot(other)));
    mkdirSync(run.directory, { mode: 0o700 });
    save(run);
    this.own.add(run.runId);
    return undefined;
  }

  release(runId: string): void {
    this.own.delete(runId);
  }

  /** Whether the MCP process that started this run still looks after it. */
  hasOwner({ runId, ownerPid, startedAt }: Run): boolean {
    if (ownerPid === process.pid) return this.own.has(runId);
    return isAlive(ownerPid, Date.parse(startedAt));
  }

  /** Codex can outlive a crashed MCP process and keep using the quota. */
  private occupiesSlot(run: Run): boolean {
    if (run.status !== 'running') return false;
    if (this.hasOwner(run)) return true;
    return (
      run.codexPid !== undefined &&
      isAlive(run.codexPid, Date.parse(run.startedAt) + 10_000)
    );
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
