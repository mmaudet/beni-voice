import { describe, expect, it } from 'vitest';

import { FakeIntercom } from './fake-intercom.ts';
import type { IntercomSocketListener } from './intercom-socket.ts';
import { makeSentFrameTap } from './sent-frame-tap.ts';

const NOBODY_HEARS: IntercomSocketListener = {
  onOpen: () => undefined,
  onText: () => undefined,
  onBinary: () => undefined,
  onClose: () => undefined,
};

const FIRST = Uint8Array.of(1, 1);
const SECOND = Uint8Array.of(2, 2);
const THIRD = Uint8Array.of(3, 3);

/** A cockpit that is open to the tap's connection, as one is once the connection's microphone task has run. */
async function connectThroughATap(): Promise<{
  readonly fake: FakeIntercom;
  readonly tap: ReturnType<typeof makeSentFrameTap>;
  readonly socket: ReturnType<ReturnType<typeof makeSentFrameTap>['connect']>;
}> {
  const fake = new FakeIntercom({ now: () => 0 });
  const tap = makeSentFrameTap(fake.connect);
  const socket = tap.connect('ws://cockpit/ws/intercom', NOBODY_HEARS);
  // The fake cockpit opens a connection in a microtask, as a WebSocket opens a moment after it is made.
  await Promise.resolve();
  return { fake, tap, socket };
}

describe('the tap on the frames that go to the robot', () => {
  it('tells the listener of each frame, in order, once the cockpit has it', async () => {
    const { fake, tap, socket } = await connectThroughATap();
    const told: { frame: Uint8Array; heardByTheCockpit: number }[] = [];
    tap.listen((frame) => {
      told.push({ frame, heardByTheCockpit: fake.audio.length });
    });

    socket.sendBinary(FIRST);
    socket.sendBinary(SECOND);

    // Each was heard by the cockpit before the listener was told of it: the tap observes what went.
    expect(told).toEqual([
      { frame: FIRST, heardByTheCockpit: 1 },
      { frame: SECOND, heardByTheCockpit: 2 },
    ]);
    expect(fake.audio).toEqual([FIRST, SECOND]);
  });

  it('hands on the frame itself, which it keeps no more than it copies', async () => {
    const { tap, socket } = await connectThroughATap();
    const told: Uint8Array[] = [];
    tap.listen((frame) => {
      told.push(frame);
    });

    socket.sendBinary(FIRST);

    expect(told[0]).toBe(FIRST);
  });

  it('sends the cockpit every frame, whoever listens, and tells nobody before a listener comes', async () => {
    const { fake, tap, socket } = await connectThroughATap();
    socket.sendBinary(FIRST);
    const told: Uint8Array[] = [];

    const stop = tap.listen((frame) => {
      told.push(frame);
    });
    socket.sendBinary(SECOND);
    stop();
    socket.sendBinary(THIRD);

    expect(fake.audio).toEqual([FIRST, SECOND, THIRD]);
    expect(told).toEqual([SECOND]);
  });

  it('has one listener at a time, and a stop that is late does not end the listener that came after it', async () => {
    const { tap, socket } = await connectThroughATap();
    const toldFirst: Uint8Array[] = [];
    const toldSecond: Uint8Array[] = [];
    const stopFirst = tap.listen((frame) => {
      toldFirst.push(frame);
    });
    tap.listen((frame) => {
      toldSecond.push(frame);
    });

    socket.sendBinary(FIRST);
    // The first listener's saying ends after the second began, as a speech that was cut does.
    stopFirst();
    socket.sendBinary(SECOND);

    expect(toldFirst).toEqual([]);
    expect(toldSecond).toEqual([FIRST, SECOND]);
  });

  it('passes on the rest of the connection as it is: what Beni sends as text, its close, and what the cockpit says', async () => {
    const fake = new FakeIntercom({ now: () => 0 });
    const tap = makeSentFrameTap(fake.connect);
    const heard: string[] = [];
    const socket = tap.connect('ws://cockpit/ws/intercom', {
      ...NOBODY_HEARS,
      onOpen: () => {
        heard.push('open');
      },
      onText: (text) => {
        heard.push(`text ${text.slice(0, 15)}`);
      },
    });
    await Promise.resolve();

    socket.sendText(JSON.stringify({ type: 'start' }));
    socket.close();
    socket.sendBinary(FIRST);

    expect(fake.urls).toEqual(['ws://cockpit/ws/intercom']);
    expect(heard).toEqual(['open', 'text {"type":"hello"', 'text {"type":"state"']);
    // What the cockpit heard from Beni: the command, and, the connection being closed, no frame.
    expect(fake.story).toEqual(['start']);
    expect(fake.openConnections).toBe(0);
  });
});
