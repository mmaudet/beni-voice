import { describe, expect, it } from 'vitest';

import { INTERCOM_FRAME_BYTES } from '../audio/intercom-frames.ts';
import { FakeClock } from './fake-clock.ts';
import { FakeIntercom } from './fake-intercom.ts';
import type { ConnectIntercom } from './intercom-socket.ts';
import {
  type IntercomSession,
  makeIntercomSession,
  makeNebiIntercom,
  type MicrophoneListener,
} from './nebi-intercom.ts';

const INTERCOM_URL = 'ws://127.0.0.1:8000/ws/intercom';

/** An intercom session on a fake clock, with the fake cockpit that it connects to. */
function setUp(connect?: (cockpit: FakeIntercom) => ConnectIntercom): {
  readonly clock: FakeClock;
  readonly cockpit: FakeIntercom;
  readonly intercom: IntercomSession;
} {
  const clock = new FakeClock();
  const cockpit = new FakeIntercom({ now: () => clock.now() });
  const intercom = makeIntercomSession({
    url: INTERCOM_URL,
    connect: connect?.(cockpit) ?? cockpit.connect,
    clock,
    signal: new AbortController().signal,
  });
  return { clock, cockpit, intercom };
}

/** 20 ms of the robot's microphone, or of Beni's voice: silence. */
function makeFrame(): Uint8Array {
  return new Uint8Array(INTERCOM_FRAME_BYTES);
}

/** A listener that keeps what it is told: the frames it heard, and why the intercom closed. */
function makeKeptListener(): MicrophoneListener & {
  readonly frames: Uint8Array[];
  readonly closures: string[];
  readonly links: boolean[];
} {
  const frames: Uint8Array[] = [];
  const closures: string[] = [];
  const links: boolean[] = [];
  return {
    frames,
    closures,
    links,
    onFrame: (pcm) => frames.push(pcm),
    onClosed: (reason) => closures.push(reason),
    onRobotLink: (connected) => links.push(connected),
  };
}

describe("the robot's intercom session, which Beni's voice and the robot's microphone share", () => {
  it('answers a talk although a listener of the robot link throws as the cockpit says its state', async () => {
    // The listener's exception is let go where it leaves the session, as the test is about what the
    // session has done by then.
    const { clock, intercom } = setUp(
      (cockpit) => (url, listener) =>
        cockpit.connect(url, {
          ...listener,
          onText: (text) => {
            try {
              listener.onText(text);
            } catch {
              // Let go.
            }
          },
        }),
    );
    await intercom.listen({
      ...makeKeptListener(),
      onRobotLink: () => {
        throw new Error('a listener that fails');
      },
    });

    const talked = intercom.talk([makeFrame()]);
    await clock.advance(5_000);

    expect(await talked).toEqual({ ok: true, completed: true });
  });

  it('tells each listener of each frame and of the robot link, and of the close if it still listens', async () => {
    const { cockpit, intercom } = setUp();
    const first = makeKeptListener();
    const second = makeKeptListener();
    const firstListening = await intercom.listen(first);
    await intercom.listen(second);
    const frame = makeFrame();

    cockpit.sendMicrophoneFrame(frame);
    cockpit.setRobotConnected(false);
    if (firstListening.ok) {
      firstListening.stop();
    }
    cockpit.sendMicrophoneFrame(frame);
    cockpit.closeConnections();

    expect(first.frames).toHaveLength(1);
    expect(second.frames).toHaveLength(2);
    expect(first.links).toEqual([false]);
    expect(second.links).toEqual([false]);
    expect(first.closures).toEqual([]);
    expect(second.closures).toEqual(["nebi-cockpit's intercom closed"]);
  });

  it('holds the intercom for a listening and a talk alike, and lets it go 3 s after the last of them', async () => {
    const { clock, cockpit, intercom } = setUp();
    const listening = await intercom.listen(makeKeptListener());

    const talked = intercom.talk([makeFrame()]);
    await clock.advance(100);
    const completed = await talked;
    await clock.advance(10_000);
    const storyWhileListening = [...cockpit.story];
    if (listening.ok) {
      listening.stop();
    }
    await clock.advance(2_999);
    const storyBeforeTheLinger = [...cockpit.story];
    await clock.advance(1);

    expect(completed).toEqual({ ok: true, completed: true });
    expect(cockpit.urls).toHaveLength(1);
    expect(storyWhileListening).toEqual(['start', 'talk on', 'audio', 'talk off']);
    expect(storyBeforeTheLinger).toEqual(['start', 'talk on', 'audio', 'talk off']);
    expect(cockpit.story).toEqual(['start', 'talk on', 'audio', 'talk off', 'stop']);
  });

  it('lets the intercom go once each of two listenings of one listener has stopped', async () => {
    const { clock, cockpit, intercom } = setUp();
    const listener = makeKeptListener();
    const first = await intercom.listen(listener);
    const second = await intercom.listen(listener);

    if (first.ok) {
      first.stop();
    }
    await clock.advance(10_000);
    const storyWithOneListening = [...cockpit.story];
    if (second.ok) {
      second.stop();
    }
    await clock.advance(3_000);

    expect(storyWithOneListening).toEqual(['start']);
    expect(cockpit.story).toEqual(['start', 'stop']);
  });
});

