import { readFile } from 'node:fs/promises';
import { basename } from 'node:path';

import { LOG_LEVELS, type LogLevel } from './adapters/json-logger.ts';
import type { BrainSettings } from './conversation/chat-brain.ts';
import type { ConversationSettings } from './conversation/conversation.ts';
import {
  SESSION_LANGUAGES,
  type SessionLanguage,
  toSessionLanguage,
  type VoicesByLanguage,
} from './conversation/language.ts';
import type { OutputTarget } from './conversation/ports.ts';
import type { QuestionSettings } from './conversation/question-listening.ts';
import { SOURCE_NAMES, type SourceName } from './conversation/sources.ts';
import { describeError } from './errors.ts';
import { isRecord } from './json.ts';
import { joinInEnglish } from './text.ts';

type OutputKind = OutputTarget['kind'];

const OUTPUT_KINDS = ['mac', 'robot'] as const satisfies readonly OutputKind[];

const INPUTS = ['robot', 'mac'] as const;

/** Which microphone Beni listens through: the robot's, or the Mac's. */
export type MicrophoneInput = (typeof INPUTS)[number];

/** Where Beni speaks, with what the robot needs. */
export type OutputSettings =
  | { readonly kind: 'mac' }
  | {
      readonly kind: 'robot';
      /** Base URL of nebi-cockpit's HTTP API, which drives the robot. */
      readonly cockpitUrl: string;
      /** The microphone that Beni listens through: the robot's by default, or the Mac's. */
      readonly input: MicrophoneInput;
      /**
       * Whether the robot has Beni's voice streamed to it as it renders, with a speaker of its own,
       * as the Mac's output has, and no budget for the answer's render. When it is off, the robot
       * speaks once the whole audio of each phrase is rendered, within a budget. The config file's
       * "robotStreaming" and BENI_ROBOT_STREAMING set it.
       */
      readonly streaming: boolean;
    };

/**
 * Whether Beni listens through the robot's microphone: with the robot's output, unless its input is
 * the Mac's. The Mac's output has no robot to listen through.
 */
export function listensThroughTheRobot(output: OutputSettings): boolean {
  return output.kind === 'robot' && output.input === 'robot';
}

/** The OpenAI-compatible chat model that answers; its API key is in the macOS Keychain. */
export interface LlmSettings {
  /** Base URL of the API, such as https://ai-api.linagora.com/v1. */
  readonly baseUrl: string;
  readonly model: string;
}

const VOICE_PROVIDERS = ['phonon', 'gradium', 'say'] as const;

export type VoiceProviderName = (typeof VOICE_PROVIDERS)[number];

/** The voice providers to try, in order, for each answer, with their voice in each language. */
export interface VoiceSettings {
  readonly order: readonly VoiceProviderName[];
  /** Base URL of Phonon's OpenAI-compatible API, such as http://127.0.0.1:8880/v1. */
  readonly phononUrl: string;
  /** Phonon's voice for French sessions: Phonon speaks only French here. */
  readonly phonon: Pick<VoicesByLanguage, 'fr'>;
  /** Base URL of Gradium's API, such as https://eu.api.gradium.ai/api. */
  readonly gradiumUrl: string;
  /** Gradium's voice id for each session language. */
  readonly gradium: VoicesByLanguage;
  /** The macOS say voice for each session language. */
  readonly say: VoicesByLanguage;
}

/** How the model may call Twake's tools in one turn. */
export interface ToolSettings {
  /** How many rounds of tool calls a turn may take, after which the model must answer. */
  readonly maxRounds: number;
  /** How long one tool call may take, after which Beni apologizes. */
  readonly timeoutMs: number;
}

/** What the model gets of the session's earlier questions and answers. */
export interface HistorySettings {
  /** How many of the session's last exchanges the model gets with each question; 0 for none. */
  readonly exchanges: number;
}

export interface Config {
  readonly language: SessionLanguage;
  /** The presenter's default city, which Beni takes for where the presenter is. */
  readonly place: string;
  readonly transcriptionUrl: string;
  readonly llm: LlmSettings;
  readonly voices: VoiceSettings;
  /** The sources that Beni reads: the servers of the others are not started. */
  readonly sources: readonly SourceName[];
  readonly tools: ToolSettings;
  readonly history: HistorySettings;
  readonly question: QuestionSettings;
  /**
   * Whether Beni listens for its wake word, "Hé Beni", as well as for the talk key. When it is off,
   * the microphone opens only for a question asked with the talk key.
   */
  readonly handsFree: boolean;
  /**
   * Whether Beni listens for a follow-up question, with no wake word, after each answer that it
   * says to its end, while hands-free listening is on. When it is off, Beni waits for its wake word
   * after each answer.
   */
  readonly followUps: boolean;
  /**
   * Whether Beni says a short cue, "Je t'écoute." or "I'm listening.", after "Hé Beni" when
   * nobody goes on speaking, before it listens to the question. When it is off, a wake-up begins
   * the question at once.
   */
  readonly listeningCue: boolean;
  readonly output: OutputSettings;
  readonly logLevel: LogLevel;
}

