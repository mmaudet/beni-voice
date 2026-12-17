import { describe, expect, it } from 'vitest';

import { API_KEY_ENV, LANGUAGE_ENV, TOOL_TIMEOUT_ENV } from '../server-env.ts';
import {
  readCallSettings,
  readServerSettings,
  readSessionLanguage,
  type ServerSettings,
} from './server-settings.ts';

const KEY = 'fake-api-key';

/** The settings that a server reads from this environment, which must be enough. */
function readSettings(env: Readonly<Record<string, string>>): ServerSettings {
  const settings = readServerSettings(env, 'weather');
  if (!settings.ok) {
    throw new Error(`the settings were refused: ${settings.error}`);
  }
  return settings.value;
}

describe('the settings of a server that beni-voice runs', () => {
  it('hold the key that beni-voice reads from the Keychain', () => {
    expect(readSettings({ [API_KEY_ENV]: KEY }).apiKey).toBe(KEY);
  });

  it.each([
    ['is not set', {}],
    ['is empty', { [API_KEY_ENV]: '' }],
  ])('are refused, and say where the key is read, when it %s', (_, env) => {
    const settings = readServerSettings(env, 'weather');

    expect(!settings.ok && settings.error).toBe(
      `The weather server needs its API key in ${API_KEY_ENV}, which beni-voice sets from the Keychain.`,
    );
  });

  it('name the server that they are refused for', () => {
    const settings = readServerSettings({}, 'web');

    expect(!settings.ok && settings.error).toMatch(/^The web server needs /);
  });

  it.each([
    ['30000', 29_500],
    ['5000', 4_500],
    ['1000', 500],
    ['300', 100],
  ])('give the requests of a call less than its limit of %s ms: %i ms', (limit, deadlineMs) => {
    const settings = readSettings({ [API_KEY_ENV]: KEY, [TOOL_TIMEOUT_ENV]: limit });

    expect(settings.deadlineMs).toBe(deadlineMs);
  });

  it.each([
    ['is not set', undefined],
    ['is not a number', 'soon'],
    ['is not a whole number', '2.5'],
    ['is negative', '-1'],
    ['is empty', ''],
  ])('take the default limit of a call, 5 s, when it %s', (_, limit) => {
    const settings = readSettings({
      [API_KEY_ENV]: KEY,
      ...(limit === undefined ? {} : { [TOOL_TIMEOUT_ENV]: limit }),
    });

    expect(settings.deadlineMs).toBe(4_500);
  });
});

describe('the settings of a server that needs no key', () => {
  it('hold the same deadline as those of a server that does, with no key to read', () => {
    expect(readCallSettings({ [TOOL_TIMEOUT_ENV]: '10000' })).toEqual({ deadlineMs: 9_500 });
    expect(readCallSettings({})).toEqual({ deadlineMs: 4_500 });
  });
});

describe('the language of the session that a server reads', () => {
  it.each(['fr', 'en'] as const)('is %s, as beni-voice sets it from its config', (language) => {
    expect(readSessionLanguage({ [LANGUAGE_ENV]: language }, 'weather')).toEqual({
      ok: true,
      value: language,
    });
  });

  it.each([
    ['is not set', {}],
    ['is empty', { [LANGUAGE_ENV]: '' }],
    ['is not one that Beni speaks', { [LANGUAGE_ENV]: 'de' }],
  ])('is refused, and says where it is read, when it %s', (_, env) => {
    const language = readSessionLanguage(env, 'weather');

    expect(!language.ok && language.error).toBe(
      `The weather server needs the language of the session, fr or en, in ${LANGUAGE_ENV}, which beni-voice sets from its config.`,
    );
  });
});
