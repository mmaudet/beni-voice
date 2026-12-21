/**
 * A finite figure cut after its decimals, not rounded to them, as the probabilities and the scores
 * are, which are compared with thresholds of 0.5 and 0.35: a figure that reads 0.50 is 0.5 or more.
 * It is written with ten decimals first: the detectors' figures are single-precision numbers, which
 * hold fewer digits than that, so the cut falls where their digits say and not where the floating
 * point of a product would put it.
 */
export function cutFigure(figure: number, decimals: number): string {
  const written = figure.toFixed(10);
  const point = written.indexOf('.');
  return written.slice(0, decimals === 0 ? point : point + 1 + decimals);
}
