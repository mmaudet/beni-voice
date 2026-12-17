import type { ListedPlace } from './place-list.ts';
import { normalizeName } from './place-names.ts';

/**
 * The place that a name stands for, or null when no place has it. A name is found in the form of
 * normalizeName, so that case and accents do not matter, among the names of every place: its own,
 * in English or in its country's language, and those that French and English speakers use. Among
 * the places that have it, the one in the country given wins, if there is one, then the one whose
 * own name or ASCII name it is, rather than one of its alternate names, and then the most
 * populous: a larger place that goes by a name that a smaller one has as its own, such as Pékin
 * or Mexico, is found with its country and not without it. A name followed by its country, as in
 * "Lyon, France", is looked for as it is, then without what follows its first comma or
 * parenthesis. The country is a code in upper case, as parseCountryCode gives it.
 */
export function findPlace(
  places: readonly ListedPlace[],
  name: string,
  country: string | null,
): ListedPlace | null {
  const asked = [name, name.split(/[,(]/)[0] ?? name];
  for (const form of new Set(asked.map(normalizeName))) {
    const found = findByForm(places, form, country);
    if (found !== null) {
      return found;
    }
  }
  return null;
}

/** A place that has the name asked for, and how well it has it. */
interface Candidate {
  readonly place: ListedPlace;
  readonly rank: number;
}

function findByForm(
  places: readonly ListedPlace[],
  form: string,
  country: string | null,
): ListedPlace | null {
  // A bar tells the forms of the list apart, so that a name with one is no form of any place.
  if (form === '' || form.includes('|')) {
    return null;
  }
  const needle = `|${form}|`;
  let best: Candidate | null = null;
  for (const place of places) {
    const rank = computeRank(place, needle, country);
    if (
      rank !== null &&
      (best === null ||
        rank > best.rank ||
        (rank === best.rank && place.population > best.place.population))
    ) {
      best = { place, rank };
    }
  }
  return best === null ? null : best.place;
}

/**
 * How well a place has the name, or null when it does not have it: a place of the country asked
 * for outranks any other, and one that has the name as its own outranks one that has it as an
 * alternate. The populations come last, among the places of one rank.
 */
function computeRank(place: ListedPlace, needle: string, country: string | null): number | null {
  const isOwn = place.names.includes(needle);
  if (!isOwn && !place.alternates.includes(needle)) {
    return null;
  }
  return (place.country === country ? 2 : 0) + (isOwn ? 1 : 0);
}
