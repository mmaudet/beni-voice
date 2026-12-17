import { describe, expect, it } from 'vitest';

import { parseCountryCode } from './country-code.ts';
import { type ListedPlace, parsePlaceList, readPlaceList } from './place-list.ts';
import { findPlace } from './place-lookup.ts';
import { normalizeName } from './place-names.ts';

describe('the place that a name stands for', () => {
  const PLACES: readonly ListedPlace[] = parsePlaceList(
    [
      'Paris\tparis\tlutece\t48.853\t2.349\tFR\t2138551\t42\tEurope/Paris',
      'Paris\tparis\t\t33.661\t-95.556\tUS\t24782\t183\tAmerica/Chicago',
      'Paris\tparis\t\t36.302\t-88.326\tUS\t25000\t152\tAmerica/Chicago',
      'Nice\tnice\tnizza|nissa\t43.703\t7.266\tFR\t342669\t10\tEurope/Paris',
      'Nice\tnice\t\t39.1\t-122.9\tUS\t2800\t400\tAmerica/Los_Angeles',
      'Lyon\tlyon\tlyons|lione\t45.748\t4.847\tFR\t520774\t173\tEurope/Paris',
    ].join('\n'),
  );

  it('is the place that has the name, whatever its case and its accents', () => {
    expect(findPlace(PLACES, 'LYON', null)?.name).toBe('Lyon');
    expect(findPlace(PLACES, 'lyons', null)?.name).toBe('Lyon');
    expect(findPlace(PLACES, 'Lutèce', null)?.name).toBe('Paris');
  });

  it('is the most populous place among those that have the name', () => {
    expect(findPlace(PLACES, 'Paris', null)).toMatchObject({
      country: 'FR',
      population: 2_138_551,
    });
  });

  it('is the most populous place of the country that is given, if one has the name', () => {
    expect(findPlace(PLACES, 'Paris', 'US')).toMatchObject({ country: 'US', population: 25_000 });
    expect(findPlace(PLACES, 'Nice', 'US')).toMatchObject({ country: 'US' });
  });

  it('is the most populous place of all when none in the country given has the name', () => {
    expect(findPlace(PLACES, 'Lyon', 'US')?.country).toBe('FR');
    expect(findPlace(PLACES, 'Paris', 'ZZ')?.country).toBe('FR');
  });

  it('is found by its name followed by what the presenter adds to it', () => {
    expect(findPlace(PLACES, 'Lyon, France', null)?.name).toBe('Lyon');
    expect(findPlace(PLACES, 'Lyon (69)', null)?.name).toBe('Lyon');
    expect(findPlace(PLACES, 'Paris, Texas', 'US')?.country).toBe('US');
  });

  it.each(['Gotham', '', '   ', '---', 'Lyonnaise', 'lyons|lione'])('is none for %j', (name) => {
    expect(findPlace(PLACES, name, null)).toBeNull();
  });

  it('is not a part of a name: "Lyons" is not found in "Lyons-la-Forêt"', () => {
    const places = parsePlaceList(
      'Lyons-la-Forêt\tlyons la foret\t\t49.4\t1.5\tFR\t700\t\tEurope/Paris',
    );

    expect(findPlace(places, 'Lyons', null)).toBeNull();
    expect(findPlace(places, 'La Forêt', null)).toBeNull();
  });
});

describe('the place that a name stands for, among those that have it as an alternate name', () => {
  const PLACES: readonly ListedPlace[] = parsePlaceList(
    [
      'Dayton\tdayton\tvenice|dayton city\t39.759\t-84.192\tUS\t135512\t225\tAmerica/New_York',
      "Vénissieux\tvenissieux\tvenis'e\t45.697\t4.887\tFR\t57584\t200\tEurope/Paris",
      'Venice\tvenice\tvenezia|venise\t45.438\t12.327\tIT\t51298\t1\tEurope/Rome',
      'Venice\tvenice\t\t27.099\t-82.454\tUS\t25000\t5\tAmerica/New_York',
      'Hafnarfjörður\thafnarfjorður|hafnarfjordur\t\t64.067\t-21.938\tIS\t31525\t10\tAtlantic/Reykjavik',
      'Reykjavík\treykjavik\thafnarfjordur\t64.135\t-21.895\tIS\t118918\t5\tAtlantic/Reykjavik',
    ].join('\n'),
  );

  it('is the place whose own name it is, though another that has it as an alternate is larger', () => {
    expect(findPlace(PLACES, 'Venice', null)).toMatchObject({ name: 'Venice', country: 'IT' });
  });

  it('is the place of the country that is given, though it has the name as an alternate only', () => {
    expect(findPlace(PLACES, 'Venice', 'US')).toMatchObject({ name: 'Venice', country: 'US' });
    expect(findPlace(PLACES, 'Venice', 'FR')?.country).toBe('IT');
  });

  it('is the place that has the name as an alternate when none has it as its own', () => {
    expect(findPlace(PLACES, 'Venezia', null)).toMatchObject({ name: 'Venice', country: 'IT' });
    expect(findPlace(PLACES, 'Venise', null)).toMatchObject({ name: 'Venice', country: 'IT' });
  });

  it('is not the place whose alternate name only looks like it once its apostrophe is dropped', () => {
    expect(findPlace(PLACES, 'Venise', null)?.name).not.toBe('Vénissieux');
    expect(findPlace(PLACES, "Venis'e", null)?.name).toBe('Vénissieux');
  });

  it('takes the ASCII name of a place as its own name, as it stands for the letters that no accent explains', () => {
    expect(findPlace(PLACES, 'Hafnarfjordur', null)?.name).toBe('Hafnarfjörður');
    expect(findPlace(PLACES, 'Hafnarfjörður', null)?.name).toBe('Hafnarfjörður');
  });
});

