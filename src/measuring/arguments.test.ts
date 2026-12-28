import { describe, expect, it } from 'vitest';

import { MEASURE_USAGE, parseMeasureArguments } from './arguments.ts';

describe('the arguments of the measuring command', () => {
  it('ask for the half-second lines, with no trial gain, when there are none', () => {
    expect(parseMeasureArguments([])).toEqual({ kind: 'run', gainDb: 0, tries: null });
  });

  it.each([
    { args: ['--gain', '12'], gainDb: 12 },
    { args: ['--gain=12'], gainDb: 12 },
    { args: ['--gain', '0'], gainDb: 0 },
    { args: ['--gain=24'], gainDb: 24 },
  ])('ask for a trial gain of $gainDb dB with $args', ({ args, gainDb }) => {
    expect(parseMeasureArguments(args)).toEqual({ kind: 'run', gainDb, tries: null });
  });

  it.each([
    { args: ['--gain', '25'], value: '25' },
    { args: ['--gain', '-1'], value: '-1' },
    { args: ['--gain=1.5'], value: '1.5' },
    { args: ['--gain', 'loud'], value: 'loud' },
    { args: ['--gain', ''], value: '' },
    { args: ['--gain='], value: '' },
    { args: ['--gain', '0x10'], value: '0x10' },
    { args: ['--gain', '1e1'], value: '1e1' },
  ])(
    'refuse $value dB, which is no whole number from 0 to 24, with the reason and the usage',
    ({ args, value }) => {
      expect(parseMeasureArguments(args)).toEqual({
        kind: 'invalid',
        error: `The trial gain after --gain is a whole number of dB from 0 to 24, not "${value}".`,
      });
    },
  );

  it('refuse a gain that is not given', () => {
    expect(parseMeasureArguments(['--gain'])).toEqual({
      kind: 'invalid',
      error: '--gain needs a trial gain after it, a whole number of dB from 0 to 24.',
    });
  });

  it('refuse a gain that is given twice', () => {
    expect(parseMeasureArguments(['--gain', '12', '--gain=13'])).toEqual({
      kind: 'invalid',
      error: '--gain is given twice.',
    });
  });

  it.each(['--seconds', '-g', '--gains=3'])(
    'refuse the option %s, which they do not know',
    (argument) => {
      expect(parseMeasureArguments([argument])).toEqual({
        kind: 'invalid',
        error: `The measuring command does not take "${argument}".`,
      });
    },
  );

  it.each([['--help'], ['-h'], ['--gain', '12', '--help'], ['phrase-end', '--help']])(
    'give the usage for %s',
    (...args) => {
      expect(parseMeasureArguments(args.flat())).toEqual({ kind: 'help' });
    },
  );
});

