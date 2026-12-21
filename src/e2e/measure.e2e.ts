import { readdirSync, rmSync } from 'node:fs';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { makeSayVoice } from '../adapters/say-voice.ts';
import { findWakeWordSkipReason } from '../adapters/test-speech.ts';
import { encodeIntercomFrames } from '../audio/intercom-frames.ts';
import type { Config } from '../config.ts';
import { type Cockpit, startCockpit, talkOnTheIntercom } from './cockpit.ts';
import {
  MeasureProcess,
  parseMeasuredLine,
  parseSummaryLine,
  parseTryLine,
} from './measure-command.ts';
import {
  type RecordedRequest,
  type RecordingProxy,
  startRecordingProxy,
} from './recording-proxy.ts';
import {
  fetchSaidQuestion,
  fetchTestConfig,
  findFreePort,
  joinWavs,
  makeSilentWav,
  makeTestTempDir,
  parseLogRecords,
} from './support.ts';

// End-to-end tests of the command that prints what Beni's ears hear, as numbers, against
// nebi-cockpit's simulator: a second client of the cockpit's intercom, as a person who talks on it,
// says "Hé Beni", which the simulator plays on its speaker and hears back on its microphone, about
// 360 ms later and softer, as the robot's echo would be. A recording proxy sits between the command
// and nebi-cockpit, to see when the command pauses the robot's own voice wake-up and resumes it,
// which the simulator keeps to itself. Nothing is written but the voice's WAV of say, in a folder
// of the test's. The measurement in tries is driven as a person drives it: a line on its input is
// the Enter that starts a try, and the phrase is said on the intercom once it says that it is open.

const WAKE_PHRASE = 'Hé Beni';

/** How many tries the measurement is run in. */
const TRIES = 3;

/** The most that a figure of the end of "Hé Beni" may be for the simulator's echo of the phrase. */
const MOST_TAIL_MS = 2_000;

/** How long the command may take to start: it loads two models and listens to the microphone. */
const STARTUP_LIMIT_MS = 60_000;

/** How long say may take to render the phrase. */
const RENDER_LIMIT_MS = 20_000;

/** How long the phrase may take to be said on the intercom: it lasts about 4 s with its silences. */
const TALK_LIMIT_MS = 20_000;

/** How long the command may take to show the phrase that the simulator hears. */
const HEARD_LIMIT_MS = 30_000;

/** How long the command may take to end once interrupted. */
const EXIT_LIMIT_MS = 10_000;

/** How long a try may take to say that it is open: it waits 2 s at most for the debounce. */
const TRY_OPENS_LIMIT_MS = 10_000;

/** What the test may take, which is the sum of its waits: none outlasts the test. */
const TEST_LIMIT_MS =
  RENDER_LIMIT_MS + STARTUP_LIMIT_MS + TALK_LIMIT_MS + HEARD_LIMIT_MS + EXIT_LIMIT_MS;

/** What the test of the tries may take: the waits of each try, one after the other. */
const TRIES_TEST_LIMIT_MS =
  RENDER_LIMIT_MS +
  STARTUP_LIMIT_MS +
  TRIES * (TRY_OPENS_LIMIT_MS + TALK_LIMIT_MS + HEARD_LIMIT_MS) +
  EXIT_LIMIT_MS;

/** What the command says to the person who runs it, which holds no figure. */
const STARTING_WORDS =
  "Measuring what Beni hears through the robot's microphone, with no trial gain.";

/**
 * The file that ONNX Runtime writes in the temporary folder when a model is loaded, which holds the
 * time and an id of its session, for any program that loads one, beni-voice's own included.
 */
const ONNX_RUNTIME_SESSION_FILE = '.ses';

/** What the command is sent to pause the robot's own voice wake-up, and to resume it. */
const WAKE_UP_ROUTE = 'POST /api/audio/voice_wakeup';
const WAKE_UP_PAUSED = { enabled: false };
const WAKE_UP_RESUMED = { enabled: true };

let config: Config;
/** nebi-cockpit's simulator, which the second client talks on, directly. */
let cockpit: Cockpit;
/** Between the command and nebi-cockpit's simulator. */
let cockpitProxy: RecordingProxy;
/** Why the tests cannot run on this machine, or null when they can. */
let skipReason: string | null = null;

/** The command's settings for a robot that the cockpit at the URL drives, and whose microphone it hears. */
function makeRobotSettings(cockpitUrl: string): Record<string, string> {
  return { BENI_OUTPUT: 'robot', BENI_COCKPIT_URL: cockpitUrl, BENI_INPUT: 'robot' };
}

