import { describe, expect, it } from 'vitest';

import { readDecimal, readServerTiming, readWholeNumber } from './http.ts';

describe('reading the Server-Timing header of a response', () => {
  it('gives no metric for a response without the header', () => {
    expect(readServerTiming(new Headers())).toStrictEqual([]);
  });

  it('gives the name and the parameters of each metric, in the order given', () => {
    const headers = new Headers({
      'Server-Timing': 'total;dur=120.5, silent-inference;dur=61.4;started-at=9970.2, cache',
    });

    expect(readServerTiming(headers)).toStrictEqual([
      { name: 'total', parameters: new Map([['dur', '120.5']]) },
      {
        name: 'silent-inference',
        parameters: new Map([
          ['dur', '61.4'],
          ['started-at', '9970.2'],
        ]),
      },
      { name: 'cache', parameters: new Map() },
    ]);
  });

  it('reads a quoted value without its quotes, and does not split it at a comma or a semicolon', () => {
    const headers = new Headers({
      'Server-Timing': 'cache;desc="hit, then; miss";dur=5, db;dur=7',
    });

    expect(readServerTiming(headers)).toStrictEqual([
      {
        name: 'cache',
        parameters: new Map([
          ['desc', 'hit, then; miss'],
          ['dur', '5'],
        ]),
      },
      { name: 'db', parameters: new Map([['dur', '7']]) },
    ]);
  });

  it('reads an escaped quote in a quoted value as the quote, and the value goes on after it', () => {
    const headers = new Headers({ 'Server-Timing': 'cache;desc="a \\"b, c", db' });

    expect(readServerTiming(headers)).toStrictEqual([
      { name: 'cache', parameters: new Map([['desc', 'a "b, c']]) },
      { name: 'db', parameters: new Map() },
    ]);
  });

  it('reads the metrics of several headers as one list', () => {
    const headers = new Headers();
    headers.append('Server-Timing', 'a;dur=1');
    headers.append('Server-Timing', 'b;dur=2');

    expect(readServerTiming(headers).map(({ name }) => name)).toStrictEqual(['a', 'b']);
  });

  it('takes the value of the first of a parameter that a metric gives twice', () => {
    const headers = new Headers({ 'Server-Timing': 'a;dur=1;dur=2' });

    expect(readServerTiming(headers)).toStrictEqual([
      { name: 'a', parameters: new Map([['dur', '1']]) },
    ]);
  });

  it('leaves out a parameter without a value, and a metric without a name', () => {
    const headers = new Headers({ 'Server-Timing': 'a;desc;dur=1, ;dur=2, , b' });

    expect(readServerTiming(headers)).toStrictEqual([
      { name: 'a', parameters: new Map([['dur', '1']]) },
      { name: 'b', parameters: new Map() },
    ]);
  });
});

describe('reading a decimal number', () => {
  it.each([
    ['61.4', 61.4],
    ['5', 5],
    ['0', 0],
    ['0.25', 0.25],
  ])('reads %s as %d', (text, number) => {
    expect(readDecimal(text)).toBe(number);
  });

  it.each([undefined, '', '-5', 'fast', '1e3', '.5', '5.', '1,5', ' 5'])(
    'gives null for %j',
    (text) => {
      expect(readDecimal(text)).toBeNull();
    },
  );
});

describe('reading a whole number', () => {
  it.each([
    ['0', 0],
    ['7', 7],
    ['40210', 40_210],
    ['007', 7],
    [String(Number.MAX_SAFE_INTEGER), Number.MAX_SAFE_INTEGER],
  ])('reads %s as %d', (text, number) => {
    expect(readWholeNumber(text)).toBe(number);
  });

  it.each([
    undefined,
    '',
    '-5',
    '+5',
    '1.5',
    '5.0',
    '5.',
    'many',
    '1e3',
    '0x10',
    '1,500',
    ' 5',
    '5 ',
    // Past what a number holds exactly, or what it holds at all.
    String(Number.MAX_SAFE_INTEGER + 2),
    '9'.repeat(400),
  ])('gives null for %j', (text) => {
    expect(readWholeNumber(text)).toBeNull();
  });
});
