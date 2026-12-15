import { describe, expect, it } from 'vitest';

import { ensureFullStop, normalizeToOneLine } from './text.ts';

describe('what a command said, on one line', () => {
  it('tells its lines apart by semicolons, trimmed and without the blank ones', () => {
    expect(normalizeToOneLine('first line\r\n\r\n  second line  \n')).toBe(
      'first line; second line',
    );
  });

  it('drops the lines without a letter, such as the frames of a spinner', () => {
    expect(normalizeToOneLine('⠙\r⠹\r\nNot logged in.\n⠸\n')).toBe('Not logged in.');
  });

  it('is empty when no line carries a letter', () => {
    expect(normalizeToOneLine(' \r\n⠙\n')).toBe('');
  });
});

describe('a text ended by a full stop', () => {
  it('gets the one that it lacks', () => {
    expect(ensureFullStop('mcp-twake-ai is not installed')).toBe('mcp-twake-ai is not installed.');
  });

  it.each(['Not logged in.', 'Not logged in!', 'Not logged in?', 'Not logged in…'])(
    'keeps its own ending, as in "%s"',
    (text) => {
      expect(ensureFullStop(text)).toBe(text);
    },
  );
});