describe("the measuring command, through nebi-cockpit's simulator", () => {
  beforeAll(async () => {
    config = await fetchTestConfig();
    skipReason = await findWakeWordSkipReason(Object.values(config.voices.say));
    if (skipReason !== null) {
      process.stderr.write(
        `The end-to-end tests of the measuring command are skipped. ${skipReason}\n`,
      );
      return;
    }
    cockpit = await startCockpit();
    cockpitProxy = await startRecordingProxy(cockpit.url);
  }, STARTUP_LIMIT_MS);

  afterAll(async () => {
    if (skipReason === null) {
      try {
        cockpit.stop();
      } finally {
        await cockpitProxy.close();
      }
    }
  });

  it(
    'prints a line of figures every half second and scores the "Hé Beni" that a second client says at 0.5 or more, ' +
      "between the pause of the robot's own wake-up and its resume, and leaves no file but ONNX Runtime's",
    { timeout: TEST_LIMIT_MS },
    async ({ skip }) => {
      if (skipReason !== null) {
        skip(skipReason);
      }
      const sayDir = makeTestTempDir();
      // The folder that the command makes its temporary files in, which it must leave empty but for
      // the file that ONNX Runtime keeps for its sessions.
      const commandTempDir = makeTestTempDir();
      try {
        const say = makeSayVoice({
          voices: config.voices.say,
          tempDir: sayDir,
          signal: AbortSignal.timeout(RENDER_LIMIT_MS),
        });
        const speech = encodeIntercomFrames(
          joinWavs([
            makeSilentWav(1_000),
            await fetchSaidQuestion(say, WAKE_PHRASE, 'fr'),
            makeSilentWav(1_500),
          ]),
        );
        if (!speech.ok) {
          throw new Error(speech.error);
        }
        cockpitProxy.requests.length = 0;
        const measure = new MeasureProcess([], {
          ...makeRobotSettings(cockpitProxy.url),
          TMPDIR: commandTempDir,
        });

        await measure.until(() => measure.lines.length >= 1, STARTUP_LIMIT_MS);
        await talkOnTheIntercom(cockpit.url, speech.frames);
        await measure.until(
          () => measure.lines.some((line) => (parseMeasuredLine(line)?.wake ?? 0) >= 0.5),
          HEARD_LIMIT_MS,
        );
        measure.interrupt();

        expect(await measure.exited, `its output:\n${measure.stdout}${measure.stderr}`).toBe(0);
        const figures = measure.lines.map((line) => parseMeasuredLine(line));
        // Nothing but the figures is printed, so that they can be copied: every line is one of them.
        expect(measure.lines.filter((_, index) => figures[index] === null)).toEqual([]);
        // Half a second after half a second, with none missing, for at least 3 s.
        expect(figures.map((figure) => figure?.seconds)).toEqual(
          figures.map((_, index) => (index + 1) / 2),
        );
        expect(figures.length).toBeGreaterThanOrEqual(6);
        expect(Math.max(...figures.map((figure) => figure?.wake ?? 0))).toBeGreaterThanOrEqual(0.5);
        // What is not a figure is for the person, on stderr, and no line of it is a log line.
        expect(measure.stderr).toContain(STARTING_WORDS);
        expect(parseLogRecords(measure.stderr)).toEqual([]);
        // The robot's own wake-up is paused before the first line, and resumed after the last.
        const wakeUp = findWakeUpRequests();
        expect(wakeUp.map(({ body }) => body)).toEqual([WAKE_UP_PAUSED, WAKE_UP_RESUMED]);
        const [paused, resumed] = wakeUp;
        const [firstLineAt, lastLineAt] = [measure.lineTimes[0], measure.lineTimes.at(-1)];
        expect(getReceivedAt(paused), 'when the wake-up was paused').toBeLessThan(
          getTime(firstLineAt),
        );
        expect(getReceivedAt(resumed), 'when the wake-up was resumed').toBeGreaterThan(
          getTime(lastLineAt),
        );
        // Nothing is kept: no file, as no audio is, but the one that ONNX Runtime has for its sessions.
        expect(
          readdirSync(commandTempDir).filter((name) => name !== ONNX_RUNTIME_SESSION_FILE),
        ).toEqual([]);
      } finally {
        rmSync(sayDir, { recursive: true, force: true });
        rmSync(commandTempDir, { recursive: true, force: true });
      }
    },
  );

  it(
    'measures how long the end of "Hé Beni" keeps sounding in three tries that Enter starts, and ' +
      "sums them up, between the pause of the robot's own wake-up and its resume",
    { timeout: TRIES_TEST_LIMIT_MS },
    async ({ skip }) => {
      if (skipReason !== null) {
        skip(skipReason);
      }
      const sayDir = makeTestTempDir();
      const commandTempDir = makeTestTempDir();
      try {
        const say = makeSayVoice({
          voices: config.voices.say,
          tempDir: sayDir,
          signal: AbortSignal.timeout(RENDER_LIMIT_MS),
        });
        // What each try says, as soon as it is open: the phrase, and the silence in which the try
        // ends. The figure is where the speech ends after the wake-up, so the last two go on with a
        // word after a pause that is shorter than the silence that ends a question, which the voice
        // detector hears as the end of the phrase going on: without it, the figures would be about
        // 0, which a voice detector that hears nothing gives too.
        // A figure stays under MOST_TAIL_MS even when the simulator's chirp comes in its tail. The
        // chirp is a loud sound of 200 ms every 3 s (see robot-ear.e2e.ts), which the voice detector
        // may hear as speech, and one that comes in the 0.8 s of silence that ends the tail starts
        // those 0.8 s again. The largest figure that the words give is about 0.7 s: the longest
        // pause, 0.3 s, and the word, 0.4 s. A chirp adds 0.8 s and its own 0.2 s to it at most, so
        // no figure goes past 1.7 s, under the 2 s of MOST_TAIL_MS. A longer pause would leave less.
        const phrase = await fetchSaidQuestion(say, WAKE_PHRASE, 'fr');
        const word = await fetchSaidQuestion(say, 'oui', 'fr');
        const saidInTurn = [
          [phrase, makeSilentWav(1_500)],
          [phrase, makeSilentWav(200), word, makeSilentWav(1_500)],
          [phrase, makeSilentWav(300), word, makeSilentWav(1_500)],
        ].map((wavs) => {
          const speech = encodeIntercomFrames(joinWavs(wavs));
          if (!speech.ok) {
            throw new Error(speech.error);
          }
          return speech.frames;
        });
        cockpitProxy.requests.length = 0;
        const measure = new MeasureProcess(['phrase-end', '--tries', String(TRIES)], {
          ...makeRobotSettings(cockpitProxy.url),
          TMPDIR: commandTempDir,
        });

        await measure.until(
          () => measure.stderr.includes('Press Enter to start a try'),
          STARTUP_LIMIT_MS,
        );
        for (const [index, frames] of saidInTurn.entries()) {
          const number = index + 1;
          measure.pressEnter();
          // The second try and the third may wait for the debounce of the wake word detector first.
          await measure.until(
            () => measure.stderr.includes(`Try ${String(number)} of ${String(TRIES)}: say "`),
            TRY_OPENS_LIMIT_MS,
          );
          await talkOnTheIntercom(cockpit.url, frames);
          await measure.until(() => measure.lines.length >= number, HEARD_LIMIT_MS);
        }

        // The command ends by itself after the summary of the last try: nobody interrupts it.
        expect(await measure.exited, `its output:\n${measure.stdout}${measure.stderr}`).toBe(0);
        const label = {
          measurement: `end of "${WAKE_PHRASE}"`,
          output: 'robot',
          microphone: 'robot',
          gainDb: 0,
        };
        // Nothing but the figures is printed: the line of each try, then the summary.
        expect(measure.lines).toHaveLength(TRIES + 1);
        const tries = measure.lines.slice(0, TRIES).map((line) => parseTryLine(line));
        // Every try woke Beni, and is numbered in turn, under the label of how it was measured.
        expect(
          tries.map((line) => [line?.number, line?.outcome]),
          `its output:\n${measure.stdout}`,
        ).toEqual([
          [1, 'measured'],
          [2, 'measured'],
          [3, 'measured'],
        ]);
        for (const line of tries) {
          expect(line).toMatchObject(label);
        }
        const figures = tries.map((line) => line?.tailMs ?? Number.NaN);
        for (const tail of figures) {
          expect(tail).toBeGreaterThanOrEqual(0);
          expect(tail).toBeLessThanOrEqual(MOST_TAIL_MS);
        }
        // The speech that goes on after the wake-up is heard: the voice detector reads the frames
        // that come after the wake-up.
        expect(Math.max(...figures)).toBeGreaterThan(0);
        const [, middle = Number.NaN, largest = Number.NaN] = [...figures].sort((a, b) => a - b);
        expect(parseSummaryLine(measure.lines[TRIES] ?? '')).toEqual({
          ...label,
          wakeUps: TRIES,
          tries: TRIES,
          medianMs: middle,
          maximumMs: largest,
        });
        // What is not a figure is for the person, on stderr: what is measured, and each try's turn.
        expect(measure.stderr).toContain(
          `Measuring the end of "${WAKE_PHRASE}" through the robot's microphone, with no trial gain, in 3 tries.`,
        );
        expect(parseLogRecords(measure.stderr)).toEqual([]);
        // The robot's own wake-up is paused before the first try, and resumed after the summary.
        const wakeUp = findWakeUpRequests();
        expect(wakeUp.map(({ body }) => body)).toEqual([WAKE_UP_PAUSED, WAKE_UP_RESUMED]);
        const [paused, resumed] = wakeUp;
        expect(getReceivedAt(paused), 'when the wake-up was paused').toBeLessThan(
          getTime(measure.lineTimes[0]),
        );
        expect(getReceivedAt(resumed), 'when the wake-up was resumed').toBeGreaterThan(
          getTime(measure.lineTimes.at(-1)),
        );
        // Nothing is kept: no file, as no audio is, but the one that ONNX Runtime has for its sessions.
        expect(
          readdirSync(commandTempDir).filter((name) => name !== ONNX_RUNTIME_SESSION_FILE),
        ).toEqual([]);
      } finally {
        rmSync(sayDir, { recursive: true, force: true });
        rmSync(commandTempDir, { recursive: true, force: true });
      }
    },
  );

  // `npm run --silent measure | head -n 2`: the reader goes away, and the next write to the pipe
  // fails. The command must stop as it does at Ctrl-C, so that the robot's own wake-up is resumed.
  for (const stream of ['stdout', 'stderr'] as const) {
    it(
      `resumes the robot's own wake-up, then ends, when what reads its ${stream} goes away`,
      { timeout: STARTUP_LIMIT_MS + EXIT_LIMIT_MS },
      async ({ skip }) => {
        if (skipReason !== null) {
          skip(skipReason);
        }
        cockpitProxy.requests.length = 0;
        const measure = new MeasureProcess([], makeRobotSettings(cockpitProxy.url));
        try {
          if (stream === 'stdout') {
            // The reader has what it asked for: two lines.
            await measure.until(() => measure.lines.length >= 2, STARTUP_LIMIT_MS);
          }
          // On stderr, the first write is the notice of what is measured, which comes later.
          measure.closeReading(stream);

          expect(await measure.exited, `its output:\n${measure.stdout}${measure.stderr}`).toBe(0);
          expect(findWakeUpRequests().map(({ body }) => body)).toEqual([
            WAKE_UP_PAUSED,
            WAKE_UP_RESUMED,
          ]);
        } finally {
          // Only a command that did not end is still there to be interrupted.
          measure.interrupt();
        }
      },
    );
  }

  it('refuses to start, with why, when nebi-cockpit is not there', async ({ skip }) => {
    if (skipReason !== null) {
      skip(skipReason);
    }
    const nobodyListensThere = `http://127.0.0.1:${String(await findFreePort())}`;
    const measure = new MeasureProcess([], makeRobotSettings(nobodyListensThere));

    const exitCode = await measure.exited;

    expect(exitCode, `its output:\n${measure.stdout}${measure.stderr}`).toBe(1);
    expect(measure.stdout).toBe('');
    expect(measure.stderr).toContain("The robot's microphone did not start");
    expect(measure.stderr).toContain('Check that nebi-cockpit is running');
  });

  it('refuses to start, with why, and touches nothing, when no robot is connected to nebi-cockpit', async ({
    skip,
  }) => {
    if (skipReason !== null) {
      skip(skipReason);
    }
    const emptyCockpit = await startCockpit({ simulator: false });
    const emptyCockpitProxy = await startRecordingProxy(emptyCockpit.url);
    try {
      const measure = new MeasureProcess([], makeRobotSettings(emptyCockpitProxy.url));

      const exitCode = await measure.exited;

      expect(exitCode, `its output:\n${measure.stdout}${measure.stderr}`).toBe(1);
      expect(measure.stdout).toBe('');
      expect(measure.stderr).toContain("The robot's microphone did not start");
      expect(measure.stderr).toContain('the robot is connected');
      // The robot's own wake-up is left as it was: it was never paused, so it is not resumed.
      expect(emptyCockpitProxy.requests.map(({ route }) => route)).not.toContain(WAKE_UP_ROUTE);
    } finally {
      try {
        emptyCockpit.stop();
      } finally {
        await emptyCockpitProxy.close();
      }
    }
  });
});

/** The requests that pause and resume the robot's own voice wake-up, in the order of the proxy. */
function findWakeUpRequests(): RecordedRequest[] {
  return cockpitProxy.requests.filter(({ route }) => route === WAKE_UP_ROUTE);
}

/** When the proxy had the request; the test fails when nebi-cockpit was not sent it. */
function getReceivedAt(request: RecordedRequest | undefined): number {
  if (request === undefined) {
    throw new Error('nebi-cockpit was not sent the request');
  }
  return request.receivedAt;
}

/** When a line reached the test; the test fails when the command printed none. */
function getTime(time: number | undefined): number {
  if (time === undefined) {
    throw new Error('the command printed no line');
  }
  return time;
}
