import { createInterface, emitKeypressEvents, type Key as Keypress } from 'node:readline';

import type { TryKey } from '../measuring/tries.ts';

/**
 * A key that Beni acts on: Enter talks, and M, in either case, mutes hands-free listening, or turns
 * it back on. Ctrl-C and Ctrl-D are not, as they quit. To add one, name it here and in decodeKey,
 * and the compiler asks for its action where the keys are read.
 */
export type Key = 'enter' | 'm';

/**
 * Where the keys come from: stdin, which is a terminal or not, or a stand-in for it. Only a
 * terminal has `isTTY` and raw mode.
 */
export interface KeyInput extends NodeJS.ReadableStream {
  readonly isTTY?: boolean;
  setRawMode?(mode: boolean): unknown;
}

export interface ReadKeysOptions {
  readonly input: KeyInput;
  /** Called for each key, in order. */
  readonly onKey: (key: Key) => void;
  /** Aborting it ends the reading, as the signals that quit do. */
  readonly signal: AbortSignal;
}

/**
 * Reads the presenter's keys until they quit with Ctrl-C or Ctrl-D, the input ends, or the signal
 * aborts. It reports no key after that, and takes the terminal out of raw mode, also when onKey
 * throws, which fails the reading with that error. So the exit, which can take seconds, runs in a
 * normal terminal, where a second Ctrl-C ends it.
 *
 * A terminal is read key by key, in raw mode: a key acts without Enter, none is shown, and Ctrl-C
 * and Ctrl-D reach Beni as keys, as raw mode turns neither into a signal nor into the end of the
 * input, so Beni quits on them itself. Ctrl-Z is ignored, as raw mode has no suspend. Any other
 * input, such as the pipe of the end-to-end tests, is read by lines: each is Enter, whatever it
 * holds, so M is for a terminal.
 */
export function readKeys(options: ReadKeysOptions): Promise<void> {
  return readInput({ ...options, decode: decodeKey, lineKey: 'enter' });
}

export interface ReadTryKeysOptions {
  readonly input: KeyInput;
  /** Called for each key, in order. */
  readonly onKey: (key: TryKey) => void;
  /** Aborting it ends the reading, as the signals that quit do. */
  readonly signal: AbortSignal;
}

/**
 * Reads the keys that drive the tries of the command that measures: Enter starts a try, and Space
 * cuts the one under way. It reads as `readKeys` does, with its own keys: M is not one, and every
 * line of an input that is not a terminal is Enter, as the pipe of the end-to-end tests starts its
 * tries.
 */
export function readTryKeys(options: ReadTryKeysOptions): Promise<void> {
  return readInput({ ...options, decode: decodeTryKey, lineKey: 'enter' });
}

interface ReadInputOptions<K extends string> {
  readonly input: KeyInput;
  readonly onKey: (key: K) => void;
  readonly signal: AbortSignal;
  /** The key that a keypress of a terminal is, or null for any other, which is ignored. */
  readonly decode: (keypress: Keypress) => K | null;
  /** The key that each line of an input that is not a terminal is. */
  readonly lineKey: K;
}

/** Reads the keys that `decode` knows, as `readKeys` says. */
async function readInput<K extends string>(options: ReadInputOptions<K>): Promise<void> {
  const { input, onKey, signal, decode, lineKey } = options;
  if (signal.aborted) {
    return;
  }
  const reading = Promise.withResolvers<undefined>();
  let hasEnded = false;
  const end = (): void => {
    hasEnded = true;
    reading.resolve(undefined);
  };
  const report = (key: K): void => {
    if (hasEnded) {
      return;
    }
    try {
      onKey(key);
    } catch (error: unknown) {
      hasEnded = true;
      reading.reject(error);
    }
  };
  const stopReading =
    input.isTTY === true
      ? startReadingTerminal(input, decode, report, end)
      : startReadingLines(
          input,
          () => {
            report(lineKey);
          },
          end,
        );
  signal.addEventListener('abort', end, { once: true });
  try {
    await reading.promise;
  } finally {
    signal.removeEventListener('abort', end);
    stopReading();
  }
}

/** What stops a reading: it pauses the input, and takes the terminal out of raw mode. */
type StopReading = () => void;

/** Starts reading a terminal key by key, in raw mode, and returns what stops it. */
function startReadingTerminal<K extends string>(
  input: KeyInput,
  decode: (keypress: Keypress) => K | null,
  report: (key: K) => void,
  end: () => void,
): StopReading {
  // First, so that nothing is left to undo if the terminal refuses.
  input.setRawMode?.(true);
  const onKeypress = (_text: string | undefined, keypress: Keypress): void => {
    if (isQuitKey(keypress)) {
      end();
      return;
    }
    const key = decode(keypress);
    if (key !== null) {
      report(key);
    }
  };
  emitKeypressEvents(input);
  input.on('keypress', onKeypress);
  input.once('end', end);
  return () => {
    input.off('keypress', onKeypress);
    input.off('end', end);
    input.setRawMode?.(false);
    input.pause();
  };
}

/** Starts reading a pipe or a file line by line, and returns what stops it. */
function startReadingLines(input: KeyInput, report: () => void, end: () => void): StopReading {
  const lines = createInterface({ input, terminal: false });
  lines.on('line', report);
  lines.once('close', end);
  return () => {
    lines.close();
  };
}

/**
 * Ctrl-C quits, and so does Ctrl-D, the key that ends the input of a terminal, as the end of the
 * input does.
 */
function isQuitKey(keypress: Keypress): boolean {
  return keypress.ctrl === true && (keypress.name === 'c' || keypress.name === 'd');
}

/** Raw mode sends a carriage return for Enter, and Ctrl-J sends a line feed: both are Enter. */
function isEnter(keypress: Keypress): boolean {
  return keypress.name === 'return' || keypress.name === 'enter';
}

/** A key that Ctrl or Alt is held with is a shortcut of the terminal, not the key itself. */
function isPlain(keypress: Keypress): boolean {
  return keypress.ctrl !== true && keypress.meta !== true;
}

/** The key that a keypress is, or null for any other, which Beni ignores. */
function decodeKey(keypress: Keypress): Key | null {
  if (isEnter(keypress)) {
    return 'enter';
  }
  // Shift gives the capital, which has the same name.
  return keypress.name === 'm' && isPlain(keypress) ? 'm' : null;
}

/** The key of the tries that a keypress is, or null for any other, which is ignored. */
function decodeTryKey(keypress: Keypress): TryKey | null {
  if (isEnter(keypress)) {
    return 'enter';
  }
  return keypress.name === 'space' && isPlain(keypress) ? 'space' : null;
}
