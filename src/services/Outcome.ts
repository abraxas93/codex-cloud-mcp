import { createReadStream, existsSync, lstatSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { parseObject } from './AppServer.js';
import { textFile } from './RunFiles.js';

export interface TestResult {
  command: string;
  status: 'passed' | 'failed' | 'unknown';
  /**
   * `exit_code`: the recorded exit code of the command proves the status.
   * `claimed`: only the final message of Codex says so.
   * `none`: the command ran, but its exit code does not show the test result.
   */
  evidence: 'exit_code' | 'claimed' | 'none';
  exitCode?: number;
}

export type TestSummary = 'detected' | 'claimed_not_run' | 'unknown';

export interface Report {
  testSummary: TestSummary;
  /** How the turn ended, if the CLI reported it. */
  turn?: 'started' | 'completed' | 'failed';
  error?: string;
  /** Set when Codex ended its turn with a question. */
  question?: string;
  tests: TestResult[];
  answered: boolean;
}

/** Tells Codex how a run in a worktree works. The prompt stays untouched. */
export const writeInstructions = `You work in a separate Git worktree that was made for this task. You can write only here and in $TMPDIR. The .git directory is read-only and commands have no network access.
Do not commit, switch branches or push. Your changes are committed for you when you finish.
In your final message, add one line per check that you ran, exactly in this form: "TEST: passed <command>" or "TEST: failed <command>".
If you ran no checks, write "TEST: not run". Keep these report lines separate even when the user asks for a one-sentence summary.
If you cannot finish without an answer from the user, end your final message with one line: "QUESTION: <your question>".`;

export async function readReport(directory: string): Promise<Report> {
  const report: Report = { tests: [], testSummary: 'unknown', answered: false };
  const tests = new Map<string, TestResult>();
  let message: string | undefined;
  const lines = createInterface({
    input: createReadStream(join(directory, 'events.jsonl')),
  });
  for await (const text of lines) {
    // A CLI that was stopped can leave an incomplete last line.
    const event = parseObject(text);
    if (event?.type === 'turn.started') report.turn = 'started';
    if (event?.type === 'turn.completed') report.turn = 'completed';
    if (event?.type === 'turn.failed') {
      report.turn = 'failed';
      report.error = (event.error as { message?: string } | null)?.message;
    }
    const item = event?.item as Record<string, unknown> | undefined;
    if (event?.type !== 'item.completed' || !item) continue;
    if (item.type === 'agent_message' && typeof item.text === 'string')
      message = item.text;
    // `codex exec` prints the question as a message and never gets an answer.
    if (
      item.type === 'tool_call' &&
      String(item.tool).includes('request_user_input')
    )
      report.question = message ?? 'Codex asked a question. See the events';
    if (item.type === 'command_execution' && typeof item.command === 'string')
      for (const test of testsOf(item.command, item.exit_code)) {
        // The last result of a command counts.
        tests.delete(test.command);
        tests.set(test.command, test);
      }
  }

  const path = join(directory, 'result.md');
  const output = lstatSync(path, { throwIfNoEntry: false });
  if (output?.isFile() && output.size > 0) {
    report.answered = true;
    let final = '';
    try {
      final = textFile(path);
    } catch {
      // Too large to return. The claims in it are lost, not the file.
    }
    for (const { label, value } of markers(final)) {
      if (label === 'QUESTION') {
        report.question = value;
        continue;
      }
      if (/^not run[.!;,]?$/.test(value)) {
        report.testSummary = 'claimed_not_run';
        continue;
      }
      const match = /^(passed|failed)\s+(.+)$/.exec(value);
      if (!match) continue;
      const [, status, claimed] = match;
      const command = commandIn(claimed!.trim(), tests);
      const proven = tests.get(command);
      if (!proven || proven.evidence === 'none')
        tests.set(command, {
          ...proven,
          command,
          status: status as 'passed' | 'failed',
          evidence: 'claimed',
        });
    }
  }
  if (tests.size) report.testSummary = 'detected';
  report.tests = [...tests.values()].slice(-100);
  return report;
}

/** In bytes of JSON text, because that is how the answer is sent. */
const maxProgress = 200_000;

export interface Progress {
  partial: string;
  /** Older text was left out. All of it is in events.jsonl. */
  partialTruncated?: true;
}

/** What Codex wrote so far, for runs that have no final answer. */
export async function progressOf(directory: string): Promise<Progress> {
  const path = join(directory, 'events.jsonl');
  if (!existsSync(path)) return { partial: '' };
  let text = '';
  let truncated = false;
  for await (const line of createInterface({ input: createReadStream(path) })) {
    const event = parseObject(line);
    const item = event?.item as Record<string, unknown> | undefined;
    if (
      event?.type !== 'item.completed' ||
      item?.type !== 'agent_message' ||
      typeof item.text !== 'string'
    )
      continue;
    text += (text && '\n\n') + item.text;
    // The newest messages matter most. Every character needs at least a byte.
    if (text.length > 2 * maxProgress) {
      text = text.slice(-maxProgress);
      truncated = true;
    }
  }
  const partial = newest(text, maxProgress);
  truncated ||= partial.length < text.length;
  return { partial, ...(truncated && { partialTruncated: true }) };
}

/** The end of a text that fits into `limit` bytes of JSON, in whole characters. */
function newest(text: string, limit: number): string {
  let start = text.length;
  for (let bytes = 0; start > 0;) {
    const pair = start > 1 && text.codePointAt(start - 2)! > 0xffff;
    const next = start - (pair ? 2 : 1);
    bytes += Buffer.byteLength(JSON.stringify(text.slice(next, start))) - 2;
    if (bytes > limit) break;
    start = next;
  }
  return text.slice(start);
}

/** The command in a claim, without the punctuation of the sentence. */
function commandIn(claim: string, ran: Map<string, unknown>): string {
  const quoted = /^`([^`]+)`(?=$|[\s.!;,])/.exec(claim);
  if (quoted) return quoted[1]!;
  if (ran.has(claim)) return claim;
  // Keep a path at the end, as in `eslint .` or `go test ./...`.
  return claim.replace(/(?<=[^\s./])[.!;,]$/, '');
}

/** Accept report lines and sentence suffixes, skipping Markdown examples. */
function* markers(final: string): Generator<{ label: string; value: string }> {
  let fence: string | undefined;
  for (const raw of final.split(/\r?\n/)) {
    const line = raw.trim();
    if (fence) {
      if (
        line.startsWith(fence) &&
        !line.slice(fence.length).replaceAll(fence[0]!, '')
      )
        fence = undefined;
      continue;
    }
    fence = /^(`{3,}|~{3,})/.exec(line)?.[0];
    if (fence || line.startsWith('>')) continue;

    // Consume inline code before looking for markers inside it. Slice the
    // original text so a quoted command or filename keeps its formatting.
    const token =
      /`[^`]*`|(?:^[-* ]*|[.!?;,—]\s+)(?:\*\*)?(TEST|QUESTION):(?:\*\*)?/g;
    let label: string | undefined;
    let start = 0;
    for (const match of line.matchAll(token)) {
      if (!match[1]) continue;
      const value = line.slice(start, match.index).trim();
      if (label && value) yield { label, value };
      label = match[1];
      start = match.index + match[0].length;
    }
    const value = line.slice(start).trim();
    if (label && value) yield { label, value };
  }
}

const runners = [
  /^(npm|pnpm|yarn|bun)( --?\S+)*( run)?( --?\S+)* (t|tst|test|check|verify|lint|typecheck)([:-][\w:-]*)?(?![\w./:-])/,
  /^(vitest|jest|mocha|ava|pytest|tox|nox|rspec|phpunit|ctest|tsc|eslint)(?!\S)/,
  /^(cargo|go|dotnet|swift|deno|mix|gradle|mvn|make|just|bazel|\.\/gradlew)( \S+)*? (test|check|verify)(?![\w./])/,
  /^node( \S+)*? --test(?![\w-])/,
  /^python3? -m (pytest|unittest)(?!\S)/,
  // Only the script argument counts, never a later argument of another program.
  /^python(?:3(?:\.\d+)?)?\s+(?:-[Bu]\s+)*(?:[^\s]+\/)?(?:test(?:_[\w.-]+)?|[\w.-]+_test)\.py(?!\S)/,
];
const prefix =
  /^((\w+=\S*|time|npx|bunx|uvx|(pnpm|yarn|bundle|npm) exec( --)?|(uv|poetry) run) +)+/;

function isTest(command: string): boolean {
  const bare = command.replace(prefix, '');
  return runners.some((runner) => runner.test(bare));
}

/** The tests in one executed shell command and what its exit code proves. */
export function testsOf(command: string, exitCode: unknown): TestResult[] {
  const parts = split(unwrap(command));
  const code = typeof exitCode === 'number' ? exitCode : undefined;
  return parts.flatMap(({ text }, index): TestResult[] => {
    if (!isTest(text)) return [];
    const others = parts.filter((_, i) => i !== index);
    // Exit code 0 covers a test only if it ran and nothing after it could
    // replace its code, as in `npm test | tail` or `npm test; echo done`.
    const ran =
      !['||', '|'].includes(parts[index - 1]?.after ?? '') &&
      !parts
        .slice(0, index)
        .some((part) => /^(exit|exec|return)\b/.test(part.text));
    const kept = parts
      .slice(index)
      .every((part, i, rest) =>
        i === rest.length - 1 ? part.after === '' : part.after === '&&',
      );
    const alone = others.every((part) => /^cd( |$)/.test(part.text));
    if (ran && kept && code !== undefined && (code === 0 || alone))
      return [
        {
          command: text,
          status: code === 0 ? 'passed' : 'failed',
          evidence: 'exit_code',
          exitCode: code,
        },
      ];
    return [{ command: text, status: 'unknown', evidence: 'none' }];
  });
}

/** Codex records `/bin/bash -lc '<script>'`. Returns the script. */
function unwrap(command: string): string {
  const match = /^\S*sh +-\w*c +(.+)$/s.exec(command);
  if (!match) return command;
  let script = '';
  let quote = '';
  const word = match[1]!;
  for (let i = 0; i < word.length; i++) {
    const char = word[i]!;
    if (quote === "'") {
      if (char === "'") quote = '';
      else script += char;
    } else if (char === '\\' && (!quote || /["\\$`]/.test(word[i + 1] ?? ''))) {
      script += word[++i] ?? '';
    } else if (char === quote) quote = '';
    else if (!quote && (char === '"' || char === "'")) quote = char;
    else script += char;
  }
  return script;
}

