import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

import { makeDaemonBody } from './adapters/daemon-body.ts';
import { makeFfmpegRecorder } from './adapters/ffmpeg-recorder.ts';
import { makeFfplaySpeaker } from './adapters/ffplay-speaker.ts';
import { makeGradiumVoice } from './adapters/gradium-voice.ts';
import { type AppLogger, makeJsonLogger } from './adapters/json-logger.ts';
import {
  describeAddCommand,
  fetchKeychainSecret,
  GRADIUM_API_KEY_ITEM,
  type KeychainItem,
  LLM_API_KEY_ITEM,
} from './adapters/keychain.ts';
import { makeOpenAiChatModel } from './adapters/openai-chat-model.ts';
import { findPhononProblem, makePhononVoice } from './adapters/phonon-voice.ts';
import { makeSayVoice } from './adapters/say-voice.ts';
import type { SpeechLimits } from './adapters/speech-stream.ts';
import { SYSTEM_CLOCK } from './adapters/system-clock.ts';
import { makeTerminalDisplay } from './adapters/terminal-display.ts';
import { makeTranscriptionClient } from './adapters/transcription-client.ts';
import { startTtsEndpoint } from './adapters/tts-endpoint.ts';
import {
  describeTwakeCommand,
  describeTwakeLogin,
  startTwakeServers,
  TWAKE_SERVICES,
  type TwakeService,
} from './adapters/twake-servers.ts';
import {
  fetchConfig,
  type OutputSettings,
  type VoiceProviderName,
  type VoiceSettings,
} from './config.ts';
import { makeChatBrain } from './conversation/chat-brain.ts';
import { Conversation } from './conversation/conversation.ts';
import { LANGUAGE_NAMES } from './conversation/language.ts';
import type { Logger, OutputTarget, VoiceProvider } from './conversation/ports.ts';
import { describeError } from './errors.ts';
import { findStartupProblems } from './startup.ts';

const CONFIG_PATH = fileURLToPath(new URL('../beni-voice.config.json', import.meta.url));
const MICROPHONE_START_TIMEOUT_MS = 5_000;
/** Past this, Beni apologizes rather than keep the presenter waiting. */
const LLM_TIMEOUT_MS = 8_000;
/**
 * Phonon's and Gradium's first samples come about 0.1 s after the request; past this, the next
 * voice speaks.
 */
const VOICE_FIRST_SAMPLES_LIMIT_MS = 2_000;
/** Gradium then sends its audio about twice as fast as Beni speaks it, and Phonon faster still. */
const VOICE_PIECE_GAP_LIMIT_MS = 2_000;
/**
 * For the robot only. Gradium renders three short sentences, Beni's longest answer, in about 6 s,
 * and Phonon in about 2 s. The robot's daemon waits 15 s for the whole audio of an answer, which
 * leaves say the time to speak instead.
 */
const VOICE_ROBOT_LIMIT_MS = 10_000;

