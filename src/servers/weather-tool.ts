import type { CallLimits, OpenMeteo, Reading } from './open-meteo.ts';
import type { ServedTool, ToolOutcome } from './serve-tools.ts';

const LANGUAGES = ['fr', 'en'] as const;

type Language = (typeof LANGUAGES)[number];

interface WeatherRequest {
  readonly place: string;
  readonly language: Language;
}

/**
 * The tool that reads the weather of a place from Open-Meteo, which it finds by its name. All of
 * the requests of a call share its deadline.
 */
export function makeWeatherTool(client: OpenMeteo, deadlineMs: number): ServedTool {
  return {
    name: 'get_weather',
    description:
      'Finds a place by its name with Open-Meteo. Give the name of the place alone, such as Lyon, ' +
      'without its country. Returns the place that was found, with its country.',
    inputSchema: {
      type: 'object',
      properties: {
        place: { type: 'string', description: 'The name of the place, without its country.' },
        language: {
          type: 'string',
          enum: LANGUAGES,
          description:
            'The language of the conversation, for the name of the place. en by default.',
        },
      },
      required: ['place'],
    },
    run: (args, signal) =>
      fetchWeather(args, client, { signal, endsAt: performance.now() + deadlineMs }),
  };
}

/** The request that the model made, or what it must fix. A null stands for an argument left out. */
function parseRequest(args: Readonly<Record<string, unknown>>): Reading<WeatherRequest> {
  const place = typeof args.place === 'string' ? args.place.trim() : '';
  if (place === '') {
    return { ok: false, error: 'place must be the name of a place.' };
  }
  const language = args.language ?? 'en';
  if (!isLanguage(language)) {
    return { ok: false, error: `language must be ${LANGUAGES.join(' or ')}.` };
  }
  return { ok: true, value: { place, language } };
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
  return place.ok ? { ok: true, text: JSON.stringify({ place: place.value }) } : place;
}
