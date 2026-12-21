import { describe, expect, it } from 'vitest';

import type { VoiceSettings } from './config.ts';
import { makeVoiceLimits, makeVoices, PHONON_FIXES, type VoiceDependencies } from './voices.ts';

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
      limits: makeVoiceLimits('mac'),
      signal,
    },
    gradiumKey: 'a-key-that-the-test-made-up',
    limits: makeVoiceLimits('mac'),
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
    expect(makeVoiceLimits('mac')).toEqual({
      firstSamplesLimitMs: 2_000,
      pieceGapLimitMs: 2_000,
      wholeLimitMs: null,
    });
  });

  it('gives the robot 10 s to render the whole audio of an answer, which it speaks once rendered', () => {
    expect(makeVoiceLimits('robot')).toEqual({
      firstSamplesLimitMs: 2_000,
      pieceGapLimitMs: 2_000,
      wholeLimitMs: 10_000,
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
