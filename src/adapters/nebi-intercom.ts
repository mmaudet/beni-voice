import type { BodySayResult, Clock } from '../conversation/ports.ts';
import { isRecord } from '../json.ts';

/** What a connection to nebi-cockpit's /ws/intercom hears. */
export interface IntercomSocketListener {
  /** The connection is open. */
  readonly onOpen: () => void;
  /** A text message, which nebi-cockpit sends as JSON. */
  readonly onText: (text: string) => void;
  /** A binary message: 20 ms of the robot's microphone. */
  readonly onBinary: (bytes: Uint8Array) => void;
  /** The connection closed, or could not open, and why. */
  readonly onClose: (reason: string) => void;
}

/** A connection to nebi-cockpit's /ws/intercom. */
export interface IntercomSocket {
  readonly sendText: (text: string) => void;
  readonly sendBinary: (bytes: Uint8Array) => void;
  readonly close: () => void;
}

/** Opens a connection to the intercom at the URL, which tells the listener what it hears. */
export type ConnectIntercom = (url: string, listener: IntercomSocketListener) => IntercomSocket;

/** Connects with Node's own WebSocket client. The listener hears of the close only once. */
export const connectWebSocket: ConnectIntercom = (url, listener) => {
  const socket = new WebSocket(url);
  socket.binaryType = 'arraybuffer';
  let closed = false;
  const close = (reason: string): void => {
    if (!closed) {
      closed = true;
      listener.onClose(reason);
    }
  };
  socket.addEventListener('open', () => {
    listener.onOpen();
  });
  socket.addEventListener('message', (event) => {
    const data: unknown = event.data;
    if (typeof data === 'string') {
      listener.onText(data);
    } else if (data instanceof ArrayBuffer) {
      listener.onBinary(new Uint8Array(data));
    }
  });
  socket.addEventListener('error', () => {
    close(`the connection to nebi-cockpit's intercom at ${url} failed`);
  });
  socket.addEventListener('close', (event) => {
    close(event.reason === '' ? `nebi-cockpit's intercom at ${url} closed` : event.reason);
  });
  const isOpen = (): boolean => socket.readyState === WebSocket.OPEN;
  return {
    sendText: (text) => {
      if (isOpen()) {
        socket.send(text);
      }
    },
    sendBinary: (bytes) => {
      if (isOpen()) {
        socket.send(bytes);
      }
    },
    close: () => {
      socket.close();
    },
  };
};

export interface IntercomSessionOptions {
  /** nebi-cockpit's intercom, such as ws://127.0.0.1:8000/ws/intercom. */
  readonly url: string;
  readonly connect: ConnectIntercom;
  readonly clock: Clock;
  /** Aborting it ends the session. */
  readonly signal: AbortSignal;
}

/** The robot's intercom, through nebi-cockpit, which Beni speaks through. */
export interface IntercomSession {
  /**
   * Has the robot play the frames, 20 ms of 48 kHz mono 16-bit samples each, on its speaker, and
   * resolves once they have played, saying whether all of them did.
   */
  talk(frames: readonly Uint8Array[]): Promise<BodySayResult>;
  /** Cuts the talk under way, if any: it sends no more audio, and reports that it was cut. */
  stopTalking(): void;
  /** Starts the intercom, unless it is started, and lets it go as after a talk. */
  check(): Promise<{ readonly ok: true } | { readonly ok: false; readonly error: string }>;
}

/** What nebi-cockpit says on the intercom that matters to beni-voice. */
type CockpitMessage =
  | { readonly kind: 'state'; readonly joined: boolean; readonly talking: boolean }
  | { readonly kind: 'error'; readonly message: string }
  | { readonly kind: 'closed'; readonly reason: string };

type Outcome = { readonly ok: true } | { readonly ok: false; readonly error: string };

/** How much audio a frame holds. */
const FRAME_MS = 20;

/** nebi-cockpit answers a command on the intercom at once, from the robot link it holds. */
const REPLY_TIMEOUT_MS = 2_000;

/**
 * How long before it plays a frame is sent: the robot buffers 100 to 300 ms of audio, and nebi's
 * own speech keeps about four frames ahead (nebi's speaker.py, STREAM_LEAD_S).
 */
const LEAD_MS = 80;