describe('the committed list of places', () => {
  const PLACES = readPlaceList();

  it('holds the places of GeoNames of over 15,000 people, most populous first', () => {
    expect(PLACES.length).toBeGreaterThan(30_000);
    const populations = PLACES.map((place) => place.population);
    expect(populations).toEqual([...populations].sort((a, b) => b - a));
  });

  it('gives each place coordinates that MET Norway takes, with at most four decimals', () => {
    const decimals = (degrees: number): number => (String(degrees).split('.')[1] ?? '').length;

    expect(
      PLACES.filter((place) => decimals(place.latitude) > 4 || decimals(place.longitude) > 4),
    ).toEqual([]);
  });

  it('gives each place a country, whole metres of altitude if it has any, and a time zone that Node knows', () => {
    const timeZones = new Set(PLACES.map((place) => place.timeZone));
    for (const timeZone of timeZones) {
      expect(() => new Intl.DateTimeFormat('en', { timeZone }), timeZone).not.toThrow();
    }
    expect(PLACES.filter((place) => parseCountryCode(place.country) !== place.country)).toEqual([]);
    expect(
      PLACES.filter((place) => place.altitude !== null && !Number.isInteger(place.altitude)),
    ).toEqual([]);
    expect(PLACES.filter((place) => place.altitude !== null && place.altitude < -500)).toEqual([]);
  });

  it.each([
    ['Lyon', null, 'Lyon', 'FR'],
    ['lyon', null, 'Lyon', 'FR'],
    ['Londres', null, 'London', 'GB'],
    ['London', null, 'London', 'GB'],
    ['Paris', null, 'Paris', 'FR'],
    ['Cologne', null, 'Köln', 'DE'],
    ['Munich', null, 'Munich', 'DE'],
    ['Bâle', null, 'Basel', 'CH'],
    ['Saint-Étienne', null, 'Saint-Étienne', 'FR'],
    ['saint etienne', null, 'Saint-Étienne', 'FR'],
    ['Moscou', null, 'Moscow', 'RU'],
    ['Tokyo', null, 'Tokyo', 'JP'],
    ['Venice', null, 'Venice', 'IT'],
    ['Venise', null, 'Venice', 'IT'],
    ['Vénissieux', null, 'Vénissieux', 'FR'],
    ['Zaragoza', null, 'Zaragoza', 'ES'],
    ['Stavropol', 'RU', 'Stavropol', 'RU'],
    ["L'Aquila", null, "L'Aquila", 'IT'],
    ['L’Aquila', null, "L'Aquila", 'IT'],
  ])('finds %j, whatever the language it is asked in', (name, country, found, foundCountry) => {
    expect(findPlace(PLACES, name, country)).toMatchObject({ name: found, country: foundCountry });
  });

  it.each([
    ['Pékin', 'CN', 'Beijing', 'Pekin'],
    ['Mexico', 'MX', 'Mexico City', 'Mexico'],
    ['Calcutta', 'IN', 'Kolkata', 'Calcutta'],
  ])(
    'relies on the country for %j: with %s it is the larger place that goes by it, without one the smaller that has it as its own name',
    (name, country, larger, smaller) => {
      expect(findPlace(PLACES, name, country)).toMatchObject({ name: larger, country });
      expect(findPlace(PLACES, name, null)?.name).toBe(smaller);
    },
  );

  it('finds the London of Ontario, not that of England, when it is asked for in Canada', () => {
    expect(findPlace(PLACES, 'London', 'CA')).toMatchObject({
      country: 'CA',
      timeZone: 'America/Toronto',
    });
  });

  it('finds the Paris of Texas, not that of France, when it is asked for in the United States', () => {
    expect(findPlace(PLACES, 'Paris', 'US')).toMatchObject({
      country: 'US',
      timeZone: 'America/Chicago',
    });
  });

  it('finds a place of 100,000 people or more by its own name, though a larger place has it as an alternate name', () => {
    const largestHolder = new Map<string, number>();
    for (const place of PLACES) {
      for (const form of place.alternates.split('|').filter((name) => name !== '')) {
        largestHolder.set(form, Math.max(largestHolder.get(form) ?? 0, place.population));
      }
    }
    const shadowed = PLACES.filter(
      (place) =>
        place.population >= 100_000 &&
        place.names
          .split('|')
          .some((form) => form !== '' && (largestHolder.get(form) ?? 0) > place.population),
    );

    const lost = shadowed.filter(
      (place) =>
        findPlace(PLACES, place.name, null)?.names.includes(`|${normalizeName(place.name)}|`) !==
        true,
    );
    expect(shadowed.length).toBeGreaterThan(100);
    expect(lost.map((place) => `${place.name} ${place.country}`)).toEqual([]);
  });

  it('gives Lyon its altitude, its coordinates and its time zone', () => {
    expect(findPlace(PLACES, 'Lyon', 'FR')).toMatchObject({
      latitude: 45.749,
      longitude: 4.848,
      altitude: 173,
      timeZone: 'Europe/Paris',
    });
  });

  it('finds no place for a name that none has', () => {
    expect(findPlace(PLACES, 'Gotham City', null)).toBeNull();
  });
});
