import { describe, expect, it } from 'vitest';

import { describeHowToAddKey, GRADIUM_API_KEY_ITEM } from './adapters/keychain.ts';
import type { PhononProblem } from './adapters/phonon-voice.ts';
import type { OutputSettings, VoiceSettings } from './config.ts';
import {
  makeVoiceLimits,
  makeVoices,
  PHONON_FIXES,
  startVoices,
  type VoiceDependencies,
  type VoiceStartupPorts,
  type VoiceStartupSettings,
} from './voices.ts';

/** The Mac's output, whose speaker plays the voice as it comes. */
const MAC: OutputSettings = { kind: 'mac' };

/** The robot's output that has its body say the voice, once it is rendered. */
const ROBOT_BODY: OutputSettings = {
  kind: 'robot',
  cockpitUrl: 'http://127.0.0.1:8000/',
  input: 'robot',
  streaming: false,
};

/** The robot's output that has its speaker say the voice as it comes. */
const ROBOT_SPEAKER: OutputSettings = { ...ROBOT_BODY, streaming: true };

const SETTINGS: VoiceSettings = {
  order: ['phonon', 'gradium', 'say'],
  phononUrl: 'http://127.0.0.1:8880/v1',
  phonon: { fr: 'coralie' },
  gradiumUrl: 'https://gradium.example/api',
  gradium: { fr: 'fr-voice', en: 'en-voice' },
  say: { fr: 'Thomas', en: 'Samantha' },
};

function makeDependencies(overrides: Partial<VoiceDependencies> = {}): VoiceDependencies {
  const signal = new AbortController().signal;
  return {
    phonon: {
      url: SETTINGS.phononUrl,
      voices: SETTINGS.phonon,
      limits: makeVoiceLimits(MAC),
      signal,
    },
    gradiumKey: 'a-key-that-the-test-made-up',
    limits: makeVoiceLimits(MAC),
    tempDir: '/nowhere',
    signal,
    ...overrides,
  };
}

describe('the voice chain, in the order of the settings, which beni-voice and the command that measures share', () => {
  it('has each voice that the order names, in its order', () => {
    const voices = makeVoices(SETTINGS, makeDependencies());

    expect(voices.map((voice) => voice.name)).toEqual(['phonon', 'gradium', 'say']);
  });

  it('follows the order of the settings, not a fixed one', () => {
    const voices = makeVoices({ ...SETTINGS, order: ['say', 'phonon'] }, makeDependencies());

    expect(voices.map((voice) => voice.name)).toEqual(['say', 'phonon']);
  });

  it('leaves Phonon out when it cannot speak, and Gradium out when it has no key', () => {
    const voices = makeVoices(SETTINGS, makeDependencies({ phonon: null, gradiumKey: null }));

    expect(voices.map((voice) => voice.name)).toEqual(['say']);
  });

  it('has no voice when the order names only voices that are left out', () => {
    const voices = makeVoices(
      { ...SETTINGS, order: ['phonon', 'gradium'] },
      makeDependencies({ phonon: null, gradiumKey: null }),
    );

    expect(voices).toEqual([]);
  });
});

describe('what Phonon and Gradium may take', () => {
  it('lets the Mac speak a whole answer for as long as it takes, as it plays the audio as it comes', () => {
    expect(makeVoiceLimits(MAC)).toEqual({
      firstSamplesLimitMs: 2_000,
      pieceGapLimitMs: 2_000,
      wholeLimitMs: null,
    });
  });

  it('gives the robot 10 s to render the whole audio of an answer, which it speaks once rendered', () => {
    expect(makeVoiceLimits(ROBOT_BODY)).toEqual({
      firstSamplesLimitMs: 2_000,
      pieceGapLimitMs: 2_000,
      wholeLimitMs: 10_000,
    });
  });

  it('lets the robot speak a whole answer for as long as it takes when its speaker says the audio as it comes, with the 2 s for the first samples and between pieces that the Mac has', () => {
    expect(makeVoiceLimits(ROBOT_SPEAKER)).toEqual(makeVoiceLimits(MAC));
    expect(makeVoiceLimits(ROBOT_SPEAKER)).toEqual({
      firstSamplesLimitMs: 2_000,
      pieceGapLimitMs: 2_000,
      wholeLimitMs: null,
    });
  });
});

