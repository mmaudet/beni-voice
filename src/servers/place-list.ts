import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { parseCountryCode } from './country-code.ts';

// The list of the places that the weather server finds by their names, without the network. It is
// built from GeoNames' cities15000 (see geonames-places.ts) and keeps what the server needs of the
// places: one line for each, its columns told apart by tabs, as the line that starts with # says.

/** Where the list is, in the repo, as `npm run places` writes it. */
export const PLACE_LIST_PATH: string = fileURLToPath(
  new URL('../../data/places.tsv', import.meta.url),
);

/** The columns of the list, in the order of its lines. */
export const PLACE_COLUMNS = [
  'name',
  'names',
  'alternates',
  'latitude',
  'longitude',
  'country',
  'population',
  'altitude',
  'time zone',
] as const;

export type PlaceColumn = (typeof PLACE_COLUMNS)[number];

/** A place of the list. */
export interface Place {
  readonly name: string;
  readonly latitude: number;
  readonly longitude: number;
  /** Its country, as its ISO 3166-1 alpha-2 code. */
  readonly country: string;
  readonly population: number;
  /** In whole metres above sea level, or null when GeoNames has none. */
  readonly altitude: number | null;
  /** Its time zone, as an IANA id. */
  readonly timeZone: string;
}

/** A place with the names that it is found by, each name between bars: |lyon|. */
export interface ListedPlace extends Place {
  /** Its own name and its ASCII name, in the form that normalizeName gives. */
  readonly names: string;
  /** The other names that people give it, such as |lion|lyons|lione|, in the same form. */
  readonly alternates: string;
}

/** The line of the list that holds these fields, one for each column. */
export function formatPlaceLine(fields: Readonly<Record<PlaceColumn, string>>): string {
  return PLACE_COLUMNS.map((column) => fields[column]).join('\t');
}

/** The number that a field holds, or null when it is blank or is not a number. */
export function parseNumberField(field: string): number | null {
  const value = field.trim() === '' ? Number.NaN : Number(field);
  return Number.isFinite(value) ? value : null;
}

/**
 * The places of the list, from its text, as it is built. A line that is not a place is a fault of
 * the file, which says where.
 */
export function parsePlaceList(text: string): readonly ListedPlace[] {
  return text.split('\n').flatMap((line, index): ListedPlace[] => {
    if (line === '' || line.startsWith('#')) {
      return [];
    }
    const place = parsePlaceLine(line);
    if (place === null) {
      throw new Error(`line ${String(index + 1)} of the list of places is not a place`);
    }
    return [place];
  });
}

function parsePlaceLine(line: string): ListedPlace | null {
  const fields = line.split('\t');
  if (fields.length !== PLACE_COLUMNS.length) {
    return null;
  }
  const field = (column: PlaceColumn): string => fields[PLACE_COLUMNS.indexOf(column)] ?? '';
  const name = field('name');
  const names = field('names');
  const timeZone = field('time zone');
  const country = parseCountryCode(field('country'));
  const latitude = parseNumberField(field('latitude'));
  const longitude = parseNumberField(field('longitude'));
  const population = parseNumberField(field('population'));
  const altitude = field('altitude') === '' ? null : parseNumberField(field('altitude'));
  if (
    name === '' ||
    names === '' ||
    timeZone === '' ||
    country === null ||
    latitude === null ||
    longitude === null ||
    population === null ||
    (altitude === null && field('altitude') !== '')
  ) {
    return null;
  }
  return {
    name,
    names: `|${names}|`,
    alternates: `|${field('alternates')}|`,
    latitude,
    longitude,
    country,
    population,
    altitude,
    timeZone,
  };
}

/** Reads the committed list of places. */
export function readPlaceList(path: string = PLACE_LIST_PATH): readonly ListedPlace[] {
  return parsePlaceList(readFileSync(path, 'utf8'));
}
