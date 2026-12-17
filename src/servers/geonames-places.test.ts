import { describe, expect, it } from 'vitest';

import { buildPlaceList } from './geonames-places.ts';
import { PLACE_COLUMNS, type PlaceColumn, parsePlaceList } from './place-list.ts';

/** What a test says of a place of GeoNames' cities15000, the rest of its columns being blank. */
interface GeonamesPlace {
  readonly name: string;
  readonly asciiName?: string;
  readonly alternates?: string;
  readonly latitude?: string;
  readonly longitude?: string;
  readonly country?: string;
  readonly population?: string;
  readonly elevation?: string;
  readonly dem?: string;
  readonly timeZone?: string;
}

/** The 19 columns of one line of GeoNames' cities15000, which are told apart by tabs. */
function makeGeonamesLine(place: GeonamesPlace): string {
  return [
    '1',
    place.name,
    place.asciiName ?? place.name,
    place.alternates ?? '',
    place.latitude ?? '45.5',
    place.longitude ?? '4.5',
    'P',
    'PPL',
    place.country ?? 'FR',
    '',
    '',
    '',
    '',
    '',
    place.population ?? '20000',
    place.elevation ?? '',
    place.dem ?? '100',
    place.timeZone ?? 'Europe/Paris',
    '2024-01-01',
  ].join('\t');
}

/** The lines of the list that the build makes from these places, without its header. */
function buildLines(...places: readonly GeonamesPlace[]): string[] {
  const { text } = buildPlaceList(places.map(makeGeonamesLine).join('\n'));
  return text.split('\n').filter((line) => line !== '' && !line.startsWith('#'));
}

/** What a line of the list holds in a column. */
function columnOf(line: string | undefined, column: PlaceColumn): string | undefined {
  return line?.split('\t')[PLACE_COLUMNS.indexOf(column)];
}

