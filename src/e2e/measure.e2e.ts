import { readdirSync, rmSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { LEAD_MS } from '../adapters/nebi-intercom.ts';
import { makeSayVoice } from '../adapters/say-voice.ts';
import { SILERO_MODEL_PATH } from '../adapters/silero-model.ts';
import { startSileroVoiceDetector } from '../adapters/silero-vad.ts';
import { findWakeWordSkipReason } from '../adapters/test-speech.ts';
import { MicrophoneDownsampler } from '../audio/downsample.ts';
import { FRAME_MS } from '../audio/frames.ts';
import { encodeIntercomFrames, INTERCOM_FRAME_MS } from '../audio/intercom-frames.ts';
import type { Config } from '../config.ts';
import { SPOKEN_MESSAGES } from '../conversation/messages.ts';
import type { VoiceProvider } from '../conversation/ports.ts';
import { renderPhrase } from '../conversation/speech.ts';
import { type Cockpit, startCockpit, talkOnTheIntercom } from './cockpit.ts';
import {
  MeasureProcess,
  parseCueSummaryLine,
  parseCueTryLine,
  parseMeasuredLine,
  parseRangeSummaryLine,
  parseRangeTryLine,
  parseSummaryLine,
  parseTryLine,
  type RangeFigures,
  type RangeFigureSummary,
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
// The echo of the listening cue is measured with no second client: the command says the cue itself,
// through the intercom, with say's voice (BENI_VOICES=say, so that no paid voice speaks), and the
// simulator plays it back on its microphone as it plays the phrase.
// The range of "Hé Beni" is measured at one condition, as a run that is given one: the second client
// says the whole sentence, "Hé Beni", a pause and the question, once each try asks for it.

const WAKE_PHRASE = 'Hé Beni';

/** How many tries the measurement is run in. */
const TRIES = 3;

/** The most that a figure of the end of "Hé Beni" may be for the simulator's echo of the phrase. */
const MOST_TAIL_MS = 2_000;

/** How many tries the echo of the cue is measured in; an odd number, whose median is a figure. */
const CUE_TRIES = 5;

/**
 * How long, in ms, the test waits before it presses Enter for each try of the echo of the cue.
 * Each try lasts about as long as the one before, and the simulator's chirp, 200 ms of loud sound
 * every 3 s, comes at a phase of each try that depends on how long they last: tries of 3 s would
 * all meet it at the same place. A chirp that comes up to 0.8 s after the echo (or 0.2 s before it
 * ends) starts the 0.8 s of silence again, and adds up to 1 s to the figure. These waits stagger
 * the tries so that, whatever the length of a try, at least one of the five is clear of the chirp,
 * even with 0.3 s to spare (the arc of 1.3 s where a chirp would touch a try, of the 3 s of its
 * cycle): they were found by trying every length of a try, and every place of the chirp in its
 * cycle, in steps of 25 ms.
 */
const CUE_TRY_WAITS_MS = [0, 0, 0, 1_500, 1_500];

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

/**
 * How long a try of the echo of the cue may take to end: the take, the cue of about a second, its
 * echo 0.3 s behind, the 0.8 s of silence, and a chirp of 0.2 s that may start the silence again.
 */
const CUE_TRY_LIMIT_MS = 15_000;

/** What the test of the echo of the cue may take: the waits of each try, one after the other. */
const CUE_TEST_LIMIT_MS =
  RENDER_LIMIT_MS +
  STARTUP_LIMIT_MS +
  CUE_TRY_WAITS_MS.reduce((sum, wait) => sum + wait, 0) +
  CUE_TRIES * CUE_TRY_LIMIT_MS +
  EXIT_LIMIT_MS;

/** How many tries the range is measured in, at the one condition that the test states. */
const RANGE_TRIES = 3;

/** The condition that the test states; the simulator has no distance, and its robot is folded. */
const RANGE_CONDITION = '1m-seated';
const RANGE_CONDITION_WORDS = '1 m, robot seated';

/** The question that the second client says after "Hé Beni", and the whole sentence as the notices say it. */
const RANGE_QUESTION = 'Quelle heure est-il ?';
const RANGE_SENTENCE = 'Hé Beni, quelle heure est-il ?';

/** The silence that the second client leaves between "Hé Beni" and the question, which the gap measures. */
const RANGE_PAUSE_MS = 400;

/** How long a try may take to ask for the sentence: the 2 s of the room's silence, and the load's slack. */
const RANGE_TRY_OPENS_LIMIT_MS = 15_000;

/** What the test of the range may take: the waits of each try, one after the other. */
const RANGE_TEST_LIMIT_MS =
  RENDER_LIMIT_MS +
  STARTUP_LIMIT_MS +
  RANGE_TRIES * (RANGE_TRY_OPENS_LIMIT_MS + TALK_LIMIT_MS + HEARD_LIMIT_MS) +
  EXIT_LIMIT_MS;

/**
 * What the figures of a try of the range may be against the simulator, and what its echo and its
 * chirp have to do with the noise and the gap. What the simulator's microphone gives the command is
 * the room tone, the chirp and the echo of what the second client says. The figures below are those
 * of two runs of the command against it, read once to write this: 65 s of half-second lines with
 * nobody speaking, and a run of two conditions in two tries each, with pauses of 400, 800, 150 and
 * 400 ms (README: The range of the wake phrase).
 *
 * - The room tone reads -62 dBFS: -61.9 to -62.0 in the 117 half seconds of the 65 s with no chirp
 *   in them.
 *
 * - The chirp is 200 ms of sound that rises from 900 to 1800 Hz, at the start of every 3 s of the
 *   simulator's uplink (nebi/sim/intercom.py). It bears on the noise, which is the level of a try's
 *   2 s of silence: a window that holds a chirp reads about -33 to -35 dBFS, which the two half
 *   seconds that hold it give (-37.4 and -29.9, or -32.8 and -28.2) worked out over 2 s, in place of
 *   -62. So the noise is held to a range from the room tone to that, and not to a figure. In the
 *   65 s the command heard the chirp 7 times, on that 3 s grid, where 19 were due: the other 12 did
 *   not reach it, and I have not found why, so how often a window holds one is not known (none of
 *   the four tries of the second run did). It bears on the gap only if the voice detector takes it
 *   for speech and it falls in the pause, where it would end the gap at the chirp, a figure under
 *   the band below: the detector gave it 0.56 once of the 7 and 0.15 at most in the 6 others,
 *   and the wake word model 0.05 at most. A chirp is no part of the voice's levels, which are those
 *   of the frames that the detector hears as speech, so that it counts only when it is heard so.
 *
 * - The echo is what the second client says, replayed 360 ms later (18 frames of 20 ms that the
 *   simulator buffers, less the 80 ms by which beni-voice's frames come ahead) and mixed in at 0.6
 *   of its level, which is -4.4 dB. It bears on the levels, and not on the gap: it delays "Hé Beni",
 *   the pause and the question by as much, so the pause comes back as long as it was left, within
 *   a few frames of 32 ms: for pauses of 150, 400 and 800 ms the gaps were 224, 448 and 896 ms, 48
 *   to 96 ms over, which is the silence that `say` adds around its words, less the frames between
 *   the end of "Hé Beni" and the wake frame. And it does not reach the next try's room: a try ends
 *   0.8 s after its question, and the echo is 0.36 s behind what is said.
 */
const RANGE_NOISE_DBFS = { lowest: -65, highest: -25 };
/** The voice's levels, which the sentence gives at the simulator's 0.6 of its level (-19.3 to -19.5 and -6.4 to -7.8 in the run). */
const RANGE_VOICE_DBFS = { lowest: -40, highest: 0 };
/** How far the gap may be from the pause that the second client leaves, which is a few frames at most in the runs. */
const RANGE_GAP_TOLERANCE_MS = 350;

/**
 * What nebi's simulated intercom does with the audio that it is played, from its code
 * (nebi/sim/intercom.py, at the commit that robot/ pins, 2bc9cec): it holds the frames until 18 of
 * them, of 20 ms, are buffered, which it calls a "~360 ms room round trip", and then replays one
 * frame in each of its 20 ms ticks, mixed in at 0.6 of the level.
 */
const SIMULATOR_ECHO_DELAY_MS = 360;
const SIMULATOR_ECHO_LEVEL = 0.6;

/**
 * Where the simulator replays the end of the cue, counted from the moment that Beni says the cue is
 * said. beni-voice sends each frame of the cue LEAD_MS (80 ms) before it plays it, so the simulator
 * has each frame that much sooner, and its replay of the cue's last frame comes (360 − 80) ms after
 * the end of the cue, which is when the cue is said.
 */
const SIMULATOR_ECHO_AFTER_SAID_MS = SIMULATOR_ECHO_DELAY_MS - LEAD_MS;

/**
 * How far a figure may be from the value that is worked out, in ms, on either side: the sum of what
 * the value leaves out, none of which is more than a few frames, and each of which can go either
 * way. The simulator's 20 ms ticks (up to 20 ms, as it buffers 18 frames, 5 of which came at once
 * where the lead is 4); the frames of 32 ms that the command counts in (32 ms); the time that the
 * replay takes to reach the command, through Opus, the robot's 48 kHz and the downsampler (about
 * 40 ms, which the figures of a first run showed); the voice detector's verdict at the end of the
 * cue, which hovers around its threshold there (two frames, 64 ms, in the probabilities of the
 * cue); and the order in which a busy command takes the end of the cue and the frames that came
 * about as the cue was said (a few frames when the machine is loaded, as a timer is taken before the
 * data that came first). The value that is worked out takes the cue's unheard tail off, as the
 * detector at 0.6 of the level hears the cue end before its audio does.
 */
const ECHO_TOLERANCE_MS = 300;

/**
 * The most that the simulator's chirp adds to the figure of a try that it touches: the 0.8 s of
 * silence that it starts again, its own 0.2 s, and 0.1 s for the voice detector's lag at its end.
 */
const CHIRP_EXTENSION_MS = 1_100;

/**
 * The most that a take may be for the simulator, which the cockpit answers at once, in 0 or 1 ms in
 * the runs. It is held under the length of the cue, which `say` renders in about a second: a take
 * that was read up to the end of the cue, and not up to the cockpit's report that Beni is talking,
 * would be about that long, and would pass a bound of 2 s.
 */
const MOST_TAKE_MS = 500;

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

/** The command's voice for the cue: say's, which is free and local, and no Phonon or Gradium. */
const CUE_VOICE_SETTINGS = { BENI_VOICES: 'say' };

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
      await inTemporaryFolders(async ({ say, commandTempDir }) => {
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
        const measure = startTheCommand([], commandTempDir);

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
        expectTheWakeUpPausedAroundTheLines(measure);
        expectNothingKept(commandTempDir);
      });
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
      await inTemporaryFolders(async ({ say, commandTempDir }) => {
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
        const measure = startTheCommand(['phrase-end', '--tries', String(TRIES)], commandTempDir);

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
        expectTheWakeUpPausedAroundTheLines(measure);
        expectNothingKept(commandTempDir);
      });
    },
  );

  it(
    "measures how long Beni's listening cue keeps coming back, and how long the robot takes to hand " +
      'over its speaker, in five tries that Enter starts, against the echo of the simulator',
    { timeout: CUE_TEST_LIMIT_MS },
    async ({ skip }) => {
      if (skipReason !== null) {
        skip(skipReason);
      }
      await inTemporaryFolders(async ({ say, commandTempDir }) => {
        // The cue, rendered once more here, as the command renders it with the same voice, to find
        // how much of its end the voice detector does not hear at the simulator's level.
        const unheardTailMs = await findUnheardTail(say);
        const expectedEchoMs = SIMULATOR_ECHO_AFTER_SAID_MS - unheardTailMs;
        const measure = startTheCommand(
          ['cue-echo', '--tries', String(CUE_TRIES)],
          commandTempDir,
          CUE_VOICE_SETTINGS,
        );

        await measure.until(
          () => measure.stderr.includes('Press Enter to start a try'),
          STARTUP_LIMIT_MS + RENDER_LIMIT_MS,
        );
        for (const [index, waitMs] of CUE_TRY_WAITS_MS.entries()) {
          await sleep(waitMs);
          measure.pressEnter();
          await measure.until(() => measure.lines.length >= index + 1, CUE_TRY_LIMIT_MS);
        }

        // The command ends by itself after the summary of the last try: nobody interrupts it.
        expect(await measure.exited, `its output:\n${measure.stdout}${measure.stderr}`).toBe(0);
        const label = {
          measurement: 'echo of the listening cue',
          output: 'robot',
          microphone: 'robot',
          gainDb: 0,
        };
        // Nothing but the figures is printed: the line of each try, then the summary.
        expect(measure.lines, `its output:\n${measure.stdout}`).toHaveLength(CUE_TRIES + 1);
        const tries = measure.lines.slice(0, CUE_TRIES).map((line) => parseCueTryLine(line));
        // Every try ended with figures, and is numbered in turn, under the label of how it was measured.
        expect(
          tries.map((line) => [line?.number, line?.outcome]),
          `its output:\n${measure.stdout}`,
        ).toEqual(Array.from({ length: CUE_TRIES }, (_, index) => [index + 1, 'measured']));
        for (const line of tries) {
          expect(line).toMatchObject(label);
        }
        const echoes = tries.map((line) => line?.echoMs ?? Number.NaN);
        const takes = tries.map((line) => line?.takeMs ?? Number.NaN);
        // The take is a number: how long the robot took to hand over its speaker.
        for (const take of takes) {
          expect(take, `its output:\n${measure.stdout}`).toBeGreaterThanOrEqual(0);
          expect(take, `its output:\n${measure.stdout}`).toBeLessThanOrEqual(MOST_TAKE_MS);
        }
        expectTheEchoesToBeTheSimulators(
          echoes,
          expectedEchoMs,
          `its output:\n${measure.stdout}(the cue's unheard tail: ${String(unheardTailMs)} ms)`,
        );
        expect(parseCueSummaryLine(measure.lines[CUE_TRIES] ?? '')).toEqual({
          ...label,
          echoes: CUE_TRIES,
          tries: CUE_TRIES,
          echo: { medianMs: middleOf(echoes), maximumMs: Math.max(...echoes) },
          take: { medianMs: middleOf(takes), maximumMs: Math.max(...takes) },
        });
        // What is not a figure is for the person, on stderr: what is measured, which voice rendered
        // the cue, and each try's turn.
        expect(measure.stderr).toContain(
          "Measuring the echo of the listening cue through the robot's microphone, with no trial gain, in 5 tries.",
        );
        expect(measure.stderr).toContain('The listening cue is rendered with the say voice.');
        expect(measure.stderr).toContain(
          `Try 1 of ${String(CUE_TRIES)}: Beni says its cue now: stay silent.`,
        );
        expect(parseLogRecords(measure.stderr)).toEqual([]);
        expectTheWakeUpPausedAroundTheLines(measure);
        // It asked nebi-cockpit for its intercom and for the pause of the robot's own wake-up and
        // its resume, nothing else: no LED is lit, nothing moves, and nebi-cockpit's own voice is
        // not used.
        expect(cockpitProxy.requests.map(({ route }) => route)).toEqual([
          'GET /ws/intercom',
          WAKE_UP_ROUTE,
          WAKE_UP_ROUTE,
        ]);
        expectNothingKept(commandTempDir);
      });
    },
  );

  it(
    'measures the range of "Hé Beni, quelle heure est-il ?" at one condition, in three tries that Enter ' +
      "starts, against the simulator's echo and chirp, and sums them up",
    { timeout: RANGE_TEST_LIMIT_MS },
    async ({ skip }) => {
      if (skipReason !== null) {
        skip(skipReason);
      }
      await inTemporaryFolders(async ({ say, commandTempDir }) => {
        // What each try has said once it asks for the sentence: "Hé Beni", a pause that the gap
        // measures, and the question, then a silence that outlasts the one that ends it.
        const speech = encodeIntercomFrames(
          joinWavs([
            await fetchSaidQuestion(say, WAKE_PHRASE, 'fr'),
            makeSilentWav(RANGE_PAUSE_MS),
            await fetchSaidQuestion(say, RANGE_QUESTION, 'fr'),
            makeSilentWav(1_500),
          ]),
        );
        if (!speech.ok) {
          throw new Error(speech.error);
        }
        const measure = startTheCommand(
          ['range', RANGE_CONDITION, '--tries', String(RANGE_TRIES)],
          commandTempDir,
        );

        await measure.until(
          () => measure.stderr.includes('Press Enter to start a try'),
          STARTUP_LIMIT_MS,
        );
        for (let number = 1; number <= RANGE_TRIES; number += 1) {
          measure.pressEnter();
          // The try is silent for 2 s, which is the room's noise, and then asks for the sentence.
          await measure.until(
            () =>
              measure.stderr.includes(
                `Try ${String(number)} of ${String(RANGE_TRIES)}: say "${RANGE_SENTENCE}" now`,
              ),
            RANGE_TRY_OPENS_LIMIT_MS,
          );
          await talkOnTheIntercom(cockpit.url, speech.frames);
          await measure.until(() => measure.lines.length >= number, HEARD_LIMIT_MS);
        }

        // The command ends by itself after the summary of the last try: nobody interrupts it.
        expect(await measure.exited, `its output:\n${measure.stdout}${measure.stderr}`).toBe(0);
        const label = {
          measurement: `range at ${RANGE_CONDITION_WORDS}`,
          output: 'robot',
          microphone: 'robot',
          gainDb: 0,
        };
        // Nothing but the figures is printed: the line of each try, then the summary, and no line
        // of the largest gain, which both 1 m conditions are needed for.
        expect(measure.lines, `its output:\n${measure.stdout}`).toHaveLength(RANGE_TRIES + 1);
        const tries = measure.lines.slice(0, RANGE_TRIES).map((line) => parseRangeTryLine(line));
        // Every try woke Beni, and is numbered in turn, under the label of the condition.
        expect(
          tries.map((line) => [line?.number, line?.outcome]),
          `its output:\n${measure.stdout}`,
        ).toEqual(Array.from({ length: RANGE_TRIES }, (_, index) => [index + 1, 'woke']));
        for (const line of tries) {
          expect(line).toMatchObject(label);
        }
        const figures = tries.map((line) => line?.figures ?? null);
        for (const figure of figures) {
          expectTheFiguresToBeInTheirRanges(figure, `its output:\n${measure.stdout}`);
        }
        const heardFigures = figures.flatMap((figure) => (figure === null ? [] : [figure]));
        const summarize = (values: readonly number[]): RangeFigureSummary =>
          values.length === 0
            ? { median: null, maximum: null }
            : { median: middleOf(values), maximum: Math.max(...values) };
        expect(parseRangeSummaryLine(measure.lines[RANGE_TRIES] ?? '')).toEqual({
          ...label,
          wakeUps: RANGE_TRIES,
          tries: RANGE_TRIES,
          noise: summarize(heardFigures.map((figure) => figure.noiseDbfs)),
          rms: summarize(heardFigures.map((figure) => figure.rmsDbfs)),
          peak: summarize(heardFigures.map((figure) => figure.peakDbfs)),
          voice: summarize(heardFigures.map((figure) => figure.voice)),
          wake: summarize(heardFigures.map((figure) => figure.wake)),
          gap: summarize(heardFigures.flatMap((figure) => figure.gapMs ?? [])),
        });
        // What is not a figure is for the person, on stderr: what is measured, where the person and
        // the robot are to be, why no largest gain comes, and each try's turn.
        expect(measure.stderr).toContain(
          `Measuring the range of "${WAKE_PHRASE}" through the robot's microphone, with no trial gain, ` +
            `in 3 tries at ${RANGE_CONDITION_WORDS}.`,
        );
        expect(measure.stderr).toContain('The command moves nothing and reads no posture');
        expect(measure.stderr).toContain(`Condition 1 of 1: ${RANGE_CONDITION_WORDS}.`);
        expect(measure.stderr).toContain('No largest gain is printed');
        expect(measure.stderr).toContain(
          `Try 1 of ${String(RANGE_TRIES)}: stay silent for 2 s, which is the room's noise.`,
        );
        expect(parseLogRecords(measure.stderr)).toEqual([]);
        expectTheWakeUpPausedAroundTheLines(measure);
        // It asked nebi-cockpit for its intercom and for the pause of the robot's own wake-up and
        // its resume, nothing else: the robot is not moved, and its posture is neither set nor read.
        expect(cockpitProxy.requests.map(({ route }) => route)).toEqual([
          'GET /ws/intercom',
          WAKE_UP_ROUTE,
          WAKE_UP_ROUTE,
        ]);
        expectNothingKept(commandTempDir);
      });
    },
  );

  it("refuses to measure the range through the Mac's microphone, with why, and touches nothing", async ({
    skip,
  }) => {
    if (skipReason !== null) {
      skip(skipReason);
    }
    await inTemporaryFolders(async ({ commandTempDir }) => {
      // The robot is the output, and the microphone that Beni listens through is the Mac's.
      const measure = startTheCommand(['range', RANGE_CONDITION], commandTempDir, {
        BENI_INPUT: 'mac',
      });

      const exitCode = await measure.exited;

      expect(exitCode, `its output:\n${measure.stdout}${measure.stderr}`).toBe(1);
      expect(measure.stdout).toBe('');
      expect(measure.stderr).toContain("The range is measured through the robot's microphone only");
      expect(measure.stderr).toContain("Beni listens through the Mac's microphone now");
      // Nothing was started: no measuring was said to begin, and the robot was asked for nothing.
      expect(measure.stderr).not.toContain('Measuring the range');
      expectNothingTouched();
      expectNothingKept(commandTempDir);
    });
  });

  it('refuses to measure the range with no condition, and with one that it does not know, and says which there are', async ({
    skip,
  }) => {
    if (skipReason !== null) {
      skip(skipReason);
    }
    await inTemporaryFolders(async ({ commandTempDir }) => {
      for (const [args, reason] of [
        [['range'], 'The range is run at the conditions that you name after it'],
        [['range', '2m-seated'], '"2m-seated" is no condition of the range'],
      ] as const) {
        const measure = startTheCommand(args, commandTempDir);

        const exitCode = await measure.exited;

        expect(exitCode, `its output:\n${measure.stdout}${measure.stderr}`).toBe(2);
        expect(measure.stdout).toBe('');
        expect(measure.stderr).toContain(reason);
        expect(measure.stderr).toContain('1m-seated, 1m-standing, 3m-seated, 3m-standing');
        expectNothingTouched();
      }
    });
  });

  it('refuses to measure the echo of the cue, with why, and touches nothing, when no voice can render it', async ({
    skip,
  }) => {
    if (skipReason !== null) {
      skip(skipReason);
    }
    await inTemporaryFolders(async ({ commandTempDir }) => {
      // With nothing on its path, say cannot be run: the only voice of the chain fails.
      const nothingOnThePath = makeTestTempDir();
      try {
        const measure = startTheCommand(['cue-echo'], commandTempDir, {
          ...CUE_VOICE_SETTINGS,
          PATH: nothingOnThePath,
        });

        const exitCode = await measure.exited;

        expect(exitCode, `its output:\n${measure.stdout}${measure.stderr}`).toBe(1);
        expect(measure.stdout).toBe('');
        expect(measure.stderr).toContain('No voice could render the listening cue: say: ');
        expectNothingTouched();
        expectNothingKept(commandTempDir);
      } finally {
        rmSync(nothingOnThePath, { recursive: true, force: true });
      }
    });
  });

  it('refuses to measure the echo of the cue, with how to bring a voice back, and touches nothing, when no voice is left', async ({
    skip,
  }) => {
    if (skipReason !== null) {
      skip(skipReason);
    }
    await inTemporaryFolders(async ({ commandTempDir }) => {
      // The only voice of the order is Phonon, and nothing listens where it is looked for.
      const nobodyListensThere = `http://127.0.0.1:${String(await findFreePort())}/v1`;
      const measure = startTheCommand(['cue-echo'], commandTempDir, {
        BENI_VOICES: 'phonon',
        BENI_PHONON_URL: nobodyListensThere,
      });

      const exitCode = await measure.exited;

      expect(exitCode, `its output:\n${measure.stdout}${measure.stderr}`).toBe(1);
      expect(measure.stdout).toBe('');
      expect(measure.stderr).toContain('Phonon is off, as ');
      expect(measure.stderr).toContain('No voice is left to render the listening cue with.');
      expect(measure.stderr).toContain('- Phonon: Start it with: scripts/phonon.sh start');
      expectNothingTouched();
      expectNothingKept(commandTempDir);
    });
  });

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

