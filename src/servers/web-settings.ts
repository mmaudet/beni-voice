import { type SessionLanguage, toSessionLanguage } from '../conversation/language.ts';
import { LANGUAGE_ENV } from '../server-env.ts';
import { readServerSettings, type ServerSettings } from './server-settings.ts';
import type { Reading } from './service-reading.ts';
import { type Market, STAAN_URL, type StaanSettings } from './staan.ts';

/**
 * Where the web server finds Staan's API, if not at its own. Only the tests set it, to point the
 * server at a fake one: beni-voice gives the server its key, the language of the session and the
 * limit of its calls, and nothing else.
 */
export const STAAN_URL_ENV = 'STAAN_API_URL';

/** The market that Staan searches the web in, for each language of the session. */
const MARKET_OF_LANGUAGE: Readonly<Record<SessionLanguage, Market>> = { fr: 'fr-fr', en: 'en-us' };

export interface WebSettings extends ServerSettings, StaanSettings {
  /** The market that every search is made in, which follows the language of the session. */
  readonly market: Market;
}

/** The settings of the web server, from its environment, or why it cannot start. */
export function readWebSettings(
  env: Readonly<Record<string, string | undefined>>,
): Reading<WebSettings> {
  const server = readServerSettings(env, 'web');
  if (!server.ok) {
    return server;
  }
  const language = readSessionLanguage(env[LANGUAGE_ENV]);
  if (!language.ok) {
    return language;
  }
  return {
    ok: true,
    value: {
      ...server.value,
      market: MARKET_OF_LANGUAGE[language.value],
      url: env[STAAN_URL_ENV] ?? STAAN_URL,
    },
  };
}

function readSessionLanguage(raw: string | undefined): Reading<SessionLanguage> {
  const language = raw === undefined ? null : toSessionLanguage(raw);
  return language === null
    ? {
        ok: false,
        error: `The web server needs the language of the session, fr or en, in ${LANGUAGE_ENV}, which beni-voice sets from its config.`,
      }
    : { ok: true, value: language };
}
