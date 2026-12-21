import { fileURLToPath } from 'node:url';

import { makeFfmpegRecorder } from './adapters/ffmpeg-recorder.ts';
import {
  startLivekitWakeWordDetector,
  WAKE_WORD_MODEL_PATH,
} from './adapters/livekit-wake-word.ts';
import { makeNebiBody, SETUP_WIFI_HINT } from './adapters/nebi-body.ts';
import { makeNebiIntercom } from './adapters/nebi-intercom.ts';
import { makeRobotRecorder } from './adapters/robot-recorder.ts';
import { SILERO_MODEL_PATH } from './adapters/silero-model.ts';
import { startSileroVoiceDetector } from './adapters/silero-vad.ts';
import { SYSTEM_CLOCK } from './adapters/system-clock.ts';
import { readTryKeys } from './adapters/terminal-keys.ts';
import { fetchConfig, listensThroughTheRobot, type OutputSettings } from './config.ts';
import type { Logger, Recorder } from './conversation/ports.ts';
import { MEASURE_USAGE, parseMeasureArguments } from './measuring/arguments.ts';
import { type MeasuringPorts, runMeasuringSession } from './measuring/session.ts';

// `npm run measure` prints what Beni's ears hear, as numbers, every half second, through the
// microphone that Beni's service uses, until Ctrl-C. With the name of a measurement, as
// `npm run measure -- phrase-end`, it runs that measurement in tries instead: Enter starts a try,
// Space cuts it, and a line of figures comes as each try ends, then a summary. It reads the same
// settings (the config file and BENI_OUTPUT, BENI_INPUT and BENI_COCKPIT_URL), and with the
// robot's output it pauses the robot's own voice wake-up as beni-voice does, and resumes it as it
// ends. Numbers only: no file is written, nothing is logged, and no audio is kept. The figures go
// to stdout; what is not a figure, such as what is measured, what a try waits for, and why a
// measuring could not start, goes to stderr.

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
  // A reader that goes away, as `head` does once it has its lines, breaks the pipe, and the next
  // write fails with an error that nothing else hears, which would end the command before the
  // robot's own wake-up is resumed. It stops the measuring as a signal does. Each error is heard,
  // not the first alone: the exit writes to the streams once more.
  for (const stream of [process.stdout, process.stderr]) {
    stream.on('error', stop);
  }
  const voice = await startSileroVoiceDetector({ modelPath: SILERO_MODEL_PATH });
  if (!voice.ok) {
    return refuse(`The voice detector could not start: ${voice.error}`);
  }
  const wakeWord = await startLivekitWakeWordDetector({ modelPath: WAKE_WORD_MODEL_PATH });
  if (!wakeWord.ok) {
    return refuse(`The wake word detector could not start: ${wakeWord.error}`);
  }
  // What talks to the microphone and to nebi-cockpit stays up until the robot's own wake-up is
  // resumed, which the stop would cancel: it is closed once the session is over.
  const closing = new AbortController();
  try {
    const result = await runMeasuringSession(
      {
        ...connect(output, closing.signal),
        voice: voice.meter,
        wakeWord: wakeWord.meter,
        print: (line) => {
          process.stdout.write(`${line}\n`);
        },
        say: (message) => {
          process.stderr.write(`${message}\n`);
        },
        keys: (onKey, signal) => readTryKeys({ input: process.stdin, onKey, signal }),
      },
      {
        microphone: listensThroughTheRobot(output) ? 'robot' : 'mac',
        gainDb: parsed.gainDb,
        signal: stopping.signal,
        ...(parsed.tries === null
          ? {}
          : {
              tries: {
                ...parsed.tries,
                output: output.kind,
                language: loaded.config.language,
                questionSilenceMs: loaded.config.question.silenceMs,
              },
            }),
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
 * What the measuring listens through, and what it drives: the microphone that Beni's service
 * listens through, and, with the robot's output, the robot, for its own voice wake-up alone.
 * Nothing connects before the session asks for it: the intercom opens when the microphone starts.
 */
function connect(
  output: OutputSettings,
  signal: AbortSignal,
): Pick<MeasuringPorts, 'recorder' | 'robot'> {
  if (output.kind === 'mac') {
    return { recorder: makeMacRecorder(signal), robot: null };
  }
  const intercom = makeNebiIntercom({ url: output.cockpitUrl, signal, clock: SYSTEM_CLOCK });
  const robot = makeNebiBody({
    url: output.cockpitUrl,
    signal,
    logger: NO_LOGGER,
    // The session only pauses and resumes the robot's own wake-up: it never speaks.
    renderSpeech: () =>
      Promise.resolve({ ok: false, error: 'the measuring command does not speak' }),
    clock: SYSTEM_CLOCK,
    intercom,
  });
  return {
    recorder: listensThroughTheRobot(output)
      ? makeRobotRecorder({
          intercom,
          clock: SYSTEM_CLOCK,
          startTimeoutMs: MICROPHONE_START_TIMEOUT_MS,
          onPresence: reportTheRobotsMicrophone,
        })
      : makeMacRecorder(signal),
    robot,
  };
}

function makeMacRecorder(signal: AbortSignal): Recorder {
  return makeFfmpegRecorder({
    signal,
    startTimeoutMs: MICROPHONE_START_TIMEOUT_MS,
    logger: NO_LOGGER,
  });
}

/** Tells the person who runs the command that the robot's microphone is gone, or back. */
function reportTheRobotsMicrophone(isPresent: boolean): void {
  process.stderr.write(
    isPresent
      ? "The robot's microphone is back.\n"
      : `The robot's microphone is gone: nothing is heard until it is back. ${SETUP_WIFI_HINT}\n`,
  );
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
