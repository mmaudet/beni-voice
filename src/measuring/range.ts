import { FRAME_MS } from '../audio/frames.ts';
import { LevelWindow } from '../audio/level.ts';
import type { SessionLanguage } from '../conversation/language.ts';
import { computeFrameCount } from '../conversation/question-listening.ts';
import { GapFinder } from './gap.ts';
import type { VoiceMeter, VoiceMetering } from './meters.ts';
import { WAKE_PHRASES, WAKE_UP_WINDOW_FRAMES } from './phrase-end.ts';
import { describeRangeCondition, type RangeCondition } from './range-condition.ts';
import { SpeechEnd } from './speech-end.ts';
import type { FigureKind, TryFigure, TryWords } from './tries.ts';
import type { Hearing, TriesMeasurement, Try, TryStep } from './try-runner.ts';

/** The question that the operator says after the wake phrase, in each of the session's languages. */
const QUESTIONS: Readonly<Record<SessionLanguage, string>> = {
  fr: 'quelle heure est-il ?',
  en: 'what time is it?',
};

/**
 * How long the room is silent at the start of a try, whose level is the noise: 2 s, 63 frames, or
 * the wake word detector's debounce if that is longer, which the silence must outlast.
 */
const ROOM_SILENCE_MS = 2000;

/**
 * How long a try listens after the wake-up, whatever the voice does: the command's own choice. A
 * voice that does not stop has a gap of 0, as the question that it is (gap.ts), and the try ends
 * there.
 */
const LISTENING_AFTER_WAKE_UP_MS = 5000;
const LISTENING_AFTER_WAKE_UP_FRAMES = computeFrameCount(LISTENING_AFTER_WAKE_UP_MS);

const NOISE: FigureKind = { name: 'noise', unit: 'dBFS', decimals: 1 };
const RMS: FigureKind = { name: 'rms', unit: 'dBFS', decimals: 1 };
const VOICE: FigureKind = { name: 'voice', unit: '', decimals: 2, isTruncated: true };
const WAKE: FigureKind = { name: 'wake', unit: '', decimals: 2, isTruncated: true };
const GAP: FigureKind = { name: 'gap', unit: 'ms', decimals: 0 };

/** The peak of the voice, whose highest is what the largest gain is worked out from. */
export const PEAK_FIGURE: FigureKind = { name: 'peak', unit: 'dBFS', decimals: 1 };

/** The figures of a try of the range, in the order of its outcome's. */
const FIGURES: readonly FigureKind[] = [NOISE, RMS, PEAK_FIGURE, VOICE, WAKE, GAP];

/** Where the peak is among the figures. */
export const PEAK_FIGURE_INDEX = FIGURES.indexOf(PEAK_FIGURE);

const UNDER_WAY: TryStep = { kind: 'under-way' };

export interface WakeRangeOptions {
  /** What the operator states: how far from the robot they stand, and the robot's posture. */
  readonly condition: RangeCondition;
  /** The voice detector, which hears the voice from the first frame of a try's listening. */
  readonly voice: VoiceMeter;
  /** The session's language, in which the operator says the sentence. */
  readonly language: SessionLanguage;
  /** The silence that ends a question, from the question's settings: 0.8 s by default. */
  readonly silenceMs: number;
  /** The time after a wake-up in which the wake word detector wakes Beni no more, by its own rule. */
  readonly debounceMs: number;
}

/** The room's silence, whose level is the noise: the frames of it heard so far. */
interface Room {
  readonly kind: 'room';
  readonly level: LevelWindow;
  frames: number;
}

/** The sentence is asked for, and listened to. */
interface Listening {
  readonly kind: 'listening';
  readonly noiseDbfs: number;
  /** The voice detector's stretch from the first frame of the listening, which all the figures read. */
  readonly voice: VoiceMetering;
  /** The level of the frames that the voice detector hears as speech, and of no other. */
  readonly voiceLevel: LevelWindow;
  /** The highest probability of speech and the highest wake score of the frames heard so far. */
  probability: number;
  score: number;
  /** The frames heard before the wake-up. */
  frames: number;
  woken: Woken | null;
}

