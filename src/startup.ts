import { setTimeout as sleep } from 'node:timers/promises';

import { describeAddCommand, describeHowToAddKey, LLM_API_KEY_ITEM } from './adapters/keychain.ts';
import { SETUP_WIFI_HINT } from './adapters/nebi-body.ts';
import type { OpenAiChatModel } from './adapters/openai-chat-model.ts';
import { runProcess } from './adapters/processes.ts';
import { hasSayVoice, MANAGE_VOICES_PATH } from './adapters/say-voice.ts';
import {
  describeLoginCommand,
  describeStartCommand,
  type SourceFailure,
  type SourceServers,
} from './adapters/source-servers.ts';
import { fetchTranscriptionHealth } from './adapters/transcription-client.ts';
import { fetchInboxId, LIST_MAILBOXES_TOOL } from './adapters/twake-mail-inbox.ts';
import { type AudioFrame, isDigitalSilence } from './audio/frames.ts';
import {
  type Config,
  listensThroughTheRobot,
  type MicrophoneInput,
  type OutputSettings,
} from './config.ts';
import {
  findUnavailableTools,
  isOffered,
  type UnavailableTool,
} from './conversation/allowed-tools.ts';
import type { LogFields, OutputTarget, Recorder } from './conversation/ports.ts';
import { SOURCE_NAMES, type Source, SOURCES } from './conversation/sources.ts';
import { ensureFullStop, joinInEnglish, normalizeToOneLine } from './text.ts';

const MICROPHONE_PROBE_MS = 500;

/** What the presenter does about a microphone that does not work, which depends on whose it is. */
interface MicrophoneWords {
  /** What the microphone is called as a sentence begins with it. */
  readonly name: string;
  /** What to do when it does not start, or stops. */
  readonly fix: string;
  /** What to do when it sends only silence. */
  readonly silenceFix: string;
}

const MAC_MICROPHONE_FIX =
  'Allow your terminal app in System Settings > Privacy & Security > Microphone, then restart beni-voice.';

const ROBOT_MICROPHONE_FIX =
  'Check that nebi-cockpit is running and that the robot is connected from its page. ' +
  `${SETUP_WIFI_HINT}.`;

/** How each microphone is called, and what the presenter does when it does not work. */
const MICROPHONES: Readonly<Record<MicrophoneInput, MicrophoneWords>> = {
  mac: {
    name: 'The microphone',
    fix: MAC_MICROPHONE_FIX,
    silenceFix: `${MAC_MICROPHONE_FIX} If it is allowed, check the input device and its level in System Settings > Sound.`,
  },
  robot: {
    name: "The robot's microphone",
    fix: ROBOT_MICROPHONE_FIX,
    silenceFix: ROBOT_MICROPHONE_FIX,
  },
};

/** The audio tools that beni-voice needs, and how to install them. */
export interface AudioTools {
  readonly tools: readonly string[];
  readonly hint: string;
}

/**
 * The audio tools that each output needs when Beni listens through the Mac's microphone, which
 * ffmpeg records: the robot plays Beni's voice itself, so only the Mac's output needs ffplay.
 */
const AUDIO_TOOLS: Readonly<Record<OutputSettings['kind'], AudioTools>> = {
  mac: {
    tools: ['ffmpeg', 'ffplay'],
    hint: 'beni-voice records and plays audio with ffmpeg and ffplay. Install them with: brew install ffmpeg',
  },
  robot: {
    tools: ['ffmpeg'],
    hint: 'beni-voice records audio with ffmpeg. Install it with: brew install ffmpeg',
  },
};

/**
 * The audio tools that the settings need: ffplay plays Beni's voice on the Mac, and ffmpeg records
 * the Mac's microphone. The robot plays Beni's voice itself, and its microphone is read through
 * nebi-cockpit, so Beni needs neither when it listens through it.
 */
export function findAudioTools(output: OutputSettings): AudioTools {
  if (listensThroughTheRobot(output)) {
    return { tools: [], hint: '' };
  }
  return AUDIO_TOOLS[output.kind];
}

/**
 * What beni-voice says that it checks as it starts, such as "Checking ffmpeg, the voices and the
 * microphone…". The display names are those of the active sources: a source that is off is not
 * named. ffmpeg is named only where it is checked, which is not where Beni listens through the
 * robot.
 */
export function describeStartupChecks(
  displayNames: readonly string[],
  output: OutputSettings,
): string {
  const checks = [
    ...(findAudioTools(output).tools.includes('ffmpeg') ? ['ffmpeg'] : []),
    'the voices',
    'the transcription service',
    'the language model',
    ...displayNames,
    ...(output.kind === 'robot' ? ['nebi-cockpit'] : []),
    'the microphone',
  ];
  return `Checking ${joinInEnglish(checks)}…`;
}

