import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { SERVER_NAME, SERVER_VERSION } from '../config/index.js';

const timeoutMs = 15_000;

/**
 * Sends one request to a short-lived `codex app-server` and returns its raw
 * result. `subject` names the wanted data in errors. Error messages must never
 * quote the CLI output: it can contain the login token.
 */
export function askAppServer(
  subject: string,
  method: string,
  params: object,
): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.env.CODEX_BIN || 'codex', ['app-server'], {
      cwd: process.env.CODEX_CWD || process.cwd(),
      stdio: ['pipe', 'pipe', 'ignore'],
    });
    const lines = createInterface({ input: child.stdout });
    const send = (message: object): void => {
      child.stdin.write(JSON.stringify(message) + '\n');
    };
    const finish = (settle: () => void): void => {
      clearTimeout(timer);
      lines.close();
      // The CLI exits when stdin closes. A signal alone could orphan the native
      // process behind the npm wrapper.
      child.stdin.end();
      const force = setTimeout(() => child.kill('SIGTERM'), 1500);
      child.once('close', () => clearTimeout(force));
      settle();
    };
    const fail = (message: string): void =>
      finish(() => reject(new Error(message)));
    const timer = setTimeout(
      () => fail(`Codex app-server did not report the ${subject} in time`),
      timeoutMs,
    );

    child.once('error', (error) =>
      fail(`Unable to run Codex. Check CODEX_BIN and CODEX_CWD. ${error}`),
    );
    child.once('close', () =>
      fail(`Codex app-server exited before reporting the ${subject}`),
    );
    // The CLI may exit before it reads the request. `close` reports that.
    child.stdin.on('error', () => {});

    lines.on('line', (line) => {
      const message = parseObject(line);
      if (message?.id !== 1 && message?.id !== 2) return;
      if (!('result' in message))
        return fail(`Codex app-server rejected the ${subject} request`);
      if (message.id === 1) {
        send({ method: 'initialized' });
        send({ id: 2, method, params });
        return;
      }
      finish(() => resolve(message.result));
    });

    send({
      id: 1,
      method: 'initialize',
      params: {
        clientInfo: { name: SERVER_NAME, title: null, version: SERVER_VERSION },
        capabilities: null,
      },
    });
  });
}

export function parseObject(text: string): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(text);
    return typeof value === 'object' && value !== null
      ? (value as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}
