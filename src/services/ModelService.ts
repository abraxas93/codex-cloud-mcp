import * as z from 'zod/v4';
import { askAppServer } from './AppServer.js';

export interface CodexModel {
  id: string;
  name: string;
  description: string;
  efforts: string[];
  defaultEffort: string;
}

const listSchema = z.object({
  data: z.array(
    z.object({
      model: z.string(),
      displayName: z.string(),
      description: z.string(),
      hidden: z.boolean(),
      supportedReasoningEfforts: z.array(
        z.object({ reasoningEffort: z.string() }),
      ),
      defaultReasoningEffort: z.string(),
    }),
  ),
});

// `model` is null when Codex has no record. Older CLIs omit both fields.
const threadSchema = z.object({
  thread: z.object({
    model: z.string().nullish(),
    reasoningEffort: z.string().nullish(),
    updatedAt: z.number().nullish(),
  }),
});

const configSchema = z.object({
  config: z.object({
    model: z.string().nullish(),
    model_reasoning_effort: z.string().nullish(),
  }),
});

export interface ThreadSettings {
  model?: string;
  effort?: string;
}

export class ModelService {
  /** `allowed` hides the other models. */
  constructor(private readonly allowed?: string[]) {}

  /** Models that the Codex model picker shows for the current login. */
  async list(): Promise<{ models: CodexModel[] }> {
    const result = await askAppServer('models', 'model/list', { limit: 1000 });
    const parsed = listSchema.safeParse(result);
    if (!parsed.success)
      throw new Error('Codex app-server returned an unknown model format');
    return {
      models: parsed.data.data
        .filter(
          (entry) =>
            !entry.hidden && (this.allowed?.includes(entry.model) ?? true),
        )
        .map((entry) => ({
          id: entry.model,
          name: entry.displayName,
          description: entry.description,
          efforts: entry.supportedReasoningEfforts.map(
            (option) => option.reasoningEffort,
          ),
          defaultEffort: entry.defaultReasoningEffort,
        })),
    };
  }

  /**
   * Current local thread settings and last update time in Unix seconds.
   * Codex does not attribute these settings to a specific turn.
   */
  async ofThread(
    threadId: string,
  ): Promise<ThreadSettings & { updatedAt?: number }> {
    const result = await askAppServer('thread settings', 'thread/read', {
      threadId,
    });
    const parsed = threadSchema.safeParse(result);
    if (!parsed.success)
      throw new Error('Codex app-server returned an unknown thread format');
    const { model, reasoningEffort, updatedAt } = parsed.data.thread;
    return {
      model: model ?? undefined,
      effort: reasoningEffort ?? undefined,
      updatedAt: updatedAt ?? undefined,
    };
  }

  /** The defaults of config.toml, for runs that do not load that file. */
  async configured(): Promise<ThreadSettings> {
    const result = await askAppServer('configuration', 'config/read', {});
    const parsed = configSchema.safeParse(result);
    if (!parsed.success)
      throw new Error('Codex app-server returned an unknown config format');
    const { model, model_reasoning_effort } = parsed.data.config;
    return {
      model: model ?? undefined,
      effort: model_reasoning_effort ?? undefined,
    };
  }

  async supports(id: string, effort: string): Promise<boolean> {
    const { models } = await this.list();
    return models.some(
      (entry) => entry.id === id && entry.efforts.includes(effort),
    );
  }

  /** Fails before a run exists, so a typo cannot leave a failed run behind. */
  async check(id: string, effort?: string): Promise<void> {
    const { models } = await this.list();
    const model = models.find((entry) => entry.id === id);
    if (!model)
      throw new Error(
        `Unknown model "${id}". Available models: ${models.map((entry) => entry.id).join(', ')}`,
      );
    if (effort && !model.efforts.includes(effort))
      throw new Error(
        `Model "${id}" does not support effort "${effort}". Available levels: ${model.efforts.join(', ')}`,
      );
  }
}
