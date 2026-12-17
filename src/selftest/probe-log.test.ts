import { describe, expect, it } from 'vitest';

import {
  formatLogRound,
  formatLogStart,
  parseProbeLog,
  type ProbeLogStart,
  type ProbeRound,
} from './probe-log.ts';

const START: ProbeLogStart = {
  startedAt: 1_000,
  intervalMs: 5_000,
  timeoutMs: 5_000,
  services: [
    { id: 'llm', label: "the language model's gateway" },
    { id: 'calendar', label: 'Twake Calendar' },
  ],
  notes: ['Twake Chat is not probed: its address is not a web address.'],
};

const FIRST_ROUND: ProbeRound = {
  at: 2_000,
  load: 8.75,
  probes: [
    { id: 'llm', status: 401, error: null },
    { id: 'calendar', status: null, error: 'timeout' },
  ],
};

const SECOND_ROUND: ProbeRound = {
  at: 7_000,
  load: 9.5,
  probes: [
    { id: 'llm', status: 401, error: null },
    { id: 'calendar', status: 401, error: null },
  ],
};

describe('a log of probes', () => {
  it('is read back as it was written, line by line', () => {
    const text = formatLogStart(START) + formatLogRound(FIRST_ROUND) + formatLogRound(SECOND_ROUND);

    expect(parseProbeLog(text)).toEqual({ ...START, rounds: [FIRST_ROUND, SECOND_ROUND] });
  });

  it('holds one line for each start and each round', () => {
    const text = formatLogStart(START) + formatLogRound(FIRST_ROUND);

    expect(text.split('\n')).toHaveLength(3);
    expect(text.endsWith('\n')).toBe(true);
  });

  it('is read without the last line, when it was cut short', () => {
    const cut = formatLogRound(SECOND_ROUND).slice(0, 30);
    const text = formatLogStart(START) + formatLogRound(FIRST_ROUND) + cut;

    expect(parseProbeLog(text)).toEqual({ ...START, rounds: [FIRST_ROUND] });
  });

  it('is read without a line that is neither a start nor a round', () => {
    const text = [
      formatLogStart(START),
      '\n',
      'not JSON\n',
      '[1, 2]\n',
      '{"kind":"other"}\n',
      '{"kind":"round","at":"noon","load":1,"probes":[]}\n',
      formatLogRound(FIRST_ROUND),
    ].join('');

    expect(parseProbeLog(text)).toEqual({ ...START, rounds: [FIRST_ROUND] });
  });

  it('keeps the first start, when a second one follows', () => {
    const second: ProbeLogStart = { ...START, startedAt: 9_000, services: [] };

    const log = parseProbeLog(formatLogStart(START) + formatLogStart(second));

    expect(log?.startedAt).toBe(1_000);
    expect(log?.services).toHaveLength(2);
  });

  it('is left out of a log that holds no start', () => {
    expect(parseProbeLog(formatLogRound(FIRST_ROUND))).toBeNull();
    expect(parseProbeLog('')).toBeNull();
  });

  it('may hold no round at all', () => {
    expect(parseProbeLog(formatLogStart(START))).toEqual({ ...START, rounds: [] });
  });

  it('is read without a probe that names no service, and a status that is not a number', () => {
    const text =
      formatLogStart(START) +
      '{"kind":"round","at":2000,"load":1,"probes":[{"status":200},{"id":"llm","status":"200"}]}\n';

    expect(parseProbeLog(text)?.rounds).toEqual([
      { at: 2_000, load: 1, probes: [{ id: 'llm', status: null, error: null }] },
    ]);
  });

  it('is read without a service that has no label, and a note that is not text', () => {
    const text =
      '{"kind":"start","startedAt":1000,"intervalMs":5000,"timeoutMs":5000,' +
      '"services":[{"id":"llm"},{"id":"mail","label":"Twake Mail"},"web"],' +
      '"notes":["one",2,null]}\n';

    expect(parseProbeLog(text)).toEqual({
      startedAt: 1_000,
      intervalMs: 5_000,
      timeoutMs: 5_000,
      services: [{ id: 'mail', label: 'Twake Mail' }],
      notes: ['one'],
      rounds: [],
    });
  });

  it('holds no list, and so nothing of one, when a start gives something else', () => {
    const text =
      '{"kind":"start","startedAt":1000,"intervalMs":5000,"timeoutMs":5000,"services":"all","notes":{}}\n';

    expect(parseProbeLog(text)?.services).toEqual([]);
    expect(parseProbeLog(text)?.notes).toEqual([]);
  });
});