describe('the list of places that is built from GeoNames', () => {
  it('keeps for each place what the weather server needs, and the names it is found by', () => {
    const lines = buildLines({
      name: 'Lyon',
      alternates: 'Lion,Lyons,Lione,Лион,里昂,Lyon',
      latitude: '45.74846',
      longitude: '4.84671',
      population: '522250',
      dem: '173',
    });

    expect(lines).toEqual([
      'Lyon\tlyon\tlion|lyons|lione\t45.748\t4.847\tFR\t522250\t173\tEurope/Paris',
    ]);
  });

  it('finds a place by its name written without accents, as one name with its ASCII name', () => {
    const [line] = buildLines({ name: 'Saint-Étienne', asciiName: 'Saint-Etienne' });

    expect(columnOf(line, 'names')).toBe('saint etienne');
  });

  it('gives a place its ASCII name as another of its own names when letters tell them apart', () => {
    const [line] = buildLines({ name: 'Hafnarfjörður', asciiName: 'Hafnarfjordur' });

    expect(columnOf(line, 'names')).toBe('hafnarfjorður|hafnarfjordur');
    expect(columnOf(line, 'alternates')).toBe('');
  });

  it('keeps the apostrophe of a name, whichever mark writes it', () => {
    const [line] = buildLines({ name: "L'Aquila", alternates: 'L’Aquila,Aquila,Laquila' });

    expect(columnOf(line, 'names')).toBe("l'aquila");
    expect(columnOf(line, 'alternates')).toBe('aquila|laquila');
  });

  it('puts the other names apart from its own, and leaves out those that repeat it', () => {
    const [line] = buildLines({ name: 'Lyon', alternates: 'LYON,Lion,lion, Lyon ,Lyons' });

    expect(columnOf(line, 'names')).toBe('lyon');
    expect(columnOf(line, 'alternates')).toBe('lion|lyons');
  });

  it('leaves out the alternate names that are not in the Latin script, or are a single letter', () => {
    const [line] = buildLines({ name: 'Moscow', alternates: 'Moskva,Москва,莫斯科,M,Moskou' });

    expect(columnOf(line, 'names')).toBe('moscow');
    expect(columnOf(line, 'alternates')).toBe('moskva|moskou');
  });

  it('leaves out an alternate name that holds a control character', () => {
    const [line] = buildLines({ name: 'Ottawa', alternates: 'Ottawa,AA\u009F¬²±,Ottava' });

    expect(columnOf(line, 'alternates')).toBe('ottava');
  });

  it('leaves out an alternate name that holds a sign that a name does not, as the bar of the list', () => {
    const [line] = buildLines({ name: 'Lyon', alternates: 'Lyons,Ly|on,Lyo=n' });

    expect(columnOf(line, 'alternates')).toBe('lyons');
  });

  it('puts the most populous places first, and the places of one population in name order', () => {
    const lines = buildLines(
      { name: 'Small', population: '16000' },
      { name: 'Bigger', population: '900000' },
      { name: 'Beta', population: '50000' },
      { name: 'Alpha', population: '50000' },
    );

    expect(lines.map((line) => columnOf(line, 'name'))).toEqual([
      'Bigger',
      'Alpha',
      'Beta',
      'Small',
    ]);
  });

  it('gives a place its elevation when GeoNames has one, else that of its elevation model', () => {
    const lines = buildLines(
      { name: 'Both', population: '4', elevation: '120', dem: '95' },
      { name: 'Model', population: '3', elevation: '', dem: '95' },
      { name: 'Nothing', population: '2', elevation: '', dem: '-9999' },
      { name: 'Blank', population: '1', elevation: '', dem: '' },
    );

    expect(lines.map((line) => columnOf(line, 'altitude'))).toEqual(['120', '95', '', '']);
  });

  it('keeps an altitude below sea level', () => {
    const [line] = buildLines({ name: 'Jericho', elevation: '', dem: '-258' });

    expect(columnOf(line, 'altitude')).toBe('-258');
  });

  it('gives the coordinates to three decimals, about a hundred metres, as MET Norway takes four', () => {
    const [line] = buildLines({ name: 'Tokyo', latitude: '35.6895', longitude: '-139.69171' });

    expect([columnOf(line, 'latitude'), columnOf(line, 'longitude')]).toEqual([
      '35.69',
      '-139.692',
    ]);
  });

  it('keeps the credit that GeoNames asks, and how to build the list again, in its header', () => {
    const { text } = buildPlaceList(makeGeonamesLine({ name: 'Lyon' }));

    const header = text.split('\n').filter((line) => line.startsWith('#'));
    expect(header[0]).toContain('GeoNames');
    expect(header[0]).toContain('https://www.geonames.org');
    expect(header[0]).toContain('CC BY 4.0');
    expect(header[0]).toContain('npm run places');
    expect(header[1]).toBe(
      '# name\tnames\talternates\tlatitude\tlongitude\tcountry\tpopulation\taltitude\ttime zone',
    );
  });

  it('counts the places it holds, and those it leaves out as their names are not names', () => {
    const build = buildPlaceList(
      [
        makeGeonamesLine({ name: 'Lyon' }),
        makeGeonamesLine({
          name: 'Redford DUPLICATE OF https://www.geonames.org/5006917/redford.html',
        }),
        makeGeonamesLine({ name: 'Paris' }),
        makeGeonamesLine({ name: 'A'.repeat(200) }),
        makeGeonamesLine({ name: ' - - ' }),
        '',
      ].join('\n'),
    );

    expect(build).toMatchObject({ places: 2, leftOut: 3 });
  });

  it('is read back into the same places by the reader of the list', () => {
    const { text } = buildPlaceList(
      [
        makeGeonamesLine({
          name: 'Jericho',
          alternates: 'Jéricho,Jéricó',
          latitude: '31.857',
          longitude: '35.444',
          country: 'PS',
          population: '20000',
          elevation: '',
          dem: '-258',
          timeZone: 'Asia/Hebron',
        }),
      ].join('\n'),
    );

    expect(parsePlaceList(text)).toEqual([
      {
        name: 'Jericho',
        names: '|jericho|',
        alternates: '|jerico|',
        latitude: 31.857,
        longitude: 35.444,
        country: 'PS',
        population: 20_000,
        altitude: -258,
        timeZone: 'Asia/Hebron',
      },
    ]);
  });

  it.each([
    ['a line with too few columns', 'Lyon\tLyon\t45.7', /^line 2 of GeoNames' file has 3 columns/],
    [
      'a population that is not a number',
      makeGeonamesLine({ name: 'Lyon', population: 'many' }),
      /^the population on line 2 of GeoNames' file is not a number/,
    ],
    [
      'a population that is not whole',
      makeGeonamesLine({ name: 'Lyon', population: '2.5' }),
      /^the population on line 2 of GeoNames' file is not a whole number/,
    ],
    [
      'a latitude that is not a number',
      makeGeonamesLine({ name: 'Lyon', latitude: 'north' }),
      /^the latitude on line 2 of GeoNames' file is not a number/,
    ],
    [
      'a country that is not a code',
      makeGeonamesLine({ name: 'Lyon', country: 'France' }),
      /^the country on line 2 of GeoNames' file is not a code/,
    ],
    [
      'a time zone that is not an id',
      makeGeonamesLine({ name: 'Lyon', timeZone: '../../etc/passwd' }),
      /^the time zone on line 2 of GeoNames' file is not an id/,
    ],
    [
      'a time zone that this Node does not know',
      makeGeonamesLine({ name: 'Lyon', timeZone: 'Mars/Olympus_Mons' }),
      /Mars\/Olympus_Mons/,
    ],
  ])('is refused, and says where the file is wrong, for %s', (_, line, message) => {
    const file = [makeGeonamesLine({ name: 'Paris' }), line].join('\n');

    expect(() => buildPlaceList(file)).toThrow(message);
  });
});
