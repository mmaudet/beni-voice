/**
 * A latitude or a longitude as text, rounded to at most this many decimals and without the zeros
 * that would end it: 45.7485 for 45.74846 to four decimals, 4.8 for 4.8001 to three.
 */
export function formatCoordinate(degrees: number, decimals: number): string {
  return String(Number(degrees.toFixed(decimals)));
}
