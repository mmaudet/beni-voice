import { describe, expect, it } from 'vitest';

import { INTERCOM_FRAME_BYTES } from '../audio/intercom-frames.ts';
import type { BodySayResult } from '../conversation/ports.ts';
import { FakeClock } from './fake-clock.ts';
import { FakeIntercom } from './fake-intercom.ts';
import type { ConnectIntercom } from './intercom-socket.ts';
import {
  type IntercomSession,
  type LiveTalk,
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

/** 20 ms of Beni's voice that is not silence, the first byte of which is the number. */
function makeNumberedFrame(number: number): Uint8Array {
  const frame = new Uint8Array(INTERCOM_FRAME_BYTES);
  frame[0] = number;
  return frame;
}

/** Frames of Beni's voice numbered from the first number on. */
function makeNumberedFrames(count: number, first = 1): Uint8Array[] {
  return Array.from({ length: count }, (_, index) => makeNumberedFrame(first + index));
}

/** What the fake cockpit heard of each frame: its number, and 0 for a frame of silence. */
function numbersOf(cockpit: FakeIntercom): number[] {
  return cockpit.audio.map((frame) => frame[0] ?? 0);
}

/** When the fake cockpit heard what it did, in the clock's ms, for the audio or a command. */
function timesOf(cockpit: FakeIntercom, heard: 'audio' | 'talk on' | 'talk off'): number[] {
  return cockpit.heard.flatMap((message) =>
    (message.kind === 'audio' ? 'audio' : message.command) === heard ? [message.at] : [],
  );
}

/** How a talk went once it is over, with when its first frame was sent, or null if none was. */
async function outcomeOf(
  talk: LiveTalk,
): Promise<BodySayResult & { readonly firstFrameAt: number | null }> {
  const end = await talk.whenOver;
  return { ...end, firstFrameAt: talk.firstFrameAt };
}

/** Whether the talk is over by now, which is read without waiting for it. */
function watchOver(talk: LiveTalk): { readonly isOver: () => boolean } {
  let isOver = false;
  void talk.whenOver.then(() => {
    isOver = true;
  });
  return { isOver: () => isOver };
}

describe('a talk whose frames come as they are made', () => {
  it('sends the frames that were handed over as a talk does, each 80 ms before it plays, and ends once the last has played', async () => {
    const { clock, cockpit, intercom } = setUp();

    const talk = intercom.beginTalk();
    talk.push(makeNumberedFrames(10));
    talk.end();
    await clock.advance(199);
    const storyBeforeTheEnd = [...cockpit.story];
    await clock.advance(1);

    expect(await outcomeOf(talk)).toEqual({ ok: true, completed: true, firstFrameAt: 0 });
    expect(storyBeforeTheEnd).not.toContain('talk off');
    // The 10 frames play from 0 to 200 ms, the first at once, so the first 5 go at once.
    expect(timesOf(cockpit, 'audio')).toEqual([0, 0, 0, 0, 0, 20, 40, 60, 80, 100]);
    expect(timesOf(cockpit, 'talk off')).toEqual([200]);
    expect(numbersOf(cockpit)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    expect(cockpit.story.filter((heard) => heard !== 'audio')).toEqual([
      'start',
      'talk on',
      'talk off',
    ]);
  });

  it('sends the frames as they are handed over, with no silence among them while they come in time', async () => {
    const { clock, cockpit, intercom } = setUp();

    const talk = intercom.beginTalk();
    talk.push(makeNumberedFrames(8));
    await clock.advance(30);
    talk.push(makeNumberedFrames(4, 9));
    talk.end();
    await clock.advance(1_000);

    expect(await outcomeOf(talk)).toEqual({ ok: true, completed: true, firstFrameAt: 0 });
    expect(numbersOf(cockpit)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
    expect(timesOf(cockpit, 'audio')).toEqual([0, 0, 0, 0, 0, 20, 40, 60, 80, 100, 120, 140]);
    expect(timesOf(cockpit, 'talk off')).toEqual([240]);
  });

  it('sends a frame of silence in the place of each that has not come by the time it is to be sent, at the same pace, and ends later by as many frames', async () => {
    const { clock, cockpit, intercom } = setUp();

    const talk = intercom.beginTalk();
    talk.push(makeNumberedFrames(5));
    // The frame of the 6th slot is due at 20 ms, those of the next three at 40, 60 and 80.
    await clock.advance(99);
    talk.push(makeNumberedFrames(5, 6));
    talk.end();
    await clock.advance(1_000);

    expect(await outcomeOf(talk)).toEqual({ ok: true, completed: true, firstFrameAt: 0 });
    expect(numbersOf(cockpit)).toEqual([1, 2, 3, 4, 5, 0, 0, 0, 0, 6, 7, 8, 9, 10]);
    expect(timesOf(cockpit, 'audio')).toEqual([
      0, 0, 0, 0, 0, 20, 40, 60, 80, 100, 120, 140, 160, 180,
    ]);
    // 14 frames, 4 of them silence, play from 0 to 280 ms.
    expect(timesOf(cockpit, 'talk off')).toEqual([280]);
  });

  it('goes on with silence for as long as the voice goes on, and ends once it has, at the end of the frames sent', async () => {
    const { clock, cockpit, intercom } = setUp();

    const talk = intercom.beginTalk();
    talk.push(makeNumberedFrames(1));
    await clock.advance(300);
    const storyWhileItWaits = [...cockpit.story];
    talk.end();
    await clock.advance(1_000);

    expect(await outcomeOf(talk)).toEqual({ ok: true, completed: true, firstFrameAt: 0 });
    // By 300 ms, the frames due by 380 ms have gone: the first 20, of which one is the voice's.
    expect(numbersOf(cockpit)).toEqual([1, ...Array.from({ length: 19 }, () => 0)]);
    expect(storyWhileItWaits).not.toContain('talk off');
    expect(timesOf(cockpit, 'talk off')).toEqual([400]);
  });

  it('says nothing but that it talks for a voice that ends with no frame', async () => {
    const { clock, cockpit, intercom } = setUp();

    const talk = intercom.beginTalk();
    talk.end();
    await clock.advance(100);

    expect(await outcomeOf(talk)).toEqual({ ok: true, completed: true, firstFrameAt: null });
    expect(cockpit.story).toEqual(['start', 'talk on', 'talk off']);
  });

  it('tells when the first frame is sent, which is once the robot has handed over its speaker, and not before', async () => {
    const { clock, cockpit, intercom } = setUp();
    cockpit.holdsAnswerToTalk = true;

    const talk = intercom.beginTalk();
    talk.push(makeNumberedFrames(5));
    talk.end();
    await clock.advance(70);
    const audioBeforeTheReport = cockpit.audio.length;
    const firstFrameBeforeTheReport = talk.firstFrameAt;
    cockpit.answerHeldTalks();
    await clock.advance(1_000);

    expect(audioBeforeTheReport).toBe(0);
    expect(firstFrameBeforeTheReport).toBeNull();
    expect(await outcomeOf(talk)).toEqual({ ok: true, completed: true, firstFrameAt: 70 });
    expect(timesOf(cockpit, 'audio')).toEqual([70, 70, 70, 70, 70]);
    expect(timesOf(cockpit, 'talk off')).toEqual([170]);
  });

  it("fails with nebi-cockpit's reason when another client talks, and sends no audio", async () => {
    const { clock, cockpit, intercom } = setUp();
    cockpit.speakerHeldElsewhere = true;

    const talk = intercom.beginTalk();
    talk.push(makeNumberedFrames(5));
    talk.end();
    await clock.advance(1_000);

    expect(await outcomeOf(talk)).toEqual({
      ok: false,
      error: 'Another cockpit tab is talking',
      firstFrameAt: null,
    });
    expect(cockpit.story).toEqual(['start', 'talk on']);
  });

  it('fails, with nothing sent but its start, when no robot is connected to the cockpit', async () => {
    const { clock, cockpit, intercom } = setUp();
    cockpit.robotConnected = false;

    const talk = intercom.beginTalk();
    talk.push(makeNumberedFrames(5));
    await clock.advance(1_000);

    expect(await outcomeOf(talk)).toEqual({
      ok: false,
      error: 'Robot not connected',
      firstFrameAt: null,
    });
    expect(cockpit.audio).toEqual([]);
  });

  it('stops sending when it is cut, says that it stops talking at once, and reports it cut', async () => {
    const { clock, cockpit, intercom } = setUp();

    const talk = intercom.beginTalk();
    talk.push(makeNumberedFrames(50));
    await clock.advance(40);
    talk.cut();
    await clock.advance(1_000);

    expect(await outcomeOf(talk)).toEqual({ ok: true, completed: false, firstFrameAt: 0 });
    // By 40 ms, the frames due by 120 ms have gone: the first 7.
    expect(cockpit.audio).toHaveLength(7);
    expect(timesOf(cockpit, 'talk off')).toEqual([40]);
  });

  it('is cut before it takes the speaker when it is cut as the cockpit has not handed it over', async () => {
    const { clock, cockpit, intercom } = setUp();
    cockpit.holdsAnswerToTalk = true;

    const talk = intercom.beginTalk();
    talk.push(makeNumberedFrames(5));
    await clock.advance(10);
    talk.cut();
    cockpit.answerHeldTalks();
    await clock.advance(1_000);

    expect(await outcomeOf(talk)).toEqual({ ok: true, completed: false, firstFrameAt: null });
    expect(cockpit.audio).toEqual([]);
    expect(cockpit.story).toEqual(['start', 'talk on', 'talk off']);
  });

  it('is over as soon as it is cut while the robot has not handed over its speaker, and gives the speaker back once the robot does', async () => {
    const { clock, cockpit, intercom } = setUp();
    cockpit.holdsAnswerToTalk = true;

    const talk = intercom.beginTalk();
    talk.push(makeNumberedFrames(5));
    await clock.advance(10);
    const watched = watchOver(talk);
    talk.cut();
    await clock.advance(0);
    const wasOver = watched.isOver();
    const storyWhileTheTakeIsHeld = [...cockpit.story];
    cockpit.answerHeldTalks();
    await clock.advance(10);

    expect(wasOver).toBe(true);
    expect(storyWhileTheTakeIsHeld).toEqual(['start', 'talk on']);
    expect(await outcomeOf(talk)).toEqual({ ok: true, completed: false, firstFrameAt: null });
    expect(cockpit.story).toEqual(['start', 'talk on', 'talk off']);
    expect(cockpit.audio).toEqual([]);
  });

  it('is over as soon as it is cut while the cockpit has not answered its start, which would fail it after 5 s', async () => {
    const { clock, cockpit, intercom } = setUp();
    cockpit.answersCommands = false;

    const talk = intercom.beginTalk();
    talk.push(makeNumberedFrames(5));
    await clock.advance(10);
    const watched = watchOver(talk);
    talk.cut();
    await clock.advance(0);
    const wasOver = watched.isOver();
    await clock.advance(5_000);

    expect(wasOver).toBe(true);
    expect(await outcomeOf(talk)).toEqual({ ok: true, completed: false, firstFrameAt: null });
    // The intercom that did not start is left as the start that failed leaves it, and no talk is asked.
    expect(cockpit.story).toEqual(['start', 'stop']);
  });

  it('is over as soon as it is cut while it waits for the talk before it, which the next talk then waits for as well', async () => {
    const { clock, cockpit, intercom } = setUp();
    cockpit.holdsAnswerToTalk = true;
    const first = intercom.beginTalk();
    first.push(makeNumberedFrames(5));
    await clock.advance(10);
    const second = intercom.beginTalk();
    second.push(makeNumberedFrames(5, 6));
    await clock.advance(10);

    const watched = watchOver(second);
    second.cut();
    const third = intercom.beginTalk();
    third.push(makeNumberedFrames(2, 11));
    third.end();
    await clock.advance(0);
    const wasOver = watched.isOver();
    const storyWhileTheFirstHoldsTheTake = [...cockpit.story];
    cockpit.holdsAnswerToTalk = false;
    cockpit.answerHeldTalks();
    await clock.advance(1_000);

    expect(wasOver).toBe(true);
    expect(storyWhileTheFirstHoldsTheTake).toEqual(['start', 'talk on']);
    expect(await outcomeOf(first)).toEqual({ ok: true, completed: false, firstFrameAt: null });
    expect(await outcomeOf(second)).toEqual({ ok: true, completed: false, firstFrameAt: null });
    expect(await outcomeOf(third)).toEqual({ ok: true, completed: true, firstFrameAt: 20 });
    // The third talk talks once the first has said that it stops, and not before.
    expect(cockpit.story).toEqual([
      'start',
      'talk on',
      'talk off',
      'talk on',
      'audio',
      'audio',
      'talk off',
    ]);
    expect(numbersOf(cockpit)).toEqual([11, 12]);
  });

  it('is cut before it asks to talk when it was cut as soon as it began', async () => {
    const { clock, cockpit, intercom } = setUp();

    const talk = intercom.beginTalk();
    talk.cut();
    await clock.advance(10);

    expect(await outcomeOf(talk)).toEqual({ ok: true, completed: false, firstFrameAt: null });
    expect(cockpit.story).toEqual(['start']);
  });

  it('drops the frames that are handed over once it is cut, or has ended', async () => {
    const { clock, cockpit, intercom } = setUp();

    const cut = intercom.beginTalk();
    cut.push(makeNumberedFrames(10));
    await clock.advance(10);
    cut.cut();
    cut.push(makeNumberedFrames(3, 20));
    await clock.advance(100);
    await cut.whenOver;
    const ended = intercom.beginTalk();
    ended.push(makeNumberedFrames(1, 30));
    ended.end();
    ended.push(makeNumberedFrames(1, 31));
    await clock.advance(1_000);
    await ended.whenOver;

    // The first five frames of the talk that was cut went at once, and the one of the other.
    expect(numbersOf(cockpit)).toEqual([1, 2, 3, 4, 5, 30]);
  });

  it('is cut by a newer talk, which talks once it has stopped, whichever kind it is', async () => {
    const { clock, cockpit, intercom } = setUp();

    const first = intercom.beginTalk();
    first.push(makeNumberedFrames(10));
    await clock.advance(40);
    const second = intercom.talk([makeNumberedFrame(30)]);
    await clock.advance(1_000);
    const third = intercom.beginTalk();
    third.push(makeNumberedFrames(1, 40));
    third.end();
    await clock.advance(1_000);

    expect(await outcomeOf(first)).toEqual({ ok: true, completed: false, firstFrameAt: 0 });
    expect(await second).toEqual({ ok: true, completed: true });
    expect(await outcomeOf(third)).toEqual({ ok: true, completed: true, firstFrameAt: 1_040 });
    expect(cockpit.story.filter((heard) => heard !== 'audio')).toEqual([
      'start',
      'talk on',
      'talk off',
      'talk on',
      'talk off',
      'talk on',
      'talk off',
    ]);
  });

  it('cuts the talk under way as a stop of the talking does', async () => {
    const { clock, intercom } = setUp();

    const talk = intercom.beginTalk();
    talk.push(makeNumberedFrames(50));
    await clock.advance(40);
    intercom.stopTalking();
    await clock.advance(1_000);

    expect(await outcomeOf(talk)).toEqual({ ok: true, completed: false, firstFrameAt: 0 });
  });

  it('is cut when the cockpit closes the intercom, and reports it cut', async () => {
    const { clock, cockpit, intercom } = setUp();

    const talk = intercom.beginTalk();
    talk.push(makeNumberedFrames(50));
    await clock.advance(40);
    cockpit.closeConnections();
    await clock.advance(1_000);

    expect(await outcomeOf(talk)).toEqual({ ok: true, completed: false, firstFrameAt: 0 });
    expect(cockpit.audio).toHaveLength(7);
  });

  it('is cut when beni-voice ends its session', async () => {
    const session = new AbortController();
    const clock = new FakeClock();
    const cockpit = new FakeIntercom({ now: () => clock.now() });
    const intercom = makeIntercomSession({
      url: INTERCOM_URL,
      connect: cockpit.connect,
      clock,
      signal: session.signal,
    });

    const talk = intercom.beginTalk();
    talk.push(makeNumberedFrames(50));
    await clock.advance(40);
    session.abort();
    await clock.advance(1_000);

    expect(await outcomeOf(talk)).toEqual({ ok: true, completed: false, firstFrameAt: 0 });
    expect(cockpit.openConnections).toBe(0);
  });

  it('holds the intercom while it talks, and lets it go 3 s after it has', async () => {
    const { clock, cockpit, intercom } = setUp();

    const talk = intercom.beginTalk();
    talk.push(makeNumberedFrames(1));
    talk.end();
    await clock.advance(2_999);
    const storyBeforeTheLinger = [...cockpit.story];
    await clock.advance(1_000);

    expect(await outcomeOf(talk)).toEqual({ ok: true, completed: true, firstFrameAt: 0 });
    expect(storyBeforeTheLinger).not.toContain('stop');
    expect(timesOf(cockpit, 'talk off')).toEqual([20]);
    expect(cockpit.story).toContain('stop');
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
