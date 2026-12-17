import { parseCountryCode } from './country-code.ts';
import { summarizeForecast } from './met-norway-answers.ts';
import type { MetNorway } from './met-norway.ts';
import { findPlace } from './place-lookup.ts';
import type { ServedTool, ToolOutcome } from './serve-tools.ts';
import { type CallLimits, makeCallLimits, type Reading } from './service-reading.ts';
import type { WeatherSettings } from './weather-settings.ts';

/** Beni answers for a week at most, though MET Norway's forecast covers more than nine days. */
const MAX_DAYS = 7;

/** The longest name of a place that the tool looks up: the longest in the list has 66. */
const MAX_PLACE_LENGTH = 100;

/**
 * The tool that reads the weather of a place from MET Norway: the place is found by its name in the
 * list of places that beni-voice holds, then its forecast is read. The language is not the model's
 * to give: the country is named in the language of the session. The request of a call has the
 * deadline of the call.
 */
export function makeWeatherTool(client: MetNorway, settings: WeatherSettings): ServedTool {
  const context: WeatherCallContext = {
    settings,
    client,
    countries: new Intl.DisplayNames([settings.language], { type: 'region' }),
  };
  return {
    name: 'get_weather',
    description:
      'Reads the current weather and the daily forecast of a place from MET Norway, the ' +
      'Norwegian Meteorological Institute. Give the name of the place, in any language, such as ' +
      'Lyon or Londres, and every time the two-letter ISO code of its country, so that the right ' +
      'place is found among those that share a name, such as Paris, FR and Paris, US. Returns ' +
      'the place that was found, with its country; the current conditions, which are the ' +
      'temperature in degrees Celsius and the sky; and, for each day from today, in the place’s ' +
      'own time zone, the date, the sky, the lowest and highest temperatures in degrees Celsius ' +
      'and the amount of rain in millimetres, 0 when it stays dry. Today holds only the hours ' +
      'that are left of it. The sky is clearsky, fair, partlycloudy, cloudy or fog, or rain, ' +
      'sleet or snow, which may be preceded by light or heavy and followed by showers, ' +
      'andthunder or showersandthunder, as in lightrainshowers or heavysnowandthunder.',
    inputSchema: {
      type: 'object',
      properties: {
        place: {
          type: 'string',
          maxLength: MAX_PLACE_LENGTH,
          description: 'The name of the place, in any language, without its country.',
        },
        country: {
          type: 'string',
          minLength: 2,
          maxLength: 2,
          description:
            'The two-letter ISO code of the place’s country, such as FR or US. Give it every ' +
            'time, even for a well-known place, as smaller places elsewhere may share its name.',
        },
        days: {
          type: 'integer',
          minimum: 1,
          maximum: MAX_DAYS,
          description: 'How many days of forecast to read, from today. 1 by default.',
        },
      },
      required: ['place'],
    },
    run: (args, signal) => fetchWeather(args, context, makeCallLimits(signal, settings.deadlineMs)),
  };
}

/** What a call of the tool runs with. */
interface WeatherCallContext {
  readonly settings: WeatherSettings;
  readonly client: MetNorway;
  /** Names a country in the language of the session. */
  readonly countries: Intl.DisplayNames;
}

interface WeatherRequest {
  readonly place: string;
  /** The country as its upper-case ISO code, or null when the model gave none. */
  readonly country: string | null;
  readonly days: number;
}

/** The request that the model made, or what it must fix. A null stands for an argument left out. */
function parseRequest(args: Readonly<Record<string, unknown>>): Reading<WeatherRequest> {
  const place = typeof args.place === 'string' ? args.place.trim() : '';
  if (place === '' || place.length > MAX_PLACE_LENGTH) {
    return { ok: false, error: 'place must be the name of a place.' };
  }
  const country = parseCountry(args.country);
  if (!country.ok) {
    return country;
  }
  const days = args.days ?? 1;
  if (typeof days !== 'number' || !Number.isInteger(days) || days < 1 || days > MAX_DAYS) {
    return { ok: false, error: `days must be a whole number from 1 to ${String(MAX_DAYS)}.` };
  }
  return { ok: true, value: { place, country: country.value, days } };
}

/** The country that the model gave, as its upper-case code, or null when it left it out. */
function parseCountry(value: unknown): Reading<string | null> {
  if (value === undefined || value === null || value === '') {
    return { ok: true, value: null };
  }
  const code = typeof value === 'string' ? parseCountryCode(value) : null;
  return code === null
    ? { ok: false, error: 'country must be the two-letter ISO code of a country, such as FR.' }
    : { ok: true, value: code };
}

async function fetchWeather(
  args: Readonly<Record<string, unknown>>,
  context: WeatherCallContext,
  limits: CallLimits,
): Promise<ToolOutcome> {
  const request = parseRequest(args);
  if (!request.ok) {
    return request;
  }
  const { settings, client, countries } = context;
  const place = findPlace(settings.places, request.value.place, request.value.country);
  if (place === null) {
    return {
      ok: false,
      error:
        `No place named ${request.value.place} was found. Only the places of over 15,000 people ` +
        'are known: try the nearest larger town.',
    };
  }
  const forecast = await client.fetchForecast(place, limits);
  if (!forecast.ok) {
    return forecast;
  }
  const { current, days } = summarizeForecast(forecast.value, {
    now: settings.now(),
    timeZone: place.timeZone,
    days: request.value.days,
  });
  return {
    ok: true,
    text: JSON.stringify({
      place: { name: place.name, country: getCountryName(countries, place.country) },
      current,
      days,
    }),
  };
}

/** The name of a country in the language of the session, or its code if no name is known. */
function getCountryName(countries: Intl.DisplayNames, code: string): string {
  return countries.of(code) ?? code;
}
