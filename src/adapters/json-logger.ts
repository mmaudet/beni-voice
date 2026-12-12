import type { LogFields, Logger } from '../conversation/ports.ts';

export const LOG_LEVELS = ['info', 'warn', 'error'] as const;

export type LogLevel = (typeof LOG_LEVELS)[number];

/** The conversation's logger, plus the error level. Logging cannot fail, so it returns nothing. */
export interface AppLogger extends Logger {
  error(event: string, fields?: LogFields): void;
}

export interface JsonLoggerOptions {
  /** The lowest level written. */
  readonly level: LogLevel;
  readonly output: NodeJS.WritableStream;
}

/** Writes one JSON object per line. Callers pass metadata only, never what was said. */
export function makeJsonLogger(options: JsonLoggerOptions): AppLogger {
  const write = (level: LogLevel, event: string, fields: LogFields = {}): void => {
    if (LOG_LEVELS.indexOf(level) < LOG_LEVELS.indexOf(options.level)) {
      return;
    }
    const record = { time: new Date().toISOString(), level, event, ...fields };
    options.output.write(`${JSON.stringify(record)}\n`);
  };
  return {
    info: (event, fields) => {
      write('info', event, fields);
    },
    warn: (event, fields) => {
      write('warn', event, fields);
    },
    error: (event, fields) => {
      write('error', event, fields);
    },
  };
}