export type ConfigResult =
  | { readonly ok: true; readonly config: Config }
  | { readonly ok: false; readonly errors: readonly string[] };

type Env = Readonly<Record<string, string | undefined>>;

/** A setting from the environment when it is set there, otherwise from the config file. */
export interface Setting {
  readonly value: unknown;
  readonly source: string;
}

interface Rejection {
  readonly ok: false;
  readonly error: string;
}

/** A setting's checked value, or why it cannot be used. */
export type Parsed<T extends string | number> =
  { readonly ok: true; readonly value: T } | Rejection;

/** A group of settings' checked values, or why those that cannot be used cannot. */
type ParsedGroup<T extends object> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly errors: readonly string[] };

/** Reads a setting from the environment variable when it is set, else from the file's key. */
type SettingReader = (envName: string, key: string, value: unknown) => Setting;

/**
 * Reads the non-secret config file, then applies the environment overrides BENI_LANGUAGE,
 * BENI_PLACE, BENI_TRANSCRIPTION_URL, BENI_LLM_BASE_URL, BENI_LLM_MODEL, BENI_VOICES,
 * BENI_PHONON_URL, BENI_PHONON_VOICE_FR, BENI_GRADIUM_URL, BENI_GRADIUM_VOICE_FR,
 * BENI_GRADIUM_VOICE_EN, BENI_SAY_VOICE_FR, BENI_SAY_VOICE_EN, BENI_SOURCES,
 * BENI_TOOL_ROUNDS, BENI_TOOL_TIMEOUT_MS, BENI_HISTORY_EXCHANGES, BENI_QUESTION_SILENCE_MS,
 * BENI_QUESTION_NO_SPEECH_MS, BENI_QUESTION_LIMIT_MS, BENI_HANDS_FREE, BENI_FOLLOW_UPS,
 * BENI_LISTENING_CUE, BENI_ROBOT_STREAMING, BENI_OUTPUT, BENI_INPUT, BENI_COCKPIT_URL and
 * BENI_LOG_LEVEL.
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
  const place = parseName(setting('BENI_PLACE', 'place', file.place), 'a city name');
  const transcriptionUrl = parseHttpUrl(
    setting('BENI_TRANSCRIPTION_URL', 'transcription.url', transcription.url),
  );
  const llmBaseUrl = parseHttpUrl(setting('BENI_LLM_BASE_URL', 'llm.baseUrl', llm.baseUrl));
  const llmModel = parseName(setting('BENI_LLM_MODEL', 'llm.model', llm.model), 'a model name');
  const voices = parseVoices(file, setting);
  const sources = parseSources(setting('BENI_SOURCES', 'sources', file.sources));
  const tools = parseTools(file, setting);
  const history = parseHistory(file, setting);
  const question = parseQuestion(file, setting);
  const handsFree = parseSwitch(setting('BENI_HANDS_FREE', 'handsFree', file.handsFree));
  const followUps = parseSwitch(setting('BENI_FOLLOW_UPS', 'followUps', file.followUps));
  const listeningCue = parseSwitch(
    setting('BENI_LISTENING_CUE', 'listeningCue', file.listeningCue),
  );
  // The file holds the switch whatever the output is, and rejects a value that is neither "on" nor
  // "off" below, but only the robot's output carries it.
  const robotStreaming = parseSwitch(
    setting('BENI_ROBOT_STREAMING', 'robotStreaming', file.robotStreaming),
  );
  const output = parseOutput(file, setting, robotStreaming.ok && robotStreaming.value === 'on');
  const logLevel = parseLogLevel(setting('BENI_LOG_LEVEL', 'logLevel', file.logLevel));
  if (
    !language.ok ||
    !place.ok ||
    !transcriptionUrl.ok ||
    !llmBaseUrl.ok ||
    !llmModel.ok ||
    !voices.ok ||
    !sources.ok ||
    !tools.ok ||
    !history.ok ||
    !question.ok ||
    !handsFree.ok ||
    !followUps.ok ||
    !listeningCue.ok ||
    !robotStreaming.ok ||
    !output.ok ||
    !logLevel.ok
  ) {
    const errors = [
      ...listRejection(language),
      ...listRejection(place),
      ...listRejection(transcriptionUrl),
      ...listRejection(llmBaseUrl),
      ...listRejection(llmModel),
      ...(voices.ok ? [] : voices.errors),
      ...(sources.ok ? [] : [sources.error]),
      ...(tools.ok ? [] : tools.errors),
      ...(history.ok ? [] : history.errors),
      ...(question.ok ? [] : question.errors),
      ...listRejection(handsFree),
      ...listRejection(followUps),
      ...listRejection(listeningCue),
      ...listRejection(robotStreaming),
      ...(output.ok ? [] : output.errors),
      ...listRejection(logLevel),
    ];
    return { ok: false, errors };
  }
  return {
    ok: true,
    config: {
      language: language.value,
      place: place.value,
      transcriptionUrl: transcriptionUrl.value,
      llm: { baseUrl: llmBaseUrl.value, model: llmModel.value },
      voices: voices.value,
      sources: sources.value,
      tools: tools.value,
      history: history.value,
      question: question.value,
      handsFree: handsFree.value === 'on',
      followUps: followUps.value === 'on',
      listeningCue: listeningCue.value === 'on',
      output: output.value,
      logLevel: logLevel.value,
    },
  };
}

/**
 * What the conversation takes of the config, for the config's session language unless the caller
 * gives another, as the end-to-end tests do, and for the active sources of the config unless the
 * caller gives those that Beni reads, as the command does once their servers have started.
 */
