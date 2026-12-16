import type { OpenMeteo } from './open-meteo.ts';
import type { ServedTool, ToolOutcome } from './serve-tools.ts';
import { type CallLimits, makeCallLimits, type Reading } from './service-reading.ts';

/** Beni answers for a week at most, though Open-Meteo's forecast covers 16 days. */
const MAX_DAYS = 7;

const LANGUAGES = ['fr', 'en'] as const;

type Language = (typeof LANGUAGES)[number];

interface WeatherRequest {
  readonly place: string;
  readonly days: number;
  readonly language: Language;
}

/**
 * The tool that reads the weather of a place from Open-Meteo: the place is found by its name, then
 * its current conditions and its forecast are read. All of the requests of a call share its
 * deadline.
 */
export function makeWeatherTool(client: OpenMeteo, deadlineMs: number): ServedTool {
  return {
    name: 'get_weather',
    description:
      'Reads the current weather and the daily forecast of a place from Open-Meteo. Give the name ' +
      'of the place alone, such as Lyon, without its country. Returns the place that was found, ' +
      'with its country; the current conditions, which are the weather code and the temperature ' +
      'in degrees Celsius; and, for each day from today, the weather code, the lowest and highest ' +
      'temperatures in degrees Celsius, the chance of rain in percent and the amount of rain in ' +
      'millimetres. The weather codes are: 0 clear sky, 1 mainly clear, 2 partly cloudy, 3 ' +
      'overcast, 45 and 48 fog, 51 to 57 drizzle, 61 to 67 rain, 71 to 77 snow, 80 to 82 rain ' +
      'showers, 85 and 86 snow showers, 95 to 99 thunderstorm.',
    inputSchema: {
      type: 'object',
      properties: {
        place: { type: 'string', description: 'The name of the place, without its country.' },
        days: {
          type: 'integer',
          minimum: 1,
          maximum: MAX_DAYS,
          description: 'How many days of forecast to read, from today. 1 by default.',
        },
        language: {
          type: 'string',
          enum: LANGUAGES,
          description:
            'The language of the conversation, for the name of the place. en by default.',
        },
      },
      required: ['place'],
    },
    run: (args, signal) => fetchWeather(args, client, makeCallLimits(signal, deadlineMs)),
  };
}

/** The request that the model made, or what it must fix. A null stands for an argument left out. */
function parseRequest(args: Readonly<Record<string, unknown>>): Reading<WeatherRequest> {
  const place = typeof args.place === 'string' ? args.place.trim() : '';
  if (place === '') {
    return { ok: false, error: 'place must be the name of a place.' };
  }
  const days = args.days ?? 1;
  if (typeof days !== 'number' || !Number.isInteger(days) || days < 1 || days > MAX_DAYS) {
    return { ok: false, error: `days must be a whole number from 1 to ${String(MAX_DAYS)}.` };
  }
  const language = args.language ?? 'en';
  if (!isLanguage(language)) {
    return { ok: false, error: `language must be ${LANGUAGES.join(' or ')}.` };
  }
  return { ok: true, value: { place, days, language } };
}

function isLanguage(value: unknown): value is Language {
  return LANGUAGES.some((language) => language === value);
}

async function fetchWeather(
  args: Readonly<Record<string, unknown>>,
  client: OpenMeteo,
  limits: CallLimits,
): Promise<ToolOutcome> {
  const request = parseRequest(args);
  if (!request.ok) {
    return request;
  }
  const place = await client.findPlace(request.value.place, request.value.language, limits);
  if (!place.ok) {
    return place;
  }
  const forecast = await client.findForecast(place.value, request.value.days, limits);
  if (!forecast.ok) {
    return forecast;
  }
  const { name, country } = place.value;
  return { ok: true, text: JSON.stringify({ place: { name, country }, ...forecast.value }) };
}