/**
 * Runs a test of the command with say, whose voice goes to a folder of the test's, and with the
 * folder that the command makes its temporary files in, which it must leave empty but for the file
 * that ONNX Runtime keeps for its sessions. Both folders are removed once the test is over.
 */
async function inTemporaryFolders(
  run: (folders: { readonly say: VoiceProvider; readonly commandTempDir: string }) => Promise<void>,
): Promise<void> {
  const sayDir = makeTestTempDir();
  const commandTempDir = makeTestTempDir();
  try {
    const say = makeSayVoice({
      voices: config.voices.say,
      tempDir: sayDir,
      signal: AbortSignal.timeout(RENDER_LIMIT_MS),
    });
    await run({ say, commandTempDir });
  } finally {
    rmSync(sayDir, { recursive: true, force: true });
    rmSync(commandTempDir, { recursive: true, force: true });
  }
}

/**
 * Starts the command for the robot of the proxy, in the folder for its temporary files, once the
 * proxy has forgotten the requests of the tests before. The settings of the test, if any, come on
 * top of those of the robot.
 */
function startTheCommand(
  args: readonly string[],
  commandTempDir: string,
  settings: Readonly<Record<string, string>> = {},
): MeasureProcess {
  cockpitProxy.requests.length = 0;
  return new MeasureProcess(args, {
    ...makeRobotSettings(cockpitProxy.url),
    TMPDIR: commandTempDir,
    ...settings,
  });
}

