import type { MicrophoneInput } from '../config.ts';
import type { SessionLanguage } from '../conversation/language.ts';
import type { CueOutput } from './cue.ts';
import { CueEcho } from './cue-echo.ts';
import type { VoiceMeter, WakeWordMeter } from './meters.ts';
import { PhraseEnd, WAKE_PHRASES } from './phrase-end.ts';
import type { RangeCondition } from './range-condition.ts';
import { RangeSeries } from './range-series.ts';
import {
  type RunnerSettings,
  type TriesMeasurement,
  type TriesRun,
  TryRunner,
} from './try-runner.ts';

/**
 * The measurements that the operator runs in tries, by the name that the command takes them by. A
 * new one is more than a name here: it is a `TriesMeasurement`, which says how a try of it goes,
 * which figures it gives and what it calls its tries, named here and made in `MAKERS`, which the
 * compiler asks for, and what it takes beyond its name is said in `TAKES`, which the compiler asks
 * for too. What it is made from, beyond the detectors, goes in `MeasurementSettings`,
 * which the session fills from its `TriesOptions` and its ports, and the command from the config
 * and its outputs (session.ts, measure.ts), and the test rig has its defaults (test-rig.ts). The
 * usage says what it measures (arguments.ts), and the end-to-end tests read its lines with parsers
 * of its own (e2e/measure-command.ts).
 *
 * The keys, the numbering and the cutting of the tries, the label and the line of each try are the
 * runner's, and come with it, and so are the median and the maximum of a figure (statistics.ts).
 * The summary line is shaped by the measurement: it counts the tries that gave figures out of those
 * that were made, in the measurement's own `words`, the wake-ups of one and the echoes of another,
 * and a try that gave none says so in them too, as `no wake-up` or `no echo`. A measurement whose
 * tries wait for what happens outside the audio, such as a cue that Beni says, is told of it in the
 * order of the audio by the runner, as it is told of the keys.
 *
 * What `MAKERS` makes is the run that the session drives: a runner of the measurement's tries for
 * most, and, for a measurement that is run at several conditions one after the other, such as the
 * range (range-series.ts), a run of its own that has a runner for each condition.
 */
export const MEASUREMENTS = ['phrase-end', 'cue-echo', 'range'] as const;

export type MeasurementName = (typeof MEASUREMENTS)[number];

/** What a measurement is made from: the detectors it reads, and the product's settings it goes by. */
export interface MeasurementSettings {
  readonly voice: VoiceMeter;
  readonly wakeWord: WakeWordMeter;
  /** Beni's output, through which the cue is said; null where the command has none to say. */
  readonly cue: CueOutput | null;
  /** The session's language, in which the operator says the wake phrase. */
  readonly language: SessionLanguage;
  /** How much silence ends a question, as the question's settings have it. */
  readonly questionSilenceMs: number;
  /** The conditions that the range is run at, in order, which the operator states; none for the others. */
  readonly conditions: readonly RangeCondition[];
}

/** Makes the run of a measurement whose tries are all of one kind: a runner of them. */
function runnerOf(
  make: (settings: MeasurementSettings) => TriesMeasurement,
): (settings: MeasurementSettings, runner: RunnerSettings) => TriesRun {
  return (settings, runner) => new TryRunner({ ...runner, measurement: make(settings) });
}

const MAKERS: Readonly<
  Record<MeasurementName, (settings: MeasurementSettings, runner: RunnerSettings) => TriesRun>
> = {
  'phrase-end': runnerOf(
    (settings) =>
      new PhraseEnd({
        voice: settings.voice,
        phrase: WAKE_PHRASES[settings.language],
        silenceMs: settings.questionSilenceMs,
        debounceMs: settings.wakeWord.debounceMs,
      }),
  ),
  'cue-echo': runnerOf((settings) => {
    if (settings.cue === null) {
      // The command renders the cue, or refuses, before it runs this measurement: only a bug gets here.
      throw new Error('the echo of the cue is measured through an output that says the cue');
    }
    return new CueEcho({
      voice: settings.voice,
      cue: settings.cue,
      silenceMs: settings.questionSilenceMs,
    });
  }),
  range: (settings, runner) =>
    new RangeSeries({
      conditions: settings.conditions,
      voice: settings.voice,
      language: settings.language,
      questionSilenceMs: settings.questionSilenceMs,
      debounceMs: settings.wakeWord.debounceMs,
      runner,
    }),
};

/** Makes the run that the session drives for a measurement, from what it is made from and run with. */
export function makeTriesRun(
  name: MeasurementName,
  settings: MeasurementSettings,
  runner: RunnerSettings,
): TriesRun {
  return MAKERS[name](settings, runner);
}

/** What a measurement takes beyond its name, which the command asks for or refuses before it starts. */
interface Takes {
  /** Whether the operator names after it the conditions that it is run at, one after the other. */
  readonly conditions: boolean;
  /**
   * Why only the robot's microphone can measure it, as the refusal says it; null when the Mac's
   * microphone measures it too.
   */
  readonly onlyTheRobotsMicrophone: string | null;
}

const TAKES: Readonly<Record<MeasurementName, Takes>> = {
  'phrase-end': { conditions: false, onlyTheRobotsMicrophone: null },
  'cue-echo': { conditions: false, onlyTheRobotsMicrophone: null },
  range: {
    conditions: true,
    onlyTheRobotsMicrophone:
      "the distances and the postures that it is run at are the robot's, and so is the gain " +
      "that it leads to, which the Mac's microphone would say nothing of",
  },
};

/** Whether the operator names after the measurement the conditions that it is run at. */
export function takesConditions(name: MeasurementName): boolean {
  return TAKES[name].conditions;
}

/**
 * Why a measurement cannot run through a microphone, or null when it can. The refusal comes before
 * anything is touched: the microphone is not started, nor the robot asked for anything.
 */
export function findMicrophoneRefusal(
  name: MeasurementName,
  microphone: MicrophoneInput,
): string | null {
  const reason = TAKES[name].onlyTheRobotsMicrophone;
  if (reason === null || microphone === 'robot') {
    return null;
  }
  return (
    `The ${name} is measured through the robot's microphone only: ${reason}. ` +
    "Beni listens through the Mac's microphone now. Set BENI_OUTPUT=robot, and leave " +
    'BENI_INPUT unset or robot.'
  );
}
