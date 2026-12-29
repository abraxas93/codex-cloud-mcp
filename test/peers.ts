import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach } from 'vitest';
import { call, client, connect, open } from './client.js';

type Peer = Awaited<ReturnType<typeof open>>;
const peers: Peer[] = [];
export const peer = async (env: Record<string, string> = {}): Promise<Peer> => {
  const opened = await open(undefined, env);
  peers.push(opened);
  return opened;
};
afterEach(async () => {
  await Promise.all(peers.splice(0).map((other) => other.client.close()));
});

export const restart = async (env: Record<string, string>): Promise<void> => {
  await client.close();
  await connect(undefined, env);
};
export const letFinish = (run: Record<string, unknown>): void =>
  writeFileSync(join(String(run.directory), 'continue'), '');
export const runCount = async (): Promise<number> =>
  ((await call('list')).runs as unknown[]).length;