describe('the arguments of a measurement run in tries', () => {
  it('ask for ten tries of the measurement that is named, with no trial gain, when that is all', () => {
    expect(parseMeasureArguments(['phrase-end'])).toEqual({
      kind: 'run',
      gainDb: 0,
      tries: { measurement: 'phrase-end', count: 10 },
    });
  });

  it.each([
    { args: ['phrase-end', '--tries', '3'], count: 3, gainDb: 0 },
    { args: ['phrase-end', '--tries=5', '--gain=6'], count: 5, gainDb: 6 },
    { args: ['--gain', '12', '--tries', '1', 'phrase-end'], count: 1, gainDb: 12 },
    { args: ['--tries=100', 'phrase-end'], count: 100, gainDb: 0 },
  ])(
    'ask for $count tries at $gainDb dB with $args, whatever the order',
    ({ args, count, gainDb }) => {
      expect(parseMeasureArguments(args)).toEqual({
        kind: 'run',
        gainDb,
        tries: { measurement: 'phrase-end', count },
      });
    },
  );

  it.each(['0', '101', '1.5', 'ten', '', '-1', '010', '1e1'])(
    'refuse "%s" tries, which are no whole number from 1 to 100',
    (value) => {
      expect(parseMeasureArguments(['phrase-end', '--tries', value])).toEqual({
        kind: 'invalid',
        error: `The number of tries after --tries is a whole number from 1 to 100, not "${value}".`,
      });
    },
  );

  it('refuse a number of tries that is not given', () => {
    expect(parseMeasureArguments(['phrase-end', '--tries'])).toEqual({
      kind: 'invalid',
      error: '--tries needs a number of tries after it, a whole number from 1 to 100.',
    });
  });

  it('refuse a number of tries that is given twice', () => {
    expect(parseMeasureArguments(['phrase-end', '--tries', '3', '--tries=4'])).toEqual({
      kind: 'invalid',
      error: '--tries is given twice.',
    });
  });

  it('refuse a number of tries with no measurement to run in tries', () => {
    expect(parseMeasureArguments(['--tries', '3'])).toEqual({
      kind: 'invalid',
      error: '--tries needs a measurement to run in tries: phrase-end, cue-echo, range, own-voice.',
    });
  });

  it.each(['5', 'ranges', 'Phrase-End', 'cue'])(
    'refuse "%s", which is no measurement, and name those that there are',
    (name) => {
      expect(parseMeasureArguments([name])).toEqual({
        kind: 'invalid',
        error:
          `The measuring command does not take "${name}": ` +
          'its measurements are phrase-end, cue-echo, range, own-voice.',
      });
    },
  );

  it('refuse two measurements, which run one at a time', () => {
    expect(parseMeasureArguments(['phrase-end', 'phrase-end'])).toEqual({
      kind: 'invalid',
      error: 'Only one measurement runs at a time, and "phrase-end" is given twice.',
    });
    expect(parseMeasureArguments(['phrase-end', 'cue-echo'])).toEqual({
      kind: 'invalid',
      error: 'Only one measurement runs at a time, not "phrase-end" and "cue-echo".',
    });
  });
});

describe('the arguments of the echo of the cue, which is run in tries as the end of the phrase is', () => {
  it('ask for ten tries of it, with no trial gain, when that is all', () => {
    expect(parseMeasureArguments(['cue-echo'])).toEqual({
      kind: 'run',
      gainDb: 0,
      tries: { measurement: 'cue-echo', count: 10 },
    });
  });

  it('take the number of tries and the trial gain as the end of the phrase does', () => {
    expect(parseMeasureArguments(['--gain', '12', 'cue-echo', '--tries=4'])).toEqual({
      kind: 'run',
      gainDb: 12,
      tries: { measurement: 'cue-echo', count: 4 },
    });
  });

  it('give the usage', () => {
    expect(parseMeasureArguments(['cue-echo', '--help'])).toEqual({ kind: 'help' });
  });
});

