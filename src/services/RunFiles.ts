import { randomUUID } from 'node:crypto';
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import * as z from 'zod/v4';
import { parseObject } from './AppServer.js';
import type { TestResult, TestSummary } from './Outcome.js';
import type { ProcessId } from './Processes.js';
import type { GitOutcome, Worktree } from './Worktree.js';

export const runIdSchema = z.uuid();

export const targets = ['cloud', 'local'] as const;
export const sandboxes = ['read-only', 'workspace-write'] as const;
export type Target = (typeof targets)[number];
export type Sandbox = (typeof sandboxes)[number];

/** `running` is the only status that can still change. */
export type Status =
  | 'running'
  | 'completed'
  | 'needs_input'
  | 'failed'
  | 'stopped'
  | 'interrupted';

export interface Stop {
  requestedAt: string;
  reason?: string;
}

export interface Outcome {
  /** From Git. Only for runs with their own worktree. */
  git?: GitOutcome;
  tests: TestResult[];
  /** Missing on older runs. An empty tests array alone proves nothing. */
  testSummary?: TestSummary;
}

export interface Run {
  runId: string;
  directory: string;
  target: Target;
  threadId?: string;
  env?: string;
  cwd?: string;
  model?: string;
  effort?: string;
  /**
   * What the local thread used before `resume` was called with another model
   * or effort. Counts again if the run fails.
   */
  previousSettings?: { model?: string; effort?: string };
  sandbox?: Sandbox;
  /** Text that the server sent after the caller's prompt. */
  addedToPrompt?: string;
  startedAt: string;
  finishedAt?: string;
  status: Status;
  exitCode?: number | null;
  error?: string;
  warning?: string;
  /** The cloud stream broke off after the turn started. */
  disconnected?: true;
  /** The cloud thread is busy, so no Codex process runs at the moment. */
  waiting?: true;
  /** What Codex asked before it ended its turn with `needs_input`. */
  question?: string;
  worktree?: Worktree;
  outcome?: Outcome;
  stop?: Stop;
  /** The MCP server that started the run. */
  ownerPid: number;
  ownerStartedAt?: string;
  /** The Codex process. Missing in runs of versions before 3.3.0. */
  cli?: ProcessId;
  /** Which thread or task asked for the run. */
  task?: string;
  requestKey?: string;
  requestHash?: string;
  /** The server that started the run stops it after this time. */
  maxMinutes?: number;
}

export function save(run: Run): void {
  const path = join(run.directory, 'run.json');
  const temp = path + '.' + randomUUID();
  writeFileSync(temp, JSON.stringify(run), { flag: 'wx', mode: 0o600 });
  renameSync(temp, path);
}

export function ensureDirectory(path: string): void {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  if (!lstatSync(path).isDirectory())
    throw new Error('Unsafe directory: ' + path);
}

/** The first request wins. The server that owns the run reads it at the end. */
export function requestStop(directory: string, reason?: string): void {
  const stop: Stop = { requestedAt: new Date().toISOString(), reason };
  try {
    writeFileSync(join(directory, 'stop.json'), JSON.stringify(stop), {
      flag: 'wx',
      mode: 0o600,
    });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }
}

export function stopRequest(directory: string): Stop | undefined {
  try {
    return JSON.parse(textFile(join(directory, 'stop.json'))) as Stop;
  } catch {
    return undefined;
  }
}

// Use a server-owned directory and fixed filenames. Never follow file symlinks.
function read<T>(file: string, fn: (fd: number, size: number) => T): T {
  const fd = openSync(
    file,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) throw new Error('Expected regular file: ' + file);
    return fn(fd, stat.size);
  } finally {
    closeSync(fd);
  }
}

const maxBytes = 1024 * 1024;

export function textFile(path: string): string {
  return read(path, (fd, size) => {
    if (size > maxBytes)
      throw new Error(
        'File exceeds the MCP response limit. Read locally: ' + path,
      );
    return readFileSync(fd, 'utf8');
  });
}

export function diagnostic(directory: string, limit = 2048): string {
  return read(join(directory, 'stderr.log'), (fd, size) => {
    const buf = Buffer.alloc(Math.min(size, limit));
    readSync(fd, buf, 0, buf.length, size - buf.length);
    return buf.toString().trim();
  });
}

/**
 * Why the CLI gave up. It prints that as its last line with `Error:` and exits
 * with code 1. Warnings and earlier errors did not end it.
 */
