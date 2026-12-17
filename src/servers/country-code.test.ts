import { describe, expect, it } from 'vitest';

import { parseCountryCode } from './country-code.ts';

describe('the code of a country', () => {
  it.each([
    ['FR', 'FR'],
    ['us', 'US'],
    ['Gb', 'GB'],
  ])('is %s, in upper case, for %j', (text, code) => {
    expect(parseCountryCode(text)).toBe(code);
  });

  it.each(['', 'F', 'FRA', 'France', 'F1', ' FR', 'ß', 'é'])('is none for %j', (text) => {
    expect(parseCountryCode(text)).toBeNull();
  });
});
