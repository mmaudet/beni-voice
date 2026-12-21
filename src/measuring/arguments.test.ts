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
      error: '--tries needs a measurement to run in tries: phrase-end, cue-echo.',
    });
  });

  it.each(['5', 'range', 'Phrase-End', 'cue'])(
    'refuse "%s", which is no measurement, and name those that there are',
    (name) => {
      expect(parseMeasureArguments([name])).toEqual({
        kind: 'invalid',
        error:
          `The measuring command does not take "${name}": ` +
          'its measurements are phrase-end, cue-echo.',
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

  it('take the number of tries and the trial gain as the other measurement does', () => {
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

describe('the usage of the measuring command', () => {
  it('names the command, the measurements and the options', () => {
    expect(MEASURE_USAGE).toContain(
      'npm run measure -- [<measurement>] [--tries <n>] [--gain <dB>]',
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

  it('says which key starts a try and which cuts it', () => {
    expect(MEASURE_USAGE).toContain('Enter starts a try');
    expect(MEASURE_USAGE).toContain('Space cuts');
  });
});