export function makeConversationSettings(
  config: Config,
  language: SessionLanguage = config.language,
  sources: readonly SourceName[] = config.sources,
): ConversationSettings {
  return {
    language,
    historyExchanges: config.history.exchanges,
    sources,
    question: config.question,
    followUps: config.followUps,
    listeningCue: config.listeningCue,
    listensThroughTheRobot: listensThroughTheRobot(config.output),
  };
}

/**
 * What the brain takes of the config, for the config's session language unless the caller gives
 * another, as the end-to-end tests do.
 */
export function makeBrainSettings(
  config: Config,
  language: SessionLanguage = config.language,
): BrainSettings {
  return { language, place: config.place };
}

function parseTools(
  file: Readonly<Record<string, unknown>>,
  setting: SettingReader,
): ParsedGroup<ToolSettings> {
  const tools = isRecord(file.tools) ? file.tools : {};
  const maxRounds = parseWholeNumber(
    setting('BENI_TOOL_ROUNDS', 'tools.maxRounds', tools.maxRounds),
    { min: 1, max: 5, expected: 'a number of rounds from 1 to 5' },
  );
  const timeoutMs = parseWholeNumber(
    setting('BENI_TOOL_TIMEOUT_MS', 'tools.timeoutMs', tools.timeoutMs),
    { min: 1_000, max: 30_000, expected: 'a duration in milliseconds from 1000 to 30000' },
  );
  if (!maxRounds.ok || !timeoutMs.ok) {
    return { ok: false, errors: [...listRejection(maxRounds), ...listRejection(timeoutMs)] };
  }
  return { ok: true, value: { maxRounds: maxRounds.value, timeoutMs: timeoutMs.value } };
}

function parseHistory(
  file: Readonly<Record<string, unknown>>,
  setting: SettingReader,
): ParsedGroup<HistorySettings> {
  const history = isRecord(file.history) ? file.history : {};
  const exchanges = parseWholeNumber(
    setting('BENI_HISTORY_EXCHANGES', 'history.exchanges', history.exchanges),
    { min: 0, max: 100, expected: 'a number of exchanges from 0 to 100' },
  );
  return exchanges.ok
    ? { ok: true, value: { exchanges: exchanges.value } }
    : { ok: false, errors: [exchanges.error] };
}

/**
 * How a question ends. The wait for speech may not outlast the question, or the question would be
 * cut, and answered, before Beni gave up waiting.
 */
