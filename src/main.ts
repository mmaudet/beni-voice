import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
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
import {
  fetchPhononProblem,
  makePhononVoice,
  type PhononProblemKind,
  type PhononVoiceOptions,
} from './adapters/phonon-voice.ts';
import { makeSayVoice } from './adapters/say-voice.ts';
import {
  describeLoginCommand,
  describeStartCommand,
  type SourceServers,
  startSourceServers,
} from './adapters/source-servers.ts';
import type { SpeechLimits } from './adapters/speech-stream.ts';
import { SYSTEM_CLOCK } from './adapters/system-clock.ts';
import { makeTerminalDisplay } from './adapters/terminal-display.ts';
import { type Key, readKeys } from './adapters/terminal-keys.ts';
import { makeTranscriptionClient } from './adapters/transcription-client.ts';
import { startTtsEndpoint } from './adapters/tts-endpoint.ts';
import {
  fetchConfig,
  makeConversationSettings,
  type OutputSettings,
  type VoiceProviderName,
  type VoiceSettings,
} from './config.ts';
import { findUnavailableTools, type UnavailableTool } from './conversation/allowed-tools.ts';
import { makeChatBrain } from './conversation/chat-brain.ts';
import { Conversation } from './conversation/conversation.ts';
import { LANGUAGE_NAMES } from './conversation/language.ts';
import type { Logger, OutputTarget, VoiceProvider } from './conversation/ports.ts';
import { type Source, selectSources } from './conversation/sources.ts';
import { describeError } from './errors.ts';
import { describeStartupChecks, findStartupProblems } from './startup.ts';

const CONFIG_PATH = fileURLToPath(new URL('../beni-voice.config.json', import.meta.url));
const MICROPHONE_START_TIMEOUT_MS = 5_000;
/** Past this, Beni apologizes rather than keep the presenter waiting. */
const LLM_TIMEOUT_MS = 8_000;
/**
 * Phonon's and Gradium's first samples come about 0.1 s after the request; past this, the next
 * voice speaks.
 */
const VOICE_FIRST_SAMPLES_LIMIT_MS = 2_000;
/**
 * Gradium then sends its audio about twice as fast as Beni speaks it, and Phonon faster still. For
 * the robot, the conversation keeps this gap in the reserve of the last voice of the chain.
 */
const VOICE_PIECE_GAP_LIMIT_MS = 2_000;
/**
 * For the robot only. Gradium renders three short sentences, Beni's longest answer, in about 6 s,
 * and Phonon in about 2 s. The voices of the chain also share one budget under the 15 s that the
 * robot's daemon waits for the whole audio of an answer, which leaves the last one the time to
 * speak (see the conversation's ROBOT_SPEECH_BUDGET_MS).
 */
