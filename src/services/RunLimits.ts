import type { Run } from './RunFiles.js';

const defaultMaxRuns = 4;
const defaultMaxMinutes = 120;

/** Limits come from the environment of each MCP process. */
export class RunLimits {
  /** Undefined means that every model is allowed. */
  readonly models: string[] | undefined;

  constructor(private readonly env: NodeJS.ProcessEnv = process.env) {
    const models = (env.CODEX_ALLOWED_MODELS ?? '')
      .split(',')
      .map((id) => id.trim())
      .filter(Boolean);
    this.models = models.length ? models : undefined;
  }

  /** Zero means no limit. A typo must not silently remove the limit. */
  get maxRuns(): number {
    const text = this.env.CODEX_MAX_RUNS?.trim();
    if (!text) return defaultMaxRuns;
    if (!/^\d{1,6}$/.test(text))
      throw new Error('CODEX_MAX_RUNS must be a whole number, 0 for no limit');
    return Number(text);
  }

  /** Time limit of one run in minutes, or undefined for none. */
  minutes(requested?: number): number | undefined {
    const text = this.env.CODEX_MAX_MINUTES?.trim();
    if (text && !/^\d{1,5}(\.\d+)?$/.test(text))
      throw new Error('CODEX_MAX_MINUTES must be a number, 0 for no limit');
    const limit = text ? Number(text) : defaultMaxMinutes;
    if (!limit) return requested;
    if (requested && requested > limit)
      throw new Error(
        `maxMinutes cannot exceed the server limit of ${limit}. No run was created`,
      );
    return requested ?? limit;
  }

  /** Pause between two attempts to reach a busy cloud thread. */
  get retryMs(): number {
    const seconds = Number(this.env.CODEX_RETRY_SECONDS?.trim() || 30);
    if (!(seconds > 0 && seconds <= 3600))
      throw new Error(
        'CODEX_RETRY_SECONDS must be a positive number up to 3600',
      );
    return seconds * 1000;
  }

  checkModel(model: string | undefined): void {
    if (!this.models) return;
    const allowed = `Allowed models: ${this.models.join(', ')}`;
    if (!model)
      throw new Error(
        `This server allows only some models, and the model of this run is unknown. Pass model where possible. ${allowed}`,
      );
    if (!this.models.includes(model))
      throw new Error(`Model "${model}" is not allowed here. ${allowed}`);
  }

  checkSlots(running: Run[]): void {
    const { maxRuns } = this;
    if (!maxRuns || running.length < maxRuns) return;
    const names = running.map(({ runId, task }) =>
      task ? `${runId} (${task})` : runId,
    );
    throw new Error(
      `${running.length} runs are active and the limit is ${maxRuns}. No run was created. Wait for one of them: ${names.join(', ')}`,
    );
  }
}
