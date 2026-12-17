import { computeSentenceEnds } from '../text.ts';

/** What closes an excerpt that was cut, which counts among the characters that the limit allows. */
const ELLIPSIS = '…';

/** What closes a cut at the end of a sentence: the space keeps the ellipsis off the full stop. */
const SPACED_ELLIPSIS = ` ${ELLIPSIS}`;

/**
 * The share of the limit that the excerpts of a result keep at least when one of them is cut at the
 * end of a sentence. A sentence that ends early, such as the date that opens a page, "Le 17
 * décembre 2026.", would leave the model little more than that date when a long text with no
 * sentence end follows it. Under the share, the cut goes to the last word instead.
 */
const MINIMUM_SHARE_AT_SENTENCE_END = 0.5;

/** Tells where a character ends as a reader sees it, such as a letter with its accent. */
const GRAPHEME_SEGMENTER = new Intl.Segmenter('en', { granularity: 'grapheme' });

/**
 * The excerpts of a result as far as the limit lets the model read them. The excerpts kept are
 * always the first ones, in their order, and only the last of them may be cut: they are given whole
 * while they fit, the one that runs past the limit is cut, and the excerpts after it are left out,
 * even when the cut leaves room.
 *
 * The cut is at the end of the last sentence that fits, provided that the excerpts keep at least
 * half of the limit that way, or else at the end of the last word that fits. A first excerpt of
 * which not even a word fits, one word longer than the limit such as a long address, is cut at its
 * last character, so that the result still gives the model something. A later one is left out,
 * and not kept as a fragment. The cut is closed by a space and an ellipsis after a sentence, as in
 * "voix. …", and by an ellipsis that sticks to the word otherwise, as in "gouvernement…". The limit
 * holds for the excerpts together, ellipsis included.
 *
 * A character is a Unicode code point, as the model reads text. The length of a string counts
 * UTF-16 units instead, two for an emoji, so it would count an emoji twice, and a cut by it could
 * split an emoji in two. Nor does a cut ever fall inside what a reader sees as one character, such
 * as a letter with its accent written apart, or an emoji with its skin tone. In the code, a name
 * that ends with Index is a position in a string, in UTF-16 units, as the methods of a string take
 * it, and any other number counts characters.
 */
export function capExcerpts(excerpts: readonly string[], limit: number): readonly string[] {
  const capped: string[] = [];
  let used = 0;
  for (const excerpt of excerpts) {
    const length = countCharacters(excerpt);
    if (length > limit - used) {
      const cut = cutExcerpt(excerpt, limit, used);
      return cut === null ? capped : [...capped, cut];
    }
    capped.push(excerpt);
    used += length;
  }
  return capped;
}

/**
 * The start of an excerpt that runs past what is left of the limit, closed by an ellipsis, or null
 * when the excerpt is left out. A cut at the end of a sentence has to bring the excerpts that are
 * kept to half of the limit at least, and one that does not is passed over for the last word.
 */
function cutExcerpt(excerpt: string, limit: number, used: number): string | null {
  const room = limit - used;
  const minimumAtSentenceEnd = Math.ceil(limit * MINIMUM_SHARE_AT_SENTENCE_END) - used;
  const sentenceEndIndexes = computeSentenceEnds(excerpt);
  const maxEndIndex = Array.from(excerpt).slice(0, room).join('').length;
  const makeCuts = (endIndexes: readonly number[]): readonly string[] =>
    endIndexes
      .filter((endIndex) => endIndex <= maxEndIndex)
      .map((endIndex) =>
        closeCut(excerpt.slice(0, endIndex), sentenceEndIndexes.includes(endIndex)),
      );
  const cut =
    findLastCut(makeCuts(sentenceEndIndexes), room, minimumAtSentenceEnd) ??
    findLastCut(makeCuts(computeWordEndIndexes(excerpt)), room, 0);
  if (cut !== null || used > 0) {
    return cut;
  }
  return findLastCut(makeCuts(computeCharacterEndIndexes(excerpt, maxEndIndex)), room, 0);
}

/**
 * The start of an excerpt closed by the ellipsis, unless it ends with one: after a space where a
 * sentence ends, stuck to the word where it does not.
 */
function closeCut(start: string, endsSentence: boolean): string {
  if (start.endsWith(ELLIPSIS)) {
    return start;
  }
  return `${start}${endsSentence ? SPACED_ELLIPSIS : ELLIPSIS}`;
}

/** The last of the cuts, which come in order, that fits the room and is as long as the minimum. */
function findLastCut(cuts: readonly string[], room: number, minimumLength: number): string | null {
  const cut = cuts.findLast((candidate) => {
    const length = countCharacters(candidate);
    return length >= minimumLength && length <= room;
  });
  return cut ?? null;
}

/** How many characters the text has, as the model reads them: its Unicode code points. */
function countCharacters(text: string): number {
  return Array.from(text).length;
}

/** Where each word of the text ends, a word being what whitespace sets apart. */
function computeWordEndIndexes(text: string): readonly number[] {
  return [...text.matchAll(/\S+/gu)].map((match) => match.index + match[0].length);
}

/**
 * Where each character of the text ends, as far as the end allowed, a character being what a
 * reader sees as one.
 */
function computeCharacterEndIndexes(text: string, maxEndIndex: number): readonly number[] {
  const endIndexes: number[] = [];
  for (const { index, segment } of GRAPHEME_SEGMENTER.segment(text)) {
    const endIndex = index + segment.length;
    if (endIndex > maxEndIndex) {
      break;
    }
    endIndexes.push(endIndex);
  }
  return endIndexes;
}
