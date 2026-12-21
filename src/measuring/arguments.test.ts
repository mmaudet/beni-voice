import { describe, expect, it } from 'vitest';

import { MEASURE_USAGE, parseMeasureArguments } from './arguments.ts';

describe('the arguments of the measuring command', () => {
  it('ask for no trial gain when there are none', () => {
    expect(parseMeasureArguments([])).toEqual({ kind: 'run', gainDb: 0 });
  });

  it.each([
    { args: ['--gain', '12'], gainDb: 12 },
    { args: ['--gain=12'], gainDb: 12 },
    { args: ['--gain', '0'], gainDb: 0 },
    { args: ['--gain=24'], gainDb: 24 },
  ])('ask for a trial gain of $gainDb dB with $args', ({ args, gainDb }) => {
    expect(parseMeasureArguments(args)).toEqual({ kind: 'run', gainDb });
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

  it.each(['--seconds', '5', '-g', '--gains=3'])(
    'refuse the argument %s, which they do not know',
    (argument) => {
      expect(parseMeasureArguments([argument])).toEqual({
        kind: 'invalid',
        error: `The measuring command does not take "${argument}".`,
      });
    },
  );

  it.each([['--help'], ['-h'], ['--gain', '12', '--help']])('give the usage for %s', (...args) => {
    expect(parseMeasureArguments(args.flat())).toEqual({ kind: 'help' });
  });

  it('are described by a usage that names the command and its option', () => {
    expect(MEASURE_USAGE).toContain('npm run measure -- [--gain <dB>]');
    expect(MEASURE_USAGE).toContain('whole number of dB from 0 to 24');
  });
});
