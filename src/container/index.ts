import { createLogger, type Logger } from '../logger.js';
import {
  ErrorService,
  CloudService,
  type IErrorService,
} from '../services/index.js';

export interface IContainer {
  logger: Logger;
  cloud: CloudService;
  errorService: IErrorService;
}

export default function createContainer(
  overrides: Partial<IContainer> = {},
): IContainer {
  const logger = overrides.logger ?? createLogger();
  return {
    logger,
    cloud: overrides.cloud ?? new CloudService(logger),
    errorService: overrides.errorService ?? new ErrorService(logger),
  };
}
