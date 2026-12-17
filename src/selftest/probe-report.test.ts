import { describe, expect, it } from 'vitest';

import type { LoggedService, ProbeLog, ProbeResult, ProbeRound } from './probe-log.ts';
import {
  findOutages,
  formatClock,
  formatProbeReport,
  isDown,
  summarizeLoad,
} from './probe-report.ts';

const GATEWAY: LoggedService = { id: 'llm', label: "the language model's gateway" };
const CALENDAR: LoggedService = { id: 'calendar', label: 'Twake Calendar' };
const GRADIUM: LoggedService = { id: 'gradium', label: 'Gradium' };

/** A time of day on 2026-12-17, in the zone that the tests run in, which the report shows as is. */
function at(hours: number, minutes: number, seconds: number): number {
  return new Date(2026, 11, 17, hours, minutes, seconds).getTime();
}

/** What each service gave: a status, or the reason why it gave none. */
type Answers = Readonly<Record<string, number | string>>;

function makeRound(time: number, load: number, answers: Answers): ProbeRound {
  return {
    at: time,
    load,
    probes: Object.entries(answers).map(([id, answer]) =>
      typeof answer === 'number'
        ? { id, status: answer, error: null }
        : { id, status: null, error: answer },
    ),
  };
}

/** Rounds five seconds apart, from 13:21:07, with the load that each one reads. */
function makeRounds(steps: readonly (readonly [number, Answers])[]): ProbeRound[] {
  return steps.map(([load, answers], index) => makeRound(at(13, 21, 7 + 5 * index), load, answers));
}

function makeLog(
  services: readonly LoggedService[],
  rounds: readonly ProbeRound[],
  notes: readonly string[] = [],
): ProbeLog {
  return { startedAt: at(13, 21, 6), intervalMs: 5_000, timeoutMs: 5_000, services, notes, rounds };
}

const UP = { llm: 401, calendar: 401, gradium: 307 };

describe('a service that is down for the tests', () => {
  const probe = (status: number | null): ProbeResult => ({ id: 'llm', status, error: null });

  it.each([null, 500, 502, 503, 504, 599])('is one that gave %s', (status) => {
    expect(isDown(probe(status))).toBe(true);
  });

  it.each([200, 204, 307, 401, 403, 404, 429, 499])(
    'is not one that answered with %i, whatever it says',
    (status) => {
      expect(isDown(probe(status))).toBe(false);
    },
  );
});

