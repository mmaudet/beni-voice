import type { AudioFrame } from './frames.ts';

/** What 0 dBFS is: a sample of 32768, the full scale of 16 bits. */
const FULL_SCALE = 32_768;

/** The level of some audio, in dBFS: decibels under the full scale, so 0 or less. */
export interface Level {
  /** The root mean square of the samples, which is the audio's power; minus infinity for none. */
  readonly rmsDbfs: number;
  /** The largest sample, whichever its sign; minus infinity for none. */
  readonly peakDbfs: number;
}

/**
 * The level of a window of frames, which keeps three numbers of each frame that it is given and
 * nothing else of it: no audio is kept. take gives the level of the frames added since the last
 * take, and starts a new window.
 */
export class LevelWindow {
  #sumOfSquares = 0;
  #samples = 0;
  #peak = 0;

  add(frame: AudioFrame): void {
    for (const sample of frame) {
      this.#sumOfSquares += sample * sample;
      this.#peak = Math.max(this.#peak, Math.abs(sample));
    }
    this.#samples += frame.length;
  }

  take(): Level {
    const rms = this.#samples === 0 ? 0 : Math.sqrt(this.#sumOfSquares / this.#samples);
    const level = { rmsDbfs: toDbfs(rms), peakDbfs: toDbfs(this.#peak) };
    this.#sumOfSquares = 0;
    this.#samples = 0;
    this.#peak = 0;
    return level;
  }
}

/** Minus infinity for 0, which no number of decibels under the full scale reaches. */
export function toDbfs(amplitude: number): number {
  return 20 * Math.log10(amplitude / FULL_SCALE);
}

/** The amplitude of a sample at a level in dBFS, as toDbfs counts it: 32768 for 0 dBFS. */
export function fromDbfs(dbfs: number): number {
  return FULL_SCALE * 10 ** (dbfs / 20);
}
