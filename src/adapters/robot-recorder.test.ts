import { describe, expect, it } from 'vitest';

import type { AudioFrame } from '../audio/frames.ts';
import { INTERCOM_FRAME_BYTES } from '../audio/intercom-frames.ts';
import { FakeClock } from './fake-clock.ts';
import { FakeIntercom } from './fake-intercom.ts';
import { makeIntercomSession } from './nebi-intercom.ts';
import { makeRobotRecorder } from './robot-recorder.ts';
import { waitUntil } from './wait-until.ts';

/** How long a test waits for what the fake cockpit and the recorder do on their own. */
const WAIT_MS = 1_000;

/**
 * The recorder on an intercom with the fake cockpit, with the frames that it hands out, and the
 * listener that it tells that the robot is gone, or back, if the test gives one.
 */
function setUp(onPresence?: (present: boolean) => void): {
  readonly clock: FakeClock;
  readonly cockpit: FakeIntercom;
  readonly recorder: ReturnType<typeof makeRobotRecorder>;
  readonly frames: AudioFrame[];
} {
  const clock = new FakeClock();
  const cockpit = new FakeIntercom({ now: () => clock.now() });
  const intercom = makeIntercomSession({
    url: 'ws://127.0.0.1:8000/ws/intercom',
    connect: cockpit.connect,
    clock,
    signal: new AbortController().signal,
  });
  const recorder = makeRobotRecorder({ intercom, clock, startTimeoutMs: 3_000, onPresence });
  return { clock, cockpit, recorder, frames: [] };
}

/** 20 ms of the robot's microphone, every sample the same. */
function makeMicrophoneFrame(sample: number): Uint8Array {
  const frame = new Uint8Array(INTERCOM_FRAME_BYTES);
  const view = new DataView(frame.buffer);
  for (let offset = 0; offset < frame.length; offset += 2) {
    view.setInt16(offset, sample, true);
  }
  return frame;
}

