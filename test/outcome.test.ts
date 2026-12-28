import { expect, test } from 'vitest';
import { testsOf } from '../src/services/Outcome.js';

const summary = (command: string, code: number | null): string[] =>
  testsOf(command, code).map((t) => `${t.command}: ${t.status} ${t.evidence}`);

test('an exit code proves a test only when it belongs to the test', () => {
  for (const [command, code, expected] of [
    ['npm test', 0, ['npm test: passed exit_code']],
    ['npm test', 1, ['npm test: failed exit_code']],
    [`/bin/bash -lc 'npm test'`, 0, ['npm test: passed exit_code']],
    [
      `/bin/bash -lc "cd app && npx vitest run -t \\"a && b\\" 2>&1"`,
      1,
      ['npx vitest run -t "a && b" 2>&1: failed exit_code'],
    ],
    [
      'npm run lint && npm test',
      0,
      ['npm run lint: passed exit_code', 'npm test: passed exit_code'],
    ],
    // One of the two failed, but the code does not tell which one.
    [
      'npm run lint && npm test',
      1,
      ['npm run lint: unknown none', 'npm test: unknown none'],
    ],
    ['git status; npm test', 0, ['npm test: passed exit_code']],
    ['npm test | tail -5', 0, ['npm test: unknown none']],
    ['npm test; echo done', 0, ['npm test: unknown none']],
    ['npm test || true', 0, ['npm test: unknown none']],
    ['true || npm test', 0, ['npm test: unknown none']],
    ['exit 0; npm test', 0, ['npm test: unknown none']],
    ['npm test &', 0, ['npm test: unknown none']],
    ['npm test', null, ['npm test: unknown none']],
    ['CI=1 cargo test --all', 0, ['CI=1 cargo test --all: passed exit_code']],
    ['cat test/a.ts', 0, []],
    ['echo "npm test"', 0, []],
    ['npm run test-data/build', 0, []],
  ] as const)
    expect(summary(command, code), command).toEqual(expected);
});