function parseQuestion(
  file: Readonly<Record<string, unknown>>,
  setting: SettingReader,
): ParsedGroup<QuestionSettings> {
  const question = isRecord(file.question) ? file.question : {};
  const silence = parseWholeNumber(
    setting('BENI_QUESTION_SILENCE_MS', 'question.silenceMs', question.silenceMs),
    { min: 100, max: 5_000, expected: 'a duration in milliseconds from 100 to 5000' },
  );
  const noSpeechSetting = setting(
    'BENI_QUESTION_NO_SPEECH_MS',
    'question.noSpeechMs',
    question.noSpeechMs,
  );
  const noSpeech = parseWholeNumber(noSpeechSetting, {
    min: 1_000,
    max: 30_000,
    expected: 'a duration in milliseconds from 1000 to 30000',
  });
  const limitSetting = setting('BENI_QUESTION_LIMIT_MS', 'question.limitMs', question.limitMs);
  const limit = parseWholeNumber(limitSetting, {
    min: 5_000,
    max: 120_000,
    expected: 'a duration in milliseconds from 5000 to 120000',
  });
  if (!silence.ok || !noSpeech.ok || !limit.ok) {
    return {
      ok: false,
      errors: [...listRejection(silence), ...listRejection(noSpeech), ...listRejection(limit)],
    };
  }
  if (noSpeech.value > limit.value) {
    return {
      ok: false,
      errors: [
        `${noSpeechSetting.source} must be at most ${limitSetting.source} ` +
          `(${String(limit.value)} ms), not ${String(noSpeech.value)}`,
      ],
    };
  }
  return {
    ok: true,
    value: { silenceMs: silence.value, noSpeechMs: noSpeech.value, limitMs: limit.value },
  };
}

function parseVoices(
  file: Readonly<Record<string, unknown>>,
  setting: SettingReader,
): ParsedGroup<VoiceSettings> {
  const voices = isRecord(file.voices) ? file.voices : {};
  const phonon = isRecord(voices.phonon) ? voices.phonon : {};
  const gradium = isRecord(voices.gradium) ? voices.gradium : {};
  const say = isRecord(voices.say) ? voices.say : {};
  const order = parseVoiceOrder(setting('BENI_VOICES', 'voices.order', voices.order));
  const phononUrl = parseHttpUrl(setting('BENI_PHONON_URL', 'voices.phonon.url', phonon.url));
  const gradiumUrl = parseHttpUrl(setting('BENI_GRADIUM_URL', 'voices.gradium.url', gradium.url));
  const parseVoice = (envName: string, key: string, value: unknown): Parsed<string> =>
    parseName(setting(envName, key, value), 'a voice name');
  const phononFr = parseVoice('BENI_PHONON_VOICE_FR', 'voices.phonon.fr', phonon.fr);
  const gradiumFr = parseVoice('BENI_GRADIUM_VOICE_FR', 'voices.gradium.fr', gradium.fr);
  const gradiumEn = parseVoice('BENI_GRADIUM_VOICE_EN', 'voices.gradium.en', gradium.en);
  const sayFr = parseVoice('BENI_SAY_VOICE_FR', 'voices.say.fr', say.fr);
  const sayEn = parseVoice('BENI_SAY_VOICE_EN', 'voices.say.en', say.en);
  if (
    !order.ok ||
    !phononUrl.ok ||
    !phononFr.ok ||
    !gradiumUrl.ok ||
    !gradiumFr.ok ||
    !gradiumEn.ok ||
    !sayFr.ok ||
    !sayEn.ok
  ) {
    return {
      ok: false,
      errors: [
        ...(order.ok ? [] : [order.error]),
        ...[phononUrl, phononFr, gradiumUrl, gradiumFr, gradiumEn, sayFr, sayEn].flatMap(
          listRejection,
        ),
      ],
    };
  }
  return {
    ok: true,
    value: {
      order: order.value,
      phononUrl: phononUrl.value,
      phonon: { fr: phononFr.value },
      gradiumUrl: gradiumUrl.value,
      gradium: { fr: gradiumFr.value, en: gradiumEn.value },
      say: { fr: sayFr.value, en: sayEn.value },
    },
  };
}

/** The providers in order: a list, or names separated by commas, as in the environment. */
function parseVoiceOrder(setting: Setting): ParsedChoices<VoiceProviderName> {
  return parseChoices(setting, VOICE_PROVIDERS, 'voice providers');
}

/**
 * The sources that Beni reads, as a list or as names separated by commas. None is allowed: Beni
 * then answers from what it knows.
 */
function parseSources(setting: Setting): ParsedChoices<SourceName> {
  return parseChoices(setting, SOURCE_NAMES, 'sources', { mayBeEmpty: true });
}

