import type { Level } from '../audio/level.ts';

/** What the audio of one half second gave, as a line prints it. */
export interface Measurement {
  /** How much audio the measuring has heard by the end of this half second, in seconds. */
  readonly seconds: number;
  readonly level: Level;
  /** The highest probability of speech that the voice detector read in the half second. */
  readonly probability: number;
  /** The highest score for "Hé Beni" that the wake word detector read in the half second. */
  readonly score: number;
}

/**
 * The line of one half second: plain text with the same columns every time, each figure after its
 * name and its unit, so that a line can be copied whole and read alone. The levels are in dBFS to a
 * tenth: 0.0 is a sample at full scale, -0.0 one that is just under it, and -inf is digital
 * silence. The probability and the score are cut to two decimals and not rounded to them, as they
 * are compared with thresholds of 0.5 and 0.35: a figure that reads 0.50 is 0.5 or more.
 */
export function formatMeasurement({ seconds, level, probability, score }: Measurement): string {
  return (
    `${seconds.toFixed(1).padStart(6)} s  ` +
    `rms ${formatDbfs(level.rmsDbfs)} dBFS  peak ${formatDbfs(level.peakDbfs)} dBFS  ` +
    `voice ${truncateToTwoDecimals(probability)}  wake ${truncateToTwoDecimals(score)}`
  );
}

function formatDbfs(dbfs: number): string {
  return (Number.isFinite(dbfs) ? dbfs.toFixed(1) : '-inf').padStart(6);
}

/**
 * A figure from 0 to 1 cut after its second decimal. It is written with ten decimals first: the
 * detectors' figures are single-precision numbers, which hold fewer digits than that, so the cut
 * falls where their digits say and not where the floating point of a product would put it.
 */
function truncateToTwoDecimals(figure: number): string {
  if (!Number.isFinite(figure)) {
    return 'nan';
  }
  const written = figure.toFixed(10);
  return written.slice(0, written.indexOf('.') + 3);
}
