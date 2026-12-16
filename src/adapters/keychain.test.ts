import { describe, expect, it } from 'vitest';

import {
  describeAddCommand,
  describeHowToAddKey,
  fetchKeychainSecret,
  GRADIUM_API_KEY_ITEM,
  type KeychainItem,
  LLM_API_KEY_ITEM,
  makeKeychainItem,
  type RunCommand,
} from './keychain.ts';

const ITEM: KeychainItem = { service: 'beni-voice', account: 'ai.linagora.com' };

describe('the Keychain items of the keys', () => {
  it('keep each key in the service of beni-voice, under the account of the host that takes it', () => {
    expect(LLM_API_KEY_ITEM).toEqual({ service: 'beni-voice', account: 'ai.linagora.com' });
    expect(GRADIUM_API_KEY_ITEM).toEqual({ service: 'beni-voice', account: 'gradium.ai' });
  });

  it('are made for any other host in the same service', () => {
    expect(makeKeychainItem('open-meteo.com')).toEqual({
      service: 'beni-voice',
      account: 'open-meteo.com',
    });
  });

  it('are stored with a command that prompts for the key', () => {
    expect(describeAddCommand(LLM_API_KEY_ITEM)).toBe(
      'security add-generic-password -U -s beni-voice -a ai.linagora.com -w',
    );
  });

  it('are given to the presenter with that command, as a line to follow', () => {
    expect(describeHowToAddKey(GRADIUM_API_KEY_ITEM)).toBe(
      'Add it with this command, which prompts for the key: ' +
        'security add-generic-password -U -s beni-voice -a gradium.ai -w',
    );
  });
});

describe('reading a secret from the Keychain', () => {
  it('asks the security command for the password alone, without its line break', async () => {
    const commands: string[][] = [];
    const run: RunCommand = (command, args) => {
      commands.push([command, ...args]);
      return Promise.resolve({ ok: true, stdout: Buffer.from('sk-test\n') });
    };

    expect(await fetchSecret(ITEM, run)).toEqual({ ok: true, secret: 'sk-test' });
    expect(commands).toEqual([
      ['security', 'find-generic-password', '-s', 'beni-voice', '-a', 'ai.linagora.com', '-w'],
    ]);
  });

  it('reports an item that is not there', async () => {
    const secret = await fetchSecret({ service: 'beni-voice-test', account: 'no-such-account' });

    expect(secret).toEqual({
      ok: false,
      error:
        'security: SecKeychainSearchCopyNext: The specified item could not be found in the keychain.',
    });
  });

  it('reports an empty password', async () => {
    const run: RunCommand = () => Promise.resolve({ ok: true, stdout: Buffer.from('\n') });

    expect(await fetchSecret(ITEM, run)).toEqual({ ok: false, error: 'the password is empty' });
  });

  it('keeps a password whose line break is a carriage return and a line feed', async () => {
    const run: RunCommand = () => Promise.resolve({ ok: true, stdout: Buffer.from('sk-test\r\n') });

    expect(await fetchSecret(ITEM, run)).toEqual({ ok: true, secret: 'sk-test' });
  });

  it.each([
    { what: 'a line break in its middle', stdout: 'fake-key-part-one\nfake-key-part-two\n' },
    { what: 'a carriage return', stdout: 'fake-key\rfake-rest\n' },
    { what: 'a NUL', stdout: 'fake-key\u0000fake-rest\n' },
    { what: 'a tab', stdout: 'fake-key\tfake-rest\n' },
    { what: 'a DEL', stdout: 'fake-key\u007ffake-rest\n' },
    { what: 'a control character beyond ASCII', stdout: 'fake-key\u0085fake-rest\n' },
  ])('refuses a password with $what, and shows no part of it', async ({ stdout }) => {
    const run: RunCommand = () => Promise.resolve({ ok: true, stdout: Buffer.from(stdout) });

    expect(await fetchSecret(ITEM, run)).toEqual({
      ok: false,
      error: 'the password holds a line break or another control character',
    });
  });
});

async function fetchSecret(
  item: KeychainItem,
  run?: RunCommand,
): ReturnType<typeof fetchKeychainSecret> {
  const session = new AbortController();
  try {
    return await fetchKeychainSecret(item, session.signal, run);
  } finally {
    session.abort();
  }
}