/**
 * What the startup warns the presenter of before Beni is ready: a plain line for stderr, and the
 * log event that carries the same.
 */
export interface StartupWarning {
  /** The line for stderr, without its line break. */
  readonly line: string;
  readonly event: string;
  readonly fields: LogFields;
}

/**
 * What the startup warns of in the sources, which it goes on with: each source whose server did
 * not start, in the order of the sources, which Beni leaves out as it does one that is not active,
 * then each allowed tool that the server of a source that started does not offer, which the model
 * is not offered. Each source that started is covered, whichever of the others did not.
 */
export function findSourceWarnings(sourceServers: SourceServers): StartupWarning[] {
  const unavailableSources = SOURCE_NAMES.flatMap((name): StartupWarning[] => {
    const source = SOURCES[name];
    const failure = sourceServers.failures.get(source);
    return failure === undefined
      ? []
      : [
          {
            line: describeUnavailableSource(source, failure),
            event: 'source_unavailable',
            fields: { source: name, reason: failure.reason },
          },
        ];
  });
  const unavailableTools = [...sourceServers.started].flatMap(([source, server]) =>
    findUnavailableTools([source], [server]).map((unavailable): StartupWarning => ({
      line: describeUnavailableTool(source, unavailable),
      event: 'tool_unavailable',
      fields: { server: unavailable.server, tool: unavailable.tool, reason: unavailable.reason },
    })),
  );
  return [...unavailableSources, ...unavailableTools];
}

/**
 * What the presenter reads of a source whose server did not start: why, on one line, and how to
 * fix it. A key is added to the Keychain. The launcher signs in to Twake with its own session,
 * which the presenter opens; a server that signs in to nothing has nothing to add to why.
 */
function describeUnavailableSource(source: Source, failure: SourceFailure): string {
  const said = ensureFullStop(normalizeToOneLine(failure.reason));
  if (failure.kind === 'key') {
    return (
      `${source.displayName} is off, as its key could not be read from the Keychain: ${said} ` +
      describeHowToAddKey(failure.item)
    );
  }
  const why =
    `${source.displayName} is off, as its MCP server did not start with ` +
    `${describeStartCommand(source)}: ${said}`;
  const login = describeLoginCommand(source);
  return login === null
    ? why
    : `${why} beni-voice reads Twake through mcp-twake-ai: check that it is installed, and log in ` +
        `to Twake with: ${login}`;
}

/** What the presenter reads of an allowed tool that its server does not offer. */
function describeUnavailableTool(source: Source, unavailable: UnavailableTool): string {
  const why =
    unavailable.reason === 'missing'
      ? `does not list ${unavailable.tool}`
      : `lists ${unavailable.tool} without saying that it only reads`;
  return `${source.displayName}'s server ${why}, so Beni will not use it.`;
}

/** What the startup learned of the mail's inbox: its id, or the warnings of why it has none. */
export type InboxLookup =
  | { readonly ok: true; readonly id: string }
  | { readonly ok: false; readonly warnings: readonly StartupWarning[] };

/**
 * Pauses the robot's own offline voice wake-up, with the robot's output, as its reactions to a voice
 * take the robot's eyes back from Beni's colours (#159). A refusal is no reason to stop: the startup
 * warns of it, and goes on with eyes that may flicker.
 */
export async function pauseTheRobotsOwnWakeUp(output: OutputTarget): Promise<StartupWarning[]> {
  if (output.kind !== 'robot') {
    return [];
  }
  const paused = await output.body.pauseOwnWakeUp();
  if (paused.ok) {
    return [];
  }
  return [
    {
      line:
        `The robot's own voice wake-up could not be paused (${paused.error}): the robot's eyes ` +
        'may flicker while someone speaks to it.',
      event: 'robot_wake_up_not_paused',
      fields: { message: paused.error },
    },
  ];
}

/**
 * Looks up the mail's inbox on its server, for the mail's line to give the model its id. As for the
 * model, the call is made only when the server lists the tool as one that only reads. With no mail
 * server running, there is nothing to look up and no warning: those of the sources say why.
 */
export async function fetchInboxLookup(sourceServers: SourceServers): Promise<InboxLookup> {
  const server = sourceServers.started.get(SOURCES.mail);
  if (server === undefined) {
    return { ok: false, warnings: [] };
  }
  const listing = server.tools.find(({ name }) => name === LIST_MAILBOXES_TOOL);
  if (listing === undefined || !isOffered(SOURCES.mail, listing)) {
    return makeInboxNotFound(
      `its server does not offer ${LIST_MAILBOXES_TOOL} as a tool that only reads`,
    );
  }
  const inbox = await fetchInboxId(server);
  return inbox.ok ? inbox : makeInboxNotFound(inbox.error);
}

