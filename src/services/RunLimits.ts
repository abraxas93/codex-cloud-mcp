import type { Run } from './RunFiles.js';

const defaultMaxRuns = 4;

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
