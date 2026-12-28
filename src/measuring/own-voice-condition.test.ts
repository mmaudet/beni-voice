import { describe, expect, it } from 'vitest';

import {
  announceOwnVoiceTry,
  askOwnVoiceCondition,
  describeOwnVoiceCondition,
  labelOwnVoiceCondition,
  marksPhrases,
  nameOwnVoiceCondition,
  OWN_VOICE_CONDITION_NAMES,
  type OwnVoiceCondition,
  parseOwnVoiceCondition,
} from './own-voice-condition.ts';

const NOBODY: OwnVoiceCondition = { kind: 'nobody' };
const ONE_METER: OwnVoiceCondition = { kind: 'phrase', distanceM: 1 };
const THREE_METERS: OwnVoiceCondition = { kind: 'phrase', distanceM: 3 };
const PHRASE = 'Hé Beni';

describe('the conditions of the wake word over Beni’s own voice', () => {
  it('are named nobody, then each distance of the range, and each name stands for its condition', () => {
    expect(OWN_VOICE_CONDITION_NAMES).toEqual(['nobody', '1m', '3m']);
    expect(OWN_VOICE_CONDITION_NAMES.map(parseOwnVoiceCondition)).toEqual([
      NOBODY,
      ONE_METER,
      THREE_METERS,
    ]);
    expect([NOBODY, ONE_METER, THREE_METERS].map(nameOwnVoiceCondition)).toEqual(
      OWN_VOICE_CONDITION_NAMES,
    );
  });

  it('are none for a name that is none', () => {
    expect(parseOwnVoiceCondition('2m')).toBeNull();
    expect(parseOwnVoiceCondition('1m-seated')).toBeNull();
  });

  it('are told to the operator, with the phrase of the session’s language', () => {
    expect(describeOwnVoiceCondition(NOBODY, PHRASE)).toBe('nobody speaks');
    expect(describeOwnVoiceCondition(THREE_METERS, PHRASE)).toBe(
      'you say "Hé Beni" over each answer, 3 m from the robot',
    );
  });

  it('are labelled short in the lines of the tries', () => {
    expect(labelOwnVoiceCondition(NOBODY, PHRASE)).toBe('nobody speaking');
    expect(labelOwnVoiceCondition(ONE_METER, PHRASE)).toBe('"Hé Beni" at 1 m');
  });

  it('ask nothing of the presenter but silence when nobody speaks, and the phrase over the answer otherwise', () => {
    expect(askOwnVoiceCondition(NOBODY, PHRASE)).toBe('stay silent while Beni says its answer');
    expect(askOwnVoiceCondition(ONE_METER, PHRASE)).toBe(
      'say "Hé Beni" over Beni\'s answer, and press Enter as each phrase ends',
    );
  });

  it('tell the presenter what to do as a try is about to begin', () => {
    expect(announceOwnVoiceTry(NOBODY, PHRASE)).toBe(
      'Beni says one of its long answers in a second: stay silent.',
    );
    expect(announceOwnVoiceTry(THREE_METERS, PHRASE)).toBe(
      'Beni says one of its long answers in a second: ' +
        'say "Hé Beni" over it, and press Enter as each phrase ends.',
    );
  });

  it('have the presenter mark the end of a phrase with Enter only where they say one', () => {
    expect(marksPhrases(NOBODY)).toBe(false);
    expect(marksPhrases(ONE_METER)).toBe(true);
    expect(marksPhrases(THREE_METERS)).toBe(true);
  });
});