async function main(): Promise<number> {
  const loaded = await fetchConfig(CONFIG_PATH, process.env);
  if (!loaded.ok) {
    process.stderr.write(loaded.errors.map((error) => `${error}\n`).join(''));
    return 1;
  }
  const { config } = loaded;
  const logger = makeJsonLogger({ level: config.logLevel, output: process.stderr });
  const session = new AbortController();
  // The key is read before the startup checks, as the brain cannot be built without it.
  const apiKey = await fetchKeychainSecret(LLM_API_KEY_ITEM, session.signal);
  if (!apiKey.ok) {
    process.stderr.write(
      `The key to the language model's API could not be read from the Keychain: ${apiKey.error}\n` +
        describeHowToAddKey(LLM_API_KEY_ITEM),
    );
    return 1;
  }
  const chatModel = makeOpenAiChatModel({
    ...config.llm,
    apiKey: apiKey.secret,
    timeoutMs: LLM_TIMEOUT_MS,
  });
  const gradiumKey = config.voices.order.includes('gradium')
    ? await fetchKeychainSecret(GRADIUM_API_KEY_ITEM, session.signal)
    : null;
  if (gradiumKey !== null && !gradiumKey.ok) {
    process.stderr.write(
      `Gradium is off, as its key could not be read from the Keychain: ${gradiumKey.error}\n` +
        describeHowToAddKey(GRADIUM_API_KEY_ITEM),
    );
  }
  const phononProblem = config.voices.order.includes('phonon')
    ? findPhononProblem(config.language)
    : null;
  if (phononProblem !== null) {
    process.stderr.write(`Phonon is off, as ${phononProblem}.\n`);
  }
  const tempDir = mkdtempSync(join(tmpdir(), 'beni-voice-'));
  process.on('exit', () => {
    rmSync(tempDir, { recursive: true, force: true });
  });
  const voices = makeVoices(config.voices, {
    isPhononUsable: phononProblem === null,
    gradiumKey: gradiumKey?.ok ? gradiumKey.secret : null,
    output: config.output.kind,
    tempDir,
    signal: session.signal,
  });
  if (voices.length === 0) {
    process.stderr.write(
      'beni-voice has no voice left to speak with. Add the Gradium key, or add "say" to ' +
        'voices.order in beni-voice.config.json.\n',
    );
    return 1;
  }

  const robotChecks = config.output.kind === 'robot' ? ", the robot's daemon" : '';
  process.stdout.write(
    'Checking ffmpeg, the voices, the transcription service, the language model, ' +
      `${TWAKE_SERVICES.map((service) => service.displayName).join(', ')}${robotChecks} ` +
      'and the microphone…\n',
  );
  // The model is offered the tools of each service as its server lists them when it starts.
  const twake = await startTwakeServers(TWAKE_SERVICES, config.tools.timeoutMs);
  const twakeServers = [...twake.started.values()];
  const recorder = makeFfmpegRecorder({
    signal: session.signal,
    startTimeoutMs: MICROPHONE_START_TIMEOUT_MS,
  });
  const output = makeOutputTarget(config.output, session.signal, logger);
  const display = makeTerminalDisplay(process.stdout);
  const conversation = new Conversation(
    {
      clock: SYSTEM_CLOCK,
      recorder,
      transcriber: makeTranscriptionClient({
        url: config.transcriptionUrl,
        signal: session.signal,
      }),
      brain: makeChatBrain(
        chatModel,
        config.language,
        { servers: twakeServers, maxRounds: config.tools.maxRounds },
        SYSTEM_CLOCK,
      ),
      voices,
      output,
      display,
      logger,
    },
    { language: config.language },
  );

  // The daemon fetches the audio of what Beni says from this endpoint, served by the conversation.
  const tts =
    config.output.kind === 'robot'
      ? await startTtsEndpoint({
          port: config.output.ttsPort,
          renderSpeech: (text) => conversation.renderSpeech(text),
          logger,
        })
      : null;
  const ttsEndpoint = tts?.ok ? tts.endpoint : null;
  const closeServers = async (): Promise<void> => {
    await Promise.all([ttsEndpoint?.close(), ...twakeServers.map((server) => server.close())]);
  };
  const problems = [
    ...[...twake.failures].map(([service, error]) => describeTwakeProblem(service, error)),
    ...(tts !== null && !tts.ok ? [describeTtsEndpointProblem(tts.error)] : []),
    ...(await findStartupProblems({
      config,
      recorder,
      output,
      languageModel: chatModel,
      signal: session.signal,
    })),
  ];
  if (problems.length > 0) {
    await closeServers();
    process.stderr.write(problems.map((problem) => `${problem}\n`).join(''));
    return 1;
  }

  process.stdout.write(
    `Beni is ready. Session language: ${LANGUAGE_NAMES[config.language]}. ` +
      `Voices: ${voices.map((voice) => voice.name).join(', then ')}. ` +
      `${describeOutput(config.output)}\n`,
  );
  display.show({ type: 'phase', phase: 'idle' });

  await waitUntilTheOperatorQuits(conversation, logger);
  await conversation.shutdown();
  // Stops Beni's voice, and any request under way, without waiting for the servers to close.
  session.abort();
  await closeServers();
  process.stdout.write('\nBye.\n');
  return 0;
}

