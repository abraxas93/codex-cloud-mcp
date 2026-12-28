import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import * as z from 'zod/v4';
import { SERVER_NAME, SERVER_VERSION } from '../config/index.js';

const timeoutMs = 15_000;

export interface CodexLogin {
  token: string;
  accountId: string;
}

const authStatus = z.object({
  authMethod: z.string().nullish(),
  authToken: z.string().nullish(),
});

/**
 * Asks the CLI for its ChatGPT login over `codex app-server`, so the CLI stays
 * the only reader of its credential store and refreshes the token when needed.
 * Error messages must never quote the CLI output: it contains the token.
 */
export async function readCodexLogin(): Promise<CodexLogin> {
  const { authMethod, authToken } = await requestAuthStatus();
  if (!authToken) {
    throw new Error(
      authMethod
        ? `Codex cannot share its "${authMethod}" login. Sign in with ChatGPT: codex login`
        : 'Codex is not signed in. Sign in with ChatGPT: codex login',
    );
  }
  const accountId = accountIdFrom(authToken);
  if (!accountId)
    throw new Error(
      'The Codex login has no ChatGPT account. Sign in with ChatGPT: codex login',
    );
  return { token: authToken, accountId };
}

function requestAuthStatus(): Promise<z.infer<typeof authStatus>> {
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
      () => fail('Codex app-server did not report the login in time'),
      timeoutMs,
    );

    child.once('error', (error) =>
      fail(`Unable to run Codex. Check CODEX_BIN and CODEX_CWD. ${error}`),
    );
    child.once('close', () =>
      fail('Codex app-server exited before reporting the login'),
    );
    // The CLI may exit before it reads the request. `close` reports that.
    child.stdin.on('error', () => {});

    lines.on('line', (line) => {
      const message = parse(line);
      if (message?.id !== 1 && message?.id !== 2) return;
      if (!('result' in message))
        return fail('Codex app-server rejected the login request');
      if (message.id === 1) {
        send({ method: 'initialized' });
        send({
          id: 2,
          method: 'getAuthStatus',
          params: { includeToken: true, refreshToken: false },
        });
        return;
      }
      const status = authStatus.safeParse(message.result);
      if (!status.success)
        return fail('Codex app-server returned an unknown login format');
      finish(() => resolve(status.data));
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

function parse(text: string): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(text);
    return typeof value === 'object' && value !== null
      ? (value as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

/** Reads the selected account from the access token without verifying it. */
function accountIdFrom(token: string): string | undefined {
  // Only header-safe tokens: fetch quotes an invalid header value in its error.
  if (!/^[\w-]+\.[\w-]+\.[\w-]+$/.test(token)) return undefined;
  const claims = parse(
    Buffer.from(token.split('.')[1] ?? '', 'base64url').toString(),
  );
  const auth = z
    .object({ chatgpt_account_id: z.string().regex(/^[\w-]+$/) })
    .safeParse(claims?.['https://api.openai.com/auth']);
  return auth.data?.chatgpt_account_id;
}
