import { type ChildProcessWithoutNullStreams, spawn, spawnSync } from 'node:child_process';
import { accessSync, constants, mkdtempSync, statSync } from 'node:fs';
import { createServer } from 'node:net';
import { loadavg, tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { PassThrough } from 'node:stream';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { expect, inject } from 'vitest';

import { type FakeHttpServer, startFakeHttpServer } from '../adapters/fake-http-server.ts';
import { makeJsonLogger } from '../adapters/json-logger.ts';
import {
  fetchKeychainSecret,
  GRADIUM_API_KEY_ITEM,
  type KeychainItem,
  type KeychainSecret,
  LLM_API_KEY_ITEM,
} from '../adapters/keychain.ts';
import {
  startLivekitWakeWordDetector,
  WAKE_WORD_MODEL_PATH,
} from '../adapters/livekit-wake-word.ts';
import { makeOpenAiChatModel, type OpenAiChatModel } from '../adapters/openai-chat-model.ts';
import { runProcess } from '../adapters/processes.ts';
import { SILERO_MODEL_PATH } from '../adapters/silero-model.ts';
import { startSileroVoiceDetector } from '../adapters/silero-vad.ts';
import { SYSTEM_CLOCK } from '../adapters/system-clock.ts';
import { cutIntoFrames, findWakeWordSkipReason } from '../adapters/test-speech.ts';
import { type AudioFrame, FrameCutter, MICROPHONE_SAMPLE_RATE } from '../audio/frames.ts';
import { joinBytes } from '../audio/join-bytes.ts';
import { computeWavAudioMs, encodeWav, findWavPcm } from '../audio/wav.ts';
import { type Config, fetchConfig } from '../config.ts';
import { Conversation, type ConversationSettings } from '../conversation/conversation.ts';
import type { SessionLanguage, VoicesByLanguage } from '../conversation/language.ts';
import type {
  Brain,
  Logger,
  MemoryBroughtBack,
  Phase,
  Recorder,
  SilentInferenceWait,
  Speaker,
  Stage,
  TurnEvent,
  VoiceDetector,
  VoiceProvider,
  WakeWordDetector,
  WarmPeriod,
} from '../conversation/ports.ts';
import { SOURCE_NAMES, type SourceName } from '../conversation/sources.ts';
import { gatherSpeech } from '../conversation/speech.ts';
import { computeTextLength, SPOKEN_LIMITS } from '../conversation/spoken-answer.ts';
import { describeError } from '../errors.ts';
import { isRecord } from '../json.ts';

// What the end-to-end tests share.

/** The repository root, where beni-voice runs and finds its config file. */
export const ROOT = fileURLToPath(new URL('../..', import.meta.url));

const CONFIG_PATH = join(ROOT, 'beni-voice.config.json');

/** The sources whose servers the Twake launcher starts, which the tests of Twake read. */
export const TWAKE_SOURCE_NAMES = [
  'calendar',
  'mail',
  'chat',
] as const satisfies readonly SourceName[];

/** The name of every temporary folder a test makes, unlike those of beni-voice itself. */
export const TEST_TEMP_DIR_PREFIX = 'beni-voice-e2e-';

/** Well above beni-voice's own: the tests check what the model answers, not how fast. */
const ANSWER_TIMEOUT_MS = 20_000;

/** ffplay plays to SDL's dummy driver, so nothing is heard. */
export const SILENT_PLAYBACK: { readonly SDL_AUDIODRIVER: string } = { SDL_AUDIODRIVER: 'dummy' };

/**
 * The silence that ends a question in the command, the longest that the config accepts. The tests
 * that run the command end each question with Enter, while it listens to the Mac's real microphone:
 * with the default silence, a sound in the room that passes for speech would end the question
 * first, and that Enter would then stop the turn.
 */
const QUESTION_SILENCE_MS = '5000';

/**
 * The services and voices of the tests: the transcription service and the Phonon server that the
 * end-to-end setup started, or that BENI_TRANSCRIPTION_URL and BENI_PHONON_URL named, and Phonon's
 * voice from the config file, whatever BENI_PHONON_VOICE_FR says, as the tests' server has none of
 * the presenter's own voices. The sources are those of Twake, whatever the config file and
 * BENI_SOURCES say: these tests read Twake, and neither ask MET Norway for the weather nor need the
 * web's key, which have tests of their own. Follow-ups are off, whatever the config file and
 * BENI_FOLLOW_UPS say, so that Beni waits for its wake word after each answer, as the phases that
 * the tests expect do: the test of follow-ups turns them on in its own settings. The listening cue
 * is off too, whatever the config file and BENI_LISTENING_CUE say, so that a wake-up begins the
 * question at once, as the tests that wake Beni expect, with a pause after the phrase that is about
 * as long as the wait before the cue: the tests of the cue turn it on in their own settings.
 */
function makeTestServiceEnv(): NodeJS.ProcessEnv {
  return {
    BENI_TRANSCRIPTION_URL: inject('transcriptionUrl'),
    BENI_PHONON_URL: inject('phononUrl'),
    BENI_PHONON_VOICE_FR: undefined,
    BENI_SOURCES: TWAKE_SOURCE_NAMES.join(','),
    BENI_FOLLOW_UPS: 'off',
    BENI_LISTENING_CUE: 'off',
  };
}

/**
 * The config beni-voice would run with: its config file, with the environment's overrides, the
 * tests' services, and the overrides that the test gives for the run that it makes, such as the
 * robot's output.
 */
export async function fetchTestConfig(overrides: NodeJS.ProcessEnv = {}): Promise<Config> {
  return fetchValidConfig({ ...process.env, ...makeTestServiceEnv(), ...overrides });
}

/**
 * The voices that say speaks with, from the config file and the environment's BENI_SAY_VOICE_FR
 * and BENI_SAY_VOICE_EN. The setup of the tests reads them before the services of the tests exist,
 * so it takes no other setting from the environment: a value that the tests override anyway, such
 * as BENI_SOURCES, cannot fail it.
 */
export async function fetchSayVoices(
  env: NodeJS.ProcessEnv = process.env,
): Promise<VoicesByLanguage> {
  const config = await fetchValidConfig({
    BENI_SAY_VOICE_FR: env.BENI_SAY_VOICE_FR,
    BENI_SAY_VOICE_EN: env.BENI_SAY_VOICE_EN,
  });
  return config.voices.say;
}

async function fetchValidConfig(env: NodeJS.ProcessEnv): Promise<Config> {
  const loaded = await fetchConfig(CONFIG_PATH, env);
  if (!loaded.ok) {
    throw new Error(loaded.errors.join('\n'));
  }
  return loaded.config;
}

/** Gradium's key from the Keychain, for the tests that pay for its voice. */
export function fetchGradiumKey(): Promise<string> {
  return fetchTestKey(GRADIUM_API_KEY_ITEM, "Gradium's key");
}

/** The language model's key from the Keychain, for the tests that ask the real model. */
export function fetchLlmKey(): Promise<string> {
  return fetchTestKey(LLM_API_KEY_ITEM, "the language model's key");
}

/** A key from the Keychain, as beni-voice reads it. */
export async function fetchTestSecret(item: KeychainItem): Promise<KeychainSecret> {
  const session = new AbortController();
  try {
    return await fetchKeychainSecret(item, session.signal);
  } finally {
    session.abort();
  }
}

async function fetchTestKey(item: KeychainItem, what: string): Promise<string> {
  const secret = await fetchTestSecret(item);
  if (!secret.ok) {
    throw new Error(`this test needs ${what} in the Keychain: ${secret.error}`);
  }
  return secret.secret;
}

/** The real language model, which the tests wait for longer than beni-voice does. */
export function makeTestChatModel(config: Config, apiKey: string): OpenAiChatModel {
  return makeOpenAiChatModel({ ...config.llm, apiKey, timeoutMs: ANSWER_TIMEOUT_MS });
}

/**
 * What keeps an answer from reading as speech: more sentences or characters than Beni says,
 * markdown, links or several lines. The problems are named, never quoted, as the answer may tell
 * what the presenter's calendar holds.
 */
export function findSpeechProblems(answer: string): string[] {
  const { characters, sentences } = computeTextLength(answer);
  return [
    ...(sentences > SPOKEN_LIMITS.sentences ? [`${String(sentences)} sentences`] : []),
    ...(characters > SPOKEN_LIMITS.characters ? [`${String(characters)} characters`] : []),
    // What Beni says is on one line, where a list's dash or bullet follows a space.
    ...(/[*#_`[\]|]|(?:^|\s)[-•]\s/.test(answer) ? ['markdown'] : []),
    ...(/https?:|www\./i.test(answer) ? ['a link'] : []),
    ...(answer.includes('\n') ? ['more than one line'] : []),
  ];
}

/** The word that the transcription service has the model hear before a French question. */
export const PRIMER_WORD = /^\s*bonjour\b/i;

/** Words that start as Beni's name does, however the transcription spells it: Béni, Benny... */
export const BENI_NAME = /\bb[eéè]r?n/iu;

/** A brain that says the question back, for the tests of the voice chain around the brain. */
export const ECHO_BRAIN: Brain = {
  answer: (question) =>
    Promise.resolve({ ok: true, text: question, leftOut: null, toolUses: [], modelCalls: [] }),
};

/**
 * A voice detector that hears speech in every frame, so that a question ends only with the talk
 * key: for the tests that press it twice, around audio that may hold no speech at all.
 */
export const ALWAYS_SPEAKING: VoiceDetector = {
  start: () => ({ detect: () => Promise.resolve({ ok: true, activity: 'speech' }) }),
};

/** A brain that tells that it starts to read the calendar, then says the question back. */
export const CALENDAR_READING_BRAIN: Brain = {
  answer: (question, history, options) => {
    options?.onFirstRead?.('calendar');
    return ECHO_BRAIN.answer(question, history);
  },
};

/**
 * Starts a transcription service on a free port of 127.0.0.1 that hears the question in any
 * audio, for the tests of the command, which records the microphone, where nobody speaks.
 */
export function startFakeTranscription(question: string): Promise<FakeHttpServer> {
  return startFakeHttpServer({
    routes: {
      'GET /health': { status: 200, body: {} },
      'POST /warm': { status: 200, body: {} },
      'POST /v1/audio/transcriptions': { status: 200, body: { text: question } },
    },
  });
}

/** A private temporary folder for one test, which the test removes. */
export function makeTestTempDir(): string {
  return mkdtempSync(join(tmpdir(), TEST_TEMP_DIR_PREFIX));
}

/**
 * The PATH without the folders that hold the command, for a process that must not find it: nothing
 * on the machine moves. What else those folders hold is out of its reach too. The empty entries go
 * as well, as they stand for the current folder, which may hold the command.
 */
export function makePathWithout(command: string, path: string = process.env.PATH ?? ''): string {
  return path
    .split(delimiter)
    .filter((folder) => folder !== '' && !isRunnableFile(join(folder, command)))
    .join(delimiter);
}

function isRunnableFile(path: string): boolean {
  try {
    accessSync(path, constants.X_OK);
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

/**
 * A recorder that hands over the given questions in turn, in place of the microphone. Each is a
 * WAV as the microphone records it, 16 kHz mono 16-bit, which the recorder hands out as the
 * microphone does: the whole frames by the time it starts, so that a test that presses the talk key
 * twice in a row still gets the whole question, and what is left of the last one, padded with
 * zeros, as it stops. A question that is not as the microphone records it is refused at once, as
 * the model would hear it too slow or too fast.
 */
export function makeReplayRecorder(questions: readonly Uint8Array[]): Recorder {
  const pending = questions.map(getMicrophonePcm);
  return {
    start: (onFrame) => {
      const pcm = pending.shift();
      if (pcm === undefined) {
        return Promise.resolve({ ok: false, error: 'the test has no question left to replay' });
      }
      const cutter = new FrameCutter();
      for (const frame of cutter.push(pcm)) {
        onFrame(frame);
      }
      return Promise.resolve({
        ok: true,
        recording: {
          stop: () => {
            for (const frame of cutter.flush()) {
              onFrame(frame);
            }
            return Promise.resolve({ ok: true });
          },
          discard: () => Promise.resolve(),
        },
      });
    },
  };
}

/** A silence of the given length, as the microphone records it. */
export function makeSilentWav(durationMs: number): Uint8Array {
  const samples = Math.ceil((durationMs * MICROPHONE_SAMPLE_RATE) / 1000);
  return encodeWav(new Uint8Array(2 * samples), MICROPHONE_SAMPLE_RATE);
}

/** The sounds, each a WAV as the microphone records it, one after the other as one WAV. */
export function joinWavs(sounds: readonly Uint8Array[]): Uint8Array {
  return encodeWav(Buffer.concat(sounds.map(getMicrophonePcm)), MICROPHONE_SAMPLE_RATE);
}

/** The room before anyone speaks, and the pause that the presenter leaves after the wake phrase. */
export const LEAD_IN_MS = 500;
export const PAUSE_AFTER_PHRASE_MS = 500;

/** How much silence follows a question beyond the silence that ends it, as a presenter leaves. */
export const MARGIN_OF_SILENCE_MS = 1_000;

/**
 * The silence after the phrase that has Beni say its listening cue: it outlasts the 0.6 s after the
 * wake-up that Beni takes to decide on the cue, which the frames of the recording time, so the
 * replayed microphone, which hands them out faster than a microphone would, needs no more. Beni
 * ignores the voice detector's verdicts on the first 0.4 s of them, where the end of the phrase may
 * sound, and needs silence in the 0.2 s that are left.
 */
export const PAUSE_THAT_HAS_BENI_SAY_ITS_CUE_MS = 1_200;

/**
 * The silence that has the window of a follow-up given up: the 4.7 s that nobody may speak in it,
 * and a little more. The replayed microphone hands it out faster than a microphone would, so the
 * test does not wait for 4.7 s of the real clock.
 */
export const SILENCE_THAT_ENDS_THE_WINDOW_MS = 5_300;

/**
 * The real detectors of hands-free listening, Silero VAD and the wake word model, which the tests
 * of the wake word run against.
 */
export interface HandsFreeDetectors {
  readonly ok: true;
  readonly voiceDetector: VoiceDetector;
  readonly wakeWord: WakeWordDetector;
}

/** Why the tests of the wake word cannot run on this machine. */
export interface HandsFreeDetectorsSkip {
  readonly ok: false;
  readonly skipReason: string;
}

/**
 * Starts the real detectors of hands-free listening, unless this machine lacks the wake word model
 * or the macOS voices that say the phrase, in which case it returns why. The reason is also written
 * to stderr, once, as vitest shows why a test is skipped only for a single file run in a terminal,
 * or with the verbose reporter: the notice reads "The end-to-end tests of" what testsOf says,
 * "are skipped".
 */
export async function startHandsFreeDetectors(
  config: Config,
  testsOf: string,
): Promise<HandsFreeDetectors | HandsFreeDetectorsSkip> {
  const skipReason = await findWakeWordSkipReason(Object.values(config.voices.say));
  if (skipReason !== null) {
    process.stderr.write(`The end-to-end tests of ${testsOf} are skipped. ${skipReason}\n`);
    return { ok: false, skipReason };
  }
  const silero = await startSileroVoiceDetector({ modelPath: SILERO_MODEL_PATH });
  if (!silero.ok) {
    throw new Error(silero.error);
  }
  const model = await startLivekitWakeWordDetector({ modelPath: WAKE_WORD_MODEL_PATH });
  if (!model.ok) {
    throw new Error(model.error);
  }
  return { ok: true, voiceDetector: silero.detector, wakeWord: model.detector };
}

/** A microphone that stays open, as the one of hands-free listening does, and tells whether it is. */
export interface ReplayMicrophone extends Recorder {
  /** Whether it was started, and has been neither stopped nor discarded since. */
  readonly isOpen: boolean;
  /**
   * The presenter says the sound, a WAV as the microphone records it, from now on: the microphone
   * hands it out as it hands out the others, after the frames that are still to come. Said once
   * the microphone is closed, it is never heard. Saying cannot fail, so there is nothing to return.
   */
  say(sound: Uint8Array): void;
}

/** How many frames the replayed microphone hands out at a time, and how long it waits between. */
const REPLAY_FRAMES_PER_BURST = 31;
const REPLAY_INTERVAL_MS = 100;

/**
 * A microphone that stays open, in place of the real one, and hears the given sounds one after the
 * other, each a WAV as the microphone records it. Like a microphone it hands out its frames as time
 * goes by, never all at once, which no detector that keeps pace with a microphone is asked to take
 * in; it does so ten times as fast, 31 frames every 100 ms, to spare the test the wait, after the
 * first frame, which it hands out as it starts, as a recorder does. Once the sounds are over it
 * hears nothing more, until the test has it say another sound, and stays open until it is stopped
 * or discarded. It starts once.
 */
export function makeReplayMicrophone(sounds: readonly Uint8Array[]): ReplayMicrophone {
  const frames = cutIntoFrames(Buffer.concat(sounds.map(getMicrophonePcm)));
  let isOpen = false;
  let wasStarted = false;
  let handedOut = 0;
  let timer: NodeJS.Timeout | undefined;
  let onFrame: ((frame: AudioFrame) => void) | null = null;
  const handOut = (count: number): void => {
    const next = frames.slice(handedOut, handedOut + count);
    handedOut += next.length;
    for (const frame of next) {
      onFrame?.(frame);
    }
  };
  /** Hands out the frames that are left, a burst at a time, while the microphone is open. */
  const handOutWhatIsLeft = (): void => {
    if (timer !== undefined || !isOpen || handedOut === frames.length) {
      return;
    }
    timer = setInterval(() => {
      handOut(REPLAY_FRAMES_PER_BURST);
      if (handedOut === frames.length) {
        clearInterval(timer);
        timer = undefined;
      }
    }, REPLAY_INTERVAL_MS);
  };
  const close = (): void => {
    isOpen = false;
    clearInterval(timer);
    timer = undefined;
  };
  return {
    get isOpen() {
      return isOpen;
    },
    say: (sound) => {
      frames.push(...cutIntoFrames(getMicrophonePcm(sound)));
      handOutWhatIsLeft();
    },
    start: (hearFrame) => {
      if (wasStarted) {
        return Promise.resolve({ ok: false, error: 'the replayed microphone was started already' });
      }
      wasStarted = true;
      isOpen = true;
      onFrame = hearFrame;
      handOut(1);
      handOutWhatIsLeft();
      return Promise.resolve({
        ok: true,
        recording: {
          stop: () => {
            close();
            return Promise.resolve({ ok: true });
          },
          discard: () => {
            close();
            return Promise.resolve();
          },
        },
      });
    },
  };
}

/**
 * The samples of a question as the microphone records it. A WAV in another format, or without
 * samples, is refused.
 */
function getMicrophonePcm(wav: Uint8Array): Uint8Array {
  const pcm = findWavPcm(wav, MICROPHONE_SAMPLE_RATE);
  if (pcm === null) {
    throw new Error(
      'the replayed question is not 16 kHz mono 16-bit, as the microphone records it',
    );
  }
  if (pcm.length === 0) {
    throw new Error('the replayed question holds no samples');
  }
  return pcm;
}

/** A speaker that plays nothing, for the tests that do not listen to Beni. */
export const SILENT_SPEAKER: Speaker = {
  start: () => ({
    write: () => undefined,
    finish: () => Promise.resolve({ ok: true }),
    stop: () => Promise.resolve(),
  }),
};

/**
 * The presenter's question as the voice says it, to replay in place of the microphone: as the
 * microphone records it, at 16 kHz, whatever rate the voice speaks at.
 */
export async function fetchSaidQuestion(
  voice: VoiceProvider,
  question: string,
  language: SessionLanguage,
): Promise<Uint8Array> {
  const said = await gatherSpeech(voice.synthesize(question, language));
  if (!said.ok) {
    throw new Error(`say could not speak the question: ${said.error}`);
  }
  return convertToMicrophoneWav(said.wav);
}

/**
 * Has ffmpeg resample a WAV to 16 kHz mono 16-bit, as the transcription service does for any other
 * WAV, so that the model hears the same audio.
 */
async function convertToMicrophoneWav(wav: Uint8Array): Promise<Uint8Array> {
  const session = new AbortController();
  try {
    const converted = await runProcess(
      'ffmpeg',
      [
        ...['-hide_banner', '-loglevel', 'error', '-i', 'pipe:0'],
        ...['-ac', '1', '-ar', String(MICROPHONE_SAMPLE_RATE), '-f', 's16le', 'pipe:1'],
      ],
      { input: wav, signal: session.signal },
    );
    if (!converted.ok) {
      throw new Error(`ffmpeg could not convert the question: ${converted.error}`);
    }
    return encodeWav(converted.stdout, MICROPHONE_SAMPLE_RATE);
  } finally {
    session.abort();
  }
}

/** A JSON logger whose lines a test reads back. */
export interface CapturedLogs {
  readonly logger: Logger;
  /** The lines logged so far. */
  readonly text: string;
}

export function makeCapturedLogs(): CapturedLogs {
  const output = new PassThrough();
  let text = '';
  output.on('data', (chunk: Buffer) => {
    text += chunk.toString();
  });
  return {
    logger: makeJsonLogger({ level: 'info', output }),
    get text() {
      return text;
    },
  };
}

/** The texts of the turn events of one type, in order. */
export function textsOf(
  shown: readonly TurnEvent[],
  type: 'heard' | 'acknowledgement' | 'answer',
): string[] {
  return shown.flatMap((event) => (event.type === type ? [event.text] : []));
}

/** The phases that the conversation went through, in order. */
export function phasesOf(shown: readonly TurnEvent[]): Phase[] {
  return shown.flatMap((event) => (event.type === 'phase' ? [event.phase] : []));
}

/** A tenth of a second of silence, as the microphone records it. */
const SILENT_QUESTION = makeSilentWav(100);

/** What a test chooses of a conversation that is asked its question as text. */
export interface TextConversationParts {
  /** What the presenter says, as the transcription gives it. */
  readonly text: string;
  readonly brain: Brain;
  readonly voices: readonly VoiceProvider[];
  /** Where the Mac plays Beni's voice. */
  readonly speaker: Speaker;
  readonly settings: ConversationSettings;
}

/** A conversation asked its question as text, with what it showed and logged, to read back. */
export interface TextConversation {
  readonly conversation: Conversation;
  /** The events that the conversation showed, in order. */
  readonly shown: readonly TurnEvent[];
  readonly logs: CapturedLogs;
}

/**
 * A conversation on the Mac whose question is text already, in place of the microphone, Silero VAD
 * and the transcription service, for the tests of what comes after them. The recording is silent
 * and the voice detector hears speech all through it, so that the question ends at the talk key.
 */
export function makeTextConversation(parts: TextConversationParts): TextConversation {
  const shown: TurnEvent[] = [];
  const logs = makeCapturedLogs();
  const conversation = new Conversation(
    {
      clock: SYSTEM_CLOCK,
      recorder: makeReplayRecorder([SILENT_QUESTION]),
      voiceDetector: ALWAYS_SPEAKING,
      transcriber: {
        keepWarm: () => Promise.resolve({ ok: true, opened: false }),
        transcribe: () =>
          Promise.resolve({
            ok: true,
            text: parts.text,
            silentInference: null,
            memoryBroughtBack: null,
          }),
      },
      brain: parts.brain,
      voices: parts.voices,
      output: { kind: 'mac', speaker: parts.speaker },
      display: {
        show: (event) => {
          shown.push(event);
        },
      },
      logger: logs.logger,
    },
    parts.settings,
  );
  return { conversation, shown, logs };
}

export interface BeniVoiceOptions {
  /**
   * Whether the terminal may show what Twake holds, as Beni's answers to questions about it do. A
   * wait that fails then leaves the terminal out, and shows the logs without the text of any
   * problem or failure, which may quote what a service returned (see describeLogsWithoutText). The
   * expectations of such a test give describeCommandTurn as their message, and compare counts and
   * booleans, as stdout, stderr and output hold that text.
   */
  readonly showsTwakeData?: boolean;
}

/**
 * The beni-voice command, run as the presenter runs it, with Enter and Ctrl-C at hand. It speaks
 * on the Mac with say only, uses the tests' services, waits longer for the silence that ends a
 * question, and listens for Enter alone, as the real microphone that it opens would hear the room,
 * not a phrase, unless env says otherwise, whatever the config file says. Only the tests of
 * Gradium pay for its voice.
 */
export class BeniVoiceProcess {
  readonly exited: Promise<number | null>;
  readonly #cli: ChildProcessWithoutNullStreams;
  readonly #showsTwakeData: boolean;
  #stdout = '';
  #stderr = '';
  #output = '';
  #hasExited = false;

  constructor(env: Readonly<Record<string, string>> = {}, options: BeniVoiceOptions = {}) {
    this.#showsTwakeData = options.showsTwakeData ?? false;
    this.#cli = spawn(process.execPath, ['src/main.ts'], {
      cwd: ROOT,
      env: {
        ...process.env,
        ...SILENT_PLAYBACK,
        BENI_LOG_LEVEL: 'info',
        BENI_OUTPUT: 'mac',
        BENI_VOICES: 'say',
        BENI_HANDS_FREE: 'off',
        BENI_QUESTION_SILENCE_MS: QUESTION_SILENCE_MS,
        ...makeTestServiceEnv(),
        ...env,
      },
      stdio: 'pipe',
    });
    this.#cli.stdout.on('data', (chunk: Buffer) => {
      this.#stdout += chunk.toString();
      this.#output += chunk.toString();
    });
    this.#cli.stderr.on('data', (chunk: Buffer) => {
      this.#stderr += chunk.toString();
      this.#output += chunk.toString();
    });
    this.exited = new Promise((resolve) => {
      this.#cli.on('close', (code) => {
        this.#hasExited = true;
        resolve(code);
      });
    });
  }

  get stdout(): string {
    return this.#stdout;
  }

  get stderr(): string {
    return this.#stderr;
  }

  /**
   * What it wrote on stdout and on stderr, as one text, in the order in which the chunks arrived.
   * The two pipes keep no order between them, but each is read as soon as it holds data, and on the
   * Mac the chunks of lines that are written one after the other arrive in that order, as a
   * terminal would show them.
   */
  get output(): string {
    return this.#output;
  }

  /** Writing to its stdin cannot fail while it runs, so there is nothing to return. */
  pressEnter(): void {
    this.#cli.stdin.write('\n');
  }

  /** Sends Ctrl-C; its exit code tells how it went. */
  interrupt(): void {
    this.#cli.kill('SIGINT');
  }

  /**
   * Sends a signal that quits from outside the terminal, as Ctrl-C does from inside it: SIGTERM,
   * or SIGHUP, which the closing of the terminal sends. Its exit code tells how it went.
   */
  quitWith(signal: 'SIGTERM' | 'SIGHUP'): void {
    this.#cli.kill(signal);
  }

  /** Waits until isDone holds, at most limitMs, and fails at once if beni-voice stops first. */
  async until(isDone: () => boolean, limitMs = 20_000): Promise<void> {
    const deadline = Date.now() + limitMs;
    while (!isDone()) {
      if (this.#hasExited) {
        throw new Error(`beni-voice stopped early; its output:\n${this.#describeOutput()}`);
      }
      if (Date.now() > deadline) {
        throw new Error(`timed out; output so far:\n${this.#describeOutput()}`);
      }
      await sleep(50);
    }
  }

  #describeOutput(): string {
    return describeCommandOutput(this, this.#showsTwakeData);
  }

  /** The ffmpeg processes beni-voice runs, such as its microphone capture. */
  findFfmpegPids(): number[] {
    return findChildPids(this.#cli.pid ?? -1, 'ffmpeg');
  }

  /** The ffplay processes beni-voice runs to speak on the Mac. */
  findFfplayPids(): number[] {
    return findChildPids(this.#cli.pid ?? -1, 'ffplay');
  }
}

/** Beni's longest answer, three short sentences, about 10 to 13 s of audio. */
export const THREE_SENTENCES =
  'Bonjour, je suis Beni, votre assistant vocal. Votre prochaine réunion commence à quatorze ' +
  'heures, dans la salle Jupiter. Pensez à relire le compte rendu de la semaine dernière avant ' +
  "d'y aller.";

/** A piece of audio handed to the speaker: when, and how much audio had come by then. */
export interface SpeakerWrite {
  /** Milliseconds after the end of the question. */
  readonly atMs: number;
  readonly audioMs: number;
}

/** What reached the speaker in a turn, and the problems the turn showed. */
export interface VoiceTurn {
  readonly writes: readonly SpeakerWrite[];
  readonly problems: readonly TurnEvent[];
  /** The lines that the turn logged, metadata only. */
  readonly logs: string;
}

/** How long the presenter speaks in a recorded turn, while the voices are kept warm. */
const SPEAKING_MS = 1_000;

/**
 * Has Beni say the text with the voice, through the conversation core on the Mac, with a speaker
 * that records when each piece of the audio comes. Nothing is played.
 */
export async function recordVoiceTurn(voice: VoiceProvider, text: string): Promise<VoiceTurn> {
  const { question } = await fetchTestConfig();
  const writes: SpeakerWrite[] = [];
  let askedAt = 0;
  const speaker: Speaker = {
    start: () => {
      const received: Uint8Array[] = [];
      return {
        write: (piece) => {
          received.push(piece);
          const audioMs = computeWavAudioMs(joinBytes(received));
          writes.push({ atMs: performance.now() - askedAt, audioMs });
        },
        finish: () => Promise.resolve({ ok: true }),
        stop: () => Promise.resolve(),
      };
    },
  };
  const { conversation, shown, logs } = makeTextConversation({
    text,
    brain: ECHO_BRAIN,
    voices: [voice],
    speaker,
    // The echo brain says the question back, so it has no use for the history, and reads nothing.
    settings: {
      language: 'fr',
      historyExchanges: 0,
      sources: [],
      question,
      followUps: false,
      listeningCue: false,
      listensThroughTheRobot: false,
    },
  });
  await conversation.pushToTalk();
  await sleep(SPEAKING_MS);
  askedAt = performance.now();
  await conversation.pushToTalk();
  return {
    writes,
    problems: shown.filter((event) => event.type === 'problem'),
    logs: logs.text,
  };
}

/**
 * The pieces that came after the speaker, which started at the first one, had played all those
 * before them: none, when the voice stays ahead of Beni to the end.
 */
export function findLatePieces(writes: readonly SpeakerWrite[]): SpeakerWrite[] {
  const startedAt = writes[0]?.atMs ?? 0;
  return writes
    .slice(1)
    .filter((write, index) => (writes[index]?.audioMs ?? 0) < write.atMs - startedAt);
}

/**
 * How long a turn of the command may take: about Twake, the model's rounds of tool calls, then
 * Beni's answer, which ffplay plays in real time, even to its silent driver.
 */
const COMMAND_TURN_LIMIT_MS = 40_000;

/**
 * Runs the command through one turn from the microphone, then quits it with Ctrl-C. No ffplay
 * outlives the turn, not even one started for a voice that failed.
 */
export async function runCommandTurn(
  env: Readonly<Record<string, string>>,
  options: BeniVoiceOptions = {},
): Promise<BeniVoiceProcess> {
  const beniVoice = new BeniVoiceProcess(env, options);
  await beniVoice.until(() => beniVoice.stdout.includes('Press Enter to talk'));
  beniVoice.pressEnter();
  await beniVoice.until(() => beniVoice.stdout.includes('Listening'));
  await sleep(1_500);
  beniVoice.pressEnter();
  await beniVoice.until(
    () => occurrences(beniVoice.stdout, 'Press Enter to talk') === 2,
    COMMAND_TURN_LIMIT_MS,
  );
  expect(beniVoice.findFfplayPids()).toEqual([]);
  beniVoice.interrupt();
  expect(await beniVoice.exited).toBe(0);
  return beniVoice;
}

/** The processes of that name that the parent runs. */
export function findChildPids(parentPid: number, name: string): number[] {
  const found = spawnSync('pgrep', ['-P', String(parentPid), name], { encoding: 'utf8' });
  return found.stdout
    .split('\n')
    .filter((line) => line !== '')
    .map(Number);
}

export function occurrences(text: string, needle: string): number {
  return text.split(needle).length - 1;
}

/** Whether the text holds the first phrase, and the second after it. */
export function hasInOrder(text: string, first: string, second: string): boolean {
  const at = text.indexOf(first);
  return at !== -1 && text.includes(second, at + first.length);
}

/** The machine's load average over the last minute, or null when the system does not give it. */
export function readLoadAverage(): number | null {
  return loadavg()[0] ?? null;
}

/**
 * The machine's load, which explains a timing that a test finds off: the one that is given, as a
 * test that keeps it for later reads it first, or else the load as it is now.
 */
export function describeLoad(loadAverage: number | null = readLoadAverage()): string {
  return `load average ${loadAverage?.toFixed(1) ?? 'unknown'}`;
}

/**
 * What a transcription met of the service's silent inferences, as a notice words it: "waited 41 ms
 * for the last silent inference, which lasted 63 ms", where a request that came after that silent
 * inference waited 0 ms, "... which failed after 63 ms" when it failed, or "the service told of no
 * silent inference", as it does when none ran before the request, and as an older service always
 * does.
 */
export function describeSilentInferenceWait(wait: SilentInferenceWait | null): string {
  if (wait === null) {
    return 'the service told of no silent inference';
  }
  const outcome = wait.failed ? 'failed after' : 'lasted';
  return (
    `waited ${String(wait.waitedMs)} ms for the last silent inference, ` +
    `which ${outcome} ${String(wait.lastedMs)} ms`
  );
}

/**
 * The pages of memory that came back while the service ran something, as a notice words them, with
 * the names that the service's log gives them: "process_page_ins=3 process_minor_faults=310
 * host_swap_ins=1200 host_decompressions=40210". A figure that the service did not give is left
 * out, as it is in the log, and a 0 is a figure. "none given" says that the service gave none, as
 * an older service gives none.
 */
export function describeMemoryBroughtBack(memory: MemoryBroughtBack | null): string {
  if (memory === null) {
    return 'none given';
  }
  const figures = [
    ['process_page_ins', memory.processPageIns],
    ['process_minor_faults', memory.processMinorFaults],
    ['host_swap_ins', memory.hostSwapIns],
    ['host_decompressions', memory.hostDecompressions],
  ] as const;
  const given = figures.flatMap(([name, count]) =>
    count === null ? [] : [`${name}=${String(count)}`],
  );
  return given.length === 0 ? 'none given' : given.join(' ');
}

/**
 * The lines of Beni on the terminal: the phrase that it says as it starts to read, and its answer.
 */
export function findBeniLines(terminal: string): string[] {
  return terminal.split('\n').filter((line) => line.startsWith('Beni: '));
}

/**
 * The stages that the core logs a problem with: the only ones that a description names. The type
 * keeps the list complete, so a stage that the core gains fails to compile until it is added.
 */
const LOGGED_STAGES: Readonly<Record<Stage, true>> = {
  recording: true,
  'wake word detection': true,
  'voice detection': true,
  transcription: true,
  thinking: true,
  synthesis: true,
  playback: true,
  robot: true,
};

/**
 * The phases that the core logs: the only ones that a description names, kept complete likewise.
 */
const LOGGED_PHASES: Readonly<Record<Phase, true>> = {
  idle: true,
  opening: true,
  waiting: true,
  'following-up': true,
  listening: true,
  cueing: true,
  transcribing: true,
  thinking: true,
  speaking: true,
};

/** The value when it is one of the names, else "unknown": a description gives no other word. */
function nameOrUnknown(names: Readonly<Record<string, true>>, value: unknown): string {
  return typeof value === 'string' && Object.hasOwn(names, value) ? value : 'unknown';
}

/**
 * What a turn of the command did, for the message of the expectations of a test that has it read
 * Twake (see showsTwakeData): the number of Beni's lines, the stage of each problem and the phases,
 * the last two from the logs. It holds no line of the terminal, no message of a problem and no
 * other field of a record, which may quote what a service returned, and no stage or phase that the
 * core does not have, whatever a record says in its place. It runs before the expectations do, so
 * it never fails: a failure would hide theirs, and a line that does not parse is left out.
 */
export function describeCommandTurn(command: Pick<BeniVoiceProcess, 'stdout' | 'stderr'>): string {
  const records = parseLogRecordsLeniently(command.stderr);
  const stages = records
    .filter(({ event }) => event === 'problem')
    .map(({ stage }) => nameOrUnknown(LOGGED_STAGES, stage));
  const phases = records
    .filter(({ event }) => event === 'phase')
    .map(({ phase }) => nameOrUnknown(LOGGED_PHASES, phase));
  return [
    `Beni's lines: ${String(findBeniLines(command.stdout).length)}`,
    `problems with: ${stages.join(', ') || 'none'}`,
    `phases: ${phases.join(', ') || 'none'}`,
  ].join('; ');
}

/** The middle number once sorted, or the mean of the two in the middle; null for no number. */
export function computeMedian(numbers: readonly number[]): number | null {
  const sorted = numbers.toSorted((a, b) => a - b);
  const upper = sorted[Math.floor(sorted.length / 2)];
  if (upper === undefined) {
    return null;
  }
  const lower = sorted.length % 2 === 1 ? upper : (sorted[sorted.length / 2 - 1] ?? upper);
  return (lower + upper) / 2;
}

/** What became of a request for a warm period, as far as the test has seen. */
type KeepWarmOutcome =
  | { readonly kind: 'pending' }
  | { readonly kind: 'opened' }
  | { readonly kind: 'not-opened'; readonly why: string };

/** A request that the conversation sent, whose outcome changes when it is answered. */
interface SentKeepWarmRequest {
  outcome: KeepWarmOutcome;
}

/** What the answer to a request for a warm period came to. */
function computeKeepWarmOutcome(warmPeriod: WarmPeriod): KeepWarmOutcome {
  if (!warmPeriod.ok) {
    return { kind: 'not-opened', why: warmPeriod.error };
  }
  return warmPeriod.opened
    ? { kind: 'opened' }
    : { kind: 'not-opened', why: 'the service has no warm periods' };
}

/**
 * Whether the warm period opened, and if not why. It opened when a request opened it, whatever
 * the others came to. It is unknown while a request has no answer, and when no request was seen.
 */
function describeWarmPeriodOf(requests: readonly SentKeepWarmRequest[]): string {
  const outcomes = requests.map(({ outcome }) => outcome);
  if (outcomes.some(({ kind }) => kind === 'opened')) {
    return 'warm period opened';
  }
  if (outcomes.length === 0) {
    return 'warm period unknown: no request seen';
  }
  if (outcomes.some(({ kind }) => kind === 'pending')) {
    return 'warm period unknown: no answer yet';
  }
  const reasons = outcomes.flatMap((outcome) =>
    outcome.kind === 'not-opened' ? [outcome.why] : [],
  );
  return `warm period not opened: ${reasons.join('; ')}`;
}

/** What the keep-warm test sees of the warm period of one turn. */
export interface KeepWarmTurn {
  /**
   * Whether the warm period opened in the turn and, if not, why, in a few words that carry the
   * error of the request and nothing of what was said. It tells what has come when it is asked.
   */
  describeWarmPeriod(): string;
}

export interface KeepWarmObserver {
  /**
   * Wraps the request. It belongs to the turn that began last when it is called, which keeps its
   * answer or its failure; both go on to the caller as they are.
   */
  observe(request: () => Promise<WarmPeriod>): () => Promise<WarmPeriod>;
  /** A question begins, and the requests sent from now on belong to its turn: this is its handle. */
  beginTurn(): KeepWarmTurn;
}

/**
 * Sees the request for a warm period that the conversation sends the transcription service as each
 * question begins, for a test that tells whether each question had one open. It reads each turn's
 * warm period from what the request returns or throws, and not from the lines that the
 * conversation logs: it logs nothing when a warm period opens (see #keepTranscriptionWarm), so a
 * line that is missing or renamed would read as a warm period that opened.
 *
 * The conversation does not wait for the request, so its answer may come after the turn's
 * transcription, and after the turn is over: a turn tells what it has when it is asked. A request
 * belongs to the turn that began last when it is sent, and its answer to that turn, whenever it
 * comes, so call beginTurn before the question begins, as the request is sent as it begins. A
 * request sent before the first turn began belongs to no turn.
 */
export function makeKeepWarmObserver(): KeepWarmObserver {
  let requestsOfTheTurn: SentKeepWarmRequest[] | null = null;
  return {
    observe: (request) => async (): Promise<WarmPeriod> => {
      const sent: SentKeepWarmRequest = { outcome: { kind: 'pending' } };
      requestsOfTheTurn?.push(sent);
      try {
        const warmPeriod = await request();
        sent.outcome = computeKeepWarmOutcome(warmPeriod);
        return warmPeriod;
      } catch (error: unknown) {
        // Described as the conversation describes it (see #keepTranscriptionWarmAndForget).
        sent.outcome = { kind: 'not-opened', why: describeError(error) };
        throw error;
      }
    },
    beginTurn: () => {
      const requests: SentKeepWarmRequest[] = [];
      requestsOfTheTurn = requests;
      return { describeWarmPeriod: () => describeWarmPeriodOf(requests) };
    },
  };
}

/**
 * The log record that a line of stderr is, or null for a plain line. Throws when the line begins
 * like a record and does not parse.
 */
function parseLogLine(line: string): Record<string, unknown> | null {
  if (!line.startsWith('{')) {
    return null;
  }
  const record: unknown = JSON.parse(line);
  return isRecord(record) ? record : null;
}

/**
 * Like parseLogLine, but null too for a line that begins like a record and does not parse, as the
 * error of JSON.parse may quote a piece of the line.
 */
function parseLogLineLeniently(line: string): Record<string, unknown> | null {
  try {
    return parseLogLine(line);
  } catch {
    return null;
  }
}

/**
 * The log records on stderr, one JSON object a line. The plain lines that beni-voice writes for the
 * presenter, such as the warning about a source, are not records.
 */
export function parseLogRecords(stderr: string): Record<string, unknown>[] {
  return stderr.split('\n').flatMap((line) => {
    const record = parseLogLine(line);
    return record === null ? [] : [record];
  });
}

/** The log records on stderr, leaving out a line that begins like one and does not parse. */
function parseLogRecordsLeniently(stderr: string): Record<string, unknown>[] {
  return stderr.split('\n').flatMap((line) => {
    const record = parseLogLineLeniently(line);
    return record === null ? [] : [record];
  });
}

/** What a view of the logs says in place of a text that it leaves out. */
const LEFT_OUT = '(left out)';

/**
 * The fields of a log record whose strings a view of the logs keeps: each holds a name or a state
 * that the core gives, never the text of a problem, which may quote what a service returned. Any
 * other string is left out, so that a field that the core gains shows none until it is named here.
 */
const NAME_FIELDS: ReadonlySet<string> = new Set([
  'time',
  'level',
  'event',
  'stage',
  'phase',
  'source',
  'server',
  'tool',
  'tools',
  'voice',
  'leds',
  'mode',
  'request',
  'state',
  'outcome',
  'how',
  'after',
  'during',
  'modelMs',
  ...SOURCE_NAMES,
]);

/** What a view of the logs shows of a field: a number, a boolean or null, and a name as it is. */
function leaveTextOut(field: string, value: unknown): unknown {
  if (value === null || typeof value === 'number' || typeof value === 'boolean') {
    return value;
  }
  return typeof value === 'string' && NAME_FIELDS.has(field) ? value : LEFT_OUT;
}

/**
 * The log records on stderr, one a line, without the text of any problem or failure: the message
 * of a problem, the reason of a failure or of a source that is off, and any other string that is
 * not a name of the core, such as a field that it gains. The lines that are no log record, such as
 * the plain lines for the presenter, which may quote what a service returned, are left out and
 * counted.
 */
export function describeLogsWithoutText(stderr: string): string {
  const shown: string[] = [];
  let leftOut = 0;
  for (const line of stderr.split('\n')) {
    if (line.trim() === '') {
      continue;
    }
    const record = parseLogLineLeniently(line);
    if (record === null || typeof record.event !== 'string') {
      leftOut += 1;
      continue;
    }
    const fields = Object.entries(record).map(([field, value]) => [
      field,
      leaveTextOut(field, value),
    ]);
    shown.push(JSON.stringify(Object.fromEntries(fields)));
  }
  shown.push(`(lines that are no log record are left out: ${String(leftOut)})`);
  return `${shown.join('\n')}\n`;
}

/** What the terminal is replaced by in the output of a command that may show what Twake holds. */
const TERMINAL_LEFT_OUT = '(the terminal is left out, as it may show what Twake holds)\n';

/**
 * What a failed wait shows of a command's output: its terminal and its stderr, as they are, unless
 * the terminal may show what Twake holds (see showsTwakeData). The terminal is then left out, and
 * the logs are shown without the text of any problem or failure.
 */
export function describeCommandOutput(
  command: Pick<BeniVoiceProcess, 'stdout' | 'stderr'>,
  showsTwakeData: boolean,
): string {
  if (!showsTwakeData) {
    return `${command.stdout}${command.stderr}`;
  }
  return `${TERMINAL_LEFT_OUT}${describeLogsWithoutText(command.stderr)}`;
}

/** A letter or a digit, in any script: what words are made of. */
const WORD_CHARACTER = String.raw`[\p{L}\p{N}]`;

/**
 * Whether the text holds the phrase as whole words, as it is or escaped as in a JSON string, the
 * punctuation around the phrase aside: "se" is not found inside "phase", nor "Turn" in "turn".
 */
export function hasWholePhrase(text: string, phrase: string): boolean {
  const words = new RegExp(`${WORD_CHARACTER}(?:.*${WORD_CHARACTER})?`, 'su').exec(phrase)?.[0];
  if (words === undefined) {
    return false;
  }
  return [words, JSON.stringify(words).slice(1, -1)].some((form) => {
    const escaped = form.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return new RegExp(`(?<!${WORD_CHARACTER})${escaped}(?!${WORD_CHARACTER})`, 'u').test(text);
  });
}

/** The words of a text of three letters or more, lowercase and without accents. */
export function normalizeWords(text: string): string[] {
  return text
    .normalize('NFD')
    .replace(/\p{Diacritic}/gu, '')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((word) => word.length >= 3);
}

/**
 * The words that tell a kind of sender or of mail, not which sender: an automated address such as
 * noreply@ or notifications@ holds nothing else, and an answer says them whoever sent the mail, as
 * in "dont plusieurs notifications". None of them names a sender. The list only has to keep the
 * plain sum-ups of the unread mail from passing, so it is not complete.
 */
const KIND_OF_SENDER_WORDS: ReadonlySet<string> = new Set([
  'noreply',
  'reply',
  'donotreply',
  'repondre',
  'nepasrepondre',
  'notification',
  'notifications',
  'notify',
  'newsletter',
  'newsletters',
  'news',
  'info',
  'infos',
  'contact',
  'hello',
  'bonjour',
  'support',
  'service',
  'services',
  'team',
  'equipe',
  'admin',
  'mail',
  'mails',
  'bot',
]);

/**
 * The French and English words that any answer about the unread mail says, whoever sent it: the
 * articles, prepositions, pronouns, auxiliaries, negations, quantities and numbers in words, and
 * the words of the question and of a sum-up, as in "vous avez plus de dix mails non lus". None of
 * them is taken to name a sender, though some senders have one in their name, as "Les Acme", "Acme
 * Plus" or "The Acme" do; a sender whose name holds nothing else is named by its address, or not at
 * all. Like the kinds of sender, they only have to keep the plain answers that name nobody from
 * passing, so the list is not complete. Words of digits only are left out as well.
 */
const COMMON_ANSWER_WORDS: ReadonlySet<string> = new Set(
  [
    // French: articles, prepositions, conjunctions and pronouns.
    'les des une aux ces cet cette mes tes ses nos vos mon ton son notre votre leur leurs',
    'dans par pour sur sous avec sans chez vers entre contre depuis pendant avant apres selon',
    'mais donc car que qui quoi quand comme puis ainsi alors aussi dont quel quelle quels quelles',
    'vous nous ils elle elles lui eux moi toi soi celui celle ceux celles cela ceci parmi',
    // French: auxiliaries and the verbs of a sum-up.
    'est sont etes sommes suis etre ete etait etaient sera seront serait avez avons ont avoir',
    'avait avaient aura auront aurait fait faire font faites peut peux peuvent pouvez pouvons',
    'pouvoir vient viennent venir venu venus vais vont allez allons aller dit dis disent dire',
    'voir vois voit voyez recu recus recue recues recevez recevoir envoye envoyes ecrit ecrits',
    // French: negations, quantities and numbers in words.
    'pas non jamais rien aucun aucune personne plus moins tres trop peu beaucoup plusieurs assez',
    'autre autres tout tous toute toutes chaque quelque quelques certain certains certaine meme',
    'zero deux trois quatre cinq six sept huit neuf dix onze douze treize quatorze quinze seize',
    'vingt trente quarante cinquante soixante septante octante nonante cent cents mille million',
    'millions dizaine dizaines douzaine douzaines centaine centaines premier premiere dernier',
    'derniere derniers dernieres',
    // French: the question and the words around a sum-up ("aujourd'hui" is read as two words).
    'oui voici voila ici encore deja bien seulement environ presque surtout notamment total',
    'important importants importante importantes urgent urgents urgente urgentes lus lue lues',
    'recent recents recente recentes nouveau nouveaux nouvelle nouvelles message messages',
    'courriel courriels courrier courriers email emails boite reception inbox expediteur',
    'expediteurs sujet objet propos concerne concernant aujourd hui hier demain matin soir',
    // English: articles, prepositions, conjunctions and pronouns.
    'the and for with from into over under about after before between without through during',
    'that this these those there here their they them its our ours your yours you his her hers',
    'she him who whom whose what which when where why how any all some each every both other',
    'others another',
    // English: auxiliaries and the verbs of a sum-up.
    'are was were been being have has had having does did done can could would should will may',
    'might must get got sent wrote says said',
    // English: negations, quantities and numbers in words.
    'not never none nothing nobody more most less few many much very only just also than then too',
    'one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen',
    'sixteen seventeen eighteen nineteen twenty thirty forty fifty sixty seventy eighty ninety',
    'hundred thousand million first last',
    // English: the question and the words around a sum-up.
    'unread read new newer newest latest recent recently important urgent email emails message',
    'messages inbox sender senders subject total yes',
  ].flatMap((words) => words.split(' ')),
);

/**
 * Whether any answer says the word, whoever it names: it is one of the words above, or it is made of
 * digits only. The mail's sender words leave such words out, and so do the words of the chat
 * mentions in twake.e2e.ts, which keep the words that tell a kind of sender, as a room can be
 * called "Support". The list was written for the answers about the unread mail, so it holds no
 * word of the chat's own, such as "chat" or "salon": a room with such a name passes any answer that
 * says it.
 */
export function isCommonAnswerWord(word: string): boolean {
  return COMMON_ANSWER_WORDS.has(word) || /^[0-9]+$/.test(word);
}

function computeNamingWords(text: string): string[] {
  return normalizeWords(text).filter(
    (word) => !KIND_OF_SENDER_WORDS.has(word) && !isCommonAnswerWord(word),
  );
}

/**
 * The words by which an answer may name the sender of a mail: those of the name the sender signs
 * with, or, when that holds none that names it, those of its address before the @. A sender that
 * has a name is not named by its address, as the address of an automated sender is the same few
 * words from one service to the next.
 */
export function computeMailSenderWords(name: string, address: string): string[] {
  const words = computeNamingWords(name);
  return words.length > 0 ? words : computeNamingWords(address.split('@')[0] ?? '');
}

/**
 * Whether the answer says one of the words as a whole word, whatever its case and accents: "news"
 * is not said in "newsletters".
 */
export function hasSaidWord(answer: string, words: readonly string[]): boolean {
  const said = new Set(normalizeWords(answer));
  return words.some((word) => said.has(word));
}

export async function findFreePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  await new Promise<void>((resolve) => {
    server.close(() => {
      resolve();
    });
  });
  if (address === null || typeof address === 'string') {
    throw new Error('the system gave no free port');
  }
  return address.port;
}
