import { createLogger, type Logger } from '../logger.js';
import {
  ErrorService,
  EnvironmentService,
  ModelService,
  RunLimits,
  RunService,
  type IErrorService,
} from '../services/index.js';

export interface IContainer {
  logger: Logger;
  runs: RunService;
  models: ModelService;
  environments: EnvironmentService;
  errorService: IErrorService;
}

export default function createContainer(
  overrides: Partial<IContainer> = {},
): IContainer {
  const limits = new RunLimits();
  const logger = overrides.logger ?? createLogger();
  const models = overrides.models ?? new ModelService(limits.models);
  return {
    logger,
    models,
    runs: overrides.runs ?? new RunService(logger, models, limits),
    environments: overrides.environments ?? new EnvironmentService(),
    errorService: overrides.errorService ?? new ErrorService(logger),
  };
}
