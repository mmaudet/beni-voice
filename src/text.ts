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
