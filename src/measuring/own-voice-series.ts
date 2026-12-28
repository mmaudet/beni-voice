import type { SessionLanguage } from '../conversation/language.ts';
import type { AnswerOutput } from './answers.ts';
import { OwnVoice, type OwnVoiceRecord } from './own-voice.ts';
import { describeOwnVoiceCondition, type OwnVoiceCondition } from './own-voice-condition.ts';
import { summarizePhrases, totalOwnVoice } from './own-voice-figures.ts';
import { formatEchoTotal, formatOwnVoiceTotal, formatPhraseTotal } from './own-voice-lines.ts';
import { WAKE_PHRASES } from './phrase-end.ts';
import { maximum, median, minimum } from './statistics.ts';
import { formatLabel, type TryKey } from './tries.ts';
import {
  type Hearing,
  type RunnerSettings,
  type RunStep,
  type TriesRun,
  TryRunner,
} from './try-runner.ts';

export interface OwnVoiceSeriesOptions {
  /** The conditions to measure, in the order that the operator gave them: one at least. */
  readonly conditions: readonly OwnVoiceCondition[];
  /** Beni's output, through which the fixed answers are said. */
  readonly answers: AnswerOutput;
  readonly language: SessionLanguage;
  /** The wake word detector's threshold, which the seconds and the phrases are counted against. */
  readonly threshold: number;
  /** What the tries of each condition are run with: how many, where they print and say. */
  readonly runner: RunnerSettings;
}

/** A condition of the series, the run of tries that measures it, and the numbers that its tries gave. */
interface Stage {
  readonly condition: OwnVoiceCondition;
  readonly runner: TryRunner;
  readonly records: OwnVoiceRecord[];
}

const GO_ON: RunStep = { kind: 'go-on' };

/** What the line that sums the whole run up says it measured, and the label of its lines. */
const NAME = "wake word over Beni's own voice";

/**
 * The wake word over Beni's own voice at the conditions that the operator states, one after the
 * other, in one run. Each condition is a run of tries of its own, `count` of them, with its own
 * numbers, medians and maxima, and its lines say the condition. The command moves nothing and reads
 * no posture: once a condition's summary is printed, it says which condition comes next, and the
 * operator places the robot and themselves, and presses Enter, which starts that condition's first
 * try.
 *
 * Once the last condition is done, it sums the whole run up in three kinds of lines: Beni's own
 * voice, the highest score that the wake word gave it in any answer, with how many seconds of the
 * answers reached 0.5, 0.4 and 0.3; the phrases that the presenter said, with their scores, for each
 * distance that they named; and the echo, with its delay, median and spread, and the level that was
 * left of the microphone once it was taken out, against the level of the microphone in silence.
 */
export class OwnVoiceSeries implements TriesRun {
  readonly name = NAME;
  readonly extent: string;
  readonly asks: string;
  readonly notes: readonly string[];
  readonly #stages: readonly Stage[];
  readonly #runner: RunnerSettings;
  readonly #phrase: string;
  readonly #threshold: number;
  /** Which condition is under way, counted from 0; past the last once the run is done. */
  #current = 0;

  constructor({ conditions, answers, language, threshold, runner }: OwnVoiceSeriesOptions) {
    const phrase = WAKE_PHRASES[language];
    const stages = conditions.map((condition) => {
      const records: OwnVoiceRecord[] = [];
      const measurement = new OwnVoice({
        condition,
        answers,
        phrase,
        runner,
        onTry: (record) => {
          records.push(record);
        },
      });
      return { condition, records, measurement, runner: new TryRunner({ ...runner, measurement }) };
    });
    const [first] = stages;
    if (first === undefined) {
      throw new RangeError(
        "the wake word over Beni's own voice is measured at one condition at least",
      );
    }
    this.#stages = stages;
    this.#runner = runner;
    this.#phrase = phrase;
    this.#threshold = threshold;
    const tries = `${String(runner.count)} ${runner.count === 1 ? 'try' : 'tries'}`;
    this.extent =
      stages.length === 1
        ? `in ${tries}, where ${describeOwnVoiceCondition(first.condition, phrase)}`
        : `in ${tries} at each of ${String(stages.length)} conditions: ` +
          conditions.map((condition) => describeOwnVoiceCondition(condition, phrase)).join('; ');
    this.asks = `stay silent, or say "${phrase}" over Beni's answer and press Enter as each phrase ends, as the condition says`;
    this.notes = [
      'Each try has Beni say one of its long answers through the robot, after a second of silence. ' +
        'The set of answers is fixed and goes round, so that two runs say the same answers in the same order.',
      'The command moves nothing and reads no posture: you place the robot, and yourself at the ' +
        'distance that a condition says, and note the posture, the room and the volume.',
      describeCondition(0, stages.length, first.condition, phrase),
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
    this.#current += 1;
    const next = this.#stages[this.#current];
    if (next === undefined) {
      this.#sumUp();
      return step;
    }
    this.#runner.say(
      describeCondition(this.#current, this.#stages.length, next.condition, this.#phrase),
    );
    return GO_ON;
  }

  /** The run is done: sums up what all its tries gave, in numbers. */
  #sumUp(): void {
    const { output, microphone, gainDb, print } = this.#runner;
    const label = formatLabel({ measurement: NAME, output, microphone, gainDb });
    const records = this.#stages.flatMap((stage) => stage.records);
    const threshold = this.#threshold;
    print(
      formatOwnVoiceTotal(
        label,
        totalOwnVoice(
          records.flatMap((record) => record.seconds),
          threshold,
        ),
      ),
    );
    for (const { condition, records: stageRecords } of this.#stages) {
      if (condition.kind === 'phrase') {
        const scores = stageRecords.flatMap((record) => record.phrases.map(({ wake }) => wake));
        print(formatPhraseTotal(label, condition.distanceM, summarizePhrases(scores, threshold)));
      }
    }
    const delays = records.flatMap(({ delayMs }) => (delayMs === null ? [] : [delayMs]));
    const largest = maximum(delays);
    const smallest = minimum(delays);
    print(
      formatEchoTotal(label, {
        found: delays.length,
        tries: records.length,
        delayMedianMs: median(delays),
        spreadMs: largest === null || smallest === null ? null : largest - smallest,
        leftMedianDbfs: median(records.map(({ leftDbfs }) => leftDbfs)),
        silenceMedianDbfs: median(records.map(({ silenceDbfs }) => silenceDbfs)),
      }),
    );
  }
}

/** What the operator is told of a condition of the run: where to be, and how to start it. */
function describeCondition(
  position: number,
  total: number,
  condition: OwnVoiceCondition,
  phrase: string,
): string {
  return (
    `Condition ${String(position + 1)} of ${String(total)}: ${describeOwnVoiceCondition(condition, phrase)}. ` +
    'Press Enter to start its first try.'
  );
}
