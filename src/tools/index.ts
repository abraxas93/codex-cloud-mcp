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
    'Local only. read-only (default) blocks edits. workspace-write lets Codex edit files in a new Git worktree on its own branch. The checkout in cwd, its branch and its uncommitted changes stay as they are, and Codex does not see those changes',
  );
const base = z
  .string()
  .trim()
  .regex(/^[^-\s][^\s]{0,255}$/)
  .describe(
    'With workspace-write only. Commit or branch that the new branch starts from. Default: HEAD of cwd',
  );
const branch = z
  .string()
  .trim()
  .regex(/^[^-\s][^\s]{0,255}$/)
  .describe(
    'With workspace-write only. Name of the new branch. Default: codex/<start of runId>',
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
const maxMinutes = z
  .number()
  .positive()
  .max(10_000)
  .describe(
    'Stop the run after this time. Default and upper limit: the server setting CODEX_MAX_MINUTES',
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
        'Start a Codex conversation in Codex Cloud, or on this computer with target "local". May consume quota. Call wait with the returned runId to get the outcome. A local run can also read files outside cwd: name other repositories by absolute path in the prompt. With sandbox "workspace-write" Codex edits a separate worktree, and its changes are committed there to a new branch. Nothing is pushed or merged.',
      inputSchema: z.strictObject({
        prompt,
        target: z
          .enum(targets)
          .describe('Where Codex works. Default: cloud')
          .optional(),
        env: id
          .describe(
            'Cloud only. Saved Codex Cloud environment ID from `environments`. The server adds a note to the prompt that asks Codex to wait for the environment and locate the repository. The run returns it as addedToPrompt',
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
        base: base.optional(),
        branch: branch.optional(),
        task: task.optional(),
        requestKey: requestKey.optional(),
        maxMinutes: maxMinutes.optional(),
      }),
      annotations: submit,
    },
    (params) => call('start', () => runs.start(params)),
  );

  server.registerTool(
    'resume',
    {
      description:
        'Send another prompt to a Codex thread after its previous turn finishes. If a cloud thread is still busy, the run fails with "thread already has an active turn" and the prompt is not sent: try again later with a new requestKey. Creates a new run. May consume quota. The thread keeps its model and effort. If it was started here with env, the note about waiting for the environment is added again, see addedToPrompt.',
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
        sandbox: sandbox
          .describe(
            'Local only, applies to this run. Default: read-only. workspace-write continues in the worktree of the thread, or creates one',
          )
          .optional(),
        base: base.optional(),
        branch: branch.optional(),
        task: task.optional(),
        requestKey: requestKey.optional(),
        maxMinutes: maxMinutes.optional(),
      }),
      annotations: submit,
    },
    (params) => call('resume', () => runs.resume(params)),
  );

  server.registerTool(
    'stop',
    {
      description:
        'Stop a running Codex task with every process it started. Changes made so far stay in its worktree and are committed to its branch. Returns the final state. Safe to repeat: a finished run is returned unchanged. A cloud turn is interrupted too, but Codex does not confirm that.',
      inputSchema: run.extend({
        reason: z
          .string()
          .max(500)
          .describe('Saved with the run as stop.reason')
          .optional(),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    ({ runId, reason }) => call('stop', () => runs.stop(runId, reason)),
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
        'Check a run and get its threadId once available. status is running, completed, needs_input (Codex ended with the question in `question`; answer with resume), failed, stopped or interrupted (the server lost the run). With `disconnected: true` the cloud connection was lost and Codex may still be working: read `partial` with result, then resume the thread and ask for the final answer. A finished run has `outcome`: tests, and for workspace-write the branch, commit and files from Git. Trust a test only if its evidence is exit_code. testSummary is detected, claimed_not_run (Codex says it ran no checks), or unknown. Empty tests alone prove nothing. A finished local run names its model and effort when known. A cloud run names them only if they were passed to start or resume. If `warning` is present, read the result before you rely on completed. No `warning` does not prove that the cloud environment was available.',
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
        'Get the exact final Markdown message for a run that is completed or needs input, or null with status and any error. Without a final answer, `partial` holds the messages that Codex wrote so far, or an empty string. They are progress notes, not a result. `partialTruncated: true` means that older messages were left out: they are in events.jsonl in `directory`.',
      inputSchema: run,
      annotations: readOnly,
    },
    ({ runId }) => call('result', () => runs.result(runId)),
  );
}
