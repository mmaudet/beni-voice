import { PassThrough } from 'node:stream';

import { describe, expect, it } from 'vitest';

import type { TryKey } from '../measuring/tries.ts';
import { type Key, type KeyInput, readKeys, readTryKeys } from './terminal-keys.ts';

/** A terminal's input: in raw mode, it hands over each key as pressed, and shows none. */
class FakeTerminal extends PassThrough {
  readonly isTTY = true;
  /** The mode of each call to setRawMode, in order. */
  readonly rawModes: boolean[] = [];

  setRawMode(mode: boolean): this {
    this.rawModes.push(mode);
    return this;
  }
}

/** The keys that quit: Ctrl-C, and Ctrl-D, the key that ends the input of a terminal. */
const QUIT_KEYS = [
  { name: 'Ctrl-C', character: '\x03' },
  { name: 'Ctrl-D', character: '\x04' },
];

/** Starts reading the input, and gathers the keys that the reader reports. */
function startReading(
  input: KeyInput,
  signal: AbortSignal = new AbortController().signal,
): { readonly keys: Key[]; readonly reading: Promise<void> } {
  const keys: Key[] = [];
  const reading = readKeys({
    input,
    signal,
    onKey: (key) => {
      keys.push(key);
    },
  });
  return { keys, reading };
}

describe('the key reader on a terminal', () => {
  describe.each(QUIT_KEYS)('when the presenter presses $name', ({ character }) => {
    it('ends', async () => {
      const terminal = new FakeTerminal();
      const { reading } = startReading(terminal);

      terminal.write(character);

      await expect(reading).resolves.toBeUndefined();
    });

    it('reports nothing after it, not even a key that arrives with it', async () => {
      const terminal = new FakeTerminal();
      const { keys, reading } = startReading(terminal);

      terminal.write(`${character}\r`);
      await reading;

      expect(keys).toEqual([]);
    });

    it('gives the terminal back', async () => {
      const terminal = new FakeTerminal();
      const { reading } = startReading(terminal);

      terminal.write(character);
      await reading;

      expect(terminal.rawModes).toEqual([true, false]);
    });

    it('stops reading the input, so that what is typed after stays in the terminal', async () => {
      const terminal = new FakeTerminal();
      const { reading } = startReading(terminal);

      terminal.write(character);
      await reading;

      expect(terminal.isPaused()).toBe(true);
    });
  });

  it('reports Enter, which a terminal in raw mode sends as a carriage return', async () => {
    const terminal = new FakeTerminal();
    const { keys, reading } = startReading(terminal);

    terminal.write('\r');
    terminal.write('\x03');
    await reading;

    expect(keys).toEqual(['enter']);
  });

  it('reports a line feed, which Ctrl-J sends, as Enter too', async () => {
    const terminal = new FakeTerminal();
    const { keys, reading } = startReading(terminal);

    terminal.write('\n');
    terminal.write('\x03');
    await reading;

    expect(keys).toEqual(['enter']);
  });

  it.each(['m', 'M'])('reports %s as M, whichever case it is typed in', async (letter) => {
    const terminal = new FakeTerminal();
    const { keys, reading } = startReading(terminal);

    terminal.write(letter);
    terminal.write('\x03');
    await reading;

    expect(keys).toEqual(['m']);
  });

  it('reports the keys in the order that they were pressed', async () => {
    const terminal = new FakeTerminal();
    const { keys, reading } = startReading(terminal);

    terminal.write('m');
    terminal.write('\r');
    terminal.write('M');
    terminal.write('\x03');
    await reading;

    expect(keys).toEqual(['m', 'enter', 'm']);
  });

  it('does not take M with Alt for M, which is a shortcut of the terminal, nor Ctrl-M for it, which is Enter', async () => {
    const terminal = new FakeTerminal();
    const { keys, reading } = startReading(terminal);

    // Alt-M is an escape and the letter. Ctrl-M is a carriage return, which is Enter.
    terminal.write('\x1bm');
    terminal.write('\x0d');
    terminal.write('\x03');
    await reading;

    expect(keys).toEqual(['enter']);
  });

  it('ignores the other keys, those of several characters too, and goes on reading', async () => {
    const terminal = new FakeTerminal();
    const { keys, reading } = startReading(terminal);

    // A letter, a space, the up arrow, which holds several characters, and Ctrl-Z, which suspends
    // nothing in raw mode. Enter after them shows that none of them ended the reading.
    for (const key of ['x', ' ', '\x1b[A', '\x1a']) {
      terminal.write(key);
    }
    terminal.write('\r');
    terminal.write('\x03');
    await reading;

    expect(keys).toEqual(['enter']);
  });

  it('reads in raw mode, so that no key is shown', async () => {
    const terminal = new FakeTerminal();
    const { reading } = startReading(terminal);
    const rawModesWhileReading = [...terminal.rawModes];

    terminal.write('\x03');
    await reading;

    expect(rawModesWhileReading).toEqual([true]);
  });

  it('ends with the input, as when the terminal goes away, and gives the terminal back', async () => {
    const terminal = new FakeTerminal();
    const { reading } = startReading(terminal);

    terminal.end();
    await reading;

    expect(terminal.rawModes).toEqual([true, false]);
  });

  it('ends when the signal aborts, as it does on SIGINT, and gives the terminal back', async () => {
    const terminal = new FakeTerminal();
    const signalled = new AbortController();
    const { reading } = startReading(terminal, signalled.signal);

    signalled.abort();
    await reading;

    expect(terminal.rawModes).toEqual([true, false]);
  });

  it('does not touch the terminal when the signal has aborted already', async () => {
    const terminal = new FakeTerminal();
    const { reading } = startReading(terminal, AbortSignal.abort());

    await reading;

    expect(terminal.rawModes).toEqual([]);
  });

  it('gives the terminal back, and fails with its error, when the handler of a key throws', async () => {
    const terminal = new FakeTerminal();
    const reading = readKeys({
      input: terminal,
      signal: new AbortController().signal,
      onKey: () => {
        throw new Error('the handler broke');
      },
    });

    terminal.write('\r');

    await expect(reading).rejects.toThrow('the handler broke');
    expect(terminal.rawModes).toEqual([true, false]);
  });
});

