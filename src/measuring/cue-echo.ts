import { FRAME_MS } from '../audio/frames.ts';
import type { VoiceActivity } from '../conversation/ports.ts';
import { computeFrameCount } from '../conversation/question-listening.ts';
import { describeError } from '../errors.ts';
import type { CueOutput, CueSaid } from './cue.ts';
import type { VoiceMeter, VoiceMetering } from './meters.ts';
import { SpeechEnd } from './speech-end.ts';
import type { FigureKind, TryWords } from './tries.ts';
import type { Hearing, InOrder, TriesMeasurement, Try, TryStep } from './try-runner.ts';

/**
 * How long, once the cue is said, a try waits for a first frame of speech before it is a try with
 * no echo. Speech counts from when the cue begins to sound, so the cue is heard as it is said, and
 * a sound heard before it begins to sound counts for nothing.
 */
const NO_ECHO_WINDOW_MS = 5000;
const NO_ECHO_WINDOW_FRAMES = computeFrameCount(NO_ECHO_WINDOW_MS);

const UNDER_WAY: TryStep = { kind: 'under-way' };

export interface CueEchoOptions {
  /** The voice detector, which hears each try from a clean state. */
  readonly voice: VoiceMeter;
  /** Beni's output, through which the cue is said. */
  readonly cue: CueOutput;
  /** The silence that ends a question, from the question's settings: 0.8 s by default. */
  readonly silenceMs: number;
}

/** What a try has heard of the speech: where it began, and, once it has ended, where. */
interface Speech {
  /** The number, counted from 1, of the try's first frame of speech. */
  readonly firstFrame: number;
  readonly end: SpeechEnd;
  /** The number, counted from 1, of the last frame of speech before the silence; null while it goes on. */
  lastFrame: number | null;
}

/** Where a try stands: the frames it has heard, how the cue went, and the speech it has heard. */
interface State {
  /** How many frames the try has heard, which the cue's being said is placed among. */
  heard: number;
  /** Whether the cue has begun to sound, as the output tells in the order of the audio. */
  isSounding: boolean;
  /** How the cue was said, and how many frames the try had heard when it was; null before. */
  said: { readonly afterFrames: number; readonly result: CueSaid } | null;
  /**
   * The speech of the try, which begins at its first frame, after the cue began to sound, that the
   * voice detector hears as speech.
   */
  speech: Speech | null;
}

/**
 * How long Beni's listening cue keeps coming back to the microphone after Beni has said it: the
 * time from the moment the cue is said, which is where the conversation's 100 ms wait after the
 * cue, for a microphone that hears it, counts from, to the last frame that the voice detector hears
 * as speech before the silence that ends a question. It is negative when the speech ended before
 * the cue was said, which a robot that plays the cue early and an echo that is short may give. On
 * the robot's output it also gives the speaker take: how long the robot took to hand over its
 * speaker, from the request to talk to the cockpit's report that Beni is talking.
 *
 * The cue is said through the output of the session, as the conversation says it, once for each try,
 * when the operator starts it. The voice detector starts afresh with the request, and hears the
 * frames after it, but the speech is followed only from the moment the cue begins to sound, which
 * the output tells, and the silence that ends a question counts from the first frame of speech
 * after: a try does not end on the silence of a take, or of an echo that takes long to reach the
 * microphone, or on a sound that was over before the cue began, which a long take leaves room for.
 * When the cue begins to sound and when it is said are told in the order of the audio, as the
 * operator's keys are, so that the figure counts the frames from where the audio was when the cue
 * was said.
 */
export class CueEcho implements TriesMeasurement {
  readonly name = 'echo of the listening cue';
  readonly figures: readonly FigureKind[];
  readonly words: TryWords = { counted: 'echoes', missed: 'no echo' };
  readonly asks = 'stay silent while Beni says its cue';
  readonly notes: readonly string[];
  readonly #voice: VoiceMeter;
  readonly #cue: CueOutput;
  readonly #silenceMs: number;

  constructor({ voice, cue, silenceMs }: CueEchoOptions) {
    this.#voice = voice;
    this.#cue = cue;
    this.#silenceMs = silenceMs;
    const echo: FigureKind = { name: 'echo', unit: 'ms', decimals: 0 };
    const take: FigureKind = { name: 'take', unit: 'ms', decimals: 0 };
    this.figures = cue.noTakeBecause === null ? [echo, take] : [echo];
    this.notes = cue.noTakeBecause === null ? [] : [`No take is printed: ${cue.noTakeBecause}.`];
  }

