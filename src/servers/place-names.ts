/**
 * Letters that no decomposition turns into a plain one, and what they are compared as. A name typed
 * without them must still find the place. The other letters of this kind, such as ð or đ, are left
 * as they are: GeoNames gives each place its ASCII name, which a name typed without them matches.
 */
const PLAIN_LETTERS: Readonly<Record<string, string>> = {
  ß: 'ss',
  æ: 'ae',
  œ: 'oe',
  ø: 'o',
  ł: 'l',
};

/** The marks that names use for an apostrophe: typographic quotes and modifier letters. */
const APOSTROPHES = /[’‘ʼʻ`]/gu;

/**
 * What two names of a place are compared by: in lowercase, without accents, with each apostrophe
 * written as the plain one and each hyphen or run of spaces as one space. So "Saint-Étienne" and
 * "saint etienne" are the same name, and "L’Aquila" is "l'aquila", which is not "laquila": nothing
 * else is dropped, as it could make two names of different places the same. Letters that are not
 * Latin stay as they are.
 */
export function normalizeName(name: string): string {
  return name
    .toLowerCase()
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .replace(/[ßæœøł]/gu, (letter) => PLAIN_LETTERS[letter] ?? letter)
    .replace(APOSTROPHES, "'")
    .replace(/[\p{Pd}\s]+/gu, ' ')
    .trim();
}

/** Whether a name is written in the Latin script, apart from its digits, spaces and signs. */
export function isLatinName(name: string): boolean {
  return !/[^\p{Script=Latin}\p{Script=Common}\p{Script=Inherited}]/u.test(name);
}