/** Beni woke, and what comes after the wake frame is followed for the gap. */
interface Woken {
  /** The voice detector's stretch from the frame after the wake frame, as a question's listening starts. */
  readonly voice: VoiceMetering;
  readonly gap: GapFinder;
  /** The frames heard after the wake frame. */
  frames: number;
  /**
   * Once the gap is found, or the first stretch is the question itself: the gap in frames, which is
   * 0 for the question, and where the question that goes on ends.
   */
  second: { readonly gapFrames: number; readonly end: SpeechEnd } | null;
}

type Phase = Room | Listening;

/**
 * How well "Hé Beni" is heard from one condition: a distance from the robot, and its posture. A try
 * starts with 2 s of the room's silence, whose level is the noise, and then asks the operator for
 * the sentence "Hé Beni, quelle heure est-il ?", in one breath. It gives the noise, the level of the
 * voice, the highest probability of speech and the highest score for the phrase, and the gap, which
 * gap.ts says: the pause before the rest of the sentence. The level of the voice is that of the
 * frames that the voice detector hears as speech from the asking to the end of the question, with
 * the silence that ends a question counted as the conversation counts it.
 *
 * The room's silence is 2 s, or as long as the wake word detector's debounce if that is longer, so
 * that it outlasts the debounce: a try never has to wait for it as the end of the phrase does, and a
 * wake-up in it is not the phrase's: it starts over.
 */
export class WakeRange implements TriesMeasurement {
  readonly name: string;
  readonly figures: readonly FigureKind[] = FIGURES;
  readonly words: TryWords = { counted: 'wake-ups', missed: 'no wake-up', measured: 'woke' };
  readonly asks: string;
  readonly notes: readonly string[] = [];
  readonly #voice: VoiceMeter;
  readonly #sentence: string;
  readonly #silenceMs: number;
  /** What the room's silence is told as, such as `2 s`, and the frames that it is. */
  readonly #roomSilence: string;
  readonly #roomSilenceFrames: number;

  constructor({ condition, voice, language, silenceMs, debounceMs }: WakeRangeOptions) {
    this.#voice = voice;
    this.#silenceMs = silenceMs;
    const roomSilenceMs = Math.max(ROOM_SILENCE_MS, debounceMs);
    this.#roomSilence = `${String(roomSilenceMs / 1000)} s`;
    this.#roomSilenceFrames = computeFrameCount(roomSilenceMs);
    this.#sentence = `${WAKE_PHRASES[language]}, ${QUESTIONS[language]}`;
    this.name = `range at ${describeRangeCondition(condition)}`;
    this.asks = `say "${this.#sentence}" once, then stay silent`;
  }

  /** The range follows nothing between its tries: each starts with the silence that the debounce needs. */
  observe(): void {
    // Nothing: see above.
  }

  start(say: (message: string) => void): Try {
    say(`stay silent for ${this.#roomSilence}, which is the room's noise.`);
    const state: { phase: Phase } = {
      phase: { kind: 'room', level: new LevelWindow(), frames: 0 },
    };
    return { hear: (heard) => this.#hear(state, say, heard) };
  }

  async #hear(
    state: { phase: Phase },
    say: (message: string) => void,
    heard: Hearing,
  ): Promise<TryStep> {
    const { phase } = state;
    if (phase.kind === 'room') {
      const listening = this.#hearRoom(phase, say, heard);
      if (listening !== null) {
        state.phase = listening;
      }
      return UNDER_WAY;
    }
    return this.#listen(phase, heard);
  }

