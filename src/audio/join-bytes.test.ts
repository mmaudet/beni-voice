import { describe, expect, it } from 'vitest';

import { joinBytes } from './join-bytes.ts';

describe('the bytes joined into one run', () => {
  it('are the parts, one after the other, in order', () => {
    const joined = joinBytes([Uint8Array.of(1, 2), Uint8Array.of(3), Uint8Array.of(4, 5, 6)]);

    expect(joined).toEqual(Uint8Array.of(1, 2, 3, 4, 5, 6));
  });

  it('are none for no part, and for parts that hold no byte', () => {
    expect(joinBytes([])).toEqual(new Uint8Array(0));
    expect(joinBytes([new Uint8Array(0), new Uint8Array(0)])).toEqual(new Uint8Array(0));
  });

  it('skip the parts that hold no byte', () => {
    expect(joinBytes([new Uint8Array(0), Uint8Array.of(7), new Uint8Array(0)])).toEqual(
      Uint8Array.of(7),
    );
  });

  it('are a copy of a single part, so that changing them leaves the part as it was', () => {
    const part = Uint8Array.of(1, 2, 3);

    const joined = joinBytes([part]);
    joined[0] = 9;

    expect(part).toEqual(Uint8Array.of(1, 2, 3));
  });
});
