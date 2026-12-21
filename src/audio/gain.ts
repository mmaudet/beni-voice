import type { AudioFrame } from './frames.ts';

/** The largest gain that a trial may ask for, in whole dB. */
export const MAX_GAIN_DB = 24;

/** The range of a signed 16-bit sample, which a gain clamps the samples to. */
const SAMPLE_MIN = -32_768;
const SAMPLE_MAX = 32_767;

/** Whether the value is a whole number of dB from 0 to 24, which is all that a gain may be. */
export function isGainDb(value: number): boolean {
  return Number.isInteger(value) && value >= 0 && value <= MAX_GAIN_DB;
}

/**
 * The largest gain, in whole dB from 0 to 24, that keeps a peak under full scale: the largest whole
 * number of dB that is less than the room between the peak, in dBFS, and 0 dBFS. A gain that brings
 * the peak to 0 dBFS exactly is not under it, as it would give a sample of 32768, which 16 bits
 * cannot hold, so a peak of -9 dBFS gives 8 dB and one of -9.5 dBFS gives 9 dB. A peak at or over 0
 * dBFS leaves no room, and gives 0 dB, the lowest gain there is. A peak of minus infinity, which no
 * sound has, gives 24 dB. It throws a RangeError for a peak that is no number, which only a bug in
 * the caller can give.
 */
export function largestGainDb(peakDbfs: number): number {
  if (Number.isNaN(peakDbfs)) {
    throw new RangeError('a peak is a number of dBFS');
  }
  const roomDb = -peakDbfs;
  return Math.max(0, Math.min(MAX_GAIN_DB, Math.ceil(roomDb) - 1));
}

/**
 * The frame with each of its samples made louder by the gain, in whole dB from 0 to 24: each is
 * multiplied by 10 to the gain over 20, rounded to the nearest whole number, and cut at the 16-bit
 * range if it falls outside it. That clamp is all there is: no limiter, no compression, no
 * automatic control. At 0 dB it gives the frame back as it is. It never changes the frame that it
 * is given, which everything that reads the audio shares, and throws a RangeError for any other
 * gain, which only a bug in the caller can give, as the command's arguments and the session's
 * options check theirs.
 */
export function applyGain(frame: AudioFrame, gainDb: number): AudioFrame {
  if (!isGainDb(gainDb)) {
    throw new RangeError(`a gain is a whole number of dB from 0 to ${String(MAX_GAIN_DB)}`);
  }
  if (gainDb === 0) {
    return frame;
  }
  const factor = 10 ** (gainDb / 20);
  const gained = new Int16Array(frame.length);
  for (const [index, sample] of frame.entries()) {
    gained[index] = Math.max(SAMPLE_MIN, Math.min(SAMPLE_MAX, Math.round(sample * factor)));
  }
  return gained;
}
