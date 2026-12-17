import { describe, expect, it } from 'vitest';

import { capExcerpts } from './excerpt-cap.ts';

// Sentences of 59, 61 and 31 characters, as the excerpts of a page hold them.
const FIRST = 'La liste de la maire sortante l’emporte avec 54 % des voix.';
const SECOND = 'La participation s’établit à 61 %, en hausse de trois points.';
const THIRD = 'Le second tour a lieu dimanche.';

// The date that opens a page: a sentence of 20 characters, which ends early.
const DATE = 'Le 17 décembre 2026.';

// An e with its accent written apart, as a combining acute accent: two characters, one for a reader.
const E_ACUTE_APART = 'é';

const GRAPHEME_SEGMENTER = new Intl.Segmenter('en', { granularity: 'grapheme' });

/** How many characters a text has, as the model reads them: its Unicode code points. */
function countCharacters(text: string): number {
  return Array.from(text).length;
}

/** The characters of a text as a reader sees them, each with the marks that go with it. */
function splitIntoClusters(text: string): string[] {
  return Array.from(GRAPHEME_SEGMENTER.segment(text), ({ segment }) => segment);
}

/** This many flames, set apart by spaces: each is one character, but two UTF-16 units. */
function makeFlames(count: number): string {
  return Array.from({ length: count }, () => '🔥').join(' ');
}

/** A sentence of this many characters, that a capital letter begins and a full stop ends. */
function makeSentence(length: number): string {
  return `S${'a'.repeat(length - 2)}.`;
}

/** This many words, each after a space, with no sentence end among them: 4 characters each. */
function makeWords(count: number): string {
  return ' mot'.repeat(count);
}

describe('the excerpts of a result, within a limit', () => {
  it('gives the excerpts whole while they fit', () => {
    expect(capExcerpts([FIRST, SECOND], 200)).toEqual([FIRST, SECOND]);
  });

  it('gives them whole when they fill the limit exactly, with no ellipsis', () => {
    expect(capExcerpts([FIRST, SECOND], 120)).toEqual([FIRST, SECOND]);
  });

  it('gives none when there is none to give', () => {
    expect(capExcerpts([], 500)).toEqual([]);
  });
});

describe('an excerpt that runs past the limit', () => {
  const excerpt = `${FIRST} ${SECOND} ${THIRD}`;

  it('is cut at the end of its last sentence that fits, and closed by a space and an ellipsis', () => {
    expect(capExcerpts([excerpt], 150)).toEqual([`${FIRST} ${SECOND} …`]);
  });

  it.each([
    [200, `${makeSentence(150)} …`],
    [201, `${makeSentence(150)} ${makeSentence(48)} …`],
  ])(
    'is cut so that its space and ellipsis count among the characters of a limit of %i',
    (limit, cut) => {
      const long = `${makeSentence(150)} ${makeSentence(48)} ${THIRD}`;

      expect(capExcerpts([long], limit)).toEqual([cut]);
      expect(countCharacters(cut)).toBeLessThanOrEqual(limit);
    },
  );

  it('is cut at the end of its last word that fits when no sentence ends within the limit', () => {
    expect(capExcerpts([`${SECOND} ${THIRD}`], 30)).toEqual(['La participation s’établit à…']);
  });

  it('is cut at the end of a character when it is the first and not even a word of it fits', () => {
    expect(capExcerpts(['Anticonstitutionnellement'], 10)).toEqual(['Anticonst…']);
    expect(capExcerpts(['Électroencéphalographie'], 8)).toEqual(['Électro…']);
  });

  it('is cut at the end of a character when it is a first excerpt of one word, a long address', () => {
    const address = `https://exemple.fr/${'a'.repeat(600)}`;

    expect(capExcerpts([address], 500)).toEqual([`${address.slice(0, 499)}…`]);
  });

  it('is cut at no period that comes after a title', () => {
    const cited = 'Voici les résultats. Selon M. Dupont, la maire sortante l’emporte largement.';

    expect(capExcerpts([cited], 32)).toEqual(['Voici les résultats. …']);
  });

  it('is closed by the ellipsis that ends its sentence, and not by a second one', () => {
    const trailing =
      'Les résultats du second tour… Les maires sortants l’emportent partout en France.';

    expect(capExcerpts([trailing], 40)).toEqual(['Les résultats du second tour…']);
  });
});

