import type { AudioFrame } from '../audio/frames.ts';
import { LevelWindow, toDbfs } from '../audio/level.ts';
import { NAME_MARGIN_MS } from '../conversation/own-name.ts';
import { computeFrameCount } from '../conversation/question-listening.ts';
import { describeError } from '../errors.ts';
import type { AnswerOutput, AnswerSaid } from './answers.ts';
import { EchoTrace } from './echo-trace.ts';
import { labelOwnVoiceCondition, type OwnVoiceCondition } from './own-voice-condition.ts';
import {
  type AnswerSecond,
  type PhraseScore,
  pickOwnSeconds,
  scoreAnswer,
  secondOfFrame,
} from './own-voice-figures.ts';
import {
  DELAY,
  formatPhraseLine,
  formatSecondLine,
  LEFT,
  SCALE,
  SILENCE,
  WAKE,
} from './own-voice-lines.ts';
import { maximum } from './statistics.ts';
import { type FigureKind, formatLabel, type TryWords } from './tries.ts';

import type {
  Hearing,
  InOrder,
  RunnerSettings,
  TriesMeasurement,
  Try,
  TryStep,
} from './try-runner.ts';

/**
 * How long a try is quiet before Beni says its answer: the room's silence, which the level of the
 * microphone in silence is read in, and what is left of the answer's seconds is told against.
 */
const LEAD_IN_FRAMES = computeFrameCount(1000);

/**
 * How long a try goes on after its answer is said: as long as the guard of the conversation covers
 * the microphone after Beni's voice, which is where Beni's own voice may still come back to it.
 */
const TAIL_FRAMES = computeFrameCount(NAME_MARGIN_MS);

const UNDER_WAY: TryStep = { kind: 'under-way' };

/**
 * What a try gives of itself to the run it is part of, in numbers: the seconds of its answer and
 * the phrases that were said over it, the echo's delay, and the levels. The run sums them up.
 */
export interface OwnVoiceRecord {
  readonly seconds: readonly AnswerSecond[];
  readonly phrases: readonly PhraseScore[];
  /** The echo's delay in ms; null when the microphone did not hear the answer back. */
  readonly delayMs: number | null;
  /** The level of what the microphone held, over the whole try, once the echo was taken out. */
  readonly leftDbfs: number;
  /** The level of the microphone in the silence before the answer. */
  readonly silenceDbfs: number;
}

export interface OwnVoiceOptions {
  readonly condition: OwnVoiceCondition;
  /** Beni's output, through which the answers are said. */
  readonly answers: AnswerOutput;
  /** The wake phrase of the session's language, which the lines and the notices say. */
  readonly phrase: string;
  /** What the lines that a try prints itself are labelled and printed with. */
  readonly runner: Pick<RunnerSettings, 'count' | 'output' | 'microphone' | 'gainDb' | 'print'>;
  /** Told of each try that ended, with its numbers. */
  readonly onTry: (record: OwnVoiceRecord) => void;
}

/**
 * The wake word over Beni's own voice, for one condition: Beni says one of its fixed long answers
 * through the output of the session, each try the next, after a second of silence, and the wake
 * word detector's score is read in each second of it, with the echo of the answer in the microphone.
 *
 * A try's frames are those of the microphone from the operator's Enter. The first second is the
 * silence that the microphone is measured in. The answer is then asked for, and its seconds are
 * counted from the first frame that goes to the robot, as the output tells, in the order of the
 * audio: a second closes at the first frame that completes another 16,000 samples, as the half
 * seconds of the measuring do. The try goes on for as long as the conversation's guard covers the
 * microphone after an answer, a second, and to the end of the second that is then under way, so
 * that every second that is listed is whole.
 *
 * With `phrase`, the operator says the wake phrase over the answer and presses Enter as each phrase
 * ends: the key says where, in the order of the audio, and the highest score in the second before it
 * is the phrase's. The seconds that a phrase overlaps are Beni's and the presenter's together, and
 * are listed as such. With `nobody`, Enter is no mark, and the try is under way as ever.
 *
 * The wake word detector reads every frame, and the guard of the conversation is not touched: what
 * the detector would say of Beni's own voice is read here, and nothing is done with it. Nothing of
 * the microphone's audio is kept: its frames are summed, a second at a time, against Beni's own
 * audio that was sent, and dropped.
 */