/** The command to add a key, which prompts for it so that it stays out of the shell's history. */
function describeHowToAddKey(item: KeychainItem): string {
  return `Add it with this command, which prompts for the key: ${describeAddCommand(item)}\n`;
}

interface VoiceDependencies {
  /** False to leave Phonon out of the chain, as when it cannot speak in the session. */
  readonly isPhononUsable: boolean;
  /** Gradium's key, or null to leave Gradium out of the chain. */
  readonly gradiumKey: string | null;
  /** Where Beni speaks: the robot's daemon waits for the whole audio of an answer. */
  readonly output: OutputSettings['kind'];
  readonly tempDir: string;
  readonly signal: AbortSignal;
}

/** The voice chain, in the order of the settings. */
function makeVoices(settings: VoiceSettings, dependencies: VoiceDependencies): VoiceProvider[] {
  const { isPhononUsable, gradiumKey, output, tempDir, signal } = dependencies;
  const limits: SpeechLimits = {
    firstSamplesLimitMs: VOICE_FIRST_SAMPLES_LIMIT_MS,
    pieceGapLimitMs: VOICE_PIECE_GAP_LIMIT_MS,
    wholeLimitMs: output === 'robot' ? VOICE_ROBOT_LIMIT_MS : null,
  };
  const makers: Record<VoiceProviderName, () => VoiceProvider | null> = {
    phonon: () =>
      isPhononUsable
        ? makePhononVoice({ url: settings.phononUrl, voices: settings.phonon, limits, signal })
        : null,
    gradium: () =>
      gradiumKey === null
        ? null
        : makeGradiumVoice({
            url: settings.gradiumUrl,
            apiKey: gradiumKey,
            voices: settings.gradium,
            limits,
            signal,
          }),
    say: () => makeSayVoice({ voices: settings.say, tempDir, signal }),
  };
  return settings.order.flatMap((provider) => {
    const voice = makers[provider]();
    return voice === null ? [] : [voice];
  });
}

function makeOutputTarget(
  settings: OutputSettings,
  signal: AbortSignal,
  logger: Logger,
): OutputTarget {
  return settings.kind === 'robot'
    ? { kind: 'robot', body: makeDaemonBody({ url: settings.daemonUrl, signal, logger }) }
    : { kind: 'mac', speaker: makeFfplaySpeaker({ signal }) };
}

/** The launcher signs in to Twake with its own session, which the presenter opens. */
function describeTwakeProblem(service: TwakeService, error: string): string {
  return (
    `${service.displayName}'s MCP server did not start with ${describeTwakeCommand(service)}: ` +
    `${error}. ` +
    'beni-voice reads Twake through mcp-twake-ai: check that it is installed, and log in to ' +
    `Twake with: ${describeTwakeLogin(service)}`
  );
}

/** The daemon was started with this port in its BENI_TTS_URL, so moving it means a restart. */
function describeTtsEndpointProblem(error: string): string {
  return (
    `beni-voice cannot serve the robot's audio: ${error}. Stop what listens on that port, ` +
    'or choose another robot.ttsPort and restart the daemon: scripts/robot-daemon.sh stop, then start'
  );
}

function describeOutput(settings: OutputSettings): string {
  return settings.kind === 'robot'
    ? `Beni speaks through the robot, whose daemon is at ${settings.daemonUrl}.`
    : "Beni speaks on the Mac's speaker.";
}

/** Enter is the talk key. Ctrl-C, or the end of the input, quits. */
function waitUntilTheOperatorQuits(conversation: Conversation, logger: AppLogger): Promise<void> {
  return new Promise((resolve) => {
    const keys = createInterface({ input: process.stdin, terminal: false });
    keys.on('line', () => {
      pushToTalkAndForget(conversation, logger);
    });
    keys.once('close', resolve);
    for (const signal of ['SIGINT', 'SIGTERM'] as const) {
      process.once(signal, () => {
        keys.close();
      });
    }
  });
}

function pushToTalkAndForget(conversation: Conversation, logger: AppLogger): void {
  conversation.pushToTalk().catch((error: unknown) => {
    logger.error('turn_failed', { message: describeError(error) });
  });
}

process.exit(await main());
