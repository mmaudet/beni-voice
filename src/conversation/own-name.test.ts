import { describe, expect, it } from 'vitest';

import { isNameSaid, NAME_MARGIN_MS, OwnNameWindow } from './own-name.ts';

describe("a text that says Beni's name", () => {
  it.each([
    'Je suis Beni, votre assistant vocal.',
    'Beni',
    'beni',
    'BENI',
    'Béni',
    'BÉNI',
    'Bení',
    // The accent as a letter of its own that combines with the e.
    'Béni',
    'Hé Beni, je vous écoute.',
    "I'm Beni, a voice assistant.",
    "Beni's voice",
    'Beni-Beni',
    'Dites « Hé Beni » pour me réveiller.',
    'Salut,Beni!',
    'Beni2',
  ])('is found in "%s"', (text) => {
    expect(isNameSaid(text)).toBe(true);
  });

  it.each([
    '',
    'Je suis un assistant vocal.',
    'Benito',
    'Bénin',
    'Benin',
    'Benjamin',
    'Benoît',
    'Bénédicte',
    'Bien sûr',
    'Beniamino',
    'Abeni',
    'Obeni',
    // What sounds close, which only a list that nobody can bound would catch.
    'Benny',
    'Bernie',
    'Bénie',
  ])('is not found in "%s"', (text) => {
    expect(isNameSaid(text)).toBe(false);
  });
});

describe("the stretch of the microphone that Beni's own voice may fill with its name", () => {
  it('covers nothing before Beni says anything', () => {
    const ownName = new OwnNameWindow({ coversEveryUtterance: false });

    expect(ownName.isCovering(0)).toBe(false);
    expect(ownName.isCovering(5000)).toBe(false);
  });

  it('covers an utterance that names Beni from the start of its audio to the margin after its end', () => {
    const ownName = new OwnNameWindow({ coversEveryUtterance: false });

    ownName.beginUtterance('Je suis Beni.');
    const whileSaying = [ownName.isCovering(1000), ownName.isCovering(9000)];
    ownName.endUtterance(4000);

    expect(whileSaying).toEqual([true, true]);
    expect(ownName.isCovering(4000)).toBe(true);
    expect(ownName.isCovering(4000 + NAME_MARGIN_MS - 1)).toBe(true);
    expect(ownName.isCovering(4000 + NAME_MARGIN_MS)).toBe(false);
    expect(ownName.isCovering(60_000)).toBe(false);
  });

  it('covers nothing for an utterance that does not name Beni, whatever its length', () => {
    const ownName = new OwnNameWindow({ coversEveryUtterance: false });

    ownName.beginUtterance('Je regarde votre agenda.');
    const whileSaying = ownName.isCovering(1000);
    ownName.endUtterance(4000);

    expect(whileSaying).toBe(false);
    expect(ownName.isCovering(4000)).toBe(false);
    expect(ownName.isCovering(4001)).toBe(false);
  });

  it('covers the whole of an answer of which one sentence names Beni, and no finer', () => {
    const ownName = new OwnNameWindow({ coversEveryUtterance: false });

    ownName.beginUtterance('Il fait beau. Je suis Beni. Voulez-vous autre chose ?');

    expect(ownName.isCovering(0)).toBe(true);
    expect(ownName.isCovering(7000)).toBe(true);
  });

  it('covers the margin after each utterance that names Beni, counted from its own end', () => {
    const ownName = new OwnNameWindow({ coversEveryUtterance: false });

    ownName.beginUtterance('Beni écoute.');
    ownName.endUtterance(2000);
    const afterTheFirst = [
      ownName.isCovering(2000 + NAME_MARGIN_MS - 1),
      ownName.isCovering(2000 + NAME_MARGIN_MS),
    ];
    ownName.beginUtterance('Beni a fini.');
    ownName.endUtterance(9000);
    const afterTheSecond = [
      ownName.isCovering(9000 + NAME_MARGIN_MS - 1),
      ownName.isCovering(9000 + NAME_MARGIN_MS),
    ];

    expect(afterTheFirst).toEqual([true, false]);
    expect(afterTheSecond).toEqual([true, false]);
  });

  it('keeps the margin of an utterance that named Beni when one that does not ends after it', () => {
    const ownName = new OwnNameWindow({ coversEveryUtterance: false });

    ownName.beginUtterance('Beni écoute.');
    ownName.endUtterance(2000);
    ownName.beginUtterance('Rien de plus.');
    ownName.endUtterance(2300);

    expect(ownName.isCovering(2000 + NAME_MARGIN_MS - 1)).toBe(true);
    expect(ownName.isCovering(2000 + NAME_MARGIN_MS)).toBe(false);
  });

  it('is not moved by the end of an utterance that never began', () => {
    const ownName = new OwnNameWindow({ coversEveryUtterance: false });

    ownName.endUtterance(3000);

    expect(ownName.isCovering(3000)).toBe(false);
  });
});

describe("the stretch of the microphone that Beni's own voice fills when every utterance covers it", () => {
  it('covers an utterance that does not name Beni from the start of its audio to the margin after its end', () => {
    const ownName = new OwnNameWindow({ coversEveryUtterance: true });

    ownName.beginUtterance('Je regarde votre agenda.');
    const whileSaying = ownName.isCovering(1000);
    ownName.endUtterance(4000);

    expect(whileSaying).toBe(true);
    expect(ownName.isCovering(4000 + NAME_MARGIN_MS - 1)).toBe(true);
    expect(ownName.isCovering(4000 + NAME_MARGIN_MS)).toBe(false);
  });

  it('covers nothing before Beni says anything', () => {
    const ownName = new OwnNameWindow({ coversEveryUtterance: true });

    expect(ownName.isCovering(0)).toBe(false);
  });
});