const VOICE_ROBOT_LIMIT_MS = 10_000;
/** How long the exit waits for the turn under way to end as a quit. */
const QUIT_GRACE_MS = 1_000;
/** What quits from outside the terminal, as Ctrl-C does from inside it. */
const QUIT_SIGNALS = ['SIGINT', 'SIGTERM'] as const;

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
        `${describeHowToAddKey(LLM_API_KEY_ITEM)}\n`,
    );
    return 1;
  }
  const chatModel = makeOpenAiChatModel({
    ...config.llm,
    apiKey: apiKey.secret,
    timeoutMs: LLM_TIMEOUT_MS,
  });
  /** How to bring back each voice of the order that is off, as its warning says. */
  const remedies: string[] = [];
  const gradiumKey = config.voices.order.includes('gradium')
    ? await fetchKeychainSecret(GRADIUM_API_KEY_ITEM, session.signal)
    : null;
  if (gradiumKey !== null && !gradiumKey.ok) {
    const fix = describeHowToAddKey(GRADIUM_API_KEY_ITEM);
    process.stderr.write(
      `Gradium is off, as its key could not be read from the Keychain: ${gradiumKey.error}\n${fix}\n`,
    );
    remedies.push(`Gradium: ${fix}`);
  }
  const voiceLimits = makeVoiceLimits(config.output.kind);
  const phononOptions: PhononVoiceOptions = {
    url: config.voices.phononUrl,
    voices: config.voices.phonon,
    limits: voiceLimits,
    signal: session.signal,
  };
  const phononProblem = config.voices.order.includes('phonon')
    ? await fetchPhononProblem(phononOptions, config.language)
    : null;
  if (phononProblem !== null) {
    const fix = PHONON_FIXES[phononProblem.kind];
    process.stderr.write(`Phonon is off, as ${phononProblem.reason}.\n${fix}\n`);
    remedies.push(`Phonon: ${fix}`);
  }
  const tempDir = mkdtempSync(join(tmpdir(), 'beni-voice-'));
  process.on('exit', () => {
    rmSync(tempDir, { recursive: true, force: true });
  });
  const voices = makeVoices(config.voices, {
    phonon: phononProblem === null ? phononOptions : null,
    gradiumKey: gradiumKey?.ok ? gradiumKey.secret : null,
    limits: voiceLimits,
    tempDir,
    signal: session.signal,
  });
  if (voices.length === 0) {
    process.stderr.write(
      'beni-voice has no voice left to speak with. Bring one back, or add "say" to voices.order ' +
        `in beni-voice.config.json:\n${remedies.map((remedy) => `- ${remedy}\n`).join('')}`,
    );
    return 1;
  }

  // The server of a source that is not active is neither started nor named.
  const sources = selectSources(config.sources);
  const checks = describeStartupChecks(
    sources.map(({ displayName }) => displayName),
    config.output.kind,
  );
  process.stdout.write(`${checks}\n`);
  // The model is offered the tools of each active source as its server lists them when it starts.
  const sourceServers = await startSourceServers(sources, config.tools.timeoutMs);
  const toolServers = [...sourceServers.started.values()];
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
        { servers: toolServers, maxRounds: config.tools.maxRounds },
        SYSTEM_CLOCK,
      ),
      voices,
      output,
      display,
      logger,
    },
    makeConversationSettings(config),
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
    await Promise.all([ttsEndpoint?.close(), ...toolServers.map((server) => server.close())]);
  };
  // The phrases render, and the brain reads what is slow to read cold, while the checks run, so
  // that they add as little as they can to the startup.
  const [startupProblems] = await Promise.all([
    findStartupProblems({
      config,
      recorder,
      output,
      languageModel: chatModel,
      signal: session.signal,
    }),
    conversation.renderAcknowledgements(),
    conversation.keepTheBrainWarm(),
  ]);
  const problems = [
    ...[...sourceServers.failures].map(([source, error]) => describeSourceProblem(source, error)),
    ...(tts !== null && !tts.ok ? [describeTtsEndpointProblem(tts.error)] : []),
    ...startupProblems,
  ];
  if (problems.length > 0) {
    await closeServers();
    process.stderr.write(problems.map((problem) => `${problem}\n`).join(''));
    return 1;
  }

  warnAboutUnavailableTools(sourceServers, logger);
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
  // The turn under way, if any, then ends as a quit; one that hangs does not hold up the exit.
  await Promise.race([
    conversation.waitUntilTheTurnEnds(),
    sleep(QUIT_GRACE_MS, undefined, { ref: false }),
  ]);
  await closeServers();
  process.stdout.write('\nBye.\n');
  return 0;
}

/** The command to add a key, which prompts for it so that it stays out of the shell's history. */
function describeHowToAddKey(item: KeychainItem): string {
  return `Add it with this command, which prompts for the key: ${describeAddCommand(item)}`;
}

/** What the presenter can do about each thing that keeps Phonon from speaking. */
const PHONON_FIXES: Readonly<Record<PhononProblemKind, string>> = {
  language:
    'Leave Phonon out of voices.order for sessions in another language than French, as with: ' +
    'BENI_VOICES=gradium,say',
  'no answer':
    'Start it with: scripts/phonon.sh start, or, if it hangs, start it again with: ' +
    'scripts/phonon.sh stop, then scripts/phonon.sh start',
  'not phonon': "Stop what listens there, and start Phonon's server with: scripts/phonon.sh start",
  'cannot speak':
    "Check voices.phonon.fr, or BENI_PHONON_VOICE_FR, against the server's voices, or start the " +
    'server again with: scripts/phonon.sh stop, then scripts/phonon.sh start',
};

