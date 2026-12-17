/** Whether a text has a letter or a digit, so something to say. */
export function hasWords(text: string): boolean {
  return /[\p{L}\p{N}]/u.test(text);
}

/** The items as British English writes a list, with no comma before the last "and": "a, b and c". */
export function joinInEnglish(items: readonly string[]): string {
  return new Intl.ListFormat('en-GB', { type: 'conjunction' }).format(items);
}

/**
 * What a command or a server said, on one line: its lines that carry a letter, told apart by
 * semicolons, as the lines of a command are. The terminal control output around them says nothing,
 * so it is dropped. Empty when no line carries a letter.
 */
export function normalizeToOneLine(text: string): string {
  return text
    .split(/[\r\n]+/)
    .map((line) => line.trim())
    .filter((line) => /\p{L}/u.test(line))
    .join('; ');
}

/** The text with the full stop that it lacks: what a command said may end with its own. */
export function ensureFullStop(text: string): string {
  return /[.!?…]$/.test(text) ? text : `${text}.`;
}

/**
 * Titles written before a name, after which a period ends no sentence, as after an initial such as
 * the F of John F. Kennedy, or the M of M. Dupont.
 */
const TITLES: ReadonlySet<string> = new Set(['MM', 'Mme', 'Mmes', 'Mlle', 'Dr', 'Mr', 'Mrs', 'Ms']);

/**
 * Where each sentence of the text ends: at its final punctuation, before a space and the start of
 * the next one, a capital letter or a digit, maybe after an opening quote, but not at the period of
 * a title; the last one at the end of the text.
 */
export function computeSentenceEnds(text: string): readonly number[] {
  const ends = [...text.matchAll(/[.!?…]+(?=\s+(?:["«“‘(]\s*)?[\p{Lu}\p{Nd}])/gu)]
    .filter((match) => match[0] !== '.' || !isAfterTitle(text.slice(0, match.index)))
    .map((match) => match.index + match[0].length);
  return [...ends, text.length];
}

function isAfterTitle(before: string): boolean {
  const word = /\p{L}+$/u.exec(before)?.[0] ?? '';
  return TITLES.has(word) || /^\p{Lu}$/u.test(word);
}
