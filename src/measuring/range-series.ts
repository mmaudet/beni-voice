import { largestGainDb } from '../audio/gain.ts';
import type { SessionLanguage } from '../conversation/language.ts';
import type { VoiceMeter } from './meters.ts';
import { WAKE_PHRASES } from './phrase-end.ts';
import { PEAK_FIGURE, PEAK_FIGURE_INDEX, WakeRange } from './range.ts';
import {
  describeRangeCondition,
  GAIN_DISTANCE_M,
  POSTURES,
  type Posture,
  type RangeCondition,
} from './range-condition.ts';
import { formatLabel, printedFigure, type TryKey, writeFigure } from './tries.ts';
import {
  type Hearing,
  type RunnerSettings,
  type RunStep,
  type TriesRun,
  TryRunner,
} from './try-runner.ts';

export interface RangeSeriesOptions {
  /** The conditions to measure, in the order that the operator gave them: one at least. */
  readonly conditions: readonly RangeCondition[];
  readonly voice: VoiceMeter;
  readonly language: SessionLanguage;
  /** The silence that ends a question, from the question's settings. */
  readonly questionSilenceMs: number;
  /** The time after a wake-up in which the wake word detector wakes Beni no more, by its own rule. */
  readonly debounceMs: number;
  /** What the tries of each condition are run with: how many, where they print and say. */
  readonly runner: RunnerSettings;
}

/** A condition of the series, and the run of tries that measures it. */
interface Stage {
  readonly condition: RangeCondition;
  readonly runner: TryRunner;
}

const GO_ON: RunStep = { kind: 'go-on' };

/**
 * The range of "Hé Beni" at the conditions that the operator states, one after the other, in one
 * run, as nothing is kept from one run to the next and the largest gain needs the 1 m conditions
 * of both postures. Each condition is a run of tries of its own, `count` of them, with its own
 * numbers, medians and maxima, and its lines say the condition. The command moves nothing and reads
 * no posture: once a condition's summary is printed, it says which condition comes next, and the
 * operator places the robot and themselves, and presses Enter, which starts that condition's first
 * try.
 *
 * Once both 1 m conditions are done, whichever the order of the run, it prints the highest voice
 * peak that their tries gave, and the largest whole number of dB that keeps it under full scale
 * (see `largestGainDb`). The peak is the larger of the two conditions' maxima, which their
 * summaries print, so that the line can be checked against them: the peaks of the tries that woke
 * Beni, as the summaries' figures are. The gain is worked out from the peak as the line prints it,
 * so that the line agrees with itself.
 */
export class RangeSeries implements TriesRun {
  readonly name: string;
  readonly extent: string;
  readonly asks: string;
  readonly notes: readonly string[];
  readonly #stages: readonly Stage[];
  readonly #runner: RunnerSettings;
  /** Which condition is under way, counted from 0; past the last once the run is done. */
  #current = 0;
  /** The postures at 1 m that are done, with the highest peak that each gave: null for none. */
  readonly #peaks = new Map<Posture, number | null>();

  constructor({
    conditions,
    voice,
    language,
    questionSilenceMs,
    debounceMs,
    runner,
  }: RangeSeriesOptions) {
    const stages = conditions.map((condition) => {
      const measurement = new WakeRange({
        condition,
        voice,
        language,
        silenceMs: questionSilenceMs,
        debounceMs,
      });
      return { condition, measurement, runner: new TryRunner({ ...runner, measurement }) };
    });
    const [first] = stages;
    if (first === undefined) {
      throw new RangeError('the range is measured at one condition at least');
    }
    this.#stages = stages;
    this.#runner = runner;
    const tries = `${String(runner.count)} ${runner.count === 1 ? 'try' : 'tries'}`;
    this.name = `range of "${WAKE_PHRASES[language]}"`;
    this.extent =
      stages.length === 1
        ? `in ${tries} at ${describeRangeCondition(first.condition)}`
        : `in ${tries} at each of ${String(stages.length)} conditions: ` +
          conditions.map(describeRangeCondition).join('; ');
    this.asks = first.measurement.asks;
    this.notes = [
      'The command moves nothing and reads no posture: you place the robot, seated or standing, ' +
        'and yourself, 1 m or 3 m from it, as each condition says.',
      describeCondition(0, stages.length, first.condition),
      ...describeGain(conditions),
    ];
  }

  press(key: TryKey): void {
    this.#stages[this.#current]?.runner.press(key);
  }

  async hear(heard: Hearing): Promise<RunStep> {
    const stage = this.#stages[this.#current];
    if (stage === undefined) {
      return GO_ON;
    }
    const step = await stage.runner.hear(heard);
    if (step.kind !== 'done') {
      return step;
    }
    this.#finish(stage);
    this.#current += 1;
    const next = this.#stages[this.#current];
    if (next === undefined) {
      return step;
    }
    this.#runner.say(describeCondition(this.#current, this.#stages.length, next.condition));
    return GO_ON;
  }

  /**
   * A condition is done: if it is at 1 m, its highest peak is kept, and once both postures at 1 m
   * are, the highest peak and the largest gain are printed.
   */
  #finish({ condition, runner }: Stage): void {
    if (condition.distanceM !== GAIN_DISTANCE_M) {
      return;
    }
    this.#peaks.set(
      condition.posture,
      runner.summary().figures[PEAK_FIGURE_INDEX]?.maximum ?? null,
    );
    if (this.#peaks.size < POSTURES.length) {
      return;
    }
    const peaks = [...this.#peaks.values()].filter((peak) => peak !== null);
    const highest = peaks.length === 0 ? null : Math.max(...peaks);
    const { output, microphone, gainDb } = this.#runner;
    const label = formatLabel({
      measurement: `range at ${String(GAIN_DISTANCE_M)} m, robot ${POSTURES.join(' and ')}`,
      output,
      microphone,
      gainDb,
    });
    // The gain comes from the peak as the line prints it, to a tenth of a dB, so that the line can
    // be checked by hand: a peak of -6.04 dBFS prints as -6.0, which leaves 5 dB and not 6.
    const largest =
      highest === null
        ? 'none'
        : `${String(largestGainDb(printedFigure(PEAK_FIGURE, highest)))} dB`;
    this.#runner.print(
      `${label}  highest peak ${writeFigure(PEAK_FIGURE, highest)}  largest gain ${largest}`,
    );
  }
}

/** What the operator is told of a condition of the run: where to be, and how to start it. */
function describeCondition(position: number, total: number, condition: RangeCondition): string {
  return (
    `Condition ${String(position + 1)} of ${String(total)}: ${describeRangeCondition(condition)}. ` +
    'Place the robot and yourself as it says, then press Enter to start its first try.'
  );
}

/** Why no largest gain is printed, if the conditions of the run are not both of the 1 m ones. */
function describeGain(conditions: readonly RangeCondition[]): readonly string[] {
  const atGainDistance = new Set(
    conditions
      .filter(({ distanceM }) => distanceM === GAIN_DISTANCE_M)
      .map(({ posture }) => posture),
  ).size;
  return atGainDistance === POSTURES.length
    ? []
    : [
        `No largest gain is printed: it comes after both ${String(GAIN_DISTANCE_M)} m conditions, ` +
          `and this run holds ${atGainDistance === 0 ? 'neither' : 'only one of them'}.`,
      ];
}