  observe(): void {
    // What the room does between the tries is no concern of a try, which starts the voice detector
    // afresh: nothing is followed from one try to the next.
  }

  start(say: (message: string) => void, inOrder: InOrder): Try {
    say('Beni says its cue now: stay silent.');
    const voice = this.#voice.start();
    const state: State = { heard: 0, isSounding: false, said: null, speech: null };
    const onSounding = (): void => {
      inOrder(() => {
        state.isSounding = true;
      });
    };
    void this.#sayTheCue(onSounding).then((result) => {
      inOrder(() => {
        state.said = { afterFrames: state.heard, result };
      });
    });
    return {
      hear: (heard) => this.#hear(state, voice, heard),
      cut: () => {
        this.#cue.cut();
      },
    };
  }

  /** Has the output say the cue; a failure of the output to say it, even by throwing, is its outcome. */
  async #sayTheCue(onSounding: () => void): Promise<CueSaid> {
    try {
      return await this.#cue.say(onSounding);
    } catch (error: unknown) {
      return { ok: false, error: describeError(error) };
    }
  }

  async #hear(state: State, voice: VoiceMetering, { frame }: Hearing): Promise<TryStep> {
    const figures = await voice.read(frame);
    if (!figures.ok) {
      return { kind: 'failed', error: figures.error };
    }
    state.heard += 1;
    this.#follow(state, figures.activity);
    return this.#judge(state);
  }

  /**
   * Follows the speech with the verdict on the frame that the try has just heard. What came before
   * the cue began to sound is the room's, and not its echo: it is not followed, so that a sound that
   * is over before the cue sounds, a cough for one, ends nothing. The silence that ends a question
   * counts from the first frame of speech after, so that the silence before it ends nothing either.
   */
  #follow(state: State, activity: VoiceActivity): void {
    if (!state.isSounding) {
      return;
    }
    if (state.speech === null) {
      if (activity !== 'speech') {
        return;
      }
      state.speech = {
        firstFrame: state.heard,
        end: new SpeechEnd(this.#silenceMs),
        lastFrame: null,
      };
    }
    const { speech } = state;
    if (speech.lastFrame === null) {
      const frames = speech.end.hear(activity);
      if (frames !== null) {
        speech.lastFrame = speech.firstFrame - 1 + frames;
      }
    }
  }

  /** Says how the try stands: it ends once the cue is said and the speech has ended, or none came. */
  #judge(state: State): TryStep {
    const { said } = state;
    if (said === null) {
      return UNDER_WAY;
    }
    if (!said.result.ok) {
      return {
        kind: 'failed',
        error: `the listening cue could not be said: ${said.result.error}`,
      };
    }
    // An output that says the cue and never told when it began to sound is broken too: the speech
    // that is followed begins there, so the try would hear none, and have no echo to give.
    if (!state.isSounding) {
      return {
        kind: 'failed',
        error: 'the output said the cue and did not tell when it began to sound',
      };
    }
    // The robot's take is a figure of every try, so an output that says the cue and reads none is
    // broken, whatever the speech does next. An output that has no take gives none.
    const { takeMs } = said.result;
    if (this.#cue.noTakeBecause !== null) {
      return this.#judgeTheEcho(state, said.afterFrames, []);
    }
    return takeMs === null
      ? { kind: 'failed', error: 'the output said the cue and gave no take' }
      : this.#judgeTheEcho(state, said.afterFrames, [takeMs]);
  }

  /**
   * Ends the try with the echo, from the frame that the cue was said at, once the speech has ended,
   * and with none once 5 s have passed since the cue was said with no speech heard.
   */
  #judgeTheEcho(state: State, saidAfterFrames: number, others: readonly number[]): TryStep {
    const { speech } = state;
    if (speech === null) {
      return state.heard - saidAfterFrames >= NO_ECHO_WINDOW_FRAMES
        ? { kind: 'ended', outcome: { kind: 'missed' } }
        : UNDER_WAY;
    }
    if (speech.lastFrame === null) {
      return UNDER_WAY;
    }
    const echoMs = (speech.lastFrame - saidAfterFrames) * FRAME_MS;
    return { kind: 'ended', outcome: { kind: 'measured', figures: [echoMs, ...others] } };
  }
}