describe('the key reader of the tries, on a terminal', () => {
  /** Starts reading the tries' keys, and gathers the keys that the reader reports. */
  function startReadingTries(
    input: KeyInput,
    signal: AbortSignal = new AbortController().signal,
  ): { readonly keys: TryKey[]; readonly reading: Promise<void> } {
    const keys: TryKey[] = [];
    const reading = readTryKeys({
      input,
      signal,
      onKey: (key) => {
        keys.push(key);
      },
    });
    return { keys, reading };
  }

  it('reports Enter and Space, in the order that they were pressed', async () => {
    const terminal = new FakeTerminal();
    const { keys, reading } = startReadingTries(terminal);

    terminal.write('\r');
    terminal.write(' ');
    terminal.write('\r');
    terminal.write('\x03');
    await reading;

    expect(keys).toEqual(['enter', 'space', 'enter']);
  });

  it('ignores M, which mutes in the conversation, and any other key', async () => {
    const terminal = new FakeTerminal();
    const { keys, reading } = startReadingTries(terminal);

    for (const key of ['m', 'M', 'x', '\x1b[A']) {
      terminal.write(key);
    }
    terminal.write(' ');
    terminal.write('\x03');
    await reading;

    expect(keys).toEqual(['space']);
  });

  it('ends on Ctrl-C, as the conversation does, and gives the terminal back', async () => {
    const terminal = new FakeTerminal();
    const { keys, reading } = startReadingTries(terminal);

    terminal.write('\x03 ');
    await reading;

    expect(keys).toEqual([]);
    expect(terminal.rawModes).toEqual([true, false]);
  });

  it('ends when the signal aborts, which the session does as it ends, and gives the terminal back', async () => {
    const terminal = new FakeTerminal();
    const ending = new AbortController();
    const { reading } = startReadingTries(terminal, ending.signal);

    ending.abort();
    await reading;

    expect(terminal.rawModes).toEqual([true, false]);
  });
});

describe('the key reader of the tries, on an input that is not a terminal', () => {
  it('reports Enter for each line, as the end-to-end tests start their tries', async () => {
    const pipe = new PassThrough();
    const keys: TryKey[] = [];
    const reading = readTryKeys({
      input: pipe,
      signal: new AbortController().signal,
      onKey: (key) => {
        keys.push(key);
      },
    });

    pipe.write('\n');
    pipe.write('\n');
    pipe.end();
    await reading;

    expect(keys).toEqual(['enter', 'enter']);
  });
});

describe('the key reader on an input that is not a terminal', () => {
  it('reports Enter for each line, whatever it holds, and ends with the input', async () => {
    const pipe = new PassThrough();
    const { keys, reading } = startReading(pipe);

    // Ctrl-C is no signal in a pipe: it is a character like another.
    pipe.write('\n');
    pipe.write('some text\n');
    pipe.write('\x03\n');
    pipe.end();
    await reading;

    expect(keys).toEqual(['enter', 'enter', 'enter']);
  });

  it('reports a line that is only M as Enter too, as every line is', async () => {
    const pipe = new PassThrough();
    const { keys, reading } = startReading(pipe);

    pipe.write('m\n');
    pipe.end();
    await reading;

    expect(keys).toEqual(['enter']);
  });

  it('ends when the signal aborts, as it does on SIGINT', async () => {
    const pipe = new PassThrough();
    const signalled = new AbortController();
    const { reading } = startReading(pipe, signalled.signal);

    signalled.abort();

    await expect(reading).resolves.toBeUndefined();
  });
});
