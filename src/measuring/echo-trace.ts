import { MicrophoneDownsampler } from '../audio/downsample.ts';
import { type AudioFrame, FRAME_SAMPLES, MICROPHONE_SAMPLE_RATE } from '../audio/frames.ts';
import { INTERCOM_FRAME_MS, LEAD_MS } from '../audio/intercom-frames.ts';
import { type BlockLevels, combineLevels, EchoSums, SentAudio } from './echo-alignment.ts';
import { median } from './statistics.ts';

/**
 * The farthest delay that the echo is looked for at, in ms: far past the 360 ms of nebi-cockpit's
 * simulator, and the robot's own buffers and speaker. An echo that comes later is no echo that this
 * can tell, and is told as none.
 */
export const MAX_DELAY_MS = 1500;

/**
 * How far to each side of the echo's delay the short filter reaches, in ms: 2 ms is 32 samples of
 * the microphone's 16 kHz, so that the filter has 65 taps. It is what a speaker, its housing and the
 * first reflections of a room smear an echo over; the reverberation of a room is far longer, and is
 * not modelled.
 */
export const FILTER_HALF_WIDTH_MS = 2;

/** The samples of the microphone's 16 kHz audio in each ms, and in each frame that is sent. */
const SAMPLES_PER_MS = MICROPHONE_SAMPLE_RATE / 1000;
const SENT_FRAME_SAMPLES = INTERCOM_FRAME_MS * SAMPLES_PER_MS;

/**
 * The first sent frames go all at once, the speaker's way of getting ahead of the robot's playing,
 * and tell nothing of when the audio plays: the anchor is read from the frames after them. Each
 * frame goes LEAD_MS before its slot, so the first LEAD_MS / 20 go before the first slot is due
 * and the next goes with them, and one more is taken for the burst, as a timer is late. That is 6
 * with the 80 ms of the lead.
 */
const FRAMES_IN_THE_BURST = LEAD_MS / INTERCOM_FRAME_MS + 2;

/**
 * How many steady frames it takes to place the sent audio: two turns of the pattern in which the
 * 20 ms of a sent frame falls among the 32 ms of the microphone's, which repeats every 8 frames.
 */
const MIN_STEADY_FRAMES = 16;

/** What the trace made of the sent audio and the microphone's, once the answer is all said. */
export interface EchoReading {
  /**
   * How long the sent audio takes to come back to the microphone, in ms, from where it is sent, to
   * the best delay that matches it; null when the microphone hears none of it.
   */
  readonly delayMs: number | null;
  /** What the delayed audio is multiplied by to match the microphone; null when there is no echo. */
  readonly scale: number | null;
  /** The level of each block of the microphone, and of what is left of it, in the order added. */
  readonly blocks: readonly BlockLevels[];
  /** The same levels over the whole answer: all the blocks together. */
  readonly answer: BlockLevels;
}

/**
 * Finds where the microphone hears the audio that Beni sends to the robot, from the frames that go
 * to the intercom, each told with how many frames of the microphone had come when it went, and the
 * blocks of the microphone's frames, which it works out the sums of and keeps none of.
 *
 * The sent audio is brought to the microphone's rate, as the robot's recorder brings the robot's, and
 * laid out on the microphone's axis: one sample of the microphone's audio is one position, and the
 * frames of the microphone are 512 positions each. The audio is the clock, so the position that a
 * sent frame went at is the number of frames heard then, times 512: it is known to a frame, 32 ms.
 * The sent audio is one stream, which the robot plays in order, whenever its frames go, so the
 * stream's start is fitted to all the frames: frame i went at the start plus i slots of 20 ms, to
 * within the 32 ms of the frame, which half a frame is added to, and the median of the frames, which
 * fall at every one of eight places in a frame, puts the start within a few ms. The delay is then
 * where the echo lies from the start, which is what the end-to-end test of the cue's echo reads in
 * ms from the audio that it sent.
 *
 * Only Beni's own audio is held, which it sent: the microphone's frames are summed block by block as
 * they are added, and the blocks are the caller's to drop.
 */
export class EchoTrace {
  readonly #downsampler = new MicrophoneDownsampler();
  readonly #sums = new EchoSums(
    MAX_DELAY_MS * SAMPLES_PER_MS,
    FILTER_HALF_WIDTH_MS * SAMPLES_PER_MS,
  );
  /** For each steady sent frame, where its slot would put the stream's start: the frame's position, less its slots. */
  readonly #offsets: number[] = [];
  /** The sent audio before the stream is placed, in frames of the microphone's rate. */
  #pending: AudioFrame[] = [];
  /** The stream, laid out from where it starts on the microphone's axis; null until the first block comes. */
  #sentAudio: SentAudio | null = null;
  #sentFrames = 0;

  /** A frame of the answer goes to the robot, with how many frames of the microphone had come. */
  sent(frame: Uint8Array, heard: number): void {
    const index = this.#sentFrames;
    this.#sentFrames += 1;
    if (index >= FRAMES_IN_THE_BURST) {
      this.#offsets.push(heard * FRAME_SAMPLES - index * SENT_FRAME_SAMPLES);
    }
    this.#append(this.#downsampler.push(frame));
  }

  /** The answer is all sent: the last part of a frame of the microphone's rate is handed on. */
  finishSending(): void {
    this.#append(this.#downsampler.flush());
  }

  /**
   * Adds what the microphone heard in a stretch of frames, from the one that the try counts as
   * `first`, and works out its sums at once. False when too little has been sent to place the
   * stream among the microphone's audio: the block is then not added.
   */
  addBlock(frames: readonly AudioFrame[], first: number): boolean {
    if (this.#sentAudio === null) {
      if (this.#offsets.length < MIN_STEADY_FRAMES) {
        return false;
      }
      this.#sentAudio = this.#place();
    }
    const samples = new Int16Array(frames.length * FRAME_SAMPLES);
    for (const [index, frame] of frames.entries()) {
      samples.set(frame, index * FRAME_SAMPLES);
    }
    this.#sums.addBlock(this.#sentAudio, first * FRAME_SAMPLES, samples);
    return true;
  }

  read(): EchoReading {
    const echo = this.#sums.find();
    const blocks = this.#sums.levelsLeft(echo);
    const answer = combineLevels(blocks);
    if (!echo.found || this.#sentAudio === null) {
      return { delayMs: null, scale: null, blocks, answer };
    }
    // The stream was placed from the frames that had gone by the first block; now that all have, the
    // placement is read again, and the delay moves with it, by what the placement moved.
    const moved = this.#sentAudio.origin - anchorOf(this.#offsets);
    return {
      delayMs: (echo.lag + moved) / SAMPLES_PER_MS,
      scale: echo.scale,
      blocks,
      answer,
    };
  }

  #append(frames: readonly AudioFrame[]): void {
    for (const frame of frames) {
      if (this.#sentAudio === null) {
        this.#pending.push(frame);
      } else {
        this.#sentAudio.append(frame);
      }
    }
  }

  #place(): SentAudio {
    const sentAudio = new SentAudio(anchorOf(this.#offsets));
    for (const frame of this.#pending) {
      sentAudio.append(frame);
    }
    this.#pending = [];
    return sentAudio;
  }
}

/**
 * The position of the stream's first sample, from where the steady frames went: each went at a frame
 * of the microphone's that had come, which is up to a frame before it, so a half frame is added.
 */
function anchorOf(offsets: readonly number[]): number {
  return Math.round((median(offsets) ?? 0) + FRAME_SAMPLES / 2);
}