  /**
   * Hears a frame of the room's silence. When it is over, the sentence is asked for and the
   * listening begins, which this gives. A wake-up in the silence starts it over.
   */
  #hearRoom(room: Room, say: (message: string) => void, heard: Hearing): Listening | null {
    if (heard.woke) {
      room.level.take();
      room.frames = 0;
      say(
        `Beni woke in the room's silence, which starts over: stay silent for ${this.#roomSilence}.`,
      );
      return null;
    }
    room.level.add(heard.frame);
    room.frames += 1;
    if (room.frames < this.#roomSilenceFrames) {
      return null;
    }
    say(`say "${this.#sentence}" now, then stay silent.`);
    return {
      kind: 'listening',
      noiseDbfs: room.level.take().rmsDbfs,
      voice: this.#voice.start(),
      voiceLevel: new LevelWindow(),
      probability: 0,
      score: 0,
      frames: 0,
      woken: null,
    };
  }

  /** Hears a frame of the listening: waits for the wake-up, then follows what comes after it. */
  async #listen(listening: Listening, { frame, woke, score }: Hearing): Promise<TryStep> {
    const reading = await listening.voice.read(frame);
    if (!reading.ok) {
      return { kind: 'failed', error: reading.error };
    }
    listening.probability = Math.max(listening.probability, reading.probability);
    listening.score = Math.max(listening.score, score);
    if (reading.activity === 'speech') {
      listening.voiceLevel.add(frame);
    }
    if (listening.woken !== null) {
      return this.#followAfterWakeUp(listening, listening.woken, frame);
    }
    if (woke) {
      listening.woken = {
        voice: this.#voice.start(),
        gap: new GapFinder(),
        frames: 0,
        second: null,
      };
      return UNDER_WAY;
    }
    listening.frames += 1;
    return listening.frames >= WAKE_UP_WINDOW_FRAMES
      ? { kind: 'ended', outcome: { kind: 'missed', figures: this.#figures(listening, null) } }
      : UNDER_WAY;
  }

  /**
   * Follows the frames after the wake frame: the gap, then the rest of the sentence up to the
   * silence that ends a question, so that the level of the voice is that of the whole sentence. A
   * first stretch that lasts longer than gap.ts's longest tail is the question itself: the gap is
   * 0, and a sound after it is no second stretch, but goes on with the question. The try ends at
   * the silence that ends the question, or once no second stretch can come, or when it has listened
   * long enough.
   */
  async #followAfterWakeUp(
    listening: Listening,
    woken: Woken,
    frame: Hearing['frame'],
  ): Promise<TryStep> {
    const reading = await woken.voice.read(frame);
    if (!reading.ok) {
      return { kind: 'failed', error: reading.error };
    }
    woken.frames += 1;
    if (woken.second === null) {
      const gap = woken.gap.hear(reading.activity);
      if (gap.kind === 'none') {
        return this.#measured(listening, null);
      }
      if (gap.kind === 'found') {
        const end = new SpeechEnd(this.#silenceMs);
        // The frame that found the gap is a frame of speech, which the question has: the first of
        // the second stretch, or, for a first stretch that is the question, the one that made it so.
        end.hear(reading.activity);
        woken.second = { gapFrames: gap.frames, end };
      }
    } else if (woken.second.end.hear(reading.activity) !== null) {
      return this.#measured(listening, woken.second.gapFrames * FRAME_MS);
    }
    if (woken.frames < LISTENING_AFTER_WAKE_UP_FRAMES) {
      return UNDER_WAY;
    }
    return this.#measured(
      listening,
      woken.second === null ? null : woken.second.gapFrames * FRAME_MS,
    );
  }

  #measured(listening: Listening, gapMs: number | null): TryStep {
    return {
      kind: 'ended',
      outcome: { kind: 'measured', figures: this.#figures(listening, gapMs) },
    };
  }

  /** The figures of a try, in the order of `FIGURES`. */
  #figures(listening: Listening, gapMs: number | null): TryFigure[] {
    const { rmsDbfs, peakDbfs } = listening.voiceLevel.take();
    return [listening.noiseDbfs, rmsDbfs, peakDbfs, listening.probability, listening.score, gapMs];
  }
}