/** What Phonon and Gradium may take; the robot's daemon waits for the whole audio of an answer. */
function makeVoiceLimits(output: OutputSettings['kind']): SpeechLimits {
  return {
    firstSamplesLimitMs: VOICE_FIRST_SAMPLES_LIMIT_MS,
    pieceGapLimitMs: VOICE_PIECE_GAP_LIMIT_MS,
    wholeLimitMs: output === 'robot' ? VOICE_ROBOT_LIMIT_MS : null,
  };
}

interface VoiceDependencies {
  /** Phonon's options, or null to leave Phonon out of the chain, as when it cannot speak. */
  readonly phonon: PhononVoiceOptions | null;
  /** Gradium's key, or null to leave Gradium out of the chain. */
  readonly gradiumKey: string | null;
  readonly limits: SpeechLimits;
  readonly tempDir: string;
  readonly signal: AbortSignal;
}

/** The voice chain, in the order of the settings. */
function makeVoices(settings: VoiceSettings, dependencies: VoiceDependencies): VoiceProvider[] {
  const { phonon, gradiumKey, limits, tempDir, signal } = dependencies;
  const makers: Record<VoiceProviderName, () => VoiceProvider | null> = {
    phonon: () => (phonon === null ? null : makePhononVoice(phonon)),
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
function describeSourceProblem(source: Source, error: string): string {
  return (
    `${source.displayName}'s MCP server did not start with ${describeStartCommand(source)}: ` +
    `${error}. ` +
    'beni-voice reads Twake through mcp-twake-ai: check that it is installed, and log in to ' +
    `Twake with: ${describeLoginCommand(source)}`
  );
}

/**
 * Warns of each allowed tool that a server which started does not offer. Beni starts anyway, and
 * the model is offered the other tools. As Phonon's warning is, the line is for the presenter, on
 * stderr, and the log event carries the same. Warning cannot fail, so there is nothing to return.
 */
function warnAboutUnavailableTools(sourceServers: SourceServers, logger: Logger): void {
  for (const [source, server] of sourceServers.started) {
    for (const unavailable of findUnavailableTools([source], [server])) {
      process.stderr.write(`${describeUnavailableTool(source, unavailable)}\n`);
      logger.warn('tool_unavailable', {
        server: unavailable.server,
        tool: unavailable.tool,
        reason: unavailable.reason,
      });
    }
  }
}

/** What the presenter reads of an allowed tool that its server does not offer. */
function describeUnavailableTool(source: Source, unavailable: UnavailableTool): string {
  const why =
    unavailable.reason === 'missing'
      ? `does not list ${unavailable.tool}`
      : `lists ${unavailable.tool} without saying that it only reads`;
  return `${source.displayName}'s server ${why}, so Beni will not use it.`;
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

/**
 * Enter is the talk key. Ctrl-C, Ctrl-D, a signal, or the end of the input quits. The signals are
 * let go with the terminal, so that a second Ctrl-C ends an exit that hangs.
 */
async function waitUntilTheOperatorQuits(
  conversation: Conversation,
  logger: AppLogger,
): Promise<void> {
  const signalled = new AbortController();
  const quit = (): void => {
    signalled.abort();
  };
  for (const signal of QUIT_SIGNALS) {
    process.once(signal, quit);
  }
  const actions: Readonly<Record<Key, () => void>> = {
    enter: () => {
      pushToTalkAndForget(conversation, logger);
    },
  };
  try {
    await readKeys({
      input: process.stdin,
      signal: signalled.signal,
      onKey: (key) => {
        actions[key]();
      },
    });
  } finally {
    for (const signal of QUIT_SIGNALS) {
      process.off(signal, quit);
    }
  }
}

function pushToTalkAndForget(conversation: Conversation, logger: AppLogger): void {
  conversation.pushToTalk().catch((error: unknown) => {
    logger.error('turn_failed', { message: describeError(error) });
  });
}

process.exit(await main());
