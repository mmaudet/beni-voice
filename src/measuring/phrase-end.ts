import { FRAME_MS } from '../audio/frames.ts';
import type { SessionLanguage } from '../conversation/language.ts';
import { computeFrameCount } from '../conversation/question-listening.ts';
import type { VoiceMeter, VoiceMetering } from './meters.ts';
import { SpeechEnd } from './speech-end.ts';
import type { FigureKind, TryWords } from './tries.ts';
import type { Hearing, TriesMeasurement, Try, TryStep } from './try-runner.ts';

/** What the operator says to wake Beni, in each of the session's languages. */
export const WAKE_PHRASES: Readonly<Record<SessionLanguage, string>> = {
  fr: 'Hé Beni',
  en: 'Hey, Beni',
};

/**
 * How long the operator has to wake Beni before it is a try with no wake-up: the command's own
 * choice, which the end of the phrase and the range share. It counts from when a try opens in the
 * end of the phrase, which is when the operator is told to say the phrase, after the wait for the
 * debounce if there is one, and from when the sentence is asked for in the range, after the room's
 * silence.
 */
const WAKE_UP_WINDOW_MS = 5000;
export const WAKE_UP_WINDOW_FRAMES = computeFrameCount(WAKE_UP_WINDOW_MS);

const UNDER_WAY: TryStep = { kind: 'under-way' };

export interface PhraseEndOptions {
  /** The voice detector, which hears what follows each wake-up from a clean state. */
  readonly voice: VoiceMeter;
  /** The phrase that the operator says: the wake phrase of the session's language. */
  readonly phrase: string;
  /** The silence that ends a question, from the question's settings: 0.8 s by default. */
  readonly silenceMs: number;
  /** The time after a wake-up in which the wake word detector wakes Beni no more, by its own rule. */
  readonly debounceMs: number;
}

/** Where a try stands: waiting for the debounce, listening for the wake-up, or hearing its tail. */
type Phase = { readonly kind: 'waiting' } | Listening | Tail;

/** Open, with the frames heard since it opened. */
interface Listening {
  readonly kind: 'listening';
  framesHeard: number;
}

/** Woken, with the voice detector's stretch of the frames since the wake-up, and where it ends. */
interface Tail {
  readonly kind: 'tail';
  readonly voice: VoiceMetering;
  readonly end: SpeechEnd;
}

/**
 * How long the end of the wake phrase keeps sounding: the time from the frame whose verdict is the
 * wake-up to the last frame that the voice detector hears as speech before the silence that ends a
 * question. It is what the conversation hears of the phrase after its wake-up, so it is measured as
 * the conversation hears it: the voice detector starts afresh at the wake-up, with the frames that
 * come after it, and the silence that ends a question is counted as the question counts it.
 *
 * The wake word detector hears no other wake-up for a time after one, so a try opens only once that
 * time has gone, and says how long it waits. The time is counted in the audio's frames, as the
 * conversation counts what it waits for: the audio is the clock.
 */
export class PhraseEnd implements TriesMeasurement {
  readonly name: string;
  readonly figures: readonly FigureKind[] = [{ name: 'tail', unit: 'ms', decimals: 0 }];
  readonly words: TryWords = { counted: 'wake-ups', missed: 'no wake-up' };
  readonly asks: string;
  readonly notes: readonly string[] = [];
  readonly #voice: VoiceMeter;
  readonly #phrase: string;
  readonly #silenceMs: number;
  readonly #debounceMs: number;
  readonly #debounceFrames: number;
  /**
   * How many frames have come after the last wake-up, up to the frame before the one that a try is
   * hearing, as a try hears a frame before this observes it; null before the first wake-up.
   */
  #framesSinceWake: number | null = null;

  constructor({ voice, phrase, silenceMs, debounceMs }: PhraseEndOptions) {
    this.#voice = voice;
    this.#phrase = phrase;
    this.#silenceMs = silenceMs;
    this.#debounceMs = debounceMs;
    this.#debounceFrames = computeFrameCount(debounceMs);
    this.name = `end of "${phrase}"`;
    this.asks = `say "${phrase}" once, then stay silent`;
  }

  observe({ woke }: Hearing): void {
    if (woke) {
      this.#framesSinceWake = 0;
    } else if (this.#framesSinceWake !== null) {
      this.#framesSinceWake += 1;
    }
  }

  start(say: (message: string) => void): Try {
    const wait = this.#framesToWait();
    const state: { phase: Phase } = { phase: { kind: 'waiting' } };
    if (wait > 0) {
      say(this.#describeWait(wait));
    } else {
      state.phase = this.#open(say);
    }
    return { hear: (heard) => this.#hear(state, say, heard) };
  }

  /** How many frames a try started now waits for, before a wake-up can come: 0 for none. */
  #framesToWait(): number {
    return this.#framesSinceWake === null
      ? 0
      : Math.max(0, this.#debounceFrames - this.#framesSinceWake);
  }

  /** Whether the frame that a try is hearing is the first at which a wake-up can come, or later. */
  #canWakeAtThisFrame(): boolean {
    return this.#framesSinceWake === null || this.#framesSinceWake + 1 >= this.#debounceFrames;
  }

  #describeWait(frames: number): string {
    // To a tenth of a second, which a wait that is not over by the next frame is at least.
    const seconds = Math.max(0.1, (frames * FRAME_MS) / 1000);
    return (
      `waiting ${seconds.toFixed(1)} s, as the wake word detector hears no other wake-up ` +
      `within ${String(this.#debounceMs / 1000)} s of the last.`
    );
  }

  /** Tells the operator to say the phrase: the try is open, and listens for the wake-up. */
  #open(say: (message: string) => void): Listening {
    say(`say "${this.#phrase}" now, then stay silent.`);
    return { kind: 'listening', framesHeard: 0 };
  }

  async #hear(
    state: { phase: Phase },
    say: (message: string) => void,
    heard: Hearing,
  ): Promise<TryStep> {
    let phase = state.phase;
    if (phase.kind === 'waiting') {
      if (!this.#canWakeAtThisFrame()) {
        return UNDER_WAY;
      }
      phase = this.#open(say);
      state.phase = phase;
    }
    return phase.kind === 'listening'
      ? this.#listen(state, phase, heard)
      : this.#hearTail(phase, heard);
  }

  /** Waits for the wake-up: the frame whose verdict it is starts the voice detector afresh. */
  #listen(state: { phase: Phase }, phase: Listening, { woke }: Hearing): TryStep {
    if (woke) {
      state.phase = {
        kind: 'tail',
        voice: this.#voice.start(),
        end: new SpeechEnd(this.#silenceMs),
      };
      return UNDER_WAY;
    }
    phase.framesHeard += 1;
    return phase.framesHeard >= WAKE_UP_WINDOW_FRAMES
      ? { kind: 'ended', outcome: { kind: 'missed' } }
      : UNDER_WAY;
  }

  /** Hears the frames after the wake-up, until the silence that ends a question follows the speech. */
  async #hearTail(phase: Tail, { frame }: Hearing): Promise<TryStep> {
    const figures = await phase.voice.read(frame);
    if (!figures.ok) {
      return { kind: 'failed', error: figures.error };
    }
    const frames = phase.end.hear(figures.activity);
    return frames === null
      ? UNDER_WAY
      : { kind: 'ended', outcome: { kind: 'measured', figures: [frames * FRAME_MS] } };
  }
}
