import { fileURLToPath } from 'node:url';

import { makeFfmpegRecorder } from './adapters/ffmpeg-recorder.ts';
import {
  startLivekitWakeWordDetector,
  WAKE_WORD_MODEL_PATH,
} from './adapters/livekit-wake-word.ts';
import { makeNebiBody, SETUP_WIFI_HINT } from './adapters/nebi-body.ts';
import { type IntercomSession, makeNebiIntercom } from './adapters/nebi-intercom.ts';
import { makeRobotRecorder } from './adapters/robot-recorder.ts';
import { SILERO_MODEL_PATH } from './adapters/silero-model.ts';
import { startSileroVoiceDetector } from './adapters/silero-vad.ts';
import { SYSTEM_CLOCK } from './adapters/system-clock.ts';
import { fetchConfig, listensThroughTheRobot, type OutputSettings } from './config.ts';
import type { Logger, Recorder } from './conversation/ports.ts';
import { MEASURE_USAGE, parseMeasureArguments } from './measuring/arguments.ts';
import { runMeasuringSession } from './measuring/session.ts';

// `npm run measure` prints what Beni's ears hear, as numbers, every half second, through the
// microphone that Beni's service uses, until Ctrl-C. It reads the same settings (the config file
// and BENI_OUTPUT, BENI_INPUT and BENI_COCKPIT_URL), and with the robot's output it pauses the
// robot's own voice wake-up as beni-voice does, and resumes it as it ends. Numbers only: no file is
// written, nothing is logged, and no audio is kept. The figures go to stdout; what is not a figure,
// such as what is measured and why a measuring could not start, goes to stderr.

const CONFIG_PATH = fileURLToPath(new URL('../beni-voice.config.json', import.meta.url));
/** As beni-voice's, how long a microphone has to start. */
const MICROPHONE_START_TIMEOUT_MS = 5_000;
const USAGE_EXIT_CODE = 2;
/** What stops the measuring from outside the terminal, as Ctrl-C does from inside it. */
const STOP_SIGNALS = ['SIGINT', 'SIGTERM'] as const;

/** Nothing is logged: the command prints figures, and what it says is for the person who runs it. */
const NO_LOGGER: Logger = {
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
};

async function main(args: readonly string[]): Promise<number> {
  const parsed = parseMeasureArguments(args);
  if (parsed.kind === 'help') {
    process.stdout.write(`${MEASURE_USAGE}\n`);
    return 0;
  }
  if (parsed.kind === 'invalid') {
    process.stderr.write(`${parsed.error}\n${MEASURE_USAGE}\n`);
    return USAGE_EXIT_CODE;
  }
  const loaded = await fetchConfig(CONFIG_PATH, process.env);
  if (!loaded.ok) {
    process.stderr.write(loaded.errors.map((error) => `${error}\n`).join(''));
    return 1;
  }
  const { output } = loaded.config;
  // Ctrl-C, or a signal that stops, is heard from the start, and each is heard once, so that a
  // second Ctrl-C ends a stop that hangs. During the startup it stops the measuring before it begins.
  const stopping = new AbortController();
  const stop = (): void => {
    stopping.abort();
  };
  for (const signal of STOP_SIGNALS) {
    process.once(signal, stop);
  }
  const voice = await startSileroVoiceDetector({ modelPath: SILERO_MODEL_PATH });
  if (!voice.ok) {
    return refuse(`The voice detector could not start: ${voice.error}`);
  }
  const wakeWord = await startLivekitWakeWordDetector({ modelPath: WAKE_WORD_MODEL_PATH });
  if (!wakeWord.ok) {
    return refuse(`The wake word detector could not start: ${wakeWord.error}`);
  }
  // What talks to nebi-cockpit stays up until the robot's own wake-up is resumed, which the stop
  // would cancel: it is closed once the session is over.
  const closing = new AbortController();
  try {
    const intercom =
      output.kind === 'robot'
        ? makeNebiIntercom({ url: output.cockpitUrl, signal: closing.signal, clock: SYSTEM_CLOCK })
        : null;
    const result = await runMeasuringSession(
      {
        recorder: makeRecorder(output, intercom, closing.signal),
        voice: voice.meter,
        wakeWord: wakeWord.meter,
        robot:
          output.kind === 'robot' && intercom !== null
            ? makeNebiBody({
                url: output.cockpitUrl,
                signal: closing.signal,
                logger: NO_LOGGER,
                // The session only pauses and resumes the robot's own wake-up: it never speaks.
                renderSpeech: () =>
                  Promise.resolve({ ok: false, error: 'the measuring command does not speak' }),
                clock: SYSTEM_CLOCK,
                intercom,
              })
            : null,
        print: (line) => {
          process.stdout.write(`${line}\n`);
        },
        say: (message) => {
          process.stderr.write(`${message}\n`);
        },
      },
      {
        microphone: listensThroughTheRobot(output) ? 'robot' : 'mac',
        gainDb: parsed.gainDb,
        signal: stopping.signal,
      },
    );
    return result.ok ? 0 : refuse(result.error);
  } finally {
    closing.abort();
  }
}

/** Says why the command ends, on stderr, and gives its exit code for a failure. */
function refuse(reason: string): number {
  process.stderr.write(`${reason}\n`);
  return 1;
}

/**
 * The recorder of the microphone that Beni's service uses: the robot's, through its intercom, with
 * the robot's output unless the input is the Mac's, and else the Mac's, through ffmpeg. It tells the
 * person who runs the command when the robot's microphone is gone, and when it is back.
 */
function makeRecorder(
  output: OutputSettings,
  intercom: IntercomSession | null,
  signal: AbortSignal,
): Recorder {
  if (intercom !== null && listensThroughTheRobot(output)) {
    return makeRobotRecorder({
      intercom,
      clock: SYSTEM_CLOCK,
      startTimeoutMs: MICROPHONE_START_TIMEOUT_MS,
      onPresence: (present) => {
        process.stderr.write(
          present
            ? "The robot's microphone is back.\n"
            : `The robot's microphone is gone: nothing is heard until it is back. ${SETUP_WIFI_HINT}\n`,
        );
      },
    });
  }
  return makeFfmpegRecorder({
    signal,
    startTimeoutMs: MICROPHONE_START_TIMEOUT_MS,
    logger: NO_LOGGER,
  });
}

/** Settles once what was written to the stream before has been handed to the system. */
function flush(stream: NodeJS.WriteStream): Promise<void> {
  return new Promise((resolve) => {
    stream.write('', () => {
      resolve();
    });
  });
}

const exitCode = await main(process.argv.slice(2));
// A pipe may take a write later than the call, and the exit would cut it short.
await Promise.all([flush(process.stdout), flush(process.stderr)]);
process.exit(exitCode);
