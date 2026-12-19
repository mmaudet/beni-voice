import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

import { makeFfmpegRecorder } from './adapters/ffmpeg-recorder.ts';
import { makeFfplaySpeaker } from './adapters/ffplay-speaker.ts';
import { makeGradiumVoice } from './adapters/gradium-voice.ts';
import { makeJsonLogger } from './adapters/json-logger.ts';
import {
  describeHowToAddKey,
  fetchKeychainSecret,
  GRADIUM_API_KEY_ITEM,
  LLM_API_KEY_ITEM,
} from './adapters/keychain.ts';
import {
  startLivekitWakeWordDetector,
  WAKE_WORD_MODEL_PATH,
} from './adapters/livekit-wake-word.ts';
import { makeNebiBody, SETUP_WIFI_HINT } from './adapters/nebi-body.ts';
import { type IntercomSession, makeNebiIntercom } from './adapters/nebi-intercom.ts';
import { makeOpenAiChatModel } from './adapters/openai-chat-model.ts';
import {
  fetchPhononProblem,
  makePhononVoice,
  type PhononProblemKind,
  type PhononVoiceOptions,
} from './adapters/phonon-voice.ts';
import { makeRobotRecorder } from './adapters/robot-recorder.ts';
import { makeSayVoice } from './adapters/say-voice.ts';
import { SILERO_MODEL_PATH } from './adapters/silero-model.ts';
import { startSileroVoiceDetector } from './adapters/silero-vad.ts';
import { startSourceServers } from './adapters/source-servers.ts';
import type { SpeechLimits } from './adapters/speech-stream.ts';
import { SYSTEM_CLOCK } from './adapters/system-clock.ts';
import { makeTerminalDisplay } from './adapters/terminal-display.ts';
import { type Key, readKeys } from './adapters/terminal-keys.ts';
import { makeTranscriptionClient } from './adapters/transcription-client.ts';
import {
  fetchConfig,
  listensThroughTheRobot,
  makeBrainSettings,
  makeConversationSettings,
  type OutputSettings,
  type VoiceProviderName,
  type VoiceSettings,
} from './config.ts';
import { makeChatBrain } from './conversation/chat-brain.ts';
import { Conversation } from './conversation/conversation.ts';
import { LANGUAGE_NAMES } from './conversation/language.ts';
import type {
  Logger,
  OutputTarget,
  Recorder,
  Synthesis,
  VoiceProvider,
  WakeWordDetector,
} from './conversation/ports.ts';
import { findActiveSources, selectSources } from './conversation/sources.ts';
import { makeFailureLogger } from './errors.ts';
import { pauseTheRobotsOwnWakeUp, resumeTheRobotsOwnWakeUp } from './robot-wake-up.ts';
import {
  describeStartupChecks,
  fetchInboxLookup,
  findSourceWarnings,
  findStartupProblems,
  type StartupWarning,
} from './startup.ts';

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
 * For the robot only, which speaks once the whole audio of an answer is rendered. Gradium renders
 * three short sentences, Beni's longest answer, in about 6 s, and Phonon in about 2 s. The voices
 * of the chain also share one budget, which leaves the last one the time to speak (see the
 * conversation's ROBOT_SPEECH_BUDGET_MS).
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
  // Ctrl-C, or a signal that quits, is heard from the start: during the startup, it cancels what
  // the startup waits for, and the startup ends as a quit does; once Beni is ready, it ends the
  // session. Each signal is heard once, so that a second Ctrl-C ends an exit that hangs.
  const quitting = new AbortController();
  const quit = (): void => {
    quitting.abort();
  };
  for (const signal of QUIT_SIGNALS) {
    process.once(signal, quit);
  }
  // A call, as the signal comes while the startup awaits, which a check of the flag would not see.
  const hasQuit = (): boolean => quitting.signal.aborted;
  const startup = { done: false };
  quitting.signal.addEventListener(
    'abort',
    () => {
      if (!startup.done) {
        session.abort();
      }
    },
    { once: true },
  );
  const detectorStart = await startSileroVoiceDetector({ modelPath: SILERO_MODEL_PATH });
  if (hasQuit()) {
    return endAsAQuit();
  }
  if (!detectorStart.ok) {
    process.stderr.write(`The voice detector could not start: ${detectorStart.error}\n`);
    return 1;
  }
  const wakeWord = config.handsFree ? await startWakeWordDetector(logger) : null;
  // The key is read before the startup checks, as the brain cannot be built without it.
  const apiKey = await fetchKeychainSecret(LLM_API_KEY_ITEM, session.signal);
  if (hasQuit()) {
    return endAsAQuit();
  }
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
  if (hasQuit()) {
    return endAsAQuit();
  }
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
  if (hasQuit()) {
    return endAsAQuit();
  }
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
    config.output,
  );
  process.stdout.write(`${checks}\n`);
  // The model is offered the tools of each active source as its server lists them when it starts.
  // A source whose server does not start is left out as one that is not active is, and warned of
  // once the checks have passed: Beni starts with the others, or with none.
  const sourceServers = await startSourceServers(sources, {
    callTimeoutMs: config.tools.timeoutMs,
    language: config.language,
    fetchKey: (item) => fetchKeychainSecret(item, session.signal),
  });
  const toolServers = [...sourceServers.started.values()];
  const closeServers = async (): Promise<void> => {
    await Promise.all(toolServers.map((server) => server.close()));
  };
  // The brain's persona gives the model the inbox's id, so the id is looked up before the brain is
  // built. Beni starts without it when the lookup fails, and the warning comes with the others.
  const inboxLookup = await fetchInboxLookup(sourceServers);
  if (hasQuit()) {
    return endAsAQuit(closeServers);
  }
  // The robot's intercom, which Beni's voice shares with the robot's microphone when Beni listens
  // through it: one session for the run, which the Mac's output has none of.
  const intercom =
    config.output.kind === 'robot'
      ? makeNebiIntercom({
          url: config.output.cockpitUrl,
          signal: session.signal,
          clock: SYSTEM_CLOCK,
        })
      : null;
  const recorder = makeRecorder(config.output, { signal: session.signal, logger, intercom });
  // The robot's body renders what Beni says through the conversation, which is built with the
  // output, so the body asks the conversation only once Beni speaks, when it exists.
  const output = makeOutputTarget(config.output, {
    signal: session.signal,
    logger,
    renderSpeech: (text) => conversation.renderSpeech(text),
    intercom,
  });
  const display = makeTerminalDisplay(process.stdout);
  const conversation = new Conversation(
    {
      clock: SYSTEM_CLOCK,
      recorder,
      voiceDetector: detectorStart.detector,
      ...(wakeWord === null ? {} : { wakeWord }),
      transcriber: makeTranscriptionClient({
        url: config.transcriptionUrl,
        signal: session.signal,
      }),
      brain: makeChatBrain(
        chatModel,
        makeBrainSettings(config),
        {
          servers: toolServers,
          maxRounds: config.tools.maxRounds,
          inboxId: inboxLookup.ok ? inboxLookup.id : null,
        },
        SYSTEM_CLOCK,
      ),
      voices,
      output,
      display,
      logger,
    },
    // Beni says a phrase for the sources that it reads, which are those that started.
    makeConversationSettings(config, config.language, findActiveSources(toolServers)),
  );

  // The phrases render, and the brain reads what is slow to read cold, while the checks run, so
  // that they add as little as they can to the startup.
  const [problems] = await Promise.all([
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
  if (hasQuit()) {
    return endAsAQuit(closeServers);
  }
  // From here a quit ends the session, which the startup no longer cancels.
  startup.done = true;
  if (problems.length > 0) {
    await closeServers();
    process.stderr.write(problems.map((problem) => `${problem}\n`).join(''));
    return 1;
  }

  const wakeUpWarnings = await pauseTheRobotsOwnWakeUp(output);
  // Whatever ends the session, the robot's own voice wake-up comes back as beni-voice lets the
  // robot go, before the session ends, which would cancel the request.
  try {
    warnAboutStartup(
      [
        ...findSourceWarnings(sourceServers),
        ...(inboxLookup.ok ? [] : inboxLookup.warnings),
        ...wakeUpWarnings,
      ],
      logger,
    );
    process.stdout.write(
      `Beni is ready. Session language: ${LANGUAGE_NAMES[config.language]}. ` +
        `Voices: ${voices.map((voice) => voice.name).join(', then ')}. ` +
        `${describeOutput(config.output)}\n`,
    );
    // Beni waits for its wake word, if it can hear one, and else for the talk key.
    await conversation.start();

    await waitUntilTheOperatorQuits(conversation, logger, quitting.signal);
    // The signals are let go as the exit begins, so that a second Ctrl-C ends an exit that hangs.
    for (const signal of QUIT_SIGNALS) {
      process.off(signal, quit);
    }
    await conversation.shutdown();
  } finally {
    await resumeTheRobotsOwnWakeUp(output, logger);
  }
  // Stops Beni's voice, and any request under way, without waiting for the servers to close.
  session.abort();
  // The turn under way, if any, then ends as a quit; one that hangs does not hold up the exit.
  await Promise.race([
    conversation.waitUntilTheTurnEnds(),
    sleep(QUIT_GRACE_MS, undefined, { ref: false }),
  ]);
  return endAsAQuit(closeServers);
}

/** Ends beni-voice as a quit does, once the servers that it started, if any, are closed. */
async function endAsAQuit(closeServers?: () => Promise<void>): Promise<number> {
  await closeServers?.();
  process.stdout.write('\nBye.\n');
  return 0;
}

/**
 * The detector of the wake word "Hé Beni", or null, with why on stderr, when it cannot start. Beni
 * then waits for the talk key alone, as it does when hands-free listening is off in the config:
 * the model is one that the presenter trains, so its absence is no reason to refuse to start.
 */
async function startWakeWordDetector(logger: Logger): Promise<WakeWordDetector | null> {
  const started = await startLivekitWakeWordDetector({ modelPath: WAKE_WORD_MODEL_PATH });
  if (started.ok) {
    return started.detector;
  }
  process.stderr.write(`Hands-free listening is off, as ${started.error}\n`);
  logger.warn('hands_free_unavailable', { message: started.error });
  return null;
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

/** What Phonon and Gradium may take; the robot speaks once the whole audio of an answer is rendered. */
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

interface OutputDependencies {
  readonly signal: AbortSignal;
  readonly logger: Logger;
  /** Renders what Beni says with the voice chain, for the robot's body. */
  readonly renderSpeech: (text: string) => Promise<Synthesis>;
  /** The robot's intercom, which the robot's output has and the Mac's has not. */
  readonly intercom: IntercomSession | null;
}

function makeOutputTarget(
  settings: OutputSettings,
  { signal, logger, renderSpeech, intercom }: OutputDependencies,
): OutputTarget {
  if (settings.kind === 'mac') {
    return { kind: 'mac', speaker: makeFfplaySpeaker({ signal }) };
  }
  if (intercom === null) {
    throw new Error("the robot's output needs the robot's intercom");
  }
  const body = makeNebiBody({
    url: settings.cockpitUrl,
    signal,
    logger,
    renderSpeech,
    clock: SYSTEM_CLOCK,
    intercom,
  });
  return { kind: 'robot', body };
}

/**
 * The recorder of the microphone that Beni listens through: the robot's, through its intercom, with
 * the robot's output unless the input is the Mac's, and else the Mac's, through ffmpeg. It tells the
 * presenter when the robot's microphone is gone, and when it is back.
 */
function makeRecorder(
  settings: OutputSettings,
  { signal, logger, intercom }: Pick<OutputDependencies, 'signal' | 'logger' | 'intercom'>,
): Recorder {
  if (intercom !== null && listensThroughTheRobot(settings)) {
    return makeRobotRecorder({
      intercom,
      clock: SYSTEM_CLOCK,
      startTimeoutMs: MICROPHONE_START_TIMEOUT_MS,
      onPresence: (present) => {
        reportRobotPresence(present, logger);
      },
    });
  }
  return makeFfmpegRecorder({ signal, startTimeoutMs: MICROPHONE_START_TIMEOUT_MS, logger });
}

/**
 * Warns of what the startup finds wrong and goes on with: in the sources, and the robot's own voice
 * wake-up that could not be paused. Beni starts anyway. As Phonon's warning is, the line is for the
 * presenter, on stderr, and the log event carries the same. Warning cannot fail, so there is
 * nothing to return.
 */
function warnAboutStartup(warnings: readonly StartupWarning[], logger: Logger): void {
  for (const warning of warnings) {
    process.stderr.write(`${warning.line}\n`);
    logger.warn(warning.event, warning.fields);
  }
}

/**
 * Says in the terminal that the robot's microphone is gone, with what brings it back, or that it is
 * back, and logs it. Hands-free listening goes on meanwhile, as nebi-cockpit reconnects the robot.
 */
function reportRobotPresence(present: boolean, logger: Logger): void {
  if (present) {
    process.stdout.write("The robot's microphone is back.\n");
    logger.info('robot_microphone_back', {});
    return;
  }
  process.stdout.write(
    `The robot's microphone is gone: Beni hears nothing until it is back. ${SETUP_WIFI_HINT}\n`,
  );
  logger.warn('robot_microphone_gone', {});
}

function describeOutput(settings: OutputSettings): string {
  if (settings.kind === 'mac') {
    return "Beni speaks on the Mac's speaker.";
  }
  return `Beni speaks through the robot, driven by nebi-cockpit at ${settings.cockpitUrl}.`;
}

/**
 * Enter is the talk key, and M mutes hands-free listening, or turns it back on. Ctrl-C, Ctrl-D,
 * the end of the input, or the quitting signal, which a signal that quits aborts, ends the wait,
 * at once when it came during the startup.
 */
async function waitUntilTheOperatorQuits(
  conversation: Conversation,
  logger: Logger,
  quitting: AbortSignal,
): Promise<void> {
  const actions: Readonly<Record<Key, () => void>> = {
    enter: () => {
      pushToTalkAndForget(conversation, logger);
    },
    m: () => {
      muteOrUnmuteAndForget(conversation, logger);
    },
  };
  await readKeys({
    input: process.stdin,
    signal: quitting,
    onKey: (key) => {
      actions[key]();
    },
  });
}

function pushToTalkAndForget(conversation: Conversation, logger: Logger): void {
  conversation.pushToTalk().catch(makeFailureLogger(logger, 'turn_failed'));
}

function muteOrUnmuteAndForget(conversation: Conversation, logger: Logger): void {
  conversation.muteOrUnmute().catch(makeFailureLogger(logger, 'hands_free_failed'));
}

process.exit(await main());