export class OwnVoice implements TriesMeasurement {
  readonly name: string;
  readonly figures: readonly FigureKind[] = [DELAY, SCALE, LEFT, SILENCE, WAKE];
  readonly words: TryWords = { counted: 'echoes', missed: 'no echo' };
  readonly asks: string;
  readonly notes: readonly string[] = [];
  readonly #options: OwnVoiceOptions;
  /** What every line of the measurement begins with. */
  readonly #label: string;
  /** How many tries were started, which each try's answer is the next of the set by. */
  #started = 0;
  /** How many tries ended, which the number of the next that counts is. */
  #made = 0;

  constructor(options: OwnVoiceOptions) {
    this.#options = options;
    this.name = `own voice, ${labelOwnVoiceCondition(options.condition, options.phrase)}`;
    const { output, microphone, gainDb } = options.runner;
    this.#label = formatLabel({ measurement: this.name, output, microphone, gainDb });
    this.asks =
      options.condition.kind === 'nobody'
        ? 'stay silent while Beni says its answer'
        : `say "${options.phrase}" over Beni's answer, and press Enter as each phrase ends`;
  }

  observe(): void {
    // What the room does between the tries is no concern of a try, which starts afresh.
  }

  start(say: (message: string) => void, inOrder: InOrder): Try {
    const { answers, condition, phrase } = this.#options;
    const index = this.#started % answers.count;
    this.#started += 1;
    say(
      'Beni says one of its long answers in a second: ' +
        (condition.kind === 'nobody'
          ? 'stay silent.'
          : `say "${phrase}" over it, and press Enter as each phrase ends.`),
    );
    return new OwnVoiceTry({
      ...this.#options,
      label: this.#label,
      index,
      number: this.#made + 1,
      say,
      inOrder,
      onEnded: () => {
        this.#made += 1;
      },
    });
  }
}

interface TryContext extends OwnVoiceOptions {
  /** What every line of the try begins with, as the runner's lines do. */
  readonly label: string;
  /** Which answer of the set the try says. */
  readonly index: number;
  /** The number that the runner lists the try as, if it counts. */
  readonly number: number;
  readonly say: (message: string) => void;
  readonly inOrder: InOrder;
  /** The try ended with its figures, or without an echo: it counts. */
  readonly onEnded: () => void;
}

class OwnVoiceTry implements Try {
  readonly #context: TryContext;
  /** The wake word's score for each frame heard, from the try's first. */
  readonly #scores: number[] = [];
  /** The level of the frames before the answer sounds, which is the microphone in silence. */
  readonly #silence = new LevelWindow();
  readonly #trace = new EchoTrace();
  /** How many frames of the microphone the try has heard. */
  #heard = 0;
  /** How many frames had been heard when the first frame of the answer went to the robot; null before. */
  #answerStart: number | null = null;
  /** The frames of the answer's second under way, and the try's number of the first. */
  #block: AudioFrame[] = [];
  #blockStart = 0;
  /** How the answer was said, and how many frames had been heard when it was; null before. */
  #said: { readonly afterFrames: number; readonly result: AnswerSaid } | null = null;
  /** For each phrase, in order, how many frames had been heard as its end was marked. */
  readonly #presses: number[] = [];
  #failure: string | null = null;
  #isCut = false;

  constructor(context: TryContext) {
    this.#context = context;
  }

