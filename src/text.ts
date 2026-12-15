/** Whether a text has a letter or a digit, so something to say. */
export function hasWords(text: string): boolean {
  return /[\p{L}\p{N}]/u.test(text);
}

/** The items as British English writes a list, with no comma before the last "and": "a, b and c". */
export function joinInEnglish(items: readonly string[]): string {
  return new Intl.ListFormat('en-GB', { type: 'conjunction' }).format(items);
}