describe('a cut at the end of a sentence', () => {
  // A sentence that ends early, then 600 characters with no sentence end.
  const early = `${DATE} Les${makeWords(150)}`;

  it('is passed over for the last word when the excerpts would keep less than half of the limit', () => {
    // The date, its space and its ellipsis are 22 characters, where half of 500 is 250. The last
    // word that fits is the 118th "mot", at 496 characters, and the ellipsis makes 497.
    expect(capExcerpts([early], 500)).toEqual([`${DATE} Les${makeWords(118)}…`]);
  });

  it('is kept when the excerpts keep more than half of the limit', () => {
    const late = `${'mot '.repeat(74)}fin.`;

    expect(capExcerpts([`${late} Suite${makeWords(150)}`], 500)).toEqual([`${late} …`]);
  });

  it('is kept when the excerpts keep exactly half of the limit, its space and ellipsis included', () => {
    const exact = makeSentence(248);

    expect(capExcerpts([`${exact} Suite${makeWords(150)}`], 500)).toEqual([`${exact} …`]);
  });

  it('is passed over for the last word when the excerpts keep a character less than half', () => {
    const short = makeSentence(247);

    expect(capExcerpts([`${short} Suite${makeWords(150)}`], 500)).toEqual([
      `${short} Suite${makeWords(61)}…`,
    ]);
  });

  it('counts the excerpts before it, and is passed over when they hold little', () => {
    // The first excerpt holds 59 characters, so the date, its space and its ellipsis bring the
    // result to 81, short of 250. The last word that fits is the 104th "mot", and the ellipsis
    // closes the 500 characters that the two excerpts have together.
    expect(capExcerpts([FIRST, early], 500)).toEqual([FIRST, `${DATE} Les${makeWords(104)}…`]);
  });

  it('counts the excerpts before it, and is kept when they hold half of the limit already', () => {
    const before = `${'mot '.repeat(74)}fin.`;

    expect(capExcerpts([before, early], 500)).toEqual([before, `${DATE} …`]);
  });

  it('is closed by a space and an ellipsis too when the last word that fits ends a sentence', () => {
    // No other word of the text fits, so the date, passed over as a sentence end, stays the cut.
    expect(capExcerpts([`${DATE} ${'X'.repeat(100)}`], 50)).toEqual([`${DATE} …`]);
  });
});

describe('the excerpts after a cut one', () => {
  it('are left out, even when the cut leaves room for them', () => {
    const second = `${SECOND} ${THIRD}`;

    // The cut leaves 18 characters, which hold the 11 of the last excerpt.
    expect(capExcerpts([FIRST, second, 'Voir aussi.'], 140)).toEqual([FIRST, `${SECOND} …`]);
  });

  it('are left out when the ones before them fill the limit exactly', () => {
    expect(capExcerpts([FIRST, SECOND, THIRD], 120)).toEqual([FIRST, SECOND]);
  });

  it('are all left out when the limit is nothing', () => {
    expect(capExcerpts([FIRST, SECOND], 0)).toEqual([]);
  });
});

describe('an excerpt after the first, of which no word fits in the room that is left', () => {
  it('is left out, and not kept as a fragment of a character', () => {
    // Two characters are left: they hold "B…", and not "Bonjour…".
    expect(capExcerpts([FIRST, 'Bonjour tout le monde.'], 61)).toEqual([FIRST]);
  });

  it('is left out when its first word is a character short of the room', () => {
    expect(capExcerpts([FIRST, 'Bonjour tout le monde.'], 66)).toEqual([FIRST]);
  });

  it('is cut at its first word when the room holds the word and the ellipsis', () => {
    expect(capExcerpts([FIRST, 'Bonjour tout le monde.'], 67)).toEqual([FIRST, 'Bonjour…']);
  });

  it('is left out when it is one word longer than the room, a long address', () => {
    const address = `https://exemple.fr/${'a'.repeat(600)}`;

    expect(capExcerpts([FIRST, address], 500)).toEqual([FIRST]);
  });
});

describe('the characters of the excerpts', () => {
  it('count an emoji as one, as the model reads it', () => {
    // 19 characters, and 29 UTF-16 units. Ten characters hold five flames and their spaces and the
    // ellipsis, where ten units would hold three flames.
    expect(capExcerpts([makeFlames(10)], 10)).toEqual([`${makeFlames(5)}…`]);
  });

  it('keep an emoji whole when a cut falls inside a word of them', () => {
    const [cut = ''] = capExcerpts(['🔥'.repeat(20)], 10);

    expect(cut).toBe(`${'🔥'.repeat(9)}…`);
    expect(cut.isWellFormed()).toBe(true);
  });

  it('keep an emoji with its skin tone', () => {
    expect(capExcerpts(['👍🏽'.repeat(6)], 6)).toEqual([`${'👍🏽'.repeat(2)}…`]);
  });

  it('keep a letter with its accent, when the accent is written apart', () => {
    expect(capExcerpts([E_ACUTE_APART.repeat(6)], 6)).toEqual([`${E_ACUTE_APART.repeat(2)}…`]);
  });

  it('are never more than the limit, nor cut in two, whatever the limit', () => {
    const excerpts = [
      `${FIRST} ${makeFlames(3)} ${SECOND}`,
      `Le café de Zoë, en ${E_ACUTE_APART}t${E_ACUTE_APART} : 🇫🇷 👨‍👩‍👧‍👦 👍🏽 Anticonstitutionnellement.`,
      THIRD,
    ];
    const oneWord = [`${E_ACUTE_APART}👍🏽🇫🇷👨‍👩‍👧‍👦`.repeat(8)];

    for (let limit = 0; limit <= 260; limit += 1) {
      for (const original of [excerpts, oneWord]) {
        const capped = capExcerpts(original, limit);
        const message = `a limit of ${String(limit)}`;
        expect(countCharacters(capped.join('')), message).toBeLessThanOrEqual(limit);
        expect(capped.join('').isWellFormed(), message).toBe(true);
        expect(capped.slice(0, -1), message).toEqual(
          original.slice(0, Math.max(capped.length - 1, 0)),
        );
        for (const [index, excerpt] of capped.entries()) {
          const kept = splitIntoClusters(excerpt.replace(/ ?…$/u, ''));
          expect(splitIntoClusters(original[index] ?? '').slice(0, kept.length), message).toEqual(
            kept,
          );
        }
      }
    }
  });
});
