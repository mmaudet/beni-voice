import type { ConnectIntercom } from './intercom-socket.ts';

/** Who is told of each frame that goes to the robot: the very bytes that went, which it must not keep. */
export type SentFrameListener = (frame: Uint8Array) => void;

/**
 * A tap on the frames that Beni sends to the robot over nebi-cockpit's intercom, for the command
 * that measures: it is what the measurement reads of the audio that goes out, from the frames that
 * go to the connection, whichever way the voice sends them (the body's talk, or the speaker's). It
 * keeps nothing of what it sees. The conversation does not use it, and its intercom is not changed.
 */
export interface SentFrameTap {
  /**
   * Connects as the connection that the tap wraps does, and gives a socket that sends what it is
   * given to that connection, and then tells the listener of each binary frame, which is the audio
   * that Beni sends the robot. A frame is told of as it is handed to the connection, which drops it
   * if it is not open, as it drops any: Beni sends no audio on a connection that is not. The rest
   * of the connection is the wrapped one's, as it is.
   */
  readonly connect: ConnectIntercom;
  /**
   * Has the listener told of each frame sent from now on, in place of the one before, and gives
   * what ends it: that ends it only if the listener has not been replaced since, so that the end of
   * a speech that was cut does not end the listening of the speech that came after it.
   */
  listen(listener: SentFrameListener): () => void;
}

/** Makes a tap on the connection that `connect` makes, with no listener until one is given. */
export function makeSentFrameTap(connect: ConnectIntercom): SentFrameTap {
  let current: SentFrameListener | null = null;
  return {
    connect: (url, hearer) => {
      const socket = connect(url, hearer);
      return {
        ...socket,
        sendBinary: (bytes) => {
          // The frame goes first, so that a listener that throws keeps no frame from the robot.
          socket.sendBinary(bytes);
          current?.(bytes);
        },
      };
    },
    listen: (listener) => {
      current = listener;
      return () => {
        if (current === listener) {
          current = null;
        }
      };
    },
  };
}
