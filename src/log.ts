import { hostname } from 'node:os';
import { pino } from 'pino';

export const createLogger = (service: string, level: string) =>
  pino({
    level,
    base: { service, pod: hostname() },
    timestamp: pino.stdTimeFunctions.isoTime,
    // Customer text and credentials stay out of the logs, even if someone logs a whole object.
    redact: { paths: ['reason', '*.reason', 'password', '*.password', '*.authorization'], censor: '[hidden]' },
  });

export type Logger = ReturnType<typeof createLogger>;
