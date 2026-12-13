import { describe, expect, inject, it } from 'vitest';

// End-to-end tests of Phonon, against the real server that the end-to-end setup starts with
// scripts/phonon.sh, or the one that BENI_PHONON_URL names. Nothing is played aloud.

describe("Phonon's server", () => {
  it('answers, with French among its languages', async () => {
    const response = await fetch(`${inject('phononUrl')}/models`);

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      data: [{ languages: expect.arrayContaining(['fr']) as unknown }],
    });
  });
});
