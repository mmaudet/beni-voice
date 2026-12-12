import { readFile } from 'node:fs/promises';
import { basename } from 'node:path';

import { LOG_LEVELS, type LogLevel } from './adapters/json-logger.ts';
import {
  SESSION_LANGUAGES,
  type SessionLanguage,
  toSessionLanguage,
} from './conversation/language.ts';
import type { OutputTarget } from './conversation/ports.ts';
import { describeError } from './errors.ts';
import { isRecord } from './json.ts';

type OutputKind = OutputTarget['kind'];

const OUTPUT_KINDS = ['mac', 'robot'] as const satisfies readonly OutputKind[];

/** Where Beni speaks, with what the robot needs. */
export type OutputSettings =
  | { readonly kind: 'mac' }
  | {
      readonly kind: 'robot';
      /** Base URL of the oh-my-beni daemon's HTTP API. */
      readonly daemonUrl: string;
      /** The port, on 127.0.0.1, of beni-voice's TTS endpoint, where the daemon fetches audio. */
      readonly ttsPort: number;
    };

/** The OpenAI-compatible chat model that answers; its API key is in the macOS Keychain. */
export interface LlmSettings {
  /** Base URL of the API, such as https://ai-api.linagora.com/v1. */
  readonly baseUrl: string;
  readonly model: string;
}

export interface Config {
  readonly language: SessionLanguage;
  readonly transcriptionUrl: string;
  readonly llm: LlmSettings;
  readonly output: OutputSettings;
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
type Parsed<T extends string | number> = { readonly ok: true; readonly value: T } | Rejection;

type ParsedOutput =
  | { readonly ok: true; readonly value: OutputSettings }
  | { readonly ok: false; readonly errors: readonly string[] };

/** Reads a setting from the environment variable when it is set, else from the file's key. */
type SettingReader = (envName: string, key: string, value: unknown) => Setting;

/**
 * Reads the non-secret config file, then applies the environment overrides BENI_LANGUAGE,
 * BENI_TRANSCRIPTION_URL, BENI_LLM_BASE_URL, BENI_LLM_MODEL, BENI_OUTPUT, BENI_DAEMON_URL,
 * BENI_TTS_PORT and BENI_LOG_LEVEL.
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
  const setting: SettingReader = (envName, key, value) =>
    env[envName] === undefined
      ? { value, source: `"${key}" in ${fileName}` }
      : { value: env[envName], source: envName };
  const transcription = isRecord(file.transcription) ? file.transcription : {};
  const llm = isRecord(file.llm) ? file.llm : {};

  const language = parseLanguage(setting('BENI_LANGUAGE', 'language', file.language));
  const transcriptionUrl = parseHttpUrl(
    setting('BENI_TRANSCRIPTION_URL', 'transcription.url', transcription.url),
  );
  const llmBaseUrl = parseHttpUrl(setting('BENI_LLM_BASE_URL', 'llm.baseUrl', llm.baseUrl));
  const llmModel = parseModelName(setting('BENI_LLM_MODEL', 'llm.model', llm.model));
  const output = parseOutput(file, setting);
  const logLevel = parseLogLevel(setting('BENI_LOG_LEVEL', 'logLevel', file.logLevel));
  if (
    !language.ok ||
    !transcriptionUrl.ok ||
    !llmBaseUrl.ok ||
    !llmModel.ok ||
    !output.ok ||
    !logLevel.ok
  ) {
    const errors = [
      ...listRejection(language),
      ...listRejection(transcriptionUrl),
      ...listRejection(llmBaseUrl),
      ...listRejection(llmModel),
      ...(output.ok ? [] : output.errors),
      ...listRejection(logLevel),
    ];
    return { ok: false, errors };
  }
  return {
    ok: true,
    config: {
      language: language.value,
      transcriptionUrl: transcriptionUrl.value,
      llm: { baseUrl: llmBaseUrl.value, model: llmModel.value },
      output: output.value,
      logLevel: logLevel.value,
    },
  };
}

/** Where Beni speaks; the robot settings are only read for the robot. */
function parseOutput(
  file: Readonly<Record<string, unknown>>,
  setting: SettingReader,
): ParsedOutput {
  const kind = parseOutputKind(setting('BENI_OUTPUT', 'output', file.output));
  if (!kind.ok) {
    return { ok: false, errors: [kind.error] };
  }
  if (kind.value === 'mac') {
    return { ok: true, value: { kind: 'mac' } };
  }
  const robot = isRecord(file.robot) ? file.robot : {};
  const daemonUrl = parseHttpUrl(setting('BENI_DAEMON_URL', 'robot.daemonUrl', robot.daemonUrl));
  const ttsPort = parsePort(setting('BENI_TTS_PORT', 'robot.ttsPort', robot.ttsPort));
  if (!daemonUrl.ok || !ttsPort.ok) {
    return { ok: false, errors: [...listRejection(daemonUrl), ...listRejection(ttsPort)] };
  }
  return {
    ok: true,
    value: { kind: 'robot', daemonUrl: daemonUrl.value, ttsPort: ttsPort.value },
  };
}

function parseOutputKind(setting: Setting): Parsed<OutputKind> {
  const kind = OUTPUT_KINDS.find((candidate) => candidate === setting.value) ?? null;
  if (kind === null) {
    return makeRejection(
      setting,
      OUTPUT_KINDS.map((choice) => JSON.stringify(choice)).join(' or '),
    );
  }
  return { ok: true, value: kind };
}

/** A TCP port: a number in the config file, or digits in the environment. */
function parsePort(setting: Setting): Parsed<number> {
  const port =
    typeof setting.value === 'number'
      ? setting.value
      : typeof setting.value === 'string' && /^\d+$/.test(setting.value)
        ? Number(setting.value)
        : Number.NaN;
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    return makeRejection(setting, 'a port from 1 to 65535');
  }
  return { ok: true, value: port };
}

function listRejection(parsed: Parsed<string | number>): string[] {
  return parsed.ok ? [] : [parsed.error];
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

function parseModelName(setting: Setting): Parsed<string> {
  if (typeof setting.value !== 'string' || setting.value.trim() === '') {
    return makeRejection(setting, 'a model name');
  }
  return { ok: true, value: setting.value.trim() };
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