describe('the arguments of the range, which is run at the conditions that are stated', () => {
  const ONE_METER_SEATED = { distanceM: 1, posture: 'seated' };
  const ONE_METER_STANDING = { distanceM: 1, posture: 'standing' };
  const THREE_METERS_SEATED = { distanceM: 3, posture: 'seated' };
  const THREE_METERS_STANDING = { distanceM: 3, posture: 'standing' };
  const CONDITIONS = '1m-seated, 1m-standing, 3m-seated, 3m-standing';

  it('ask for ten tries at each condition that is named, in the order that they are named', () => {
    expect(
      parseMeasureArguments(['range', '1m-seated', '1m-standing', '3m-seated', '3m-standing']),
    ).toEqual({
      kind: 'run',
      gainDb: 0,
      tries: {
        measurement: 'range',
        count: 10,
        conditions: [
          ONE_METER_SEATED,
          ONE_METER_STANDING,
          THREE_METERS_SEATED,
          THREE_METERS_STANDING,
        ],
      },
    });
    expect(parseMeasureArguments(['range', '3m-standing', '1m-seated'])).toEqual({
      kind: 'run',
      gainDb: 0,
      tries: {
        measurement: 'range',
        count: 10,
        conditions: [THREE_METERS_STANDING, ONE_METER_SEATED],
      },
    });
  });

  it('take the number of tries, which is for each condition, and the trial gain, whatever the order', () => {
    expect(
      parseMeasureArguments(['--gain', '12', 'range', '--tries=3', '1m-seated', '3m-seated']),
    ).toEqual({
      kind: 'run',
      gainDb: 12,
      tries: {
        measurement: 'range',
        count: 3,
        conditions: [ONE_METER_SEATED, THREE_METERS_SEATED],
      },
    });
  });

  it('refuse the range with no condition, and name those that there are', () => {
    expect(parseMeasureArguments(['range'])).toEqual({
      kind: 'invalid',
      error:
        'The range is run at the conditions that you name after it, in the order to measure ' +
        `them: ${CONDITIONS}.`,
    });
    expect(parseMeasureArguments(['range', '--tries', '3'])).toMatchObject({ kind: 'invalid' });
  });

  it.each(['2m-seated', '1m', 'seated', '1m-sitting', '1M-seated', '1m-seated,1m-standing'])(
    'refuse "%s", which is no condition of the range, and name those that there are',
    (name) => {
      expect(parseMeasureArguments(['range', '1m-seated', name])).toEqual({
        kind: 'invalid',
        error: `"${name}" is no condition of the range: its conditions are ${CONDITIONS}.`,
      });
    },
  );

  it('refuse a measurement named after the range as a condition', () => {
    expect(parseMeasureArguments(['range', 'phrase-end'])).toEqual({
      kind: 'invalid',
      error: `"phrase-end" is no condition of the range: its conditions are ${CONDITIONS}.`,
    });
  });

  it('refuse a condition that is named twice, as the range is run once at each', () => {
    expect(parseMeasureArguments(['range', '1m-seated', '3m-seated', '1m-seated'])).toEqual({
      kind: 'invalid',
      error: 'The range is run once at each condition, and "1m-seated" is given twice.',
    });
  });

  it('refuse a condition after a measurement that is run at none', () => {
    expect(parseMeasureArguments(['phrase-end', '1m-seated'])).toEqual({
      kind: 'invalid',
      error: '"1m-seated" is a condition of the range, and "phrase-end" is run at none.',
    });
  });

  it('refuse the conditions before the name of the range, which no measurement is named by', () => {
    expect(parseMeasureArguments(['1m-seated', 'range'])).toEqual({
      kind: 'invalid',
      error:
        'The measuring command does not take "1m-seated": ' +
        'its measurements are phrase-end, cue-echo, range, own-voice.',
    });
  });

  it('give the usage', () => {
    expect(parseMeasureArguments(['range', '--help'])).toEqual({ kind: 'help' });
  });
});