/** A list of names among some choices, each once, or why it cannot be used. */
type ParsedChoices<T extends string> =
  { readonly ok: true; readonly value: readonly T[] } | Rejection;

/**
 * The names of a list setting, each among the choices and none twice. An empty list holds none,
 * which only some settings allow.
 */
function parseChoices<T extends string>(
  setting: Setting,
  choices: readonly T[],
  noun: string,
  options: { readonly mayBeEmpty?: boolean } = {},
): ParsedChoices<T> {
  const names = normalizeToNames(setting.value);
  const chosen = (names ?? []).flatMap((name) => choices.filter((choice) => choice === name));
  if (
    names === null ||
    (chosen.length === 0 && options.mayBeEmpty !== true) ||
    chosen.length !== names.length ||
    new Set(chosen).size !== chosen.length
  ) {
    const among = joinInEnglish(choices.map((choice) => JSON.stringify(choice)));
    return makeRejection(setting, `a list of ${noun} among ${among}, each once`);
  }
  return { ok: true, value: chosen };
}

/**
 * The items of a list setting, or null when it is no list: a list, or names separated by commas,
 * as in the environment, where a blank string holds none.
 */
function normalizeToNames(value: unknown): readonly unknown[] | null {
  if (typeof value === 'string') {
    return value.trim() === '' ? [] : value.split(',').map((name) => name.trim());
  }
  return Array.isArray(value) ? (value as unknown[]) : null;
}

/**
 * Where Beni speaks; the robot settings are only read for the robot. The robot's streaming, which
 * the caller has read, is carried by the robot's output, and by no other.
 */
function parseOutput(
  file: Readonly<Record<string, unknown>>,
  setting: SettingReader,
  streaming: boolean,
): ParsedGroup<OutputSettings> {
  const kind = parseChoice(setting('BENI_OUTPUT', 'output', file.output), OUTPUT_KINDS);
  if (!kind.ok) {
    return { ok: false, errors: [kind.error] };
  }
  // The robot's microphone by default with the robot, and only with it.
  const inputSetting = setting('BENI_INPUT', 'input', file.input ?? kind.value);
  const input = parseChoice(inputSetting, INPUTS);
  if (!input.ok) {
    return { ok: false, errors: [input.error] };
  }
  if (kind.value === 'mac') {
    return input.value === 'mac'
      ? { ok: true, value: { kind: 'mac' } }
      : { ok: false, errors: [makeRejection(inputSetting, '"mac" with the Mac\'s output').error] };
  }
  const robot = isRecord(file.robot) ? file.robot : {};
  const cockpitUrl = parseHttpUrl(
    setting('BENI_COCKPIT_URL', 'robot.cockpitUrl', robot.cockpitUrl),
  );
  if (!cockpitUrl.ok) {
    return { ok: false, errors: [cockpitUrl.error] };
  }
  return {
    ok: true,
    value: { kind: 'robot', cockpitUrl: cockpitUrl.value, input: input.value, streaming },
  };
}

/** A setting that is on or off, as the file and the environment both write it: "on" or "off". */
function parseSwitch(setting: Setting): Parsed<'on' | 'off'> {
  if (setting.value !== 'on' && setting.value !== 'off') {
    return makeRejection(setting, '"on" or "off"');
  }
  return { ok: true, value: setting.value };
}

/** A setting that is one of the choices, as the file and the environment both write it. */
function parseChoice<Choice extends string>(
  setting: Setting,
  choices: readonly Choice[],
): Parsed<Choice> {
  const choice = choices.find((candidate) => candidate === setting.value) ?? null;
  if (choice === null) {
    return makeRejection(setting, choices.map((each) => JSON.stringify(each)).join(' or '));
  }
  return { ok: true, value: choice };
}

/** A whole number in a range: a number in the config file, or digits in the environment. */
export function parseWholeNumber(
  setting: Setting,
  range: { readonly min: number; readonly max: number; readonly expected: string },
): Parsed<number> {
  const value =
    typeof setting.value === 'number'
      ? setting.value
      : typeof setting.value === 'string' && /^\d+$/.test(setting.value)
        ? Number(setting.value)
        : Number.NaN;
  if (!Number.isInteger(value) || value < range.min || value > range.max) {
    return makeRejection(setting, range.expected);
  }
  return { ok: true, value };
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

/** A name, such as a model's or a voice's, which the error message calls what it is. */
function parseName(setting: Setting, expected: string): Parsed<string> {
  if (typeof setting.value !== 'string' || setting.value.trim() === '') {
    return makeRejection(setting, expected);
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
