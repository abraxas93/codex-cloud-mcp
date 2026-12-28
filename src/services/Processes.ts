import { execFileSync } from 'node:child_process';

function exists(pid: number): boolean {
  try {
    // Signal 0 only checks whether the process exists.
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** Start time in milliseconds, or undefined when `ps` cannot tell. */
function startOf(pid: number): number | undefined {
  try {
    const text = execFileSync('ps', ['-o', 'lstart=', '-p', String(pid)], {
      encoding: 'utf8',
      env: { ...process.env, LC_ALL: 'C', TZ: 'UTC' },
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 2000,
    });
    const time = Date.parse(text.trim() + ' UTC');
    return Number.isNaN(time) ? undefined : time;
  } catch {
    // Some systems, such as Alpine, have a `ps` without start times.
    return undefined;
  }
}

/**
 * Whether the process that had this PID by `latestStart` still runs. The system
 * reuses PIDs, so a process that started later is a different one.
 */
export function isAlive(pid: number, latestStart: number): boolean {
  if (!exists(pid)) return false;
  const start = startOf(pid);
  // `ps` reports whole seconds, and Linux derives them from the boot time.
  return start === undefined || start <= latestStart + 2000;
}