describe("the robot's recorder, through nebi-cockpit's intercom", () => {
  it("starts the intercom, and hands out the robot's microphone as frames of 512 samples at 16 kHz", async () => {
    const { cockpit, recorder, frames } = setUp();

    const starting = recorder.start((frame) => frames.push(frame));
    expect(await waitUntil(() => cockpit.story.includes('start'), WAIT_MS)).toBe(true);
    // 40 ms of the robot's audio are 640 samples at 16 kHz: one whole frame, and part of another.
    cockpit.sendMicrophoneFrame(makeMicrophoneFrame(1_000));
    cockpit.sendMicrophoneFrame(makeMicrophoneFrame(1_000));
    const started = await starting;

    expect(started.ok).toBe(true);
    expect(frames).toHaveLength(1);
    expect(frames[0]).toHaveLength(512);
    expect(cockpit.story).toEqual(['start']);
  });

  it('hands out the rest of the audio padded as it stops, and lets the intercom go 3 s later', async () => {
    const { clock, cockpit, recorder, frames } = setUp();
    const starting = recorder.start((frame) => frames.push(frame));
    await waitUntil(() => cockpit.story.includes('start'), WAIT_MS);
    cockpit.sendMicrophoneFrame(makeMicrophoneFrame(1_000));
    cockpit.sendMicrophoneFrame(makeMicrophoneFrame(1_000));
    const started = await starting;

    const stopped = started.ok ? await started.recording.stop() : null;
    await clock.advance(2_999);
    const storyBeforeTheLinger = [...cockpit.story];
    await clock.advance(1);

    expect(stopped).toEqual({ ok: true });
    // The 128 samples that did not make a whole frame, then zeros.
    expect(frames).toHaveLength(2);
    expect([...(frames[1] ?? [])].slice(128).every((sample) => sample === 0)).toBe(true);
    expect(storyBeforeTheLinger).toEqual(['start']);
    expect(cockpit.story).toEqual(['start', 'stop']);
  });

  it('tells the loss listener when nebi-cockpit closes the intercom as it records, and its stop then fails', async () => {
    const { cockpit, recorder, frames } = setUp();
    const losses: string[] = [];
    const starting = recorder.start(
      (frame) => frames.push(frame),
      (reason) => losses.push(reason),
    );
    await waitUntil(() => cockpit.story.includes('start'), WAIT_MS);
    cockpit.sendMicrophoneFrame(makeMicrophoneFrame(1_000));
    cockpit.sendMicrophoneFrame(makeMicrophoneFrame(1_000));
    const started = await starting;

    cockpit.closeConnections();
    const stopped = started.ok ? await started.recording.stop() : null;

    expect(losses).toEqual(["nebi-cockpit's intercom closed"]);
    expect(stopped).toEqual({
      ok: false,
      error: "the capture stopped: nebi-cockpit's intercom closed",
    });
  });

  it('says that the robot is gone when no frame comes for 2 s as it records, then that it is back, without ending the recording', async () => {
    const presence: string[] = [];
    const { clock, cockpit, recorder, frames } = setUp((present) =>
      presence.push(present ? 'back' : 'gone'),
    );
    const losses: string[] = [];
    const starting = recorder.start(
      (frame) => frames.push(frame),
      (reason) => losses.push(reason),
    );
    await waitUntil(() => cockpit.story.includes('start'), WAIT_MS);
    cockpit.sendMicrophoneFrame(makeMicrophoneFrame(1_000));
    cockpit.sendMicrophoneFrame(makeMicrophoneFrame(1_000));
    await starting;

    await clock.advance(1_999);
    const beforeTwoSeconds = [...presence];
    await clock.advance(1);
    const afterTwoSeconds = [...presence];
    cockpit.sendMicrophoneFrame(makeMicrophoneFrame(1_000));

    expect(beforeTwoSeconds).toEqual([]);
    expect(afterTwoSeconds).toEqual(['gone']);
    expect(presence).toEqual(['gone', 'back']);
    expect(losses).toEqual([]);
  });

  it('says that the robot is gone as soon as nebi-cockpit says that it dropped, and back once its microphone comes again', async () => {
    const presence: string[] = [];
    const { cockpit, recorder, frames } = setUp((present) =>
      presence.push(present ? 'back' : 'gone'),
    );
    const starting = recorder.start((frame) => frames.push(frame));
    await waitUntil(() => cockpit.story.includes('start'), WAIT_MS);
    cockpit.sendMicrophoneFrame(makeMicrophoneFrame(1_000));
    cockpit.sendMicrophoneFrame(makeMicrophoneFrame(1_000));
    await starting;

    cockpit.setRobotConnected(false);
    await waitUntil(() => presence.length > 0, WAIT_MS);
    const whileDropped = [...presence];
    cockpit.setRobotConnected(true);
    cockpit.sendMicrophoneFrame(makeMicrophoneFrame(1_000));

    expect(whileDropped).toEqual(['gone']);
    expect(presence).toEqual(['gone', 'back']);
  });

  it('does not say that the robot is back for a frame that comes while nebi-cockpit says that it is not connected, but for the next once it says that it is', async () => {
    const presence: string[] = [];
    const { cockpit, recorder, frames } = setUp((present) =>
      presence.push(present ? 'back' : 'gone'),
    );
    const starting = recorder.start((frame) => frames.push(frame));
    await waitUntil(() => cockpit.story.includes('start'), WAIT_MS);
    cockpit.sendMicrophoneFrame(makeMicrophoneFrame(1_000));
    cockpit.sendMicrophoneFrame(makeMicrophoneFrame(1_000));
    await starting;

    cockpit.setRobotConnected(false);
    cockpit.sendMicrophoneFrame(makeMicrophoneFrame(1_000));
    const whileTheLinkIsDown = [...presence];
    cockpit.setRobotConnected(true);
    const whenTheLinkIsBack = [...presence];
    cockpit.sendMicrophoneFrame(makeMicrophoneFrame(1_000));

    expect(whileTheLinkIsDown).toEqual(['gone']);
    expect(whenTheLinkIsBack).toEqual(['gone']);
    expect(presence).toEqual(['gone', 'back']);
  });

  it('lets the intercom go 3 s after a discard, as after a stop, and hands out no frame after it', async () => {
    const { clock, cockpit, recorder, frames } = setUp();
    const starting = recorder.start((frame) => frames.push(frame));
    await waitUntil(() => cockpit.story.includes('start'), WAIT_MS);
    cockpit.sendMicrophoneFrame(makeMicrophoneFrame(1_000));
    cockpit.sendMicrophoneFrame(makeMicrophoneFrame(1_000));
    const started = await starting;
    const handedOutBefore = frames.length;

    if (started.ok) {
      await started.recording.discard();
    }
    cockpit.sendMicrophoneFrame(makeMicrophoneFrame(1_000));
    cockpit.sendMicrophoneFrame(makeMicrophoneFrame(1_000));
    await clock.advance(2_999);
    const storyBeforeTheLinger = [...cockpit.story];
    await clock.advance(1);

    // The 128 samples that did not make a whole frame are dropped, not padded as a stop does.
    expect(started.ok).toBe(true);
    expect(handedOutBefore).toBe(1);
    expect(frames).toHaveLength(1);
    expect(storyBeforeTheLinger).toEqual(['start']);
    expect(cockpit.story).toEqual(['start', 'stop']);
  });

  it('fails to start when the robot gives no audio within the start timeout, and lets the intercom go', async () => {
    const { clock, cockpit, recorder } = setUp();
    const starting = recorder.start(() => undefined);
    await waitUntil(() => cockpit.story.includes('start'), WAIT_MS);

    await clock.advance(3_000);
    const started = await starting;
    await clock.advance(3_000);

    expect(started).toEqual({
      ok: false,
      error: "the robot's microphone gave no audio within 3 s",
    });
    expect(cockpit.story).toEqual(['start', 'stop']);
  });
});