describe('the outages of a log', () => {
  it('are none when every service answered in every round, whatever the status', () => {
    const log = makeLog(
      [GATEWAY, CALENDAR, GRADIUM],
      makeRounds([
        [1, UP],
        [1, { llm: 404, calendar: 403, gradium: 200 }],
        [1, UP],
      ]),
    );

    expect(findOutages(log)).toEqual([]);
  });

  it('begin at the first probe that failed, end at the last one, and say when it answered again', () => {
    const log = makeLog(
      [GATEWAY],
      makeRounds([
        [1, { llm: 401 }],
        [1, { llm: 'timeout' }],
        [1, { llm: 'timeout' }],
        [1, { llm: 'ENOTFOUND' }],
        [1, { llm: 401 }],
      ]),
    );

    expect(findOutages(log)).toEqual([
      {
        service: GATEWAY,
        from: at(13, 21, 12),
        to: at(13, 21, 22),
        probes: 3,
        reasons: ['no answer in 5 s', 'ENOTFOUND'],
        backAt: at(13, 21, 27),
      },
    ]);
  });

  it('may be a single probe', () => {
    const log = makeLog(
      [CALENDAR],
      makeRounds([
        [1, { calendar: 401 }],
        [1, { calendar: 'ECONNRESET' }],
        [1, { calendar: 401 }],
      ]),
    );

    expect(findOutages(log)).toEqual([
      {
        service: CALENDAR,
        from: at(13, 21, 12),
        to: at(13, 21, 12),
        probes: 1,
        reasons: ['ECONNRESET'],
        backAt: at(13, 21, 17),
      },
    ]);
  });

  it('have no end when the service is still down in the last round', () => {
    const log = makeLog(
      [GRADIUM],
      makeRounds([
        [1, { gradium: 307 }],
        [1, { gradium: 'timeout' }],
        [1, { gradium: 'timeout' }],
      ]),
    );

    expect(findOutages(log)).toEqual([
      {
        service: GRADIUM,
        from: at(13, 21, 12),
        to: at(13, 21, 17),
        probes: 2,
        reasons: ['no answer in 5 s'],
        backAt: null,
      },
    ]);
  });

  it('are two, when a service answers between two failures', () => {
    const log = makeLog(
      [GATEWAY],
      makeRounds([
        [1, { llm: 'timeout' }],
        [1, { llm: 401 }],
        [1, { llm: 'timeout' }],
        [1, { llm: 'timeout' }],
      ]),
    );

    const outages = findOutages(log);

    expect(outages.map(({ from, to, probes, backAt }) => ({ from, to, probes, backAt }))).toEqual([
      { from: at(13, 21, 7), to: at(13, 21, 7), probes: 1, backAt: at(13, 21, 12) },
      { from: at(13, 21, 17), to: at(13, 21, 22), probes: 2, backAt: null },
    ]);
  });

  it('count a status of 500 or more as a failure, with its status for the reason', () => {
    const log = makeLog(
      [GATEWAY],
      makeRounds([
        [1, { llm: 401 }],
        [1, { llm: 503 }],
        [1, { llm: 502 }],
        [1, { llm: 429 }],
      ]),
    );

    expect(findOutages(log)).toEqual([
      {
        service: GATEWAY,
        from: at(13, 21, 12),
        to: at(13, 21, 17),
        probes: 2,
        reasons: ['HTTP 503', 'HTTP 502'],
        backAt: at(13, 21, 22),
      },
    ]);
  });

  it('come the first to begin first, and in the order of the services when they began together', () => {
    const log = makeLog(
      [GATEWAY, CALENDAR, GRADIUM],
      makeRounds([
        [1, UP],
        [1, { ...UP, calendar: 'timeout', gradium: 'timeout' }],
        [1, { ...UP, llm: 'timeout', calendar: 'timeout', gradium: 'timeout' }],
        [1, UP],
      ]),
    );

    expect(findOutages(log).map((outage) => outage.service.id)).toEqual([
      'calendar',
      'gradium',
      'llm',
    ]);
  });

  it('go on across a round that did not ask the service', () => {
    const log = makeLog(
      [GATEWAY, CALENDAR],
      makeRounds([
        [1, { llm: 401, calendar: 'timeout' }],
        [1, { llm: 401 }],
        [1, { llm: 401, calendar: 'timeout' }],
      ]),
    );

    expect(findOutages(log).map(({ service, probes }) => [service.id, probes])).toEqual([
      ['calendar', 2],
    ]);
  });
});

describe('the load of the Mac over a log', () => {
  it('has its peak, when the peak was read, and its mean', () => {
    const rounds = makeRounds([
      [8.75, UP],
      [11.08, UP],
      [8.2, UP],
      [11.08, UP],
    ]);

    expect(summarizeLoad(rounds)).toEqual({
      samples: 4,
      peak: 11.08,
      peakAt: at(13, 21, 12),
      mean: (8.75 + 11.08 + 8.2 + 11.08) / 4,
    });
  });

  it('is none when no round was made', () => {
    expect(summarizeLoad([])).toBeNull();
  });
});

describe('the time of day', () => {
  it('has two digits for the hours, the minutes and the seconds', () => {
    expect(formatClock(at(9, 5, 3))).toBe('09:05:03');
    expect(formatClock(at(13, 21, 7))).toBe('13:21:07');
  });
});

