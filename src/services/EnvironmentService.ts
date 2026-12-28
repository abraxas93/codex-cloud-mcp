import * as z from 'zod/v4';
import { readCodexLogin, type CodexLogin } from './CodexLogin.js';

// The catalog behind the environment picker in the Codex CLI. It is not a
// documented API: see codex-rs/cloud-client/src/environments.rs in openai/codex.
const catalogUrl =
  'https://codex-cloud-backend.chatgpt.com/v2/environment-configs';
const timeoutMs = 10_000;
const maxBytes = 1024 * 1024;
const defaultEnvironmentId = 'asenvcfg_base';

const scopes = ['user', 'workspace'] as const;

export interface CloudEnvironment {
  id: string;
  name: string;
  scope: (typeof scopes)[number];
}

const pageSchema = z.object({
  data: z.array(
    z.object({
      id: z.string(),
      name: z.string(),
      status: z.string(),
      latestReadyVersionId: z.string().nullish(),
    }),
  ),
  nextCursor: z.string().nullish(),
});
type Page = z.infer<typeof pageSchema>;

export class EnvironmentService {
  /** Saved environments that `start` accepts as `env`, personal ones first. */
  async list(): Promise<{ environments: CloudEnvironment[] }> {
    const login = await readCodexLogin();
    const signal = AbortSignal.timeout(timeoutMs);
    const found = new Map<string, CloudEnvironment>();
    for (const scope of scopes) {
      for await (const { id, name } of entries(login, scope, signal)) {
        if (!found.has(id)) found.set(id, { id, name, scope });
      }
    }
    return { environments: [...found.values()] };
  }
}

async function* entries(
  login: CodexLogin,
  scope: string,
  signal: AbortSignal,
): AsyncGenerator<Page['data'][number]> {
  const seen = new Set<string>();
  let cursor: string | null | undefined;
  do {
    const url = new URL(catalogUrl);
    url.search = new URLSearchParams({
      scope,
      limit: '100',
      omitDraft: 'true',
      ...(cursor ? { cursor } : {}),
    }).toString();
    const page = await fetchPage(url, login, signal);
    yield* page.data.filter(isSelectable);
    cursor = page.nextCursor;
    if (cursor && seen.has(cursor))
      throw new Error('Codex Cloud repeated a page of environments');
    if (cursor) seen.add(cursor);
  } while (cursor);
}

// Hides the built-in default environment and entries that are archived or have
// no ready version. The CLI picker also hides `versionRevision` 1. Those entries
// can have a ready version, so list them too.
function isSelectable(entry: Page['data'][number]): boolean {
  return (
    Boolean(entry.latestReadyVersionId) &&
    ['ready', 'pending', 'failed'].includes(entry.status) &&
    entry.id !== '' &&
    entry.id !== defaultEnvironmentId &&
    entry.name.trim() !== ''
  );
}

async function fetchPage(
  url: URL,
  { token, accountId }: CodexLogin,
  signal: AbortSignal,
): Promise<Page> {
  let status: number;
  let body: string;
  try {
    const response = await fetch(url, {
      headers: {
        authorization: `Bearer ${token}`,
        'chatgpt-account-id': accountId,
        'x-openai-product-sku': 'codex',
      },
      // Never forward the token to another host.
      redirect: 'error',
      signal,
    });
    status = response.status;
    body = response.ok ? await readBounded(response) : '';
    if (!response.ok) await response.body?.cancel();
  } catch (error) {
    throw new Error(
      signal.aborted
        ? 'Codex Cloud did not return environments in time'
        : 'Unable to load environments from Codex Cloud',
      { cause: error },
    );
  }
  if (status === 401 || status === 403)
    throw new Error(
      `Codex Cloud rejected the login (HTTP ${status}). Run: codex login`,
    );
  if (status !== 200)
    throw new Error(`Codex Cloud returned HTTP ${status} for environments`);
  try {
    return pageSchema.parse(JSON.parse(body));
  } catch (error) {
    throw new Error('Codex Cloud returned an unknown environment format', {
      cause: error,
    });
  }
}

async function readBounded(response: Response): Promise<string> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of response.body ?? []) {
    size += chunk.length;
    if (size > maxBytes) throw new Error('Response exceeds 1 MiB');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}
