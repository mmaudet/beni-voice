import { readFile } from 'node:fs/promises';
import { basename } from 'node:path';

import { LOG_LEVELS, type LogLevel } from './adapters/json-logger.ts';
import {
  SESSION_LANGUAGES,
  type SessionLanguage,
  toSessionLanguage,
} from './conversation/language.ts';
import { describeError } from './errors.ts';

export interface Config {
  readonly language: SessionLanguage;
  readonly transcriptionUrl: string;
  readonly logLevel: LogLevel;
}

export type ConfigResult =
  | { readonly ok: true; readonly config: Config }
  | { readonly ok: false; readonly errors: readonly string[] };

type Env = Readonly<Record<string, string | undefined>>;

/** A setting from the environment when it is set there, otherwise from the config file. */
interface Setting {
  readonly value: unknown;
  readonly source: string;
}

interface Rejection {
  readonly ok: false;
  readonly error: string;
}

/** A setting's checked value, or why it cannot be used. */
type Parsed<T extends string> = { readonly ok: true; readonly value: T } | Rejection;

/**
 * Reads the non-secret config file, then applies the environment overrides
 * BENI_LANGUAGE, BENI_TRANSCRIPTION_URL and BENI_LOG_LEVEL.
 */
export async function fetchConfig(path: string, env: Env): Promise<ConfigResult> {
  let file: unknown;
  try {
    file = JSON.parse(await readFile(path, 'utf8'));
  } catch (error: unknown) {
    return { ok: false, errors: [`Cannot read the config file ${path}: ${describeError(error)}`] };
  }
  if (!isRecord(file)) {
    return { ok: false, errors: [`The config file ${path} must hold a JSON object`] };
  }
  const fileName = basename(path);
  const setting = (envName: string, key: string, value: unknown): Setting =>
    env[envName] === undefined
      ? { value, source: `"${key}" in ${fileName}` }
      : { value: env[envName], source: envName };
  const transcription = isRecord(file.transcription) ? file.transcription : {};

  const language = parseLanguage(setting('BENI_LANGUAGE', 'language', file.language));
  const transcriptionUrl = parseHttpUrl(
    setting('BENI_TRANSCRIPTION_URL', 'transcription.url', transcription.url),
  );
  const logLevel = parseLogLevel(setting('BENI_LOG_LEVEL', 'logLevel', file.logLevel));
  if (!language.ok || !transcriptionUrl.ok || !logLevel.ok) {
    const errors = [language, transcriptionUrl, logLevel].flatMap((parsed) =>
      parsed.ok ? [] : [parsed.error],
    );
    return { ok: false, errors };
  }
  return {
    ok: true,
    config: {
      language: language.value,
      transcriptionUrl: transcriptionUrl.value,
      logLevel: logLevel.value,
    },
  };
}

function parseLanguage(setting: Setting): Parsed<SessionLanguage> {
  const language = typeof setting.value === 'string' ? toSessionLanguage(setting.value) : null;
  if (language === null) {
    const choices = SESSION_LANGUAGES.map((choice) => JSON.stringify(choice));
    return makeRejection(setting, choices.join(' or '));
  }
  return { ok: true, value: language };
}

function parseHttpUrl(setting: Setting): Parsed<string> {
  const url = typeof setting.value === 'string' ? URL.parse(setting.value) : null;
  if (url === null || !['http:', 'https:'].includes(url.protocol)) {
    return makeRejection(setting, 'an http(s) URL');
  }
  return { ok: true, value: url.href };
}

function parseLogLevel(setting: Setting): Parsed<LogLevel> {
  const level = LOG_LEVELS.find((candidate) => candidate === setting.value) ?? null;
  if (level === null) {
    return makeRejection(setting, `one of ${LOG_LEVELS.join(', ')}`);
  }
  return { ok: true, value: level };
}

function makeRejection(setting: Setting, expected: string): Rejection {
  return {
    ok: false,
    error: `${setting.source} must be ${expected}, not ${JSON.stringify(setting.value)}`,
  };
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
