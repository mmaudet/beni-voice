import { type ProcessOptions, type ProcessResult, runProcess } from './processes.ts';

/** A password item of the Keychain. */
export interface KeychainItem {
  readonly service: string;
  readonly account: string;
}

/** The service under which beni-voice keeps its keys, each in the account named after its host. */
const KEYCHAIN_SERVICE = 'beni-voice';

/** The item that holds the key to the host that the account is named after. */
export function makeKeychainItem(account: string): KeychainItem {
  return { service: KEYCHAIN_SERVICE, account };
}

/** Where the key to the language model's API is kept. */
export const LLM_API_KEY_ITEM: KeychainItem = makeKeychainItem('ai.linagora.com');

/** Where the key to Gradium's text-to-speech API is kept. */
export const GRADIUM_API_KEY_ITEM: KeychainItem = makeKeychainItem('gradium.ai');

export type KeychainSecret =
  { readonly ok: true; readonly secret: string } | { readonly ok: false; readonly error: string };

/** Runs a command to completion, as runProcess does. */
export type RunCommand = (
  command: string,
  args: readonly string[],
  options: ProcessOptions,
) => Promise<ProcessResult>;

/**
 * Reads an item's password with the security command. The secret is only returned: it must never
 * reach a log, an error message or the terminal.
 */
export async function fetchKeychainSecret(
  item: KeychainItem,
  signal: AbortSignal,
  run: RunCommand = runProcess,
): Promise<KeychainSecret> {
  const found = await run(
    'security',
    ['find-generic-password', '-s', item.service, '-a', item.account, '-w'],
    { signal },
  );
  if (!found.ok) {
    return { ok: false, error: found.error };
  }
  const secret = found.stdout.toString('utf8').replace(/\r?\n$/, '');
  if (secret === '') {
    return { ok: false, error: 'the password is empty' };
  }
  // No key holds a control character. A key pasted on two lines would break the header that
  // carries it, and fetch quotes the whole header in its error.
  if (/\p{Cc}/u.test(secret)) {
    return { ok: false, error: 'the password holds a line break or another control character' };
  }
  return { ok: true, secret };
}

/**
 * The command that stores an item's password, or replaces it. It prompts for the password, which
 * so stays out of the shell history.
 */
export function describeAddCommand(item: KeychainItem): string {
  return `security add-generic-password -U -s ${item.service} -a ${item.account} -w`;
}

/** What the presenter reads of a key that could not be read: the command that adds it. */
export function describeHowToAddKey(item: KeychainItem): string {
  return `Add it with this command, which prompts for the key: ${describeAddCommand(item)}`;
}