describe('the arguments of own-voice, which is run at the conditions that are stated too', () => {
  const NOBODY = { kind: 'nobody' };
  const ONE_METER = { kind: 'phrase', distanceM: 1 };
  const THREE_METERS = { kind: 'phrase', distanceM: 3 };
  const CONDITIONS = 'nobody, 1m, 3m';

  it('ask for ten tries at each condition that is named, in the order that they are named', () => {
    expect(parseMeasureArguments(['own-voice', 'nobody', '1m', '3m'])).toEqual({
      kind: 'run',
      gainDb: 0,
      tries: {
        measurement: 'own-voice',
        count: 10,
        ownVoiceConditions: [NOBODY, ONE_METER, THREE_METERS],
      },
    });
    expect(parseMeasureArguments(['own-voice', '3m', 'nobody'])).toEqual({
      kind: 'run',
      gainDb: 0,
      tries: { measurement: 'own-voice', count: 10, ownVoiceConditions: [THREE_METERS, NOBODY] },
    });
  });

  it('take the number of tries, which is for each condition, and the trial gain, whatever the order', () => {
    // The session of #224: 20 answers with nobody speaking, then 10 at each distance.
    expect(parseMeasureArguments(['own-voice', 'nobody', '--tries', '20'])).toEqual({
      kind: 'run',
      gainDb: 0,
      tries: { measurement: 'own-voice', count: 20, ownVoiceConditions: [NOBODY] },
    });
    expect(parseMeasureArguments(['--gain', '12', 'own-voice', '--tries=10', '1m', '3m'])).toEqual({
      kind: 'run',
      gainDb: 12,
      tries: {
        measurement: 'own-voice',
        count: 10,
        ownVoiceConditions: [ONE_METER, THREE_METERS],
      },
    });
  });

  it('refuse own-voice with no condition, and name those that there are', () => {
    expect(parseMeasureArguments(['own-voice'])).toEqual({
      kind: 'invalid',
      error:
        'The own-voice measurement is run at the conditions that you name after it, in the order ' +
        `to measure them: ${CONDITIONS}.`,
    });
    expect(parseMeasureArguments(['own-voice', '--tries', '3'])).toMatchObject({
      kind: 'invalid',
    });
  });

  it.each(['2m', '1m-seated', 'seated', '1M', 'Nobody', 'nobody,1m'])(
    'refuse "%s", which is no condition of own-voice, and name those that there are',
    (name) => {
      expect(parseMeasureArguments(['own-voice', 'nobody', name])).toEqual({
        kind: 'invalid',
        error: `"${name}" is no condition of own-voice: its conditions are ${CONDITIONS}.`,
      });
    },
  );

  it('refuse a condition that is named twice, as own-voice is run once at each', () => {
    expect(parseMeasureArguments(['own-voice', '1m', '3m', '1m'])).toEqual({
      kind: 'invalid',
      error: 'The own-voice measurement is run once at each condition, and "1m" is given twice.',
    });
  });

  it('refuse the conditions of own-voice after a measurement that is run at none', () => {
    expect(parseMeasureArguments(['phrase-end', 'nobody'])).toEqual({
      kind: 'invalid',
      error: '"nobody" is a condition of own-voice, and "phrase-end" is run at none.',
    });
    expect(parseMeasureArguments(['cue-echo', '3m'])).toEqual({
      kind: 'invalid',
      error: '"3m" is a condition of own-voice, and "cue-echo" is run at none.',
    });
  });

  it('refuse the conditions of the range after own-voice, and those of own-voice after the range', () => {
    expect(parseMeasureArguments(['own-voice', '1m-seated'])).toEqual({
      kind: 'invalid',
      error: `"1m-seated" is no condition of own-voice: its conditions are ${CONDITIONS}.`,
    });
    expect(parseMeasureArguments(['range', 'nobody'])).toEqual({
      kind: 'invalid',
      error:
        '"nobody" is no condition of the range: its conditions are ' +
        '1m-seated, 1m-standing, 3m-seated, 3m-standing.',
    });
  });

  it('give the usage', () => {
    expect(parseMeasureArguments(['own-voice', '--help'])).toEqual({ kind: 'help' });
  });
});

describe('the usage of the measuring command', () => {
  it('names the command, the measurements, the conditions and the options', () => {
    expect(MEASURE_USAGE).toContain(
      'npm run measure -- [<measurement> [<condition>...]] [--tries <n>] [--gain <dB>]',
    );
    expect(MEASURE_USAGE).toContain('phrase-end');
    expect(MEASURE_USAGE).toContain('whole number from 1 to 100');
    expect(MEASURE_USAGE).toContain('whole number of dB from 0 to 24');
  });

  it('says what each measurement measures, with the figures of the cue and the output that has them', () => {
    expect(MEASURE_USAGE).toContain('how long the end of "Hé Beni" keeps sounding');
    expect(MEASURE_USAGE).toContain("cue-echo: how long Beni's listening cue keeps coming back");
    expect(MEASURE_USAGE).toContain('how long the robot takes to hand over its speaker');
  });

  it('says what the range measures, through which microphone, and at which conditions', () => {
    expect(MEASURE_USAGE).toContain('range: how well "Hé Beni, quelle heure est-il ?" is heard');
    expect(MEASURE_USAGE).toContain("through the robot's");
    expect(MEASURE_USAGE).toContain('microphone only');
    expect(MEASURE_USAGE).toContain('1m-seated, 1m-standing, 3m-seated, 3m-standing');
    expect(MEASURE_USAGE).toContain('--tries <n>    how many tries the measurement is run in');
  });

  it('says what own-voice measures, through which microphone, and at which conditions', () => {
    expect(MEASURE_USAGE).toContain("own-voice: how well the wake word hears Beni's own voice");
    expect(MEASURE_USAGE).toContain('microphone only');
    expect(MEASURE_USAGE).toContain('nobody, 1m, 3m');
    expect(MEASURE_USAGE).toContain('Enter as each phrase ends');
  });

  it('says which key starts a try and which cuts it', () => {
    expect(MEASURE_USAGE).toContain('Enter starts a try');
    expect(MEASURE_USAGE).toContain('Space cuts');
  });
});
