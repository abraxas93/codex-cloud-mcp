import { McpServer } from '@modelcontextprotocol/server';
import { SERVER_NAME, SERVER_VERSION } from './config/index.js';
import type { IContainer } from './container/index.js';
import { registerTools } from './tools/index.js';

/**
 * Builds a fresh server instance. The serving entry calls this once per
 * connection (stdio) or per request (HTTP), so keep it cheap and keep shared
 * state in the container, not in the instance.
 */
export function createServer(container: IContainer): McpServer {
  const server = new McpServer(
    { name: SERVER_NAME, version: SERVER_VERSION },
    {
      instructions:
        'Track local runs by runId. Resume a Codex Cloud conversation by threadId. Find an environment ID for start with environments.',
    },
  );

  registerTools(server, container);

  return server;
}
