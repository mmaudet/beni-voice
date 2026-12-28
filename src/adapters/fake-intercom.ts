import { INTERCOM_FRAME_SAMPLES, INTERCOM_SAMPLE_RATE } from '../audio/intercom-frames.ts';
import { isRecord } from '../json.ts';
import type { ConnectIntercom, IntercomSocketListener } from './intercom-socket.ts';

/** What the fake cockpit heard from beni-voice on its intercom, in order. */
export type HeardMessage =
  | { readonly kind: 'command'; readonly command: string; readonly at: number }
  | { readonly kind: 'audio'; readonly bytes: Uint8Array; readonly at: number };

export interface FakeIntercomOptions {
  /** Timestamps what the cockpit hears, such as a fake clock's reading. */
  readonly now: () => number;
}

/** One connection to the fake cockpit's intercom. */
interface FakeConnection {
  readonly listener: IntercomSocketListener;
  joined: boolean;
  talking: boolean;
  open: boolean;
}

/**
 * nebi-cockpit's /ws/intercom, as its intercom_ws.py answers: a hello and a state when a client
 * connects, then, for each command, an error if it is refused, and its state. A client must start
 * the intercom before it talks, and only one client talks at a time.
 */
export class FakeIntercom {
  /** Whether a robot is connected to the cockpit, which the intercom needs to start. */
  robotConnected = true;
  /** Whether another cockpit client talks, so that the speaker is not free. */
  speakerHeldElsewhere = false;
  /** Whether nothing listens at the cockpit's address, so that a connection fails at once. */
  refusesConnections = false;
  /** Whether the cockpit answers the commands it hears, as one that hangs does not. */
  answersCommands = true;
  /**
   * Whether the cockpit holds its answer to a request to talk until the test gives it, as a robot
   * that is slow to hand over its speaker makes it do: it hears the request, and acts on it, only
   * once the answer is given.
   */
  holdsAnswerToTalk = false;
  /** The robot's code when it refuses to start its intercom (START_RECORD), or null when it starts. */
  robotRefusesIntercomWith: number | null = null;
  readonly heard: HeardMessage[] = [];
  readonly urls: string[] = [];
  readonly #connections: FakeConnection[] = [];
  /** The requests to talk whose answer is held, in order, with the connection that made each. */
  readonly #held: { readonly connection: FakeConnection; readonly command: string }[] = [];
  readonly #now: () => number;

  constructor(options: FakeIntercomOptions) {
    this.#now = options.now;
  }

  readonly connect: ConnectIntercom = (url, listener) => {
    this.urls.push(url);
    const connection: FakeConnection = { listener, joined: false, talking: false, open: false };
    if (this.refusesConnections) {
      queueMicrotask(() => {
        listener.onClose('connection refused');
      });
    } else {
      this.#connections.push(connection);
      queueMicrotask(() => {
        connection.open = true;
        listener.onOpen();
        this.#send(connection, {
          type: 'hello',
          sample_rate: INTERCOM_SAMPLE_RATE,
          frame_samples: INTERCOM_FRAME_SAMPLES,
        });
        this.#sendState(connection);
      });
    }
    // A closed connection sends nothing, as a WebSocket that is not open does not.
    return {
      sendText: (text) => {
        if (connection.open) {
          this.#hearCommand(connection, text);
        }
      },
      sendBinary: (bytes) => {
        if (connection.open) {
          this.heard.push({ kind: 'audio', bytes: bytes.slice(), at: this.#now() });
        }
      },
      close: () => {
        connection.open = false;
      },
    };
  };

  /** The audio the cockpit heard, frame by frame, in order. */
  get audio(): Uint8Array[] {
    return this.heard.flatMap((message) => (message.kind === 'audio' ? [message.bytes] : []));
  }

  /** What the cockpit heard: each command by name, and each frame of audio as "audio". */
  get story(): string[] {
    return this.heard.map((message) => (message.kind === 'audio' ? 'audio' : message.command));
  }

  /**
   * When the cockpit heard each of what it did, in the time that `now` gives, in order: the name of
   * a command, as the story gives it, or "audio" for a frame of audio.
   */
  timesOf(heard: string): number[] {
    return this.heard.flatMap((message) =>
      (message.kind === 'audio' ? 'audio' : message.command) === heard ? [message.at] : [],
    );
  }

  /** How many connections are open. */
  get openConnections(): number {
    return this.#connections.filter(({ open }) => open).length;
  }

  /** Sends 20 ms of the robot's microphone to each client that has started the intercom. */
  sendMicrophoneFrame(bytes: Uint8Array): void {
    for (const connection of this.#connections) {
      if (connection.open && connection.joined) {
        connection.listener.onBinary(bytes);
      }
    }
  }

  /**
   * The robot drops from the cockpit, or comes back: the cockpit tells each open connection in its
   * state, as it does after each command.
   */
  setRobotConnected(connected: boolean): void {
    this.robotConnected = connected;
    for (const connection of this.#connections) {
      this.#sendState(connection);
    }
  }

  /** Gives the answers that the cockpit held to the requests to talk, in order. */
  answerHeldTalks(): void {
    for (const { connection, command } of this.#held.splice(0)) {
      if (connection.open) {
        this.#reply(connection, command);
      }
    }
  }

  /** Closes each open connection from the cockpit's side, as when nebi-cockpit stops. */
  closeConnections(): void {
    for (const connection of this.#connections) {
      if (connection.open) {
        connection.open = false;
        connection.listener.onClose('the cockpit went away');
      }
    }
  }

  #hearCommand(connection: FakeConnection, text: string): void {
    const command: unknown = JSON.parse(text);
    if (!isRecord(command)) {
      return;
    }
    const name =
      command.type === 'talk' ? `talk ${command.on === true ? 'on' : 'off'}` : String(command.type);
    this.heard.push({ kind: 'command', command: name, at: this.#now() });
    queueMicrotask(() => {
      this.#answer(connection, name);
    });
  }

  #answer(connection: FakeConnection, command: string): void {
    if (!connection.open || !this.answersCommands) {
      return;
    }
    if (command === 'talk on' && this.holdsAnswerToTalk) {
      this.#held.push({ connection, command });
      return;
    }
    this.#reply(connection, command);
  }

  #reply(connection: FakeConnection, command: string): void {
    if (command === 'start' && !this.robotConnected) {
      this.#send(connection, { type: 'error', message: 'Robot not connected' });
    } else if (command === 'start') {
      // The cockpit counts the client in, then reports the robot's refusal, before its state.
      connection.joined = true;
      const refusal = this.robotRefusesIntercomWith;
      if (refusal !== null) {
        const code = String(refusal);
        this.#send(connection, {
          type: 'error',
          message: `Robot refused intercom (ret_code=${code})`,
        });
      }
    } else if (command === 'stop') {
      connection.joined = false;
      connection.talking = false;
    } else if (command === 'talk on' && !connection.joined) {
      this.#send(connection, { type: 'error', message: 'Start the intercom first' });
    } else if (command === 'talk on' && this.speakerHeldElsewhere) {
      this.#send(connection, { type: 'error', message: 'Another cockpit tab is talking' });
    } else if (command === 'talk on') {
      connection.talking = true;
    } else if (command === 'talk off') {
      connection.talking = false;
    }
    this.#sendState(connection);
  }

  #sendState(connection: FakeConnection): void {
    this.#send(connection, {
      type: 'state',
      connected: this.robotConnected,
      joined: connection.joined,
      talking: connection.talking,
    });
  }

  #send(connection: FakeConnection, message: object): void {
    if (connection.open) {
      connection.listener.onText(JSON.stringify(message));
    }
  }
}
