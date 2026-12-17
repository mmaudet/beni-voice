import { formatCoordinate } from './coordinates.ts';
import { parseCountryCode } from './country-code.ts';
import { formatPlaceLine, PLACE_COLUMNS, parseNumberField } from './place-list.ts';
import { isLatinName, normalizeName } from './place-names.ts';

// GeoNames' cities15000 holds the places of over 15,000 people and the capitals, under CC BY 4.0
// (https://www.geonames.org): one line for each, with 19 columns told apart by tabs, of which the
// list keeps the ones below, by position.
const GEONAMES_COLUMNS = 19;
const NAME = 1;
const ASCII_NAME = 2;
const ALTERNATE_NAMES = 3;
const LATITUDE = 4;
const LONGITUDE = 5;
const COUNTRY = 8;
const POPULATION = 14;
const ELEVATION = 15;
const DEM = 16;
const TIME_ZONE = 17;

/** The decimals that the list keeps of a coordinate: three are about a hundred metres. */
const COORDINATE_DECIMALS = 3;

/** What GeoNames gives a place whose height its elevation model does not know. */
const NO_HEIGHT = -9_999;

/** The longest name that the list keeps for a place: the longest in GeoNames has 66 characters. */
const MAX_NAME_LENGTH = 80;

/** What a place's name is made of: letters, digits and the signs that names hold. */
const PLAIN_NAME = /^[\p{L}\p{M}\p{N} .,'’‘`&()/–-]+$/u;

/** What the build of the list made of GeoNames' file. */
export interface PlaceListBuild {
  /** The text of the list. */
  readonly text: string;
  /** How many places it holds. */
  readonly places: number;
  /** How many places of the file were left out, as their names are not names. */
  readonly leftOut: number;
}

/**
 * Makes the list from the text of GeoNames' cities15000, which is data to read and not to trust.
 * Each place keeps its name, its coordinates, its country, its population, its height and its time
 * zone. It is found by its name and its ASCII name, which come first, and by the alternate names
 * that are in the Latin script, which French and English speakers may use, all in the form that
 * normalizeName gives. The places come by decreasing population, the most populous first. A file
 * that is not GeoNames' is refused.
 */
export function buildPlaceList(geonames: string): PlaceListBuild {
  const places: PlaceLine[] = [];
  let leftOut = 0;
  for (const [index, line] of geonames.split('\n').entries()) {
    if (line === '') {
      continue;
    }
    const fields = line.split('\t');
    if (fields.length !== GEONAMES_COLUMNS) {
      throw new Error(
        `line ${String(index + 1)} of GeoNames' file has ${String(fields.length)} columns, not ` +
          String(GEONAMES_COLUMNS),
      );
    }
    const place = readGeonamesPlace(fields, index + 1);
    if (place === null) {
      leftOut += 1;
    } else {
      places.push(place);
    }
  }
  places.sort(
    (a, b) =>
      b.population - a.population || compareText(a.name, b.name) || compareText(a.line, b.line),
  );
  const header = [
    "# Places of over 15,000 people, from GeoNames' cities15000 (https://www.geonames.org, CC BY 4.0). " +
      'Rebuilt with: npm run places',
    `# ${PLACE_COLUMNS.join('\t')}`,
  ];
  return {
    text: `${[...header, ...places.map(({ line }) => line)].join('\n')}\n`,
    places: places.length,
    leftOut,
  };
}

/** A place of the list as one line of its text, with what the lines are ordered by. */
interface PlaceLine {
  readonly name: string;
  readonly population: number;
  readonly line: string;
}

/** The line of a place of GeoNames' file, or null when its name is not a name. */
function readGeonamesPlace(fields: readonly string[], lineNumber: number): PlaceLine | null {
  const at = (column: number): string => fields[column] ?? '';
  const name = at(NAME);
  if (!isPlainName(name)) {
    return null;
  }
  const names = new Set([normalizeName(name)]);
  if (isPlainName(at(ASCII_NAME))) {
    names.add(normalizeName(at(ASCII_NAME)));
  }
  names.delete('');
  if (names.size === 0) {
    return null;
  }
  const alternates = new Set<string>();
  for (const alternate of at(ALTERNATE_NAMES).split(',')) {
    const form = normalizeName(alternate);
    // An alternate name that is not plain or not Latin, as one with a control character or in
    // Cyrillic is, is of no use to a speaker of French or English.
    if (form.length >= 2 && !names.has(form) && isPlainName(alternate) && isLatinName(alternate)) {
      alternates.add(form);
    }
  }
  const population = readWholeNumber(at(POPULATION), 'population', lineNumber);
  const line = formatPlaceLine({
    name,
    names: [...names].join('|'),
    alternates: [...alternates].join('|'),
    latitude: formatCoordinate(
      readNumber(at(LATITUDE), 'latitude', lineNumber),
      COORDINATE_DECIMALS,
    ),
    longitude: formatCoordinate(
      readNumber(at(LONGITUDE), 'longitude', lineNumber),
      COORDINATE_DECIMALS,
    ),
    country: readCountry(at(COUNTRY), lineNumber),
    population: String(population),
    altitude: readAltitude(at(ELEVATION), at(DEM)),
    'time zone': readTimeZone(at(TIME_ZONE), lineNumber),
  });
  return { name, population, line };
}

function isPlainName(name: string): boolean {
  return name.length <= MAX_NAME_LENGTH && PLAIN_NAME.test(name);
}

function readNumber(field: string, what: string, lineNumber: number): number {
  const value = parseNumberField(field);
  if (value === null) {
    throw new Error(`the ${what} on line ${String(lineNumber)} of GeoNames' file is not a number`);
  }
  return value;
}

function readWholeNumber(field: string, what: string, lineNumber: number): number {
  const value = readNumber(field, what, lineNumber);
  if (!Number.isInteger(value) || value < 0) {
    throw new Error(
      `the ${what} on line ${String(lineNumber)} of GeoNames' file is not a whole number`,
    );
  }
  return value;
}

function readCountry(field: string, lineNumber: number): string {
  const code = parseCountryCode(field);
  if (code === null) {
    throw new Error(`the country on line ${String(lineNumber)} of GeoNames' file is not a code`);
  }
  return code;
}

function readTimeZone(field: string, lineNumber: number): string {
  if (!/^[A-Za-z][A-Za-z0-9_+/-]*$/.test(field)) {
    throw new Error(`the time zone on line ${String(lineNumber)} of GeoNames' file is not an id`);
  }
  // Intl refuses a time zone that this Node does not know, which the weather server would too.
  new Intl.DateTimeFormat('en', { timeZone: field });
  return field;
}

/**
 * The height of a place in whole metres: its elevation when GeoNames has one, else that of its
 * elevation model, unless that knows none. Empty when there is none.
 */
function readAltitude(elevation: string, dem: string): string {
  for (const field of [elevation, dem]) {
    const height = parseNumberField(field);
    if (height !== null && height !== NO_HEIGHT) {
      return String(Math.round(height));
    }
  }
  return '';
}

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}