describe('what the presenter can do about each thing that keeps Phonon from speaking', () => {
  it('has a remedy for each, which names the script or the setting that fixes it', () => {
    expect(Object.keys(PHONON_FIXES).sort()).toEqual([
      'cannot speak',
      'language',
      'no answer',
      'not phonon',
    ]);
    expect(PHONON_FIXES['no answer']).toContain('scripts/phonon.sh start');
    expect(PHONON_FIXES.language).toContain('BENI_VOICES=gradium,say');
  });
});

const STARTUP_SETTINGS: VoiceStartupSettings = {
  voices: SETTINGS,
  language: 'fr',
  output: MAC,
};

const GRADIUM_KEY_FIX = describeHowToAddKey(GRADIUM_API_KEY_ITEM);

/** The ports of the startup, which a test scripts and reads back what the startup did with. */
function makeStartupPorts(overrides: Partial<VoiceStartupPorts> = {}): {
  readonly ports: VoiceStartupPorts;
  readonly notices: string[];
  readonly keysAskedFor: string[];
  readonly phononChecks: number[];
  readonly tempDirs: string[];
} {
  const notices: string[] = [];
  const keysAskedFor: string[] = [];
  const phononChecks: number[] = [];
  const tempDirs: string[] = [];
  const ports: VoiceStartupPorts = {
    fetchKey: (item) => {
      keysAskedFor.push(item.account);
      return Promise.resolve({ ok: true, secret: 'a-key-that-the-test-made-up' });
    },
    fetchPhononProblem: () => {
      phononChecks.push(phononChecks.length + 1);
      return Promise.resolve(null);
    },
    tell: (notice) => {
      notices.push(notice);
    },
    makeTempDir: () => {
      tempDirs.push('/nowhere');
      return '/nowhere';
    },
    ...overrides,
  };
  return { ports, notices, keysAskedFor, phononChecks, tempDirs };
}

