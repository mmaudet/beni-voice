import { INTERCOM_FRAME_MS } from '../audio/intercom-frames.ts';
import type { BodyCommandResult, BodySayResult, Clock } from '../conversation/ports.ts';
import { makeServiceUrl } from '../http.ts';
import { isRecord } from '../json.ts';
import { type ConnectIntercom, connectWebSocket, type IntercomSocket } from './intercom-socket.ts';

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
   *
   * `onTake`, which only the command that measures gives, is told once how long the robot took to
   * hand over its speaker: the time, in ms, from the request to talk to the cockpit's report that
   * Beni is talking, before any audio is sent. It is not told when the cockpit does not report it.
   */
  talk(frames: readonly Uint8Array[], onTake?: (takeMs: number) => void): Promise<BodySayResult>;
  /** Cuts the talk under way, if any: it sends no more audio, and reports that it was cut. */
  stopTalking(): void;
  /**
   * Starts the intercom, unless it is started, which turns the robot's microphone on, and lets it
   * go as after a talk.
   */
  check(): Promise<BodyCommandResult>;
  /**
   * Starts the intercom, unless it is started, and tells the listener of the robot's microphone
   * until the listening stops, which lets the intercom go as after a talk. Resolves once the
   * intercom is started.
   */
  listen(listener: MicrophoneListener): Promise<Listening>;
}

/** Told whether the robot is connected to nebi-cockpit, as the cockpit's state says. */
export type RobotLinkListener = (connected: boolean) => void;

/** What listens to the robot's microphone through the intercom, and what it is told. */
export interface MicrophoneListener {
  /** Told of each frame of the robot's microphone: 20 ms of 48 kHz mono 16-bit samples. */
  readonly onFrame: (pcm: Uint8Array) => void;
  /** Told, once, when the cockpit closes the intercom while it listens, which ends the listening. */
  readonly onClosed: (reason: string) => void;
  /** Told whether the robot is connected to the cockpit, each time the cockpit says it. */
  readonly onRobotLink: RobotLinkListener;
}

/** Who hears what the cockpit says on a connection: the robot's microphone, and its link. */
interface CockpitHearers {
  readonly microphone: (pcm: Uint8Array) => void;
  readonly robotLink: RobotLinkListener;
}

/** A listening to the robot's microphone, which stop ends, or why there is none. */
export type Listening =
  { readonly ok: true; readonly stop: () => void } | { readonly ok: false; readonly error: string };

/**
 * How long nebi-cockpit may take to answer a command on the intercom. It answers `talk` at once,
 * but `start` only once the robot has, which it waits up to 2 s for (nebi's intercom.py, start):
 * beni-voice waits longer, so as to hear the cockpit's own reason when the robot is slow.
 */
const REPLY_TIMEOUT_MS = 5_000;

/**
 * How long before it plays a frame is sent: the robot buffers 100 to 300 ms of audio, and nebi's
 * own speech keeps about four frames ahead (nebi's speaker.py, STREAM_LEAD_S). The end-to-end test
 * of the cue's echo works out where nebi-cockpit's simulator echoes the end of the cue from it.
 */
export const LEAD_MS = 80;

/**
 * How long the intercom stays started once nothing needs it, as nebi keeps it after its own speech
 * (nebi's speaker.py, AUTO_SESSION_LINGER_S), so that phrases close together share it.
 */
const LINGER_MS = 3_000;

/** What nebi-cockpit says on the intercom that matters to beni-voice. */
type CockpitMessage =
  | {
      readonly kind: 'state';
      /** Whether the robot is connected to the cockpit, which it says in each state. */
      readonly connected: boolean;
      readonly joined: boolean;
      readonly talking: boolean;
    }
  | { readonly kind: 'error'; readonly message: string }
  | { readonly kind: 'closed'; readonly reason: string };

/** A connection whose intercom is started, or why there is none. */
type Joined =
  | { readonly ok: true; readonly connection: IntercomConnection }
  | { readonly ok: false; readonly error: string };

