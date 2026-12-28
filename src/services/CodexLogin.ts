import * as z from 'zod/v4';
import { askAppServer, parseObject } from './AppServer.js';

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

async function requestAuthStatus(): Promise<z.infer<typeof authStatus>> {
  const result = await askAppServer('login', 'getAuthStatus', {
    includeToken: true,
    refreshToken: false,
  });
  const status = authStatus.safeParse(result);
  if (!status.success)
    throw new Error('Codex app-server returned an unknown login format');
  return status.data;
}

/** Reads the selected account from the access token without verifying it. */
function accountIdFrom(token: string): string | undefined {
  // Only header-safe tokens: fetch quotes an invalid header value in its error.
  if (!/^[\w-]+\.[\w-]+\.[\w-]+$/.test(token)) return undefined;
  const claims = parseObject(
    Buffer.from(token.split('.')[1] ?? '', 'base64url').toString(),
  );
  const auth = z
    .object({ chatgpt_account_id: z.string().regex(/^[\w-]+$/) })
    .safeParse(claims?.['https://api.openai.com/auth']);
  return auth.data?.chatgpt_account_id;
}