describe('the start of the voice chain, which beni-voice and the command that measures share', () => {
  it('has each voice of the order once Gradium has its key and Phonon speaks, and tells nothing', async () => {
    const { ports, notices, keysAskedFor, phononChecks } = makeStartupPorts();

    const started = await startVoices(STARTUP_SETTINGS, new AbortController().signal, ports);

    expect(started?.voices.map((voice) => voice.name)).toEqual(['phonon', 'gradium', 'say']);
    expect(started?.remedies).toEqual([]);
    expect(notices).toEqual([]);
    expect(keysAskedFor).toEqual(['gradium.ai']);
    expect(phononChecks).toHaveLength(1);
  });

  it('leaves Gradium out, and tells why and how to bring it back, when its key cannot be read from the Keychain', async () => {
    const { ports, notices } = makeStartupPorts({
      fetchKey: () => Promise.resolve({ ok: false, error: 'the item could not be found' }),
    });

    const started = await startVoices(STARTUP_SETTINGS, new AbortController().signal, ports);

    expect(started?.voices.map((voice) => voice.name)).toEqual(['phonon', 'say']);
    expect(started?.remedies).toEqual([`Gradium: ${GRADIUM_KEY_FIX}`]);
    expect(notices).toEqual([
      'Gradium is off, as its key could not be read from the Keychain: the item could not be found\n' +
        `${GRADIUM_KEY_FIX}\n`,
    ]);
  });

  it('leaves Phonon out, and tells why and how to bring it back, when it cannot speak', async () => {
    const problem: PhononProblem = {
      kind: 'no answer',
      reason: 'its server at http://127.0.0.1:8880/v1 did not answer: fetch failed',
    };
    const { ports, notices } = makeStartupPorts({
      fetchPhononProblem: () => Promise.resolve(problem),
    });

    const started = await startVoices(STARTUP_SETTINGS, new AbortController().signal, ports);

    expect(started?.voices.map((voice) => voice.name)).toEqual(['gradium', 'say']);
    expect(started?.remedies).toEqual([`Phonon: ${PHONON_FIXES['no answer']}`]);
    expect(notices).toEqual([
      `Phonon is off, as ${problem.reason}.\n${PHONON_FIXES['no answer']}\n`,
    ]);
  });

  it('has no voice, and the way to bring back each, Gradium first, when each voice of the order is off', async () => {
    const { ports, notices } = makeStartupPorts({
      fetchKey: () => Promise.resolve({ ok: false, error: 'no key' }),
      fetchPhononProblem: () => Promise.resolve({ kind: 'language', reason: 'it speaks French' }),
    });

    const started = await startVoices(
      { ...STARTUP_SETTINGS, voices: { ...SETTINGS, order: ['phonon', 'gradium'] } },
      new AbortController().signal,
      ports,
    );

    expect(started?.voices).toEqual([]);
    expect(started?.remedies).toEqual([
      `Gradium: ${GRADIUM_KEY_FIX}`,
      `Phonon: ${PHONON_FIXES.language}`,
    ]);
    expect(notices).toHaveLength(2);
  });

  it('asks for no key and checks no server of a voice that the order leaves out', async () => {
    const { ports, keysAskedFor, phononChecks } = makeStartupPorts();

    const started = await startVoices(
      { ...STARTUP_SETTINGS, voices: { ...SETTINGS, order: ['say'] } },
      new AbortController().signal,
      ports,
    );

    expect(started?.voices.map((voice) => voice.name)).toEqual(['say']);
    expect(keysAskedFor).toEqual([]);
    expect(phononChecks).toEqual([]);
  });

  it('makes the folder of the voice that says once, after the checks', async () => {
    const { ports, tempDirs } = makeStartupPorts();

    await startVoices(STARTUP_SETTINGS, new AbortController().signal, ports);

    expect(tempDirs).toHaveLength(1);
  });

  it('is given up, with nothing told and no folder made, when the signal aborts as the key is read', async () => {
    const quit = new AbortController();
    const { ports, notices, phononChecks, tempDirs } = makeStartupPorts({
      fetchKey: () => {
        quit.abort();
        return Promise.resolve({ ok: false, error: 'the read was aborted' });
      },
    });

    const started = await startVoices(STARTUP_SETTINGS, quit.signal, ports);

    expect(started).toBeNull();
    expect(notices).toEqual([]);
    expect(phononChecks).toEqual([]);
    expect(tempDirs).toEqual([]);
  });

  it('is given up, with the notice of Gradium told and none of Phonon, when the signal aborts as Phonon is checked', async () => {
    const quit = new AbortController();
    const { ports, notices, tempDirs } = makeStartupPorts({
      fetchKey: () => Promise.resolve({ ok: false, error: 'no key' }),
      fetchPhononProblem: () => {
        quit.abort();
        return Promise.resolve({ kind: 'no answer', reason: 'the check was aborted' });
      },
    });

    const started = await startVoices(STARTUP_SETTINGS, quit.signal, ports);

    expect(started).toBeNull();
    expect(notices).toEqual([
      expect.stringContaining('Gradium is off, as its key could not be read from the Keychain'),
    ]);
    expect(tempDirs).toEqual([]);
  });

  it('limits the voices as the output does', async () => {
    const seen: (number | null)[] = [];
    const { ports } = makeStartupPorts({
      fetchPhononProblem: (options) => {
        seen.push(options.limits.wholeLimitMs);
        return Promise.resolve(null);
      },
    });

    await startVoices(
      { ...STARTUP_SETTINGS, output: ROBOT_BODY },
      new AbortController().signal,
      ports,
    );

    expect(seen).toEqual([10_000]);
  });

  it('puts no limit on the whole of a voice when the robot says the audio as it comes', async () => {
    const seen: (number | null)[] = [];
    const { ports } = makeStartupPorts({
      fetchPhononProblem: (options) => {
        seen.push(options.limits.wholeLimitMs);
        return Promise.resolve(null);
      },
    });

    await startVoices(
      { ...STARTUP_SETTINGS, output: ROBOT_SPEAKER },
      new AbortController().signal,
      ports,
    );

    expect(seen).toEqual([null]);
  });
});
