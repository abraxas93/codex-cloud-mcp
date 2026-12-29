import { defineConfig } from 'vitest/config';

// Every test starts real server processes, which is slow on a busy computer.
export default defineConfig({ test: { testTimeout: 30_000 } });