describe('the report of a log', () => {
  const REPORTED_AT = at(13, 29, 41);

  it('gives the rounds, each outage and the load, with the notes of the services left out', () => {
    const log = makeLog(
      [GATEWAY, CALENDAR, GRADIUM],
      makeRounds([
        [8.75, UP],
        [9.1, { ...UP, llm: 'timeout' }],
        [11.08, { ...UP, llm: 'ENOTFOUND', gradium: 503 }],
        [8.2, UP],
      ]),
      ['Twake Chat is not probed: its address is not a web address.'],
    );

    expect(formatProbeReport(log, REPORTED_AT)).toEqual([
      '13:29:41 PROBES 4 rounds of 3 services, from 13:21:07 to 13:21:22, one every 5 s',
      '13:29:41 PROBES Twake Chat is not probed: its address is not a web address.',
      '         time       load  llm        calendar  gradium',
      '         13:21:07   8.75  401        401       307',
      '         13:21:12   9.10  timeout    401       307',
      '         13:21:17  11.08  ENOTFOUND  401       503',
      '         13:21:22   8.20  401        401       307',
      "13:29:41 OUTAGE the language model's gateway: 2 probes failed from 13:21:12 to 13:21:17 (no answer in 5 s, ENOTFOUND), back at 13:21:22",
      '13:29:41 OUTAGE Gradium: 1 probe failed at 13:21:17 (HTTP 503), back at 13:21:22',
      '13:29:41 LOAD of the Mac, as its 1-minute average: peak 11.08 at 13:21:17, mean 9.28 over 4 samples',
    ]);
  });

  it('says that no service went down, when none did', () => {
    const log = makeLog(
      [GATEWAY, CALENDAR, GRADIUM],
      makeRounds([
        [2, UP],
        [3, UP],
      ]),
    );

    expect(formatProbeReport(log, REPORTED_AT)).toEqual([
      '13:29:41 PROBES 2 rounds of 3 services, from 13:21:07 to 13:21:12, one every 5 s',
      '         time      load  llm  calendar  gradium',
      '         13:21:07  2.00  401  401       307',
      '         13:21:12  3.00  401  401       307',
      '13:29:41 PROBES no outage: each service answered in every round',
      '13:29:41 LOAD of the Mac, as its 1-minute average: peak 3.00 at 13:21:12, mean 2.50 over 2 samples',
    ]);
  });

  it('says that an outage is still going on at the last round', () => {
    const log = makeLog(
      [GRADIUM],
      makeRounds([
        [1, { gradium: 307 }],
        [1, { gradium: 'timeout' }],
      ]),
    );

    expect(formatProbeReport(log, REPORTED_AT)).toContain(
      '13:29:41 OUTAGE Gradium: 1 probe failed at 13:21:12 (no answer in 5 s), still down at the last round',
    );
  });

  it('shows a dash for a service that a round did not ask', () => {
    const log = makeLog([GATEWAY, CALENDAR], makeRounds([[1, { llm: 401 }]]));

    expect(formatProbeReport(log, REPORTED_AT)).toContain('         13:21:07  1.00  401  -');
  });

  it('counts one round, one service and one sample in the singular', () => {
    const log = makeLog([GATEWAY], makeRounds([[1, { llm: 401 }]]));

    const lines = formatProbeReport(log, REPORTED_AT);

    expect(lines[0]).toBe(
      '13:29:41 PROBES 1 round of 1 service, from 13:21:07 to 13:21:07, one every 5 s',
    );
    expect(lines.at(-1)).toBe(
      '13:29:41 LOAD of the Mac, as its 1-minute average: peak 1.00 at 13:21:07, mean 1.00 over 1 sample',
    );
  });

  it('says that no round was completed, and why some services were left out', () => {
    const log = makeLog([GATEWAY], [], ['Gradium is not probed: the config could not be read.']);

    expect(formatProbeReport(log, REPORTED_AT)).toEqual([
      '13:29:41 PROBES no round was completed',
      '13:29:41 PROBES Gradium is not probed: the config could not be read.',
    ]);
  });

  it('says that no service was probed, and why', () => {
    const log = makeLog([], [], ['Twake Chat is not probed: the launcher is not installed.']);

    expect(formatProbeReport(log, REPORTED_AT)).toEqual([
      '13:29:41 PROBES no service was probed',
      '13:29:41 PROBES Twake Chat is not probed: the launcher is not installed.',
    ]);
  });

  it('says that no probe was made, when there is no log', () => {
    expect(formatProbeReport(null, REPORTED_AT)).toEqual([
      '13:29:41 PROBES none was made: there is no log of them',
    ]);
  });

  it('shows an interval that is not a whole number of seconds as it is', () => {
    const log: ProbeLog = {
      ...makeLog([GATEWAY], makeRounds([[1, { llm: 401 }]])),
      intervalMs: 250,
    };

    expect(formatProbeReport(log, REPORTED_AT)[0]).toMatch(/, one every 0\.25 s$/);
  });
});
