import { describe, expect, it } from 'vitest';

import { API_KEY_ENV, TOOL_TIMEOUT_ENV } from '../server-env.ts';
import { readServerSettings, type ServerSettings } from './server-settings.ts';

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