describe('the take of a talk, which is how long the robot takes to hand over its speaker', () => {
  it("is the time from the request to talk to the cockpit's report that Beni is talking", async () => {
    const { clock, cockpit, intercom } = setUp();
    cockpit.holdsAnswerToTalk = true;
    const takes: number[] = [];

    const talked = intercom.talk([makeFrame()], (takeMs) => takes.push(takeMs));
    await clock.advance(0);
    const storyAtTheRequest = [...cockpit.story];
    await clock.advance(120);
    const takesBeforeTheReport = [...takes];
    cockpit.answerHeldTalks();
    await clock.advance(1_000);

    expect(storyAtTheRequest).toEqual(['start', 'talk on']);
    expect(takesBeforeTheReport).toEqual([]);
    expect(takes).toEqual([120]);
    expect(await talked).toEqual({ ok: true, completed: true });
  });

  it('is reported before the audio is sent, once for each talk', async () => {
    const { clock, cockpit, intercom } = setUp();
    cockpit.holdsAnswerToTalk = true;
    const takes: number[] = [];

    const first = intercom.talk([makeFrame()], (takeMs) => takes.push(takeMs));
    await clock.advance(30);
    const audioBeforeTheReport = cockpit.audio.length;
    cockpit.answerHeldTalks();
    await clock.advance(1_000);
    const second = intercom.talk([makeFrame()], (takeMs) => takes.push(takeMs));
    await clock.advance(50);
    cockpit.answerHeldTalks();
    await clock.advance(1_000);

    expect(audioBeforeTheReport).toBe(0);
    expect(takes).toEqual([30, 50]);
    expect(await first).toEqual({ ok: true, completed: true });
    expect(await second).toEqual({ ok: true, completed: true });
  });

  it('is not reported when the cockpit does not report that Beni is talking, as when another client talks', async () => {
    const { clock, cockpit, intercom } = setUp();
    cockpit.speakerHeldElsewhere = true;
    const takes: number[] = [];

    const talked = intercom.talk([makeFrame()], (takeMs) => takes.push(takeMs));
    await clock.advance(1_000);

    expect(await talked).toEqual({ ok: false, error: 'Another cockpit tab is talking' });
    expect(takes).toEqual([]);
  });

  it('is not reported when the cockpit does not answer, which fails the talk after 5 s', async () => {
    const { clock, cockpit, intercom } = setUp();
    cockpit.holdsAnswerToTalk = true;
    const takes: number[] = [];

    const talked = intercom.talk([makeFrame()], (takeMs) => takes.push(takeMs));
    await clock.advance(5_000);

    expect(await talked).toEqual({
      ok: false,
      error: "nebi-cockpit's intercom did not answer within 5 s",
    });
    expect(takes).toEqual([]);
  });
});

describe("the robot's intercom through nebi-cockpit at its HTTP address", () => {
  it.each([
    { cockpit: 'http://127.0.0.1:8000', intercom: 'ws://127.0.0.1:8000/ws/intercom' },
    { cockpit: 'http://127.0.0.1:8000/', intercom: 'ws://127.0.0.1:8000/ws/intercom' },
    {
      cockpit: 'https://cockpit.example/robot',
      intercom: 'wss://cockpit.example/robot/ws/intercom',
    },
  ])('connects to $intercom for the cockpit at $cockpit', async ({ cockpit, intercom }) => {
    const clock = new FakeClock();
    const fake = new FakeIntercom({ now: () => clock.now() });
    const session = makeNebiIntercom({
      url: cockpit,
      clock,
      signal: new AbortController().signal,
      connect: fake.connect,
    });

    const checking = session.check();
    await clock.advance(0);

    expect(await checking).toEqual({ ok: true });
    expect(fake.urls).toEqual([intercom]);
  });
});
