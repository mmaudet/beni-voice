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

/**
 * Connects with Node's own WebSocket client. The listener hears of the close only once, and what is
 * sent while the connection is not open is dropped.
 */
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
