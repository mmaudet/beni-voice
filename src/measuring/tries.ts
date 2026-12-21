import type { MicrophoneInput, OutputSettings } from '../config.ts';
import { cutFigure } from './cut-figure.ts';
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
  /** What the figure is in, such as `ms`; empty for a figure that is in none, such as a score. */
  readonly unit: string;
  /** How many decimals a figure is written with. */
  readonly decimals: number;
  /**
   * Whether a figure is cut after its decimals and not rounded to them, as a probability or a score
   * is, so that a figure that reads 0.50 is 0.5 or more.
   */
  readonly isTruncated?: boolean;
}

/**
 * A figure of a try, in the order of the measurement's, or null for one that the try could not
 * give, such as a gap that no second stretch of voice followed.
 */
export type TryFigure = number | null;

/**
 * How a try ended: with its figures, missed, which counts as a try that gave no figure, such as one
 * with no wake-up, or cut by the operator, which counts as none. A try that was missed may list the
 * figures that it read all the same, which are listed and never counted: a score that came short of
 * waking Beni is what the operator needs of a try with no wake-up.
 */
export type TryOutcome =
  | { readonly kind: 'measured'; readonly figures: readonly TryFigure[] }
  | { readonly kind: 'missed'; readonly figures?: readonly TryFigure[] }
  | { readonly kind: 'cut' };

/**
 * What a measurement calls its tries that gave figures and those that gave none, which its lines
 * say: a measurement of the wake-up counts wake-ups, and one of an echo counts echoes.
 */
export interface TryWords {
  /** What the summary counts the tries that gave figures as, in the plural: `wake-ups`. */
  readonly counted: string;
  /** What the line of a try that gave none says: `no wake-up`. */
  readonly missed: string;
  /**
   * What the line of a try that gave figures says before them: `woke`. None for a measurement whose
   * figures say it, as the tail of a wake-up does.
   */
  readonly measured?: string;
}

/** What the lines of one run have in common. */
export interface Listing {
  readonly label: Label;
  /** The figures that a try gives. */
  readonly figures: readonly FigureKind[];
  /** What the tries that gave figures, and those that gave none, are called. */
  readonly words: TryWords;
  /** How many tries the run is for, which the number of a try is written to the width of. */
  readonly total: number;
}

/** The medians and maxima of a run's figures, with the tries that they come from. */
export interface Summary {
  /** The tries that were made: those that were cut are not among them. */
  readonly tries: number;
  /** The tries that gave figures, such as those that woke Beni. */
  readonly withFigures: number;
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
      return (
        prefix +
        joinColumns([listing.words.measured, formatFigures(listing.figures, outcome.figures)])
      );
    case 'missed':
      return (
        prefix +
        joinColumns([
          listing.words.missed,
          outcome.figures === undefined
            ? undefined
            : formatFigures(listing.figures, outcome.figures),
        ])
      );
    case 'cut':
      return `${prefix}cut`;
  }
}

/** The columns of a line that a measurement gives, two spaces apart, leaving out those that it has not. */
function joinColumns(columns: readonly (string | undefined)[]): string {
  return columns.filter((column) => column !== undefined).join('  ');
}

function formatFigures(kinds: readonly FigureKind[], figures: readonly TryFigure[]): string {
  if (figures.length !== kinds.length) {
    throw new RangeError(
      `a try of this measurement gives ${describeCount(kinds.length, 'figure')}, ` +
        `not ${String(figures.length)}`,
    );
  }
  return kinds
    .map((kind, index) => `${kind.name} ${writeFigure(kind, figures[index] ?? null)}`)
    .join('  ');
}

function describeCount(count: number, noun: string): string {
  return `${String(count)} ${noun}${count === 1 ? '' : 's'}`;
}

/**
 * Sums up the tries: those that gave figures, out of those that were made, and the median and the
 * maximum of each kind of figure over the tries that gave them. A cut try is listed, and is none of
 * them.
 */
export function summarizeTries(
  kinds: readonly FigureKind[],
  outcomes: readonly TryOutcome[],
): Summary {
  const made = outcomes.filter((outcome) => outcome.kind !== 'cut');
  const figuresByTry = made.flatMap((outcome) =>
    outcome.kind === 'measured' ? [outcome.figures] : [],
  );
  return {
    tries: made.length,
    withFigures: figuresByTry.length,
    figures: kinds.map((_, index) => {
      // A try that could not give a figure, such as a gap that no second stretch of voice followed,
      // is left out of that figure's statistics, and is in those of the others.
      const figures = figuresByTry.flatMap((tryFigures) => {
        const figure = tryFigures[index];
        return figure === undefined || figure === null ? [] : [figure];
      });
      return { median: median(figures), maximum: maximum(figures) };
    }),
  };
}

/**
 * The line that sums a run up: the label, the tries that gave figures out of the tries, in the
 * words of the measurement, and each figure's median and maximum.
 */
export function formatSummary(listing: Listing, summary: Summary): string {
  const figures = listing.figures.map((kind, index) => {
    const { median: middle, maximum: largest } = summary.figures[index] ?? {
      median: null,
      maximum: null,
    };
    return (
      `${kind.name} median ${writeFigure(kind, middle)}  ` + `maximum ${writeFigure(kind, largest)}`
    );
  });
  return (
    `${formatLabel(listing.label)}  ${listing.words.counted} ${String(summary.withFigures)} ` +
    `of ${String(summary.tries)}  ${figures.join('  ')}`
  );
}

/**
 * A figure as its kind writes it, to its decimals and with its unit, if it has one: cut and not
 * rounded if the kind says so. `none`, with no unit, is a figure that the try could not give, and
 * `-inf`, `inf` and `nan` are those that are beyond measure: the level of a stretch with no sound in
 * it is minus infinity.
 */
export function writeFigure(kind: FigureKind, figure: TryFigure): string {
  if (figure === null) {
    return 'none';
  }
  const written = writeNumber(kind, figure);
  return kind.unit === '' ? written : `${written} ${kind.unit}`;
}

/**
 * A figure as its lines print it, read back as a number: to the decimals of its kind, cut or rounded
 * as the kind says. What is worked out from a figure can then be checked by hand against the line
 * that prints it. A figure that is beyond measure stays as it is.
 */
export function printedFigure(kind: FigureKind, figure: number): number {
  return Number.isFinite(figure) ? Number(writeNumber(kind, figure)) : figure;
}

function writeNumber({ decimals, isTruncated }: FigureKind, figure: number): string {
  if (Number.isNaN(figure)) {
    return 'nan';
  }
  if (!Number.isFinite(figure)) {
    return figure < 0 ? '-inf' : 'inf';
  }
  return isTruncated === true ? cutFigure(figure, decimals) : figure.toFixed(decimals);
}
