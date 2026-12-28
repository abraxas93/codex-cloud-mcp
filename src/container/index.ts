import { createLogger, type Logger } from '../logger.js';
import {
  ErrorService,
  EnvironmentService,
  ModelService,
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
  const logger = overrides.logger ?? createLogger();
  const models = overrides.models ?? new ModelService();
  return {
    logger,
    models,
    runs: overrides.runs ?? new RunService(logger, models),
    environments: overrides.environments ?? new EnvironmentService(),
    errorService: overrides.errorService ?? new ErrorService(logger),
  };
}
