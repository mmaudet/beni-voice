import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

import { makeFfmpegRecorder } from './adapters/ffmpeg-recorder.ts';
import { makeFfplaySpeaker } from './adapters/ffplay-speaker.ts';
import { type AppLogger, makeJsonLogger } from './adapters/json-logger.ts';
import { makeSayVoice } from './adapters/say-voice.ts';
import { SYSTEM_CLOCK } from './adapters/system-clock.ts';
import { makeTerminalDisplay } from './adapters/terminal-display.ts';
import { makeTranscriptionClient } from './adapters/transcription-client.ts';
import { fetchConfig } from './config.ts';
import { Conversation } from './conversation/conversation.ts';
import { LANGUAGE_NAMES } from './conversation/language.ts';
import { describeError } from './errors.ts';
import { findStartupProblems } from './startup.ts';

const CONFIG_PATH = fileURLToPath(new URL('../beni-voice.config.json', import.meta.url));
const MICROPHONE_START_TIMEOUT_MS = 5_000;

async function main(): Promise<number> {
  const loaded = await fetchConfig(CONFIG_PATH, process.env);
  if (!loaded.ok) {
    process.stderr.write(loaded.errors.map((error) => `${error}\n`).join(''));
    return 1;
  }
  const { config } = loaded;
  const logger = makeJsonLogger({ level: config.logLevel, output: process.stderr });
  const session = new AbortController();
  const tempDir = mkdtempSync(join(tmpdir(), 'beni-voice-'));
  process.on('exit', () => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  const recorder = makeFfmpegRecorder({
    signal: session.signal,
    startTimeoutMs: MICROPHONE_START_TIMEOUT_MS,
  });
  process.stdout.write(
    'Checking ffmpeg, the voice, the transcription service and the microphone…\n',
  );
  const problems = await findStartupProblems({ config, recorder, signal: session.signal });
  if (problems.length > 0) {
    process.stderr.write(problems.map((problem) => `${problem}\n`).join(''));
    return 1;
  }

  const display = makeTerminalDisplay(process.stdout);
  const conversation = new Conversation(
    {
      clock: SYSTEM_CLOCK,
      recorder,
      transcriber: makeTranscriptionClient({
        url: config.transcriptionUrl,
        signal: session.signal,
      }),
      voices: [makeSayVoice({ tempDir, signal: session.signal })],
      output: { kind: 'mac', speaker: makeFfplaySpeaker({ signal: session.signal }) },
      display,
      logger,
    },
    { language: config.language },
  );
  process.stdout.write(`Beni is ready. Session language: ${LANGUAGE_NAMES[config.language]}.\n`);
  display.show({ type: 'phase', phase: 'idle' });

  await waitUntilTheOperatorQuits(conversation, logger);
  await conversation.shutdown();
  session.abort();
  process.stdout.write('\nBye.\n');
  return 0;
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