/**
 * How long, in ms, the end of the cue's audio is not heard as speech once the simulator plays it
 * back, which the figure of a try does not count: the voice detector hears the cue end before its
 * audio does, as the last syllable fades. The cue is rendered with the voice of the command, cut
 * into the 20 ms frames that the command sends, scaled to the simulator's level and filtered down
 * to the command's 16 kHz frames of 32 ms, as the command hears them, and the detector reads them.
 * It is the length of the audio less the end of the last frame that it hears as speech.
 */
async function findUnheardTail(say: VoiceProvider): Promise<number> {
  const { language } = config;
  const rendered = await renderPhrase([say], SPOKEN_MESSAGES[language].listeningCue, language);
  if (!rendered.ok) {
    throw new Error(`the cue could not be rendered: ${rendered.error}`);
  }
  const audio = encodeIntercomFrames(rendered.wav);
  if (!audio.ok) {
    throw new Error(audio.error);
  }
  const downsampler = new MicrophoneDownsampler();
  const heard = audio.frames.flatMap((frame) =>
    downsampler.push(scaleSamples(frame, SIMULATOR_ECHO_LEVEL)),
  );
  heard.push(...downsampler.flush());
  const started = await startSileroVoiceDetector({ modelPath: SILERO_MODEL_PATH });
  if (!started.ok) {
    throw new Error(`the voice detector could not start: ${started.error}`);
  }
  const reading = started.meter.start();
  let lastSpeechFrame = 0;
  for (const [index, frame] of heard.entries()) {
    const figures = await reading.read(frame);
    if (!figures.ok) {
      throw new Error(figures.error);
    }
    if (figures.activity === 'speech') {
      lastSpeechFrame = index + 1;
    }
  }
  return audio.frames.length * INTERCOM_FRAME_MS - lastSpeechFrame * FRAME_MS;
}

