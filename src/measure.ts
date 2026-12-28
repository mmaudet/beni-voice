import { fileURLToPath } from 'node:url';

import { makeFfmpegRecorder } from './adapters/ffmpeg-recorder.ts';
import { makeFfplaySpeaker } from './adapters/ffplay-speaker.ts';
import {
  startLivekitWakeWordDetector,
  WAKE_WORD_MODEL_PATH,
} from './adapters/livekit-wake-word.ts';
import { makeNebiBodyWithMeter, SETUP_WIFI_HINT } from './adapters/nebi-body.ts';
import { connectWebSocket } from './adapters/intercom-socket.ts';
import { makeNebiIntercom } from './adapters/nebi-intercom.ts';
import { makeNebiSpeaker } from './adapters/nebi-speaker.ts';
import { makeRobotRecorder } from './adapters/robot-recorder.ts';
import { makeSentFrameTap } from './adapters/sent-frame-tap.ts';
import { SILERO_MODEL_PATH } from './adapters/silero-model.ts';
import { startSileroVoiceDetector } from './adapters/silero-vad.ts';
import { SYSTEM_CLOCK } from './adapters/system-clock.ts';
import { readTryKeys } from './adapters/terminal-keys.ts';
import { type Config, fetchConfig, listensThroughTheRobot, type OutputSettings } from './config.ts';
import type { Logger, Recorder } from './conversation/ports.ts';
import { makeRobotAnswerOutput } from './measuring/answer-output.ts';
import { MEASURE_USAGE, parseMeasureArguments } from './measuring/arguments.ts';
import { makeMacCueOutput, makeRobotCueOutput } from './measuring/cue.ts';
import { findMicrophoneRefusal, type MeasurementName } from './measuring/measurements.ts';
import { renderAnswers, type RenderedAnswers } from './measuring/render-answers.ts';
import { renderListeningCue, type RenderedCue } from './measuring/render-cue.ts';
import type { RenderOptions } from './measuring/render-options.ts';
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
// refuses the Mac's before it loads a detector or starts anything else. The wake word over Beni's
// own voice, `own-voice`, is run at conditions too, as `own-voice nobody 1m`, and has Beni say a
// fixed set of long answers through the robot, rendered at the start like the cue and said the way
// the session's output says them, with the audio that goes out told of from the frames that go to
// the intercom; it listens through the robot's microphone only too. Numbers only: nothing that the
// microphone hears is written or kept, and nothing is logged. What the command holds beside is
// Beni's own audio, which `cue-echo` and `own-voice` render at the start: the `say` voice writes it
// to a file in a private folder and deletes the file as soon as it has read it, and the command
// keeps the audio in memory for the run and removes the folder as it ends. The figures go to
// stdout; what is not a figure, such as what is measured, what a try waits for, and why a measuring
// could not start, goes to stderr.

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
  // What the measurement has Beni say, the cue of the echo of the cue or the answers of own-voice,
  // is rendered first, before anything starts or connects: with no voice that can render it, the
  // command refuses, with their reasons, and has touched nothing.
  const rendering = await renderWhatIsSaid(
    parsed.tries?.measurement,
    loaded.config,
    stopping.signal,
  );
  if (!rendering.ok) {
    return stopping.signal.aborted ? 0 : refuse(rendering.error);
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
        ...connect(output, closing.signal, rendering.rendered),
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

/** What a rendering that failed says, and what any rendering gives when it did not. */
interface RenderingFailed {
  readonly ok: false;
  readonly error: string;
}

/**
 * Renders what the measurement says with the voice chain as beni-voice starts it, which voices.ts
 * does for all of it: the voices that are off are told on stderr as beni-voice tells them. A stop
 * during the start renders nothing, and the command ends as it stops, saying `stopped`.
 */
async function renderThroughTheVoices<Rendering extends { readonly ok: true }>(
  config: Config,
  signal: AbortSignal,
  stopped: string,
  render: (options: RenderOptions) => Promise<Rendering | RenderingFailed>,
): Promise<Rendering | RenderingFailed> {
  const started = await startVoices(config, signal);
  if (started === null) {
    return { ok: false, error: stopped };
  }
  return render({ ...started, language: config.language });
}

/** What the measuring says through the output: the audio rendered before it began, by its text. */
interface RenderedAudio {
  readonly cue: RenderedCue | null;
  readonly answers: RenderedAnswers | null;
}

/**
 * Renders what the measurement has Beni say, if it has it say anything, and tells on stderr which
 * voices rendered it: the listening cue for the echo of the cue, and the set of long answers for
 * `own-voice`. The other measurements say nothing, and render nothing.
 */
async function renderWhatIsSaid(
  measurement: MeasurementName | undefined,
  config: Config,
  signal: AbortSignal,
): Promise<{ readonly ok: true; readonly rendered: RenderedAudio } | RenderingFailed> {
  if (measurement === 'cue-echo') {
    const rendering = await renderThroughTheVoices(
      config,
      signal,
      'Measuring was stopped before the listening cue was rendered.',
      renderListeningCue,
    );
    if (!rendering.ok) {
      return rendering;
    }
    process.stderr.write(`The listening cue is rendered with the ${rendering.cue.voice} voice.\n`);
    return { ok: true, rendered: { cue: rendering.cue, answers: null } };
  }
  if (measurement === 'own-voice') {
    const rendering = await renderThroughTheVoices(
      config,
      signal,
      'Measuring was stopped before the answers were rendered.',
      renderAnswers,
    );
    if (!rendering.ok) {
      return rendering;
    }
    const { answers, voices } = rendering.rendered;
    process.stderr.write(
      `The ${String(answers.length)} answers are rendered with the ${describeVoices(voices)}.\n`,
    );
    return { ok: true, rendered: { cue: null, answers: rendering.rendered } };
  }
  return { ok: true, rendered: { cue: null, answers: null } };
}

/** The voices that rendered the answers, as a phrase: `say voice`, or `phonon and say voices`. */
function describeVoices(voices: RenderedAnswers['voices']): string {
  return `${voices.join(' and ')} ${voices.length === 1 ? 'voice' : 'voices'}`;
}

/**
 * What the measuring listens through, and what it drives: the microphone that Beni's service
 * listens through, and, with the robot's output, the robot, for its own voice wake-up. The
 * measurement of the cue's echo also has Beni say the cue through the output, and that of the wake
 * word over its own voice its answers, whose audio was rendered before: the Mac's speaker plays the
 * cue, and the robot says them as the session's output says them, the body saying the text, or,
 * with the robot's streaming on, its speaker saying the audio. The frames that go to the robot are
 * told of from the connection that carries them. Nothing connects before the session asks for it:
 * the intercom opens when the microphone starts.
 */
function connect(
  output: OutputSettings,
  signal: AbortSignal,
  { cue, answers }: RenderedAudio,
): Pick<MeasuringPorts, 'recorder' | 'robot' | 'cue' | 'answers'> {
  if (output.kind === 'mac') {
    return {
      recorder: makeMacRecorder(signal),
      robot: null,
      cue:
        cue === null
          ? null
          : makeMacCueOutput({ speaker: makeFfplaySpeaker({ signal }), wav: cue.wav }),
      // The answers are measured through the robot's microphone only, which the Mac's output has not.
      answers: null,
    };
  }
  // A tap on the frames that go to the robot, only for the measurement that reads them: it passes
  // everything on as it is, and keeps nothing.
  const tap = answers === null ? null : makeSentFrameTap(connectWebSocket);
  const intercom = makeNebiIntercom({
    url: output.cockpitUrl,
    signal,
    clock: SYSTEM_CLOCK,
    connect: tap?.connect,
  });
  const spoken = new Map<string, Uint8Array>([
    ...(cue === null ? [] : [[cue.text, cue.wav] as const]),
    ...(answers?.answers ?? []).map(({ text, wav }) => [text, wav] as const),
  ]);
  const { body: robot, speech } = makeNebiBodyWithMeter({
    url: output.cockpitUrl,
    signal,
    logger: NO_LOGGER,
    // The session only pauses and resumes the robot's own wake-up, and says what was rendered
    // before it began, the cue or the answers: it says nothing else.
    renderSpeech: (text) => {
      const wav = spoken.get(text);
      if (wav !== undefined) {
        return Promise.resolve({ ok: true, wav });
      }
      return Promise.resolve({
        ok: false,
        error:
          spoken.size === 0
            ? 'the measuring command does not speak'
            : 'the measuring command says only what it rendered before it began',
      });
    },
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
    answers:
      answers === null || tap === null
        ? null
        : makeRobotAnswerOutput({
            answers: answers.answers,
            // The way that the session's output says an answer: the robot's speaker with the
            // streaming on, and the robot's body without it.
            way: output.streaming
              ? { kind: 'speaker', speaker: makeNebiSpeaker({ intercom }) }
              : { kind: 'body', speech, body: robot },
            tap,
          }),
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
