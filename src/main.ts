import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

import { makeDaemonBody } from './adapters/daemon-body.ts';
import { makeFfmpegRecorder } from './adapters/ffmpeg-recorder.ts';
import { makeFfplaySpeaker } from './adapters/ffplay-speaker.ts';
import { type AppLogger, makeJsonLogger } from './adapters/json-logger.ts';
import { describeAddCommand, fetchKeychainSecret, LLM_API_KEY_ITEM } from './adapters/keychain.ts';
import { makeOpenAiChatModel } from './adapters/openai-chat-model.ts';
import { makeSayVoice } from './adapters/say-voice.ts';
import { SYSTEM_CLOCK } from './adapters/system-clock.ts';
import { makeTerminalDisplay } from './adapters/terminal-display.ts';
import { makeTranscriptionClient } from './adapters/transcription-client.ts';
import { startTtsEndpoint } from './adapters/tts-endpoint.ts';
import { fetchConfig, type OutputSettings } from './config.ts';
import { makeChatBrain } from './conversation/chat-brain.ts';
import { Conversation } from './conversation/conversation.ts';
import { LANGUAGE_NAMES } from './conversation/language.ts';
import type { OutputTarget } from './conversation/ports.ts';
import { describeError } from './errors.ts';
import { findStartupProblems } from './startup.ts';

const CONFIG_PATH = fileURLToPath(new URL('../beni-voice.config.json', import.meta.url));
const MICROPHONE_START_TIMEOUT_MS = 5_000;
/** Past this, Beni apologizes rather than keep the presenter waiting. */
const LLM_TIMEOUT_MS = 8_000;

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
        `Add it with this command, which prompts for the key: ${describeAddCommand(LLM_API_KEY_ITEM)}\n`,
    );
    return 1;
  }
  const chatModel = makeOpenAiChatModel({
    ...config.llm,
    apiKey: apiKey.secret,
    timeoutMs: LLM_TIMEOUT_MS,
  });
  const tempDir = mkdtempSync(join(tmpdir(), 'beni-voice-'));
  process.on('exit', () => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  const recorder = makeFfmpegRecorder({
    signal: session.signal,
    startTimeoutMs: MICROPHONE_START_TIMEOUT_MS,
  });
  const output = makeOutputTarget(config.output, session.signal);
  const display = makeTerminalDisplay(process.stdout);
  const conversation = new Conversation(
    {
      clock: SYSTEM_CLOCK,
      recorder,
      transcriber: makeTranscriptionClient({
        url: config.transcriptionUrl,
        signal: session.signal,
      }),
      brain: makeChatBrain(chatModel, config.language),
      voices: [makeSayVoice({ voices: config.voices.say, tempDir, signal: session.signal })],
      output,
      display,
      logger,
    },
    { language: config.language },
  );

  const robotChecks = config.output.kind === 'robot' ? ", the robot's daemon" : '';
  process.stdout.write(
    `Checking ffmpeg, the voice, the transcription service, the language model${robotChecks} ` +
      'and the microphone…\n',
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
  const problems = [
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
    await ttsEndpoint?.close();
    process.stderr.write(problems.map((problem) => `${problem}\n`).join(''));
    return 1;
  }

  process.stdout.write(
    `Beni is ready. Session language: ${LANGUAGE_NAMES[config.language]}. ` +
      `${describeOutput(config.output)}\n`,
  );
  display.show({ type: 'phase', phase: 'idle' });

  await waitUntilTheOperatorQuits(conversation, logger);
  await conversation.shutdown();
  await ttsEndpoint?.close();
  session.abort();
  process.stdout.write('\nBye.\n');
  return 0;
}

function makeOutputTarget(settings: OutputSettings, signal: AbortSignal): OutputTarget {
  return settings.kind === 'robot'
    ? { kind: 'robot', body: makeDaemonBody({ url: settings.daemonUrl, signal }) }
    : { kind: 'mac', speaker: makeFfplaySpeaker({ signal }) };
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
