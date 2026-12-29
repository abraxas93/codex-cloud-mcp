import { execFile } from 'node:child_process';
import { sep } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';

const exec = promisify(execFile);

/** A PID alone can be reused. Together with the start time it is unique. */
export interface ProcessId {
  pid: number;
  startedAt: string;
}

interface Entry extends ProcessId {
  ppid: number;
  pgid: number;
}

async function list(): Promise<Map<number, Entry>> {
  const { stdout } = await exec(
    'ps',
    ['-axo', 'pid=,ppid=,pgid=,stat=,lstart='],
    {
      env: { PATH: process.env.PATH, LC_ALL: 'C', TZ: 'UTC' },
      maxBuffer: 16 * 1024 * 1024,
      timeout: 5000,
    },
  );
  const entries = new Map<number, Entry>();
  for (const line of stdout.split('\n')) {
    const [pid, ppid, pgid, stat, ...start] = line.trim().split(/\s+/);
    const time = new Date(start.join(' ') + ' UTC');
    // A zombie has ended and only waits for its parent.
    if (!pid || stat?.startsWith('Z') || Number.isNaN(time.getTime())) continue;
    entries.set(Number(pid), {
      pid: Number(pid),
      ppid: Number(ppid),
      pgid: Number(pgid),
      startedAt: time.toISOString(),
    });
  }
  return entries;
}

// Linux derives the start time from the uptime, so it can shift by a second.
function same(known: ProcessId, found?: ProcessId): boolean {
  return (
    found !== undefined &&
    Math.abs(Date.parse(known.startedAt) - Date.parse(found.startedAt)) <= 2000
  );
}

export async function identify(pid: number): Promise<ProcessId | undefined> {
  const found = (await list()).get(pid);
  return found && { pid, startedAt: found.startedAt };
}

export async function isRunning(id: ProcessId): Promise<boolean> {
  return same(id, (await list()).get(id.pid));
}

function signal(pid: number, name: NodeJS.Signals): void {
  try {
    process.kill(pid, name);
  } catch {
    // It ended in the meantime.
  }
}

/**
 * Ends a process that leads its own group, with everything it started. Codex
 * runs each command in a new process group, so one group signal is not enough.
 * Only descendants and their groups are touched, never processes by name.
 */
export async function terminate(
  root: ProcessId,
  graceMs = 4000,
): Promise<void> {
  const known = new Map<number, Entry>();
  // Adds new descendants and returns the known processes that still run.
  const refresh = async (): Promise<Entry[]> => {
    const all = await list();
    const self = all.get(process.pid)?.pgid;
    const leader = all.get(root.pid);
    if (leader && same(root, leader)) known.set(root.pid, leader);
    for (let size = -1; size !== known.size;) {
      size = known.size;
      const alive = (pid: number): boolean => {
        const entry = known.get(pid);
        return entry !== undefined && same(entry, all.get(pid));
      };
      const groups = new Set(
        [...known.values()]
          .filter((entry) => alive(entry.pid) && entry.pgid !== self)
          .map((entry) => entry.pgid),
      );
      for (const entry of all.values())
        if (
          !known.has(entry.pid) &&
          entry.pid !== process.pid &&
          (alive(entry.ppid) || groups.has(entry.pgid))
        )
          known.set(entry.pid, entry);
    }
    return [...known.values()].filter((entry) =>
      same(entry, all.get(entry.pid)),
    );
  };

  let alive = await refresh();
  if (!alive.some((entry) => entry.pid === root.pid)) return;
  // Codex ends its turn and its commands itself when it is interrupted.
  signal(-root.pid, 'SIGINT');
  const until = async (ms: number): Promise<boolean> => {
    const deadline = Date.now() + ms;
    do {
      await sleep(100);
      alive = await refresh();
    } while (alive.length > 0 && Date.now() < deadline);
    return alive.length === 0;
  };
  if (await until(graceMs)) return;
  for (const { pid } of alive) signal(pid, 'SIGTERM');
  if (await until(1000)) return;
  for (const { pid } of alive) signal(pid, 'SIGKILL');
  await until(1000);
}

/**
 * Processes that work inside a directory. A command can detach itself so that
 * nothing links it to Codex any more. Such a process is reported, not killed:
 * it could also belong to somebody else.
 */
export async function workingIn(directory: string): Promise<number[]> {
  const { stdout } = await exec(
    'lsof',
    ['-a', '-u', String(process.getuid?.()), '-d', 'cwd', '-Fpn'],
    { maxBuffer: 16 * 1024 * 1024, timeout: 5000 },
    // lsof exits with 1 when it cannot read some process.
  ).catch((error: { stdout?: string }) => ({ stdout: error.stdout ?? '' }));
  const pids: number[] = [];
  let pid = 0;
  for (const line of stdout.split('\n')) {
    if (line.startsWith('p')) pid = Number(line.slice(1));
    else if (line === 'n' + directory || line.startsWith('n' + directory + sep))
      pids.push(pid);
  }
  return pids;
}