/** What the startup learns when it finds no inbox: the reason, as a warning and as a log event. */
function makeInboxNotFound(reason: string): InboxLookup {
  return {
    ok: false,
    warnings: [
      {
        line:
          `${SOURCES.mail.displayName}'s inbox was not found, as ${reason}. ` +
          'Beni leaves the model to find it, and the model may then name unread mail from ' +
          'another mailbox.',
        event: 'inbox_not_found',
        fields: { reason },
      },
    ],
  };
}

export interface StartupDependencies {
  readonly config: Config;
  readonly recorder: Recorder;
  readonly output: OutputTarget;
  readonly languageModel: OpenAiChatModel;
  readonly signal: AbortSignal;
}

/** Returns what keeps beni-voice from starting, each with how to fix it; empty when ready. */
export async function findStartupProblems(dependencies: StartupDependencies): Promise<string[]> {
  const { config, recorder, output, languageModel, signal } = dependencies;
  const problems: string[] = [];

  const { tools, hint } = findAudioTools(config.output);
  const audioTools = await Promise.all(
    tools.map((tool) => runProcess(tool, ['-version'], { signal })),
  );
  const audioToolErrors = audioTools.flatMap((tool) => (tool.ok ? [] : [tool.error]));
  const hasAudioTools = audioToolErrors.length === 0;
  if (!hasAudioTools) {
    problems.push(`${audioToolErrors.join('; ')}. ${hint}`);
  }

  const voice = config.voices.say[config.language];
  if (config.voices.order.includes('say') && !(await hasSayVoice(voice, signal))) {
    problems.push(
      `The macOS voice ${voice} is not installed. Add it in ${MANAGE_VOICES_PATH}, or choose an ` +
        `installed one in voices.say.${config.language} of beni-voice.config.json.`,
    );
  }

  const health = await fetchTranscriptionHealth(config.transcriptionUrl);
  if (!health.ok) {
    problems.push(
      `The transcription service is not reachable at ${config.transcriptionUrl} (${health.error}). ` +
        'Start it with: uv run --project transcription beni-transcription serve',
    );
  }

  const languageModelProblem = await findLanguageModelProblem(config, languageModel);
  if (languageModelProblem !== null) {
    problems.push(languageModelProblem);
  }

  // The body says why it is not ready, and what to do.
  if (output.kind === 'robot') {
    const ready = await output.body.prepare();
    if (!ready.ok) {
      problems.push(ready.error);
    }
  }

  if (hasAudioTools) {
    const microphone = await findMicrophoneProblem(
      recorder,
      listensThroughTheRobot(config.output) ? 'robot' : 'mac',
    );
    if (microphone !== null) {
      problems.push(microphone);
    }
  }
  return problems;
}

/** Listing the models also tells whether the API takes the key. */
async function findLanguageModelProblem(
  config: Config,
  languageModel: OpenAiChatModel,
): Promise<string | null> {
  const { baseUrl, model } = config.llm;
  const served = await languageModel.fetchServedModels();
  if (!served.ok) {
    return (
      `The language model's API at ${baseUrl} did not list its models: ${served.error}. ` +
      'If it refused the key, replace the key with this command, which prompts for it: ' +
      describeAddCommand(LLM_API_KEY_ITEM)
    );
  }
  if (!served.ids.includes(model)) {
    return (
      `The language model's API at ${baseUrl} does not serve ${model}. Set llm.model in ` +
      `beni-voice.config.json, or BENI_LLM_MODEL, to one of the models it serves: ` +
      served.ids.join(', ')
    );
  }
  return null;
}

/**
 * Records half a second, or the probe's time, and drops it. Digital silence means the presenter
 * cannot be heard: a muted input sends it, and so, presumably, does macOS to a terminal without
 * microphone permission (not checked: the Mac this was built on had the permission). What the
 * presenter is told to do depends on whose microphone it is: the Mac's has its settings, and the
 * robot's has nebi-cockpit.
 */
export async function findMicrophoneProblem(
  recorder: Recorder,
  input: MicrophoneInput,
  probeMs = MICROPHONE_PROBE_MS,
): Promise<string | null> {
  const { name, fix, silenceFix } = MICROPHONES[input];
  const frames: AudioFrame[] = [];
  const started = await recorder.start((frame) => {
    frames.push(frame);
  });
  if (!started.ok) {
    return `${name} did not start: ${started.error}. ${fix}`;
  }
  await sleep(probeMs);
  const stopped = await started.recording.stop();
  if (!stopped.ok) {
    return `${name} stopped unexpectedly: ${stopped.error}. ${fix}`;
  }
  if (isDigitalSilence(frames)) {
    return `${name} sends only silence. ${silenceFix}`;
  }
  return null;
}
