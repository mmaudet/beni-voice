import { createInterface, emitKeypressEvents, type Key as Keypress } from 'node:readline';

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
export async function readKeys(options: ReadKeysOptions): Promise<void> {
  const { input, onKey, signal } = options;
  if (signal.aborted) {
    return;
  }
  const reading = Promise.withResolvers<undefined>();
  let hasEnded = false;
  const end = (): void => {
    hasEnded = true;
    reading.resolve(undefined);
  };
  const report = (key: Key): void => {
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
      ? startReadingTerminal(input, report, end)
      : startReadingLines(input, report, end);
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
function startReadingTerminal(
  input: KeyInput,
  report: (key: Key) => void,
  end: () => void,
): StopReading {
  // First, so that nothing is left to undo if the terminal refuses.
  input.setRawMode?.(true);
  const onKeypress = (_text: string | undefined, keypress: Keypress): void => {
    if (isQuitKey(keypress)) {
      end();
      return;
    }
    const key = decodeKey(keypress);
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
function startReadingLines(
  input: KeyInput,
  report: (key: Key) => void,
  end: () => void,
): StopReading {
  const lines = createInterface({ input, terminal: false });
  lines.on('line', () => {
    report('enter');
  });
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

/** The key that a keypress is, or null for any other, which Beni ignores. */
function decodeKey(keypress: Keypress): Key | null {
  switch (keypress.name) {
    // Raw mode sends a carriage return for Enter, and Ctrl-J sends a line feed: both are Enter.
    case 'return':
    case 'enter':
      return 'enter';
    // Shift gives the capital, which has the same name. Ctrl and Alt give shortcuts, not M.
    case 'm':
      return keypress.ctrl === true || keypress.meta === true ? null : 'm';
    default:
      return null;
  }
}
