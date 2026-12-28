import type { CallToolResult, McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod/v4';
import type { IContainer } from '../container/index.js';
import { runIdSchema } from '../services/RunFiles.js';

const prompt = z.string().regex(/\S/);
// Workspace environment IDs look like `ws~asenvcfg_...`.
const id = z
  .string()
  .trim()
  .regex(/^[A-Za-z0-9][A-Za-z0-9_~-]{0,255}$/);
const run = z.strictObject({ runId: runIdSchema });
const readOnly = { readOnlyHint: true, openWorldHint: false };
const submit = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: false,
};

export function registerTools(
  server: McpServer,
  { cloud, environments, errorService }: IContainer,
): void {
  async function call(
    operation: string,
    action: () => object,
  ): Promise<CallToolResult> {
    try {
      const result = await action();
      return {
        content: [{ type: 'text', text: JSON.stringify(result) }],
        structuredContent: { ...result },
      };
    } catch (error) {
      return errorService.toToolResult(error, { operation });
    }
  }

  server.registerTool(
    'start',
    {
      description:
        'Start a Codex Cloud conversation. May consume quota. Poll status with the returned local runId.',
      inputSchema: z.strictObject({
        prompt,
        env: id
          .describe('Saved Codex Cloud environment ID from `environments`')
          .optional(),
      }),
      annotations: submit,
    },
    (params) => call('start', () => cloud.start(params)),
  );

  server.registerTool(
    'resume',
    {
      description:
        'Send another prompt to a Codex Cloud thread after its previous turn finishes. Starts a new local run. May consume quota.',
      inputSchema: z.strictObject({ prompt, threadId: z.uuid() }),
      annotations: submit,
    },
    (params) => call('resume', () => cloud.start(params)),
  );

  server.registerTool(
    'environments',
    {
      description:
        'List saved Codex Cloud environments. Pass an id as env to start.',
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    () => call('environments', () => environments.list()),
  );

  server.registerTool(
    'list',
    {
      description: 'List local Codex Cloud runs, newest first.',
      annotations: readOnly,
    },
    () => call('list', () => cloud.list()),
  );

  server.registerTool(
    'status',
    {
      description:
        'Check a local run and get the cloud threadId once available.',
      inputSchema: run,
      annotations: readOnly,
    },
    ({ runId }) => call('status', () => cloud.status(runId)),
  );

  server.registerTool(
    'events',
    {
      description:
        'Read JSONL events. Pass nextOffset as the byte offset for the next page or poll.',
      inputSchema: run.extend({
        offset: z.number().int().nonnegative().optional(),
        limit: z.number().int().min(1).max(100).optional(),
      }),
      annotations: readOnly,
    },
    ({ runId, offset, limit }) =>
      call('events', () => cloud.events(runId, offset, limit)),
  );

  server.registerTool(
    'result',
    {
      description:
        'Get the exact final Markdown message for a completed run, or null with status and any error.',
      inputSchema: run,
      annotations: readOnly,
    },
    ({ runId }) => call('result', () => cloud.result(runId)),
  );
}