/**
 * The intercom of the robot that nebi-cockpit holds: one connection, started when Beni first needs
 * it and stopped once nothing has needed it for a while, which each talk shares. A newer talk cuts
 * the one under way, and beni-voice's exit stops the intercom at once.
 */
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
  /** Who listens to the robot's microphone now. */
  const listeners = new Set<MicrophoneListener>();
  const hearers: CockpitHearers = {
    microphone: (pcm) => {
      for (const listener of listeners) {
        listener.onFrame(pcm);
      }
    },
    robotLink: (connected) => {
      for (const listener of listeners) {
        listener.onRobotLink(connected);
      }
    },
  };

  /** Starts the intercom, unless it is started, and holds it until the need is released. */
  const hold = async (): Promise<Joined> => {
    needs += 1;
    cancelLeave?.();
    cancelLeave = null;
    // At most twice: once more when the cockpit has closed the intercom since it started.
    for (let attempts = 1; ; attempts += 1) {
      const attempt = (joining ??= join(options, hearers));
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
    talk: async (frames, onTake) => {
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
        const requestedAt = options.clock.now();
        connection.send({ type: 'talk', on: true });
        const talking = await connection.awaitState((state) => state.talking);
        if (!talking.ok) {
          return talking;
        }
        onTake?.(options.clock.now() - requestedAt);
        // The talk stops when it is cut, or when the cockpit closes the intercom.
        const stopped = AbortSignal.any([cut, connection.closed]);
        const isStopped = (): boolean => stopped.aborted;
        const startedAt = options.clock.now();
        for (const [index, frame] of frames.entries()) {
          await waitUntil(options.clock, startedAt + index * INTERCOM_FRAME_MS - LEAD_MS, stopped);
          if (isStopped()) {
            break;
          }
          connection.sendAudio(frame);
        }
        // The robot plays the last frames from its buffer: Beni has spoken once they have played.
        await waitUntil(options.clock, startedAt + frames.length * INTERCOM_FRAME_MS, stopped);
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
    listen: async (listener) => {
      const joined = await hold();
      if (!joined.ok) {
        release();
        return joined;
      }
      // An object of its own, so that a listener that is given twice listens twice, and each of its
      // listenings ends once.
      const listening = { ...listener };
      listeners.add(listening);
      const { closed } = joined.connection;
      const end = (): boolean => {
        closed.removeEventListener('abort', onClose);
        const wasListening = listeners.delete(listening);
        if (wasListening) {
          release();
        }
        return wasListening;
      };
      const onClose = (): void => {
        if (end()) {
          listener.onClosed("nebi-cockpit's intercom closed");
        }
      };
      closed.addEventListener('abort', onClose, { once: true });
      return {
        ok: true,
        stop: () => {
          end();
        },
      };
    },
  };
}

/** Where nebi-cockpit is, and how to reach its intercom. */
export interface NebiIntercomOptions {
  /** Base URL of nebi-cockpit's HTTP API, such as http://127.0.0.1:8000. */
  readonly url: string;
  readonly clock: Clock;
  /** Aborting it ends the session. */
  readonly signal: AbortSignal;
  /** Connects to nebi-cockpit's intercom: with Node's own WebSocket client if unset. */
  readonly connect?: ConnectIntercom | undefined;
}

/**
 * The intercom of the robot that the nebi-cockpit at the URL holds, which Beni's voice and the
 * robot's microphone share: one session for the whole of beni-voice's run, so that one is made
 * where the run begins and given to each that needs it.
 */
export function makeNebiIntercom(options: NebiIntercomOptions): IntercomSession {
  return makeIntercomSession({
    url: makeIntercomUrl(options.url),
    connect: options.connect ?? connectWebSocket,
    clock: options.clock,
    signal: options.signal,
  });
}

/** nebi-cockpit's intercom, beside its HTTP API: ws for http, wss for https. */
function makeIntercomUrl(base: string): string {
  const url = makeServiceUrl(base, 'ws/intercom');
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  return url.href;
}

/** Connects to the intercom and starts it, which turns the robot's microphone on. */
async function join(options: IntercomSessionOptions, hearers: CockpitHearers): Promise<Joined> {
  const opened = await IntercomConnection.open(options, hearers);
  if (!opened.ok) {
    return opened;
  }
  const { connection } = opened;
  connection.send({ type: 'start' });
  // When the robot refuses to start its intercom, with a ret_code other than 0, nebi-cockpit says
  // so in an error before the state that counts the client in (its intercom_ws.py, _command), so
  // the error comes first, and is what the start resolves with.
  const started = await connection.awaitState((state) => state.joined);
  if (!started.ok) {
    connection.leave();
    return started;
  }
  return opened;
}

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

/** A connection to the intercom, which hands each of nebi-cockpit's messages to who waits for it. */
class IntercomConnection {
  readonly #socket: IntercomSocket;
  readonly #clock: Clock;
  readonly #waiting = new Set<(message: CockpitMessage) => void>();
  readonly #closing = new AbortController();

  private constructor(
    options: IntercomSessionOptions,
    hearers: CockpitHearers,
    onOpen: (outcome: BodyCommandResult) => void,
  ) {
    this.#clock = options.clock;
    this.#socket = options.connect(options.url, {
      onOpen: () => {
        onOpen({ ok: true });
      },
      onText: (text) => {
        const message = parseCockpitMessage(text);
        if (message === null) {
          return;
        }
        // Who waits for the cockpit's answer is handed it first, so that a listener of the robot's
        // link that throws cannot keep it from them.
        this.#hand(message);
        if (message.kind === 'state') {
          hearers.robotLink(message.connected);
        }
      },
      // The robot's microphone, which only who listens to it is told of: nobody keeps it.
      onBinary: (bytes) => {
        hearers.microphone(bytes);
      },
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
  static open(options: IntercomSessionOptions, hearers: CockpitHearers): Promise<Joined> {
    return new Promise((resolve) => {
      const connection: IntercomConnection = new IntercomConnection(options, hearers, (outcome) => {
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
  awaitState(
    accepts: (state: { joined: boolean; talking: boolean }) => boolean,
  ): Promise<BodyCommandResult> {
    return new Promise((resolve) => {
      const settle = (outcome: BodyCommandResult): void => {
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
    return {
      kind: 'state',
      connected: message.connected !== false,
      joined: message.joined === true,
      talking: message.talking === true,
    };
  }
  if (message.type === 'error') {
    return { kind: 'error', message: String(message.message) };
  }
  return null;
}
