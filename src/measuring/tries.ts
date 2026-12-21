import type { MicrophoneInput, OutputSettings } from '../config.ts';
import { maximum, median } from './statistics.ts';

// What every measurement that the operator runs in tries shares: how a try ends, the label that
// every figure carries, the lines that list the tries and sum them up, and their medians and
// maxima. A measurement is what a try measures: it gives the figures of a try, and these pages
// give them their lines.

/** The keys that drive the tries: Enter starts a try, and Space cuts the try under way. */
export type TryKey = 'enter' | 'space';

/** What a line of figures says about how they were measured, so that it can be copied alone. */
export interface Label {
  /** What is measured, such as `end of "Hé Beni"`. */
  readonly measurement: string;
  /** Where Beni speaks, on the Mac or through the robot. */
  readonly output: OutputSettings['kind'];
  /** Whose microphone is heard: the Mac's, or the robot's. */
  readonly microphone: MicrophoneInput;
  /** The trial gain that the frames were given before the detectors read them. */
  readonly gainDb: number;
}

/** A figure that a try gives, with the name and the unit that its lines give it. */
export interface FigureKind {
  readonly name: string;
  readonly unit: string;
  /** How many decimals a figure is written with. */
  readonly decimals: number;
}

/**
 * How a try ended: with its figures, in the order of the measurement's, with no wake-up, which
 * counts as a try that the measurement missed, or cut by the operator, which counts as none.
 */
export type TryOutcome =
  | { readonly kind: 'measured'; readonly figures: readonly number[] }
  | { readonly kind: 'no-wake-up' }
  | { readonly kind: 'cut' };

/** What the lines of one run have in common. */
export interface Listing {
  readonly label: Label;
  /** The figures that a try gives. */
  readonly figures: readonly FigureKind[];
  /** How many tries the run is for, which the number of a try is written to the width of. */
  readonly total: number;
}

/** The medians and maxima of a run's figures, with the tries that they come from. */
export interface Summary {
  /** The tries that were made: those that were cut are not among them. */
  readonly tries: number;
  /** The tries that woke Beni, which gave figures. */
  readonly wakeUps: number;
  /** The median and the maximum of each kind of figure, in the order of the kinds: null for none. */
  readonly figures: readonly { readonly median: number | null; readonly maximum: number | null }[];
}

/**
 * The label as a line begins with it: the measurement, then the output, the microphone and the gain,
 * each after its name, two spaces apart.
 */
export function formatLabel({ measurement, output, microphone, gainDb }: Label): string {
  return `${measurement}  output ${output}  microphone ${microphone}  gain ${String(gainDb)} dB`;
}

/**
 * The line of a try: the label, the number of the try and how it ended. The number is written to
 * the width of the last, so that the figures of a run keep their columns.
 */
export function formatTry(listing: Listing, number: number, outcome: TryOutcome): string {
  const width = String(listing.total).length;
  const prefix = `${formatLabel(listing.label)}  try ${String(number).padStart(width)}  `;
  switch (outcome.kind) {
    case 'measured':
      return prefix + formatFigures(listing.figures, outcome.figures);
    case 'no-wake-up':
      return `${prefix}no wake-up`;
    case 'cut':
      return `${prefix}cut`;
  }
}

function formatFigures(kinds: readonly FigureKind[], figures: readonly number[]): string {
  if (figures.length !== kinds.length) {
    throw new RangeError(
      `a try of this measurement gives ${describeCount(kinds.length, 'figure')}, ` +
        `not ${String(figures.length)}`,
    );
  }
  return kinds
    .map(({ name, unit, decimals }, index) => {
      const figure = figures[index] ?? Number.NaN;
      return `${name} ${figure.toFixed(decimals)} ${unit}`;
    })
    .join('  ');
}

function describeCount(count: number, noun: string): string {
  return `${String(count)} ${noun}${count === 1 ? '' : 's'}`;
}

/**
 * Sums up the tries: those that woke Beni, out of those that were made, and the median and the
 * maximum of each kind of figure over the tries that woke. A cut try is listed, and is none of them.
 */
export function summarizeTries(
  kinds: readonly FigureKind[],
  outcomes: readonly TryOutcome[],
): Summary {
  const made = outcomes.filter((outcome) => outcome.kind !== 'cut');
  const measured = made.flatMap((outcome) =>
    outcome.kind === 'measured' ? [outcome.figures] : [],
  );
  return {
    tries: made.length,
    wakeUps: measured.length,
    figures: kinds.map((_, index) => {
      const figures = measured.flatMap((tryFigures) => {
        const figure = tryFigures[index];
        return figure === undefined ? [] : [figure];
      });
      return { median: median(figures), maximum: maximum(figures) };
    }),
  };
}

/** The line that sums a run up: the label, the wake-ups out of the tries, and each figure's median and maximum. */
export function formatSummary(listing: Listing, summary: Summary): string {
  const figures = listing.figures.map((kind, index) => {
    const { median: middle, maximum: largest } = summary.figures[index] ?? {
      median: null,
      maximum: null,
    };
    return (
      `${kind.name} median ${formatFigure(kind, middle)}  ` +
      `maximum ${formatFigure(kind, largest)}`
    );
  });
  return (
    `${formatLabel(listing.label)}  wake-ups ${String(summary.wakeUps)} of ${String(summary.tries)}` +
    `  ${figures.join('  ')}`
  );
}

/** A figure with its unit, or none, with no unit, for a figure that no try gave. */
function formatFigure({ unit, decimals }: FigureKind, figure: number | null): string {
  return figure === null ? 'none' : `${figure.toFixed(decimals)} ${unit}`;
}