  hear({ frame, score }: Hearing): Promise<TryStep> {
    this.#heard += 1;
    this.#scores.push(score);
    if (this.#answerStart === null) {
      this.#silence.add(frame);
      if (this.#heard === LEAD_IN_FRAMES) {
        this.#ask();
      }
    } else {
      this.#follow(frame);
    }
    return Promise.resolve(this.#judge());
  }

  cut(): void {
    this.#isCut = true;
    this.#context.answers.cut();
  }

  mark(): boolean {
    if (this.#context.condition.kind !== 'phrase') {
      return false;
    }
    this.#presses.push(this.#heard);
    this.#context.say(`phrase ${String(this.#presses.length)} marked.`);
    return true;
  }

  /** Has the output say the answer; what it tells is told in the order of the audio. */
  #ask(): void {
    const { index, inOrder } = this.#context;
    void this.#say(index, (frame) => {
      inOrder(() => {
        this.#sent(frame);
      });
    }).then((result) => {
      inOrder(() => {
        if (!this.#isCut) {
          this.#said = { afterFrames: this.#heard, result };
          this.#trace.finishSending();
        }
      });
    });
  }

  /** A failure of the output to say the answer, even by throwing, is the try's outcome. */
  async #say(index: number, onSent: (frame: Uint8Array) => void): Promise<AnswerSaid> {
    try {
      return await this.#context.answers.say(index, onSent);
    } catch (error: unknown) {
      return { ok: false, error: describeError(error) };
    }
  }

  /** A frame of the answer goes to the robot, with the frames that the microphone has given by now. */
  #sent(frame: Uint8Array): void {
    if (this.#isCut) {
      return;
    }
    if (this.#answerStart === null) {
      this.#answerStart = this.#heard;
      this.#blockStart = this.#heard;
    }
    this.#trace.sent(frame, this.#heard);
  }

  /** Keeps the frame in the answer's second under way, and works the second out as it closes. */
  #follow(frame: AudioFrame): void {
    this.#block.push(frame);
    const answerFrame = this.#heard - 1 - (this.#answerStart ?? 0);
    if (secondOfFrame(answerFrame + 1) === secondOfFrame(answerFrame)) {
      return;
    }
    const placed = this.#trace.addBlock(this.#block, this.#blockStart);
    this.#block = [];
    this.#blockStart = this.#heard;
    if (!placed) {
      this.#failure = 'the output sent too little of the answer to place it among what was heard';
    }
  }

  /** Says how the try stands: it ends once the answer is said, a second has passed, and its second is whole. */
  #judge(): TryStep {
    if (this.#failure !== null) {
      return { kind: 'failed', error: this.#failure };
    }
    const said = this.#said;
    if (said === null) {
      return UNDER_WAY;
    }
    if (!said.result.ok) {
      return { kind: 'failed', error: `the answer could not be said: ${said.result.error}` };
    }
    if (this.#answerStart === null) {
      return { kind: 'failed', error: 'the output said the answer and sent none of it' };
    }
    if (this.#heard - said.afterFrames < TAIL_FRAMES || this.#block.length > 0) {
      return UNDER_WAY;
    }
    return this.#end(this.#answerStart);
  }

  #end(answerStart: number): TryStep {
    const { runner, label, number, onTry, onEnded } = this.#context;
    const reading = this.#trace.read();
    const { seconds, phrases } = scoreAnswer({
      scores: this.#scores,
      answerStart,
      presses: this.#presses,
    });
    const silenceDbfs = this.#silence.take().rmsDbfs;
    const left = reading.blocks.reduce(
      (sum, { leftRms, samples }) => ({
        energy: sum.energy + leftRms * leftRms * samples,
        samples: sum.samples + samples,
      }),
      { energy: 0, samples: 0 },
    );
    const leftDbfs = toDbfs(Math.sqrt(left.energy / Math.max(1, left.samples)));
    const width = String(runner.count).length;
    const prefix = `${label}  try ${String(number).padStart(width)}`;
    for (const second of seconds) {
      const block = reading.blocks[second.second - 1];
      runner.print(
        formatSecondLine(prefix, second, {
          heardDbfs: toDbfs(block?.micRms ?? 0),
          leftDbfs: toDbfs(block?.leftRms ?? 0),
          silenceDbfs,
        }),
      );
    }
    for (const phrase of phrases) {
      runner.print(formatPhraseLine(prefix, phrase));
    }
    onTry({ seconds, phrases, delayMs: reading.delayMs, leftDbfs, silenceDbfs });
    onEnded();
    const wake = maximum(pickOwnSeconds(seconds).map((second) => second.wake));
    return {
      kind: 'ended',
      outcome:
        reading.delayMs === null
          ? { kind: 'missed', figures: [null, null, leftDbfs, silenceDbfs, wake] }
          : {
              kind: 'measured',
              figures: [reading.delayMs, reading.scale, leftDbfs, silenceDbfs, wake],
            },
    };
  }
}