/** `<<WORD` or `<<-WORD`, where quotes around the word are optional. */
const hereDocument = /<<(-?)[ \t]*(?:'([^'\n]+)'|"([^"\n]+)"|\\?([\w.-]+))/y;
const shell = /^(\S*\/)?(ba|da|k|z)?sh(?!\S)/;

/** The index after the text of a here-document, or `from` if it has no end. */
function skipText(
  script: string,
  from: number,
  { word, tabs }: { word: string; tabs: boolean },
): number {
  for (let start = from; start < script.length;) {
    const next = script.indexOf('\n', start);
    const end = next < 0 ? script.length : next;
    const line = script.slice(start, end);
    if ((tabs ? line.replace(/^\t+/, '') : line) === word)
      return Math.min(end + 1, script.length);
    start = end + 1;
  }
  return from;
}

/**
 * Splits a script at control operators outside quotes. The text of a
 * here-document is data and is left out, unless a shell runs it.
 */
function split(script: string): { text: string; after: string }[] {
  const parts: { text: string; after: string }[] = [];
  let text = '';
  let quote = '';
  let documents: { word: string; tabs: boolean }[] = [];
  const end = (after: string): void => {
    if (text.trim()) parts.push({ text: text.trim(), after });
    text = '';
  };
  for (let i = 0; i < script.length; i++) {
    const char = script[i]!;
    const pair = script.slice(i, i + 2);
    if (quote) {
      if (char === quote) quote = '';
      text += char;
    } else if (char === '\\') text += char + (script[++i] ?? '');
    else if (char === '"' || char === "'") {
      quote = char;
      text += char;
    } else if (script.startsWith('<<<', i)) {
      text += '<<<';
      i += 2;
    } else if (pair === '<<') {
      hereDocument.lastIndex = i;
      const match = hereDocument.exec(script);
      if (match && !shell.test(text.trim().replace(prefix, '')))
        documents.push({
          word: (match[2] ?? match[3] ?? match[4])!,
          tabs: match[1] === '-',
        });
      const operator = match?.[0] ?? pair;
      text += operator;
      i += operator.length - 1;
    } else if (pair === '&&' || pair === '||') {
      end(pair);
      i++;
    } else if (char === '&' && (/[<>]$/.test(text) || script[i + 1] === '>'))
      text += char; // A redirection such as 2>&1.
    else if (char === '\n') {
      end(';');
      // The texts start on the next line, in the order of their operators.
      let next = i + 1;
      for (const document of documents) next = skipText(script, next, document);
      documents = [];
      i = next - 1;
    } else if ('|;&'.includes(char)) end(char);
    else text += char;
  }
  end('');
  // A line break or `;` at the very end changes nothing.
  const last = parts.at(-1);
  if (last?.after === ';') last.after = '';
  return parts;
}