function fatalError(directory: string): string {
  const lines = diagnostic(directory, maxBytes).split(/\r?\n/);
  return lines.findLast((line) => line.startsWith('Error: ')) ?? '';
}

/**
 * Seen with CLI 0.180.0: the CLI gives up when the stream breaks, but the turn
 * goes on in the cloud. Only stderr tells this from a real failure.
 */
export function disconnected(directory: string): boolean {
  return /stream disconnected|cloud stream ended/i.test(fatalError(directory));
}

/**
 * The CLI refused to send the prompt, so nothing reached the thread. Any sign
 * of a turn or an answer, even an unreadable event, speaks against that: the
 * prompt must never be sent twice.
 */
export function threadIsBusy(directory: string): boolean {
  if (!/thread already has an active turn/i.test(fatalError(directory)))
    return false;
  const file = (name: string): string => join(directory, name);
  if (lstatSync(file('result.md'), { throwIfNoEntry: false })?.size)
    return false;
  if (lstatSync(file('events.jsonl')).size > maxBytes) return false;
  return textFile(file('events.jsonl'))
    .split('\n')
    .filter((line) => line.trim())
    .every((line) => parseObject(line)?.type === 'thread.started');
}

interface Page {
  events: unknown[];
  nextOffset: number;
  hasMore: boolean;
}

// A byte cursor points to the next complete JSONL record. The CLI can be
// appending a partial UTF-8 sequence when an MCP client polls for new events.
export function page(
  directory: string,
  offset: number,
  limit: number,
  running: boolean,
): Page {
  return read(join(directory, 'events.jsonl'), (fd, size) => {
    if (offset > size) throw new Error('Offset exceeds events.jsonl size');
    const data = Buffer.alloc(Math.min(size - offset, maxBytes));
    readSync(fd, data, 0, data.length, offset);
    const events: unknown[] = [];
    let pos = 0;
    while (pos < data.length && events.length < limit) {
      let end = data.indexOf(10, pos);
      if (end < 0) {
        if (pos > 0 && data.length === maxBytes) break;
        if (data.length === maxBytes)
          throw new Error('Event exceeds 1 MiB. Read events.jsonl locally.');
        if (running)
          return { events, nextOffset: offset + pos, hasMore: false };
        end = data.length;
      }
      const line = data.toString('utf8', pos, end);
      try {
        if (line.trim()) events.push(JSON.parse(line));
      } catch (error) {
        // If the CLI stopped mid-write, keep prior records and skip only
        // the unterminated tail. Malformed complete lines still report errors.
        if (end !== data.length) throw error;
      }
      pos = Math.min(end + 1, data.length);
    }
    return { events, nextOffset: offset + pos, hasMore: offset + pos < size };
  });
}

/**
 * Codex Cloud can answer that the environment is unavailable and still end the
 * turn as a success: same events, exit code 0, empty stderr. Only the text
 * differs, so this is a hint for the caller and never a failed status.
 */
export function environmentWarning(directory: string): string | undefined {
  try {
    const { events, hasMore } = page(directory, 0, 10, false);
    const items = events
      .map(
        (event) => (event as { item?: { type?: string; text?: string } }).item,
      )
      .filter((item) => item !== undefined);
    const text = items[0]?.text;
    if (
      !hasMore &&
      items.length === 1 &&
      items[0]?.type === 'agent_message' &&
      typeof text === 'string' &&
      text.length <= 200 &&
      /\bselected environment is unavailable\b/i.test(text)
    )
      return 'The answer says that the cloud environment was unavailable, so the task may not have run. Codex reported no error. This is a guess from the answer text: read the result.';
  } catch {
    // A hint must not affect how the run is saved.
  }
  return undefined;
}

export function findThread(run: Run): void {
  if (run.threadId) return;
  try {
    // Cloud exec emits thread.started first, before TurnStart is confirmed.
    read(join(run.directory, 'events.jsonl'), (fd, size) => {
      const data = Buffer.alloc(Math.min(4096, size));
      readSync(fd, data);
      const first = JSON.parse(data.toString().split('\n', 1)[0] ?? '');
      if (
        first?.type === 'thread.started' &&
        typeof first.thread_id === 'string'
      )
        run.threadId = first.thread_id;
    });
  } catch {
    // The first line may be incomplete or missing on CLI failure.
  }
}
