// The discrete Fourier transform of what the measuring correlates by it: a second of the microphone
// against the audio that was sent, for a second of delays, in a few milliseconds, which the sums
// of the echo (echo-alignment.ts) are worked out with.

/** The smallest power of two that is at least `value`: the sizes that `fft` takes. */
export function nextPowerOfTwo(value: number): number {
  let size = 1;
  while (size < value) {
    size *= 2;
  }
  return size;
}

/** The cosines and the sines of the turns that a transform of a size multiplies by, by size. */
const TWIDDLES = new Map<number, { readonly cos: Float64Array; readonly sin: Float64Array }>();

function findTwiddles(size: number): { readonly cos: Float64Array; readonly sin: Float64Array } {
  const known = TWIDDLES.get(size);
  if (known !== undefined) {
    return known;
  }
  const cos = new Float64Array(size / 2);
  const sin = new Float64Array(size / 2);
  for (let index = 0; index < size / 2; index += 1) {
    cos[index] = Math.cos((2 * Math.PI * index) / size);
    sin[index] = Math.sin((2 * Math.PI * index) / size);
  }
  const made = { cos, sin };
  TWIDDLES.set(size, made);
  return made;
}

/**
 * The discrete Fourier transform of the complex numbers that the two arrays hold, in place, whose
 * size is a power of two: the inverse transform, which the caller divides by the size, if inverse.
 * The transform is X[k] = sum over n of x[n] * exp(-2 pi i n k / size), and the inverse's sign is
 * the other.
 */
export function fft(re: Float64Array, im: Float64Array, inverse: boolean): void {
  const size = re.length;
  for (let index = 1, other = 0; index < size; index += 1) {
    let bit = size >> 1;
    for (; (other & bit) !== 0; bit >>= 1) {
      other ^= bit;
    }
    other ^= bit;
    if (index < other) {
      [re[index], re[other]] = [re[other] ?? 0, re[index] ?? 0];
      [im[index], im[other]] = [im[other] ?? 0, im[index] ?? 0];
    }
  }
  const { cos, sin } = findTwiddles(size);
  const direction = inverse ? 1 : -1;
  for (let length = 2; length <= size; length *= 2) {
    const half = length / 2;
    const step = size / length;
    for (let start = 0; start < size; start += length) {
      for (let offset = 0; offset < half; offset += 1) {
        const wRe = cos[offset * step] ?? 0;
        const wIm = direction * (sin[offset * step] ?? 0);
        const evenAt = start + offset;
        const oddAt = evenAt + half;
        const oddRe = (re[oddAt] ?? 0) * wRe - (im[oddAt] ?? 0) * wIm;
        const oddIm = (re[oddAt] ?? 0) * wIm + (im[oddAt] ?? 0) * wRe;
        re[oddAt] = (re[evenAt] ?? 0) - oddRe;
        im[oddAt] = (im[evenAt] ?? 0) - oddIm;
        re[evenAt] = (re[evenAt] ?? 0) + oddRe;
        im[evenAt] = (im[evenAt] ?? 0) + oddIm;
      }
    }
  }
}
