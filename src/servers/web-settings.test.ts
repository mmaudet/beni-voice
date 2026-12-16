import { describe, expect, it } from 'vitest';

import { API_KEY_ENV, LANGUAGE_ENV, TOOL_TIMEOUT_ENV } from '../server-env.ts';
import { readWebSettings, STAAN_URL_ENV, type WebSettings } from './web-settings.ts';

const KEY = 'fake-staan-key';

/** What beni-voice always gives the web server: its key and the language of the session. */
const ENV = { [API_KEY_ENV]: KEY, [LANGUAGE_ENV]: 'fr' };

/** The settings that the web server reads from this environment, which must be enough. */
function readSettings(env: Readonly<Record<string, string>>): WebSettings {
  const settings = readWebSettings(env);
  if (!settings.ok) {
    throw new Error(`the settings were refused: ${settings.error}`);
  }
  return settings.value;
}

describe('the settings of the web server', () => {
  it("call Staan's API by default", () => {
    expect(readSettings(ENV).url).toBe('https://api.staan.ai/v2');
  });

  it('call another host when the environment says so, as the tests do', () => {
    const settings = readSettings({ ...ENV, [STAAN_URL_ENV]: 'http://127.0.0.1:8080' });

    expect(settings.url).toBe('http://127.0.0.1:8080');
  });

  it.each([
    ['fr', 'fr-fr'],
    ['en', 'en-us'],
  ])('search the market of a session in %s, which is %s', (language, market) => {
    expect(readSettings({ ...ENV, [LANGUAGE_ENV]: language }).market).toBe(market);
  });

  it('hold the key and the deadline that every server of beni-voice reads', () => {
    const settings = readSettings({ ...ENV, [TOOL_TIMEOUT_ENV]: '10000' });

    expect(settings).toMatchObject({ apiKey: KEY, deadlineMs: 9_500 });
  });

  it('are refused without the key, which the message of the web server says', () => {
    const settings = readWebSettings({ [LANGUAGE_ENV]: 'fr' });

    expect(!settings.ok && settings.error).toMatch(/^The web server needs its API key in /);
  });

  it.each([
    ['is not set', {}],
    ['is empty', { [LANGUAGE_ENV]: '' }],
    ['is not one that Beni speaks', { [LANGUAGE_ENV]: 'de' }],
  ])('are refused, and say where the language is read, when it %s', (_, language) => {
    const settings = readWebSettings({ [API_KEY_ENV]: KEY, ...language });

    expect(!settings.ok && settings.error).toBe(
      `The web server needs the language of the session, fr or en, in ${LANGUAGE_ENV}, which beni-voice sets from its config.`,
    );
  });
});
