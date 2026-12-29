import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as sleep } from 'node:timers/promises';
import { ensureDirectory } from './RunFiles.js';

const timeoutMs = 10_000;
const busy = 5; // SQLITE_BUSY

/**
 * A lock shared by every MCP process that uses the same run directory. SQLite
 * holds it as a file lock of the operating system, so it disappears together
 * with its process and never needs a cleanup after a crash.
 */
export class RunLock {
  constructor(private readonly root: string) {}

  /** Keep `action` short: it blocks new runs of every MCP process. */
  async hold<T>(action: () => Promise<T>): Promise<T> {
    const deadline = Date.now() + timeoutMs;
    ensureDirectory(this.root);
    const database = new DatabaseSync(join(this.root, 'lock.sqlite'), {
      timeout: 0,
    });
    try {
      while (!tryLock(database)) {
        if (Date.now() > deadline)
          throw new Error(
            'Another MCP process holds the run lock for too long. No run was created. Try again',
          );
        await sleep(20);
      }
      return await action();
    } finally {
      // Closing also releases the lock. Nothing is ever written.
      database.close();
    }
  }
}

function tryLock(database: DatabaseSync): boolean {
  try {
    database.exec('BEGIN EXCLUSIVE');
    return true;
  } catch (error) {
    if ((error as { errcode?: number }).errcode === busy) return false;
    throw error;
  }
}
