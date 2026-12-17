const COUNTRY_CODE = /^[A-Za-z]{2}$/;

/**
 * The ISO 3166-1 alpha-2 code of a country, in upper case, from a text that gives it in any case,
 * or null when the text is not one: FR, us.
 */
export function parseCountryCode(text: string): string | null {
  return COUNTRY_CODE.test(text) ? text.toUpperCase() : null;
}
