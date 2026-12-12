import { describe, expect, it } from 'vitest';

import { fetchKeychainSecret, type KeychainItem, type RunCommand } from './keychain.ts';

const ITEM: KeychainItem = { service: 'beni-voice', account: 'ai.linagora.com' };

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
