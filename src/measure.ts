import { fileURLToPath } from 'node:url';

import { makeFfmpegRecorder } from './adapters/ffmpeg-recorder.ts';
import { makeFfplaySpeaker } from './adapters/ffplay-speaker.ts';
import {
  startLivekitWakeWordDetector,
  WAKE_WORD_MODEL_PATH,
} from './adapters/livekit-wake-word.ts';
import { makeNebiBodyWithMeter, SETUP_WIFI_HINT } from './adapters/nebi-body.ts';
import { makeNebiIntercom } from './adapters/nebi-intercom.ts';
import { makeRobotRecorder } from './adapters/robot-recorder.ts';
import { SILERO_MODEL_PATH } from './adapters/silero-model.ts';
import { startSileroVoiceDetector } from './adapters/silero-vad.ts';
import { SYSTEM_CLOCK } from './adapters/system-clock.ts';
import { readTryKeys } from './adapters/terminal-keys.ts';
import { type Config, fetchConfig, listensThroughTheRobot, type OutputSettings } from './config.ts';
import type { Logger, Recorder } from './conversation/ports.ts';
import { MEASURE_USAGE, parseMeasureArguments } from './measuring/arguments.ts';
import { makeMacCueOutput, makeRobotCueOutput } from './measuring/cue.ts';
import { findMicrophoneRefusal } from './measuring/measurements.ts';
import { type CueRendering, renderListeningCue, type RenderedCue } from './measuring/render-cue.ts';
import { type MeasuringPorts, runMeasuringSession } from './measuring/session.ts';
import { startVoices } from './voices.ts';

// `npm run measure` prints what Beni's ears hear, as numbers, every half second, through the
// microphone that Beni's service uses, until Ctrl-C. With the name of a measurement, as
// `npm run measure -- phrase-end`, it runs that measurement in tries instead: Enter starts a try,
// Space cuts it, and a line of figures comes as each try ends, then a summary. It reads the same
// settings (the config file and BENI_OUTPUT, BENI_INPUT and BENI_COCKPIT_URL), and with the
// robot's output it pauses the robot's own voice wake-up as beni-voice does, and resumes it as it
// ends. The echo of the listening cue, `cue-echo`, also has Beni say the cue through its output,
// once for each try, with the voice chain's audio that it renders before anything starts. The range
// of the wake phrase, `range`, is run at the conditions that are named after it, as `range
// 1m-seated 3m-standing`, one after the other, and listens through the robot's microphone only: it
// refuses the Mac's before it loads a detector or starts anything else. Numbers only: nothing that
// the microphone hears is written or kept, and nothing is logged. What the command holds beside is
// Beni's own cue, which `cue-echo` renders at the start: the `say` voice writes it to a file in a
// private folder and deletes the file as soon as it has read it, and the command keeps the audio in
// memory for the run and removes the folder as it ends. The figures go to stdout; what is not a
// figure, such as what is measured, what a try waits for, and why a measuring could not start, goes
// to stderr.

const CONFIG_PATH = fileURLToPath(new URL('../beni-voice.config.json', import.meta.url));
/** As beni-voice's, how long a microphone has to start. */
const MICROPHONE_START_TIMEOUT_MS = 5_000;
const USAGE_EXIT_CODE = 2;
/**
 * What stops the measuring from outside the terminal, as Ctrl-C does from inside it: closing the
 * terminal sends SIGHUP, which would otherwise end the command before the robot's own wake-up is
 * resumed.
 */
const STOP_SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const;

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
  const microphone = listensThroughTheRobot(output) ? 'robot' : 'mac';
  // A measurement that this microphone cannot measure is refused before anything starts: no
  // detector is loaded, nothing is rendered, and nothing connects. The session refuses it too, for
  // whoever else runs a session.
  const refusal =
    parsed.tries === null ? null : findMicrophoneRefusal(parsed.tries.measurement, microphone);
  if (refusal !== null) {
    return refuse(refusal);
  }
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
  // The echo of the cue says the cue, so its audio is rendered first, before anything starts or
  // connects: with no voice that can render it, the command refuses, with their reasons, and has
  // touched nothing.
  const rendering =
    parsed.tries?.measurement === 'cue-echo'
      ? await renderTheCue(loaded.config, stopping.signal)
      : null;
  if (rendering !== null && !rendering.ok) {
    return stopping.signal.aborted ? 0 : refuse(rendering.error);
  }
  const cue = rendering === null ? null : rendering.cue;
  if (cue !== null) {
    process.stderr.write(`The listening cue is rendered with the ${cue.voice} voice.\n`);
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
        ...connect(output, closing.signal, cue),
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
        microphone,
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
 * Renders the listening cue with the voice chain as beni-voice starts it, which voices.ts does for
 * both: the voices that are off are told on stderr as beni-voice tells them. A stop during the
 * start renders nothing, and the command ends as it stops.
 */
async function renderTheCue(config: Config, signal: AbortSignal): Promise<CueRendering> {
  const started = await startVoices(config, signal);
  if (started === null) {
    return { ok: false, error: 'Measuring was stopped before the listening cue was rendered.' };
  }
  return renderListeningCue({ ...started, language: config.language });
}

/**
 * What the measuring listens through, and what it drives: the microphone that Beni's service
 * listens through, and, with the robot's output, the robot, for its own voice wake-up. The
 * measurement of the cue's echo also has Beni say the cue through the output, whose audio was
 * rendered before: the Mac's speaker plays it, and the robot's body has the robot say it. Nothing
 * connects before the session asks for it: the intercom opens when the microphone starts.
 */
function connect(
  output: OutputSettings,
  signal: AbortSignal,
  cue: RenderedCue | null,
): Pick<MeasuringPorts, 'recorder' | 'robot' | 'cue'> {
  if (output.kind === 'mac') {
    return {
      recorder: makeMacRecorder(signal),
      robot: null,
      cue:
        cue === null
          ? null
          : makeMacCueOutput({ speaker: makeFfplaySpeaker({ signal }), wav: cue.wav }),
    };
  }
  const intercom = makeNebiIntercom({ url: output.cockpitUrl, signal, clock: SYSTEM_CLOCK });
  const { body: robot, speech } = makeNebiBodyWithMeter({
    url: output.cockpitUrl,
    signal,
    logger: NO_LOGGER,
    // The session only pauses and resumes the robot's own wake-up, and says the cue, rendered
    // before it began: it says nothing else.
    renderSpeech: (text) =>
      Promise.resolve(
        cue === null
          ? { ok: false, error: 'the measuring command does not speak' }
          : text === cue.text
            ? { ok: true, wav: cue.wav }
            : { ok: false, error: 'the measuring command says only the listening cue' },
      ),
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
    cue: cue === null ? null : makeRobotCueOutput({ speech, body: robot, text: cue.text }),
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
