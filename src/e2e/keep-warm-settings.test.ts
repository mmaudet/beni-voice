import { describe, expect, it } from 'vitest';

import { computeTimeLimitMs, parseKeepWarmSettings } from './keep-warm-settings.ts';

const IDLE_MS_REFUSAL =
  'BENI_KEEP_WARM_IDLE_MS must be a whole number of milliseconds from 1 to 86400000, not ';
const QUESTIONS_REFUSAL =
  'BENI_KEEP_WARM_QUESTIONS must be a whole number of questions from 1 to 3, not ';
// What a refusal leaves for the time limit, for a test that has three questions.
const DEFAULT_SETTINGS = { idleMs: 15000, questionCount: 3 };

describe('the settings of the keep-warm test that the environment gives', () => {
  it('keeps a pause of 15 s and all the questions when it gives nothing', () => {
    expect(parseKeepWarmSettings({}, 3)).toEqual({
      ok: true,
      settings: { idleMs: 15000, questionCount: 3 },
    });
  });

  it('keeps as many questions as the test has, whatever that number is', () => {
    expect(parseKeepWarmSettings({}, 5)).toEqual({
      ok: true,
      settings: { idleMs: 15000, questionCount: 5 },
    });
  });

  it('takes the pause and the number of questions that it gives', () => {
    const env = { BENI_KEEP_WARM_IDLE_MS: '600000', BENI_KEEP_WARM_QUESTIONS: '1' };

    expect(parseKeepWarmSettings(env, 3)).toEqual({
      ok: true,
      settings: { idleMs: 600000, questionCount: 1 },
    });
  });

  it('takes the pause alone and keeps all the questions', () => {
    expect(parseKeepWarmSettings({ BENI_KEEP_WARM_IDLE_MS: '90000' }, 3)).toEqual({
      ok: true,
      settings: { idleMs: 90000, questionCount: 3 },
    });
  });

  it('takes the number of questions alone and keeps the pause of 15 s', () => {
    expect(parseKeepWarmSettings({ BENI_KEEP_WARM_QUESTIONS: '2' }, 3)).toEqual({
      ok: true,
      settings: { idleMs: 15000, questionCount: 2 },
    });
  });

  it('takes a pause of 1 ms and of a day, and 1 question and all of them', () => {
    expect(parseKeepWarmSettings({ BENI_KEEP_WARM_IDLE_MS: '1' }, 3)).toEqual({
      ok: true,
      settings: { idleMs: 1, questionCount: 3 },
    });
    expect(parseKeepWarmSettings({ BENI_KEEP_WARM_IDLE_MS: '86400000' }, 3)).toEqual({
      ok: true,
      settings: { idleMs: 86400000, questionCount: 3 },
    });
    expect(parseKeepWarmSettings({ BENI_KEEP_WARM_QUESTIONS: '1' }, 3)).toEqual({
      ok: true,
      settings: { idleMs: 15000, questionCount: 1 },
    });
    expect(parseKeepWarmSettings({ BENI_KEEP_WARM_QUESTIONS: '3' }, 3)).toEqual({
      ok: true,
      settings: { idleMs: 15000, questionCount: 3 },
    });
  });

  it('reads no other variable', () => {
    const env = {
      BENI_KEEP_WARM_IDLE: '600000',
      BENI_KEEP_WARM_QUESTION: '1',
      BENI_TRANSCRIPTION_URL: 'http://127.0.0.1:18785',
    };

    expect(parseKeepWarmSettings(env, 3)).toEqual({
      ok: true,
      settings: { idleMs: 15000, questionCount: 3 },
    });
  });

  it.each([
    ['0', '"0"'],
    ['-15000', '"-15000"'],
    ['1.5', '"1.5"'],
    ['15000.0', '"15000.0"'],
    ['1e3', '"1e3"'],
    ['0x10', '"0x10"'],
    ['+15000', '"+15000"'],
    [' 15000', '" 15000"'],
    ['15000 ', '"15000 "'],
    ['15 s', '"15 s"'],
    ['', '""'],
    ['86400001', '"86400001"'],
    ['99999999999999999999', '"99999999999999999999"'],
  ])('refuses %j as the pause, and names the variable, the value and the most', (value, shown) => {
    expect(parseKeepWarmSettings({ BENI_KEEP_WARM_IDLE_MS: value }, 3)).toEqual({
      ok: false,
      settings: DEFAULT_SETTINGS,
      errors: [`${IDLE_MS_REFUSAL}${shown}`],
    });
  });

  it.each([
    ['0', '"0"'],
    ['4', '"4"'],
    ['-1', '"-1"'],
    ['1.0', '"1.0"'],
    ['1e0', '"1e0"'],
    ['all', '"all"'],
    ['', '""'],
    ['03 ', '"03 "'],
    ['99999999999999999999', '"99999999999999999999"'],
  ])(
    'refuses %j as the number of questions, and names the variable, the value and the most',
    (value, shown) => {
      expect(parseKeepWarmSettings({ BENI_KEEP_WARM_QUESTIONS: value }, 3)).toEqual({
        ok: false,
        settings: DEFAULT_SETTINGS,
        errors: [`${QUESTIONS_REFUSAL}${shown}`],
      });
    },
  );

  it('gives the most that the pause allows in a message that is pinned word for word', () => {
    expect(parseKeepWarmSettings({ BENI_KEEP_WARM_IDLE_MS: '10 minutes' }, 3)).toEqual({
      ok: false,
      settings: DEFAULT_SETTINGS,
      errors: [
        'BENI_KEEP_WARM_IDLE_MS must be a whole number of milliseconds from 1 to 86400000, not "10 minutes"',
      ],
    });
  });

  it('gives the most that the number of questions allows in a message that is pinned word for word', () => {
    expect(parseKeepWarmSettings({ BENI_KEEP_WARM_QUESTIONS: '4' }, 3)).toEqual({
      ok: false,
      settings: DEFAULT_SETTINGS,
      errors: ['BENI_KEEP_WARM_QUESTIONS must be a whole number of questions from 1 to 3, not "4"'],
    });
  });

  it('allows as many questions as the test has, and no more', () => {
    expect(parseKeepWarmSettings({ BENI_KEEP_WARM_QUESTIONS: '5' }, 5)).toEqual({
      ok: true,
      settings: { idleMs: 15000, questionCount: 5 },
    });
    expect(parseKeepWarmSettings({ BENI_KEEP_WARM_QUESTIONS: '6' }, 5)).toEqual({
      ok: false,
      settings: { idleMs: 15000, questionCount: 5 },
      errors: ['BENI_KEEP_WARM_QUESTIONS must be a whole number of questions from 1 to 5, not "6"'],
    });
  });

  it('tells each variable that it refuses, the pause first', () => {
    const env = { BENI_KEEP_WARM_IDLE_MS: '0', BENI_KEEP_WARM_QUESTIONS: '7' };

    expect(parseKeepWarmSettings(env, 3)).toEqual({
      ok: false,
      settings: DEFAULT_SETTINGS,
      errors: [`${IDLE_MS_REFUSAL}"0"`, `${QUESTIONS_REFUSAL}"7"`],
    });
  });

  it('tells the variable that it refuses when the other one is fine', () => {
    const env = { BENI_KEEP_WARM_IDLE_MS: '600000', BENI_KEEP_WARM_QUESTIONS: '7' };

    expect(parseKeepWarmSettings(env, 3)).toEqual({
      ok: false,
      settings: DEFAULT_SETTINGS,
      errors: [`${QUESTIONS_REFUSAL}"7"`],
    });
  });

  it('leaves the defaults of both settings when it refuses one, the questions as many as the test has', () => {
    const env = { BENI_KEEP_WARM_IDLE_MS: 'oops', BENI_KEEP_WARM_QUESTIONS: '2' };

    expect(parseKeepWarmSettings(env, 5)).toEqual({
      ok: false,
      settings: { idleMs: 15000, questionCount: 5 },
      errors: [
        'BENI_KEEP_WARM_IDLE_MS must be a whole number of milliseconds from 1 to 86400000, not "oops"',
      ],
    });
  });
});

describe('the time limit of the keep-warm test', () => {
  it('is 85 s for the pauses of 15 s and the three questions that the self-test runs', () => {
    // 3 pauses of 15 s, 10 s to say the three questions, and a margin of 30 s.
    expect(computeTimeLimitMs(15000, [2100, 3300, 4600])).toBe(85000);
  });

  it('holds the pause and the speech of the one question that a pause of 10 minutes is asked', () => {
    // A pause of 600 s, 2.1 s to say the question, and a margin of 30 s.
    expect(computeTimeLimitMs(600000, [2100])).toBe(632100);
  });

  it('holds one pause and one speech for each question that is asked', () => {
    // 2 pauses of 15 s, 5.4 s to say the two questions, and a margin of 30 s.
    expect(computeTimeLimitMs(15000, [2100, 3300])).toBe(65400);
  });
});