/** Resolves once the clock reads the given time, or once the signal aborts, whichever is first. */
function waitUntil(clock: Clock, at: number, signal: AbortSignal): Promise<void> {
  const ms = at - clock.now();
  if (ms <= 0 || signal.aborted) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    const onAbort = (): void => {
      cancel();
      resolve();
    };
    const cancel = clock.after(ms, () => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    });
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * How long the intercom stays started once nothing needs it, as nebi keeps it after its own speech
 * (nebi's speaker.py, AUTO_SESSION_LINGER_S), so that phrases close together share it.
 */
const LINGER_MS = 3_000;

/** A connection whose intercom is started, or why there is none. */
type Joined =
  | { readonly ok: true; readonly connection: IntercomConnection }
  | { readonly ok: false; readonly error: string };

export function makeIntercomSession(options: IntercomSessionOptions): IntercomSession {
  /** The intercom, started or starting, while something needs it or the linger lasts. */
  let joining: Promise<Joined> | null = null;
  /** How many of Beni's needs hold the intercom now. */
  let needs = 0;
  let cancelLeave: (() => void) | null = null;
  /** Aborts when the talk under way is cut. */
  let speaking: AbortController | null = null;
  /** Settles once the last talk has stopped talking, so that the next one talks after it. */
  let lastTalk: Promise<void> = Promise.resolve();

  /** Starts the intercom, unless it is started, and holds it until the need is released. */
  const hold = async (): Promise<Joined> => {
    needs += 1;
    cancelLeave?.();
    cancelLeave = null;
    // At most twice: once more when the cockpit has closed the intercom since it started.
    for (let attempts = 1; ; attempts += 1) {
      const attempt = (joining ??= join(options));
      const joined = await attempt;
      const closedSince = joined.ok && joined.connection.closed.aborted;
      if (joined.ok && !closedSince) {
        return joined;
      }
      // An intercom that could not start, or that closed, is started again by the next need.
      if (joining === attempt) {
        joining = null;
      }
      if (!joined.ok || attempts === 2) {
        return joined.ok ? { ok: false, error: "nebi-cockpit's intercom closed" } : joined;
      }
    }
  };

  /** Stops the intercom, if it is started or starting, which turns the robot's microphone off. */
  const leave = (): void => {
    cancelLeave?.();
    cancelLeave = null;
    const leaving = joining;
    joining = null;
    void leaving?.then((joined) => {
      if (joined.ok) {
        joined.connection.leave();
      }
    });
  };

  /** Lets the intercom go once nothing has needed it for the linger. */
  const release = (): void => {
    needs -= 1;
    if (needs === 0) {
      cancelLeave = options.clock.after(LINGER_MS, leave);
    }
  };

  // beni-voice closes: Beni falls silent, and the intercom stops without waiting for the linger.
  options.signal.addEventListener(
    'abort',
    () => {
      speaking?.abort();
      leave();
    },
    { once: true },
  );

  return {
    talk: async (frames) => {
      // A newer speech cuts the one under way, which stops talking before this one talks.
      speaking?.abort();
      const speech = new AbortController();
      speaking = speech;
      const cut = speech.signal;
      // A call, as the cut comes while the talk awaits, which a check of the flag would not see.
      const isCut = (): boolean => cut.aborted;
      const talked = Promise.withResolvers<undefined>();
      const before = lastTalk;
      lastTalk = talked.promise;
      const joined = await hold();
      try {
        await before;
        if (!joined.ok) {
          return joined;
        }
        if (isCut()) {
          return { ok: true, completed: false };
        }
        const { connection } = joined;
        connection.send({ type: 'talk', on: true });
        const talking = await connection.awaitState((state) => state.talking);
        if (!talking.ok) {
          return talking;
        }
        // The talk stops when it is cut, or when the cockpit closes the intercom.
        const stopped = AbortSignal.any([cut, connection.closed]);
        const isStopped = (): boolean => stopped.aborted;
        const startedAt = options.clock.now();
        for (const [index, frame] of frames.entries()) {
          await waitUntil(options.clock, startedAt + index * FRAME_MS - LEAD_MS, stopped);
          if (isStopped()) {
            break;
          }
          connection.sendAudio(frame);
        }
        // The robot plays the last frames from its buffer: Beni has spoken once they have played.
        await waitUntil(options.clock, startedAt + frames.length * FRAME_MS, stopped);
        connection.send({ type: 'talk', on: false });
        return { ok: true, completed: !isStopped() };
      } finally {
        if (speaking === speech) {
          speaking = null;
        }
        talked.resolve(undefined);
        release();
      }
    },
    stopTalking: () => {
      speaking?.abort();
    },
    check: async () => {
      const joined = await hold();
      release();
      return joined.ok ? { ok: true } : joined;
    },
  };
}

/** Connects to the intercom and starts it, which turns the robot's microphone on. */
async function join(options: IntercomSessionOptions): Promise<Joined> {
  const opened = await IntercomConnection.open(options);
  if (!opened.ok) {
    return opened;
  }
  const { connection } = opened;
  connection.send({ type: 'start' });
  const started = await connection.awaitState((state) => state.joined);
  if (!started.ok) {
    connection.leave();
    return started;
  }
  return opened;
}

/** A connection to the intercom, which hands each of nebi-cockpit's messages to who waits for it. */
class IntercomConnection {
  readonly #socket: IntercomSocket;
  readonly #clock: Clock;
  readonly #waiting = new Set<(message: CockpitMessage) => void>();
  readonly #closing = new AbortController();

  private constructor(options: IntercomSessionOptions, onOpen: (outcome: Outcome) => void) {
    this.#clock = options.clock;
    this.#socket = options.connect(options.url, {
      onOpen: () => {
        onOpen({ ok: true });
      },
      onText: (text) => {
        const message = parseCockpitMessage(text);
        if (message !== null) {
          this.#hand(message);
        }
      },
      // The robot's microphone is no use to Beni's voice: its frames are dropped as they come.
      onBinary: () => undefined,
      onClose: (reason) => {
        this.#closing.abort();
        onOpen({ ok: false, error: reason });
        this.#hand({ kind: 'closed', reason });
      },
    });
  }

  /** Aborts once the connection has closed, from either side. */
  get closed(): AbortSignal {
    return this.#closing.signal;
  }

  /** Opens a connection, and resolves once it is open, or with why it could not open. */
  static open(
    options: IntercomSessionOptions,
  ): Promise<
    | { readonly ok: true; readonly connection: IntercomConnection }
    | { readonly ok: false; readonly error: string }
  > {
    return new Promise((resolve) => {
      const connection: IntercomConnection = new IntercomConnection(options, (outcome) => {
        resolve(outcome.ok ? { ok: true, connection } : outcome);
      });
    });
  }

  send(command: object): void {
    this.#socket.sendText(JSON.stringify(command));
  }

  sendAudio(frame: Uint8Array): void {
    this.#socket.sendBinary(frame);
  }

  /** Stops the intercom, which turns the robot's microphone off, and closes the connection. */
  leave(): void {
    this.send({ type: 'stop' });
    this.#socket.close();
    this.#closing.abort();
  }

  /**
   * Waits for a state that the predicate accepts, which nebi-cockpit sends after each command;
   * an error, the close, or the cockpit's silence for longer than it takes to answer comes first
   * otherwise.
   */
  awaitState(accepts: (state: { joined: boolean; talking: boolean }) => boolean): Promise<Outcome> {
    return new Promise((resolve) => {
      const settle = (outcome: Outcome): void => {
        this.#waiting.delete(hear);
        cancelTimeout();
        resolve(outcome);
      };
      const hear = (message: CockpitMessage): void => {
        if (message.kind === 'state' && !accepts(message)) {
          return;
        }
        settle(
          message.kind === 'state'
            ? { ok: true }
            : { ok: false, error: message.kind === 'error' ? message.message : message.reason },
        );
      };
      const cancelTimeout = this.#clock.after(REPLY_TIMEOUT_MS, () => {
        const seconds = String(REPLY_TIMEOUT_MS / 1_000);
        settle({ ok: false, error: `nebi-cockpit's intercom did not answer within ${seconds} s` });
      });
      this.#waiting.add(hear);
    });
  }

  #hand(message: CockpitMessage): void {
    for (const hear of [...this.#waiting]) {
      hear(message);
    }
  }
}

/** The message, if it is one that matters to beni-voice; null for any other text. */
function parseCockpitMessage(text: string): CockpitMessage | null {
  let message: unknown;
  try {
    message = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isRecord(message)) {
    return null;
  }
  if (message.type === 'state') {
    return { kind: 'state', joined: message.joined === true, talking: message.talking === true };
  }
  if (message.type === 'error') {
    return { kind: 'error', message: String(message.message) };
  }
  return null;
}
