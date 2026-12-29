import { defineConfig } from 'vitest/config';

// Every test starts real server processes, which is slow on a busy computer.
// The hooks start and stop them too, and their default limit is 10 seconds.
export default defineConfig({
  test: { testTimeout: 120_000, hookTimeout: 120_000 },
});