/** The 16-bit little-endian samples of a frame of the intercom, each times the factor. */
function scaleSamples(frame: Uint8Array, factor: number): Uint8Array {
  const view = new DataView(frame.buffer, frame.byteOffset, frame.byteLength);
  const scaled = new DataView(new ArrayBuffer(frame.byteLength));
  for (let offset = 0; offset < frame.byteLength; offset += 2) {
    scaled.setInt16(offset, Math.round(view.getInt16(offset, true) * factor), true);
  }
  return new Uint8Array(scaled.buffer);
}

/**
 * The echoes of the tries, in ms, are the simulator's: the echo of the cue ends, counted from the
 * moment that the cue is said, about where the simulator replays it, which the value that is worked
 * out says (SIMULATOR_ECHO_AFTER_SAID_MS less the cue's unheard tail), within ECHO_TOLERANCE_MS.
 * The chirp may come after the echo and start the silence again, which adds up to
 * CHIRP_EXTENSION_MS to the figure of a try that it touches. So every figure is held to the wide
 * band, none being before the echo or after the chirp, and at least one to the narrow band: as
 * CUE_TRY_WAITS_MS leaves one try clear of the chirp at least, a command that counts from the
 * wrong moment has no try in the band.
 */
function expectTheEchoesToBeTheSimulators(
  echoes: readonly number[],
  expectedMs: number,
  message: string,
): void {
  const lowest = expectedMs - ECHO_TOLERANCE_MS;
  const highest = expectedMs + ECHO_TOLERANCE_MS;
  for (const echo of echoes) {
    expect(echo, message).toBeGreaterThanOrEqual(lowest);
    expect(echo, message).toBeLessThanOrEqual(highest + CHIRP_EXTENSION_MS);
  }
  expect(
    echoes.filter((echo) => echo <= highest),
    message,
  ).not.toEqual([]);
}

