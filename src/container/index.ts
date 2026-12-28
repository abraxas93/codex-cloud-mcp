import { createLogger, type Logger } from '../logger.js';
import {
  ErrorService,
  CloudService,
  EnvironmentService,
  type IErrorService,
} from '../services/index.js';

export interface IContainer {
  logger: Logger;
  cloud: CloudService;
  environments: EnvironmentService;
  errorService: IErrorService;
}

export default function createContainer(
  overrides: Partial<IContainer> = {},
): IContainer {
  const logger = overrides.logger ?? createLogger();
  return {
    logger,
    cloud: overrides.cloud ?? new CloudService(logger),
    environments: overrides.environments ?? new EnvironmentService(),
    errorService: overrides.errorService ?? new ErrorService(logger),
  };
}
