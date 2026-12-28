import { describe, expect, it } from 'vitest';

import { SESSION_LANGUAGES } from '../conversation/language.ts';
import {
  computeSpokenAnswer,
  computeTextLength,
  SPOKEN_LIMITS,
} from '../conversation/spoken-answer.ts';
import { ANSWER_TEXTS } from './answer-texts.ts';

// The answers that the measurement of the wake word over Beni's own voice has Beni say are the
// longest that it gives: three sentences, and as near the 200 characters as a sentence of each
// reads. They say nothing of anyone, and none says Beni's name or the wake phrase, so that what the
// wake word scores over them is Beni's voice, and not the name.

describe.each(SESSION_LANGUAGES)('the fixed answers in %s', (language) => {
  const texts = ANSWER_TEXTS[language];

  it('are five, none said twice', () => {
    expect(texts).toHaveLength(5);
    expect(new Set(texts).size).toBe(5);
  });

  it.each(texts)('is as long as Beni gives, and is said whole: %s', (text) => {
    expect(computeTextLength(text).sentences).toBe(SPOKEN_LIMITS.sentences);
    expect(text.length).toBeLessThanOrEqual(SPOKEN_LIMITS.characters);
    expect(computeSpokenAnswer(text)).toEqual({ text, leftOut: null });
  });

  it.each(texts)('is long, 160 characters or more: %s', (text) => {
    expect(text.length).toBeGreaterThanOrEqual(160);
  });

  it.each(texts)('does not say the name that wakes Beni: %s', (text) => {
    expect(text).not.toMatch(/b[eé]ni/iu);
  });
});