/** The middle of an odd number of figures, which is the median that a summary gives of them. */
function middleOf(figures: readonly number[]): number {
  return [...figures].sort((a, b) => a - b)[Math.floor(figures.length / 2)] ?? Number.NaN;
}

/**
 * The figures of a try of the range that woke Beni are numbers, each in the range that it is held to
 * against the simulator (RANGE_NOISE_DBFS says what they are, and why the noise has a range and not a
 * figure): the noise and the levels of the voice in dBFS, the probability of speech and the score
 * for "Hé Beni" from 0.5, which they have if the voice was heard and Beni woke, to 1, and the gap
 * about the pause that the second client leaves, which no chirp or echo of the simulator moves by
 * more than a few frames of 32 ms.
 */
function expectTheFiguresToBeInTheirRanges(figures: RangeFigures | null, message: string): void {
  expect(figures, message).not.toBeNull();
  if (figures === null) {
    return;
  }
  const { noiseDbfs, rmsDbfs, peakDbfs, voice, wake, gapMs } = figures;
  expect(noiseDbfs, message).toBeGreaterThanOrEqual(RANGE_NOISE_DBFS.lowest);
  expect(noiseDbfs, message).toBeLessThanOrEqual(RANGE_NOISE_DBFS.highest);
  for (const level of [rmsDbfs, peakDbfs]) {
    expect(level, message).toBeGreaterThanOrEqual(RANGE_VOICE_DBFS.lowest);
    expect(level, message).toBeLessThanOrEqual(RANGE_VOICE_DBFS.highest);
  }
  expect(peakDbfs, message).toBeGreaterThanOrEqual(rmsDbfs);
  for (const probability of [voice, wake]) {
    expect(probability, message).toBeGreaterThanOrEqual(0.5);
    expect(probability, message).toBeLessThanOrEqual(1);
  }
  expect(gapMs, message).not.toBeNull();
  expect(gapMs ?? Number.NaN, message).toBeGreaterThanOrEqual(
    RANGE_PAUSE_MS - RANGE_GAP_TOLERANCE_MS,
  );
  expect(gapMs ?? Number.NaN, message).toBeLessThanOrEqual(RANGE_PAUSE_MS + RANGE_GAP_TOLERANCE_MS);
}

