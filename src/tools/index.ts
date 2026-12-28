import type { CallToolResult, McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod/v4';
import type { IContainer } from '../container/index.js';
import { runIdSchema, sandboxes, targets } from '../services/RunFiles.js';

const prompt = z.string().regex(/\S/);
// Workspace environment IDs look like `ws~asenvcfg_...`.
const id = z
  .string()
  .trim()
  .regex(/^[A-Za-z0-9][A-Za-z0-9_~-]{0,255}$/);
const effort = z
  .string()
  .regex(/^[a-z]+$/)
  .describe('Reasoning effort, such as low, medium or high. See `models`');
const model = z
  .string()
  .trim()
  .regex(/^[A-Za-z0-9][\w.:/-]{0,255}$/)
  .describe('Model ID from `models`. Default: the Codex setting');
const sandbox = z
  .enum(sandboxes)
  .describe(
    'Local only. read-only (default) blocks edits. workspace-write lets Codex edit files in cwd, which must be in a Git repository',
  );
const task = z
  .string()
  .trim()
  .regex(/^[^\r\n]{1,200}$/)
  .describe(
    'Which thread or task asks for this run, such as an ID and a title. Shown by status and list',
  );
const requestKey = z
  .string()
  .trim()
  .regex(/^[^\r\n]{1,200}$/)
  .describe(
    'Unique key of this request. A repeated call with the same key and parameters returns the first run with reused: true, in any state. Other parameters are an error',
  );
const run = z.strictObject({ runId: runIdSchema });
const readOnly = { readOnlyHint: true, openWorldHint: false };
const submit = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: false,
};

export function registerTools(
  server: McpServer,
  { runs, models, environments, errorService }: IContainer,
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
        'Start a Codex conversation in Codex Cloud, or on this computer with target "local". May consume quota. Poll status with the returned runId. A local run can also read files outside cwd: name other repositories by absolute path in the prompt.',
      inputSchema: z.strictObject({
        prompt,
        target: z
          .enum(targets)
          .describe('Where Codex works. Default: cloud')
          .optional(),
        env: id
          .describe(
            'Cloud only. Saved Codex Cloud environment ID from `environments`',
          )
          .optional(),
        cwd: z
          .string()
          .describe(
            'Absolute path to a local directory. Local runs work in it. Cloud runs without env use the GitHub repository of its origin remote. Default: CODEX_CWD or the server directory',
          )
          .optional(),
        model: model.optional(),
        effort: effort.optional(),
        sandbox: sandbox.optional(),
        task: task.optional(),
        requestKey: requestKey.optional(),
      }),
      annotations: submit,
    },
    (params) => call('start', () => runs.start(params)),
  );

  server.registerTool(
    'resume',
    {
      description:
        'Send another prompt to a Codex thread after its previous turn finishes. Creates a new run. May consume quota. The thread keeps its model and effort.',
      inputSchema: z.strictObject({
        prompt,
        threadId: z.uuid(),
        target: z
          .enum(targets)
          .describe(
            'Where the thread lives. Needed only for local threads that this server did not start',
          )
          .optional(),
        cwd: z
          .string()
          .describe('Local only. Default: the directory of the previous run')
          .optional(),
        model: model
          .describe(
            'Local only. Model ID from `models`. Default: the model of the thread',
          )
          .optional(),
        effort: effort
          .describe('Reasoning effort. Default: the effort of the thread')
          .optional(),
        sandbox: sandbox.optional(),
        task: task.optional(),
        requestKey: requestKey.optional(),
      }),
      annotations: submit,
    },
    (params) => call('resume', () => runs.resume(params)),
  );

  server.registerTool(
    'models',
    {
      description:
        'List models and reasoning efforts that Codex offers for the current login.',
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    () => call('models', () => models.list()),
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
      description: 'List saved cloud and local runs, newest first.',
      inputSchema: z.strictObject({
        task: task
          .describe('Only runs whose task contains this text, in any case')
          .optional(),
      }),
      annotations: readOnly,
    },
    ({ task }) => call('list', () => runs.list(task)),
  );

  server.registerTool(
    'status',
    {
      description:
        'Check a run and get its threadId once available. A finished local run names its model and effort. A cloud run names them only if they were passed to start or resume. If `warning` is present, read the result before you rely on completed. No `warning` does not prove that the cloud environment was available.',
      inputSchema: run,
      annotations: readOnly,
    },
    ({ runId }) => call('status', () => runs.status(runId)),
  );

  server.registerTool(
    'wait',
    {
      description:
        'Wait until a run ends and return its status, instead of polling status. If the time is up first, the answer still says running: call wait again. Waiting never affects the run.',
      inputSchema: run.extend({
        timeoutSeconds: z
          .number()
          .int()
          .min(1)
          .max(600)
          .describe(
            'Default: 45. Keep it below the tool call limit of your MCP client, often 60 seconds',
          )
          .optional(),
      }),
      annotations: readOnly,
    },
    ({ runId, timeoutSeconds = 45 }, { mcpReq }) =>
      call('wait', () => runs.wait(runId, timeoutSeconds, mcpReq.signal)),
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
      call('events', () => runs.events(runId, offset, limit)),
  );

  server.registerTool(
    'result',
    {
      description:
        'Get the exact final Markdown message for a completed run, or null with status and any error.',
      inputSchema: run,
      annotations: readOnly,
    },
    ({ runId }) => call('result', () => runs.result(runId)),
  );
}
