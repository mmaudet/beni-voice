import { describe, expect, it } from 'vitest';

import {
  formatPlaceLine,
  PLACE_COLUMNS,
  type PlaceColumn,
  parseNumberField,
  parsePlaceList,
} from './place-list.ts';

const LYON: Readonly<Record<PlaceColumn, string>> = {
  name: 'Lyon',
  names: 'lyon',
  alternates: 'lion|lyons',
  latitude: '45.748',
  longitude: '4.847',
  country: 'FR',
  population: '522250',
  altitude: '173',
  'time zone': 'Europe/Paris',
};

describe('the list of places that is read', () => {
  const LINE = formatPlaceLine(LYON);

  it('reads each place with the names it is found by, each name between bars', () => {
    expect(parsePlaceList(LINE)).toEqual([
      {
        name: 'Lyon',
        names: '|lyon|',
        alternates: '|lion|lyons|',
        latitude: 45.748,
        longitude: 4.847,
        country: 'FR',
        population: 522_250,
        altitude: 173,
        timeZone: 'Europe/Paris',
      },
    ]);
  });

  it('skips its header and its blank lines', () => {
    expect(parsePlaceList(`# credit\n# columns\n${LINE}\n\n`)).toHaveLength(1);
  });

  it('reads a place that has no alternate name', () => {
    const [place] = parsePlaceList(formatPlaceLine({ ...LYON, alternates: '' }));

    expect(place?.alternates).toBe('||');
  });

  it('reads an altitude that is blank as unknown, and one below sea level as it is', () => {
    const places = parsePlaceList(
      [
        formatPlaceLine({ ...LYON, altitude: '' }),
        formatPlaceLine({ ...LYON, altitude: '-258' }),
      ].join('\n'),
    );

    expect(places.map((place) => place.altitude)).toEqual([null, -258]);
  });

  it('reads the country in upper case', () => {
    const [place] = parsePlaceList(formatPlaceLine({ ...LYON, country: 'fr' }));

    expect(place?.country).toBe('FR');
  });

  it.each([
    ['too few columns', 'Lyon\tlyon\t45.7'],
    ['too many columns', `${formatPlaceLine(LYON)}\textra`],
    ['no name', formatPlaceLine({ ...LYON, name: '' })],
    ['no names to be found by', formatPlaceLine({ ...LYON, names: '' })],
    ['a latitude that is not a number', formatPlaceLine({ ...LYON, latitude: 'north' })],
    ['a latitude that is blank', formatPlaceLine({ ...LYON, latitude: '' })],
    ['a population that is not a number', formatPlaceLine({ ...LYON, population: 'many' })],
    ['an altitude that is not a number', formatPlaceLine({ ...LYON, altitude: 'high' })],
    ['a country that is not a code', formatPlaceLine({ ...LYON, country: 'France' })],
    ['no time zone', formatPlaceLine({ ...LYON, 'time zone': '' })],
  ])('is refused when a line has %s, and says which', (_, line) => {
    expect(() => parsePlaceList(`# credit\n${line}`)).toThrow(
      'line 2 of the list of places is not a place',
    );
  });
});

describe('the line of a place', () => {
  it('holds the columns of the list, in their order, told apart by tabs', () => {
    expect(formatPlaceLine(LYON).split('\t')).toEqual(PLACE_COLUMNS.map((column) => LYON[column]));
  });
});

describe('a number in a field of text', () => {
  it.each([
    ['12', 12],
    ['-258', -258],
    ['2.5', 2.5],
    [' 3 ', 3],
    ['0', 0],
  ])('is the number for %j', (field, number) => {
    expect(parseNumberField(field)).toBe(number);
  });

  it.each(['', '  ', 'many', 'Infinity', 'NaN', '1e999'])('is none for %j', (field) => {
    expect(parseNumberField(field)).toBeNull();
  });
});
