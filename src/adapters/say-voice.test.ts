import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { findMissingSayVoices, hasSayVoice } from './say-voice.ts';

/** The lines of `say -v ?`, where a voice such as Eddy carries a localized suffix. */
const VOICE_LIST = [
  'Samantha            en_US    # Hello! My name is Samantha.',
  'Thomas              fr_FR    # Bonjour, je m’appelle Thomas.',
  'Eddy (Français (France)) fr_FR    # Bonjour, je m’appelle Eddy.',
];

const signal = new AbortController().signal;
let folder: string;

// The only command on the PATH is the say that a test installs, so that no test depends on the
// voices of the Mac that runs it, or on it having say.
beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), 'beni-voice-say-test-'));
  vi.stubEnv('PATH', folder);
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(folder, { recursive: true, force: true });
});

/** Installs a say that runs the shell script, whatever it is asked. */
function installSay(script: string): void {
  const file = join(folder, 'say');
  writeFileSync(file, `#!/bin/sh\n${script}\n`);
  chmodSync(file, 0o755);
}

/** Installs a say that lists VOICE_LIST. */
function installSayWithVoices(): void {
  installSay(`printf '%s\\n' ${VOICE_LIST.map((line) => `'${line}'`).join(' ')}`);
}

describe('finding the voices that say lacks', () => {
  it('names those that its list lacks, whether or not a name in it has a suffix', async () => {
    installSayWithVoices();

    const found = await findMissingSayVoices(['Thomas', 'Eddy', 'Amélie', 'Sam'], signal);

    expect(found).toEqual({ ok: true, missing: ['Amélie', 'Sam'] });
  });

  it('names none when its list has them all', async () => {
    installSayWithVoices();

    const found = await findMissingSayVoices(['Thomas', 'Samantha'], signal);

    expect(found).toEqual({ ok: true, missing: [] });
  });

  it('says why when say cannot list its voices, as that tells nothing of them', async () => {
    installSay("echo 'The speech service is not running.' >&2\nexit 1");

    const found = await findMissingSayVoices(['Thomas'], signal);

    expect(found).toEqual({ ok: false, error: 'The speech service is not running.' });
  });

  it('says that say is not installed when it is not', async () => {
    const found = await findMissingSayVoices(['Thomas'], signal);

    expect(found).toEqual({ ok: false, error: 'say is not installed' });
  });
});

describe('asking whether a say voice is installed', () => {
  it('is yes for a voice on the list of say, and no for one that is not', async () => {
    installSayWithVoices();

    expect(await hasSayVoice('Thomas', signal)).toBe(true);
    expect(await hasSayVoice('Amélie', signal)).toBe(false);
  });

  it('is no when say cannot list its voices', async () => {
    installSay('exit 1');

    expect(await hasSayVoice('Thomas', signal)).toBe(false);
  });
});
