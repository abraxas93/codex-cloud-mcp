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
        'start runs Codex in Codex Cloud by default, or on this computer with target "local". With sandbox "workspace-write" a local run edits its own Git worktree and branch. Use wait to get the outcome. Track either kind by runId, end it with stop and continue it by threadId with resume. Find model IDs with models and cloud environment IDs with environments.',
    },
  );

  registerTools(server, container);

  return server;
}