/** The command refused before it connected: nebi-cockpit was asked for nothing. */
function expectNothingTouched(): void {
  expect(cockpitProxy.requests.map(({ route }) => route)).toEqual([]);
}

/**
 * The robot's own wake-up is paused before the first line that the command printed, and resumed
 * after the last: the figures of a half second, or the summary of the tries.
 */
function expectTheWakeUpPausedAroundTheLines(measure: MeasureProcess): void {
  const wakeUp = findWakeUpRequests();
  expect(wakeUp.map(({ body }) => body)).toEqual([WAKE_UP_PAUSED, WAKE_UP_RESUMED]);
  const [paused, resumed] = wakeUp;
  expect(getReceivedAt(paused), 'when the wake-up was paused').toBeLessThan(
    getTime(measure.lineTimes[0]),
  );
  expect(getReceivedAt(resumed), 'when the wake-up was resumed').toBeGreaterThan(
    getTime(measure.lineTimes.at(-1)),
  );
}

/**
 * Nothing is left once the command has ended: no file but the one that ONNX Runtime has for its
 * sessions, the private folder in which `say` rendered the cue included, which the command removes.
 */
function expectNothingKept(commandTempDir: string): void {
  expect(readdirSync(commandTempDir).filter((name) => name !== ONNX_RUNTIME_SESSION_FILE)).toEqual(
    [],
  );
}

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
