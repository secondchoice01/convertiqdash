import pino from 'pino';
import { getConfig } from './config.js';

const cfg = getConfig();

export const logger = pino({
  level: cfg.LOG_LEVEL,
  transport:
    cfg.NODE_ENV === 'production'
      ? undefined
      : {
          target: 'pino-pretty',
          options: { colorize: true, translateTime: 'HH:MM:ss.l' },
        },
});

export function childLogger(bindings: Record<string, unknown>) {
  return logger.child(bindings);
}
