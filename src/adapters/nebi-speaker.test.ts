import { describe, expect, it } from 'vitest';

import { INTERCOM_FRAME_BYTES } from '../audio/intercom-frames.ts';
import { WAV_HEADER_BYTES, encodeWav } from '../audio/wav.ts';
import type { BodySayResult, RobotSpeaker, RobotSpeech } from '../conversation/ports.ts';
import { FakeClock } from './fake-clock.ts';
import { FakeIntercom } from './fake-intercom.ts';
import { makeIntercomSession } from './nebi-intercom.ts';
import { makeNebiSpeaker } from './nebi-speaker.ts';

const INTERCOM_URL = 'ws://127.0.0.1:8000/ws/intercom';

/** The robot's speaker on a fake clock, with the fake cockpit that its intercom connects to. */
function setUp(): {
  readonly clock: FakeClock;
  readonly cockpit: FakeIntercom;
  readonly speaker: RobotSpeaker;
} {
  const clock = new FakeClock();
  const cockpit = new FakeIntercom({ now: () => clock.now() });
  const intercom = makeIntercomSession({
    url: INTERCOM_URL,
    connect: cockpit.connect,
    clock,
    signal: new AbortController().signal,
  });
  return { clock, cockpit, speaker: makeNebiSpeaker({ intercom }) };
}

/**
 * Samples that last this many 20 ms frames at 48 kHz, which are the frames of the intercom as they
 * are: those of the frame number n are all n, from the first number on.
 */
function makePcm(frameCount: number, first = 1): Uint8Array {
  const pcm = new Uint8Array(frameCount * INTERCOM_FRAME_BYTES);
  const view = new DataView(pcm.buffer);
  for (let sample = 0; sample < pcm.length / 2; sample += 1) {
    view.setInt16(sample * 2, first + Math.floor(sample / 960), true);
  }
  return pcm;
}

/** A WAV that lasts this many frames, which the frames of the intercom are numbered from 1 in. */
function makeWav(frameCount: number): Uint8Array {
  return encodeWav(makePcm(frameCount), 48_000);
}

/** The number of each frame that the fake cockpit heard, 0 for silence. */
function numbersOf(cockpit: FakeIntercom): number[] {
  return cockpit.audio.map((frame) => new DataView(frame.buffer).getInt16(0, true));
}

/** When the fake cockpit heard what it did, in the clock's ms. */
function timesOf(cockpit: FakeIntercom, heard: 'audio' | 'talk on' | 'talk off'): number[] {
  return cockpit.heard.flatMap((message) =>
    (message.kind === 'audio' ? 'audio' : message.command) === heard ? [message.at] : [],
  );
}

/**
 * How a speech ends, with when its first frame was sent, or null if none was, when the robot said
 * it, to its end or not; why the robot could not say it, otherwise.
 */
async function finishAndTime(
  speech: RobotSpeech,
): Promise<BodySayResult | (BodySayResult & { readonly firstFrameAt: number | null })> {
  const end = await speech.finish();
  return end.ok ? { ...end, firstFrameAt: speech.firstFrameAt } : end;
}

describe("the robot's speaker, through nebi-cockpit's intercom", () => {
  it('sends nothing before the first piece is written, and asks the robot to talk once it is', async () => {
    const { clock, cockpit, speaker } = setUp();

    const speech = speaker.start();
    await clock.advance(1_000);
    const storyBeforeTheFirstPiece = [...cockpit.story];
    speech.write(makeWav(5));
    await clock.advance(0);

    expect(storyBeforeTheFirstPiece).toEqual([]);
    expect(cockpit.story.slice(0, 2)).toEqual(['start', 'talk on']);
    expect(cockpit.urls).toEqual([INTERCOM_URL]);
  });

  it("sends the frames of a whole WAV as the talk does, and finishes at the end of the last frame's slot", async () => {
    const { clock, cockpit, speaker } = setUp();
    const speech = speaker.start();

    speech.write(makeWav(10));
    const finishing = finishAndTime(speech);
    await clock.advance(199);
    const storyBeforeTheEnd = [...cockpit.story];
    await clock.advance(1);

    expect(await finishing).toEqual({ ok: true, completed: true, firstFrameAt: 0 });
    expect(storyBeforeTheEnd).not.toContain('talk off');
    expect(numbersOf(cockpit)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    expect(timesOf(cockpit, 'audio')).toEqual([0, 0, 0, 0, 0, 20, 40, 60, 80, 100]);
    expect(timesOf(cockpit, 'talk off')).toEqual([200]);
  });

  it('sends the frames of a WAV that comes in pieces as each is whole, whatever the pieces cut', async () => {
    const { clock, cockpit, speaker } = setUp();
    const wav = makeWav(6);
    const speech = speaker.start();

    // The first piece holds the header and the first frame but 10 bytes, the second the end of
    // that frame, the next, and a byte of the third, and the last piece the rest.
    const data = WAV_HEADER_BYTES;
    speech.write(wav.slice(0, data + INTERCOM_FRAME_BYTES - 10));
    await clock.advance(0);
    const storyAfterThePartOfAFrame = [...cockpit.story];
    speech.write(wav.slice(data + INTERCOM_FRAME_BYTES - 10, data + 2 * INTERCOM_FRAME_BYTES + 1));
    speech.write(wav.slice(data + 2 * INTERCOM_FRAME_BYTES + 1));
    const finishing = finishAndTime(speech);
    await clock.advance(1_000);

    expect(storyAfterThePartOfAFrame).toEqual([]);
    expect(await finishing).toEqual({ ok: true, completed: true, firstFrameAt: 0 });
    expect(numbersOf(cockpit)).toEqual([1, 2, 3, 4, 5, 6]);
  });

  it('resamples audio at another rate than the intercom, as the body does', async () => {
    const { clock, cockpit, speaker } = setUp();
    // 20 ms of 24 kHz audio, 480 samples, each 3.
    const pcm = new Uint8Array(960);
    const view = new DataView(pcm.buffer);
    for (let sample = 0; sample < 480; sample += 1) {
      view.setInt16(sample * 2, 3, true);
    }
    const speech = speaker.start();

    speech.write(encodeWav(pcm, 24_000));
    const finishing = finishAndTime(speech);
    await clock.advance(1_000);

    expect(await finishing).toEqual({ ok: true, completed: true, firstFrameAt: 0 });
    expect(cockpit.audio).toHaveLength(1);
    expect(numbersOf(cockpit)).toEqual([3]);
  });

  it('sends frames of silence for the pieces that come late, and finishes at the end of the frames sent', async () => {
    const { clock, cockpit, speaker } = setUp();
    const wav = makeWav(15);
    const speech = speaker.start();

    // The first 10 frames are the voice's by the first piece. The frame of the slot k goes at
    // 20 k - 80 ms, so by 300 ms the frames of the first 20 slots have been due.
    speech.write(wav.slice(0, WAV_HEADER_BYTES + 10 * INTERCOM_FRAME_BYTES));
    await clock.advance(300);
    speech.write(wav.slice(WAV_HEADER_BYTES + 10 * INTERCOM_FRAME_BYTES));
    const finishing = finishAndTime(speech);
    await clock.advance(1_000);

    expect(await finishing).toEqual({ ok: true, completed: true, firstFrameAt: 0 });
    expect(numbersOf(cockpit)).toEqual([
      1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 11, 12, 13, 14, 15,
    ]);
    // 25 frames play from 0 to 500 ms.
    expect(timesOf(cockpit, 'talk off')).toEqual([500]);
  });

  it('ends the talk at the end of the audio, whatever the pieces that came late', async () => {
    const { clock, cockpit, speaker } = setUp();
    const speech = speaker.start();

    speech.write(makeWav(2));
    await clock.advance(100);
    const finishing = finishAndTime(speech);
    await clock.advance(1_000);

    expect(await finishing).toEqual({ ok: true, completed: true, firstFrameAt: 0 });
    // At 100 ms, the frames due by 180 ms have gone: the first 10, of which 8 are silence.
    expect(numbersOf(cockpit)).toEqual([1, 2, 0, 0, 0, 0, 0, 0, 0, 0]);
    expect(timesOf(cockpit, 'talk off')).toEqual([200]);
  });

  it('fills the end of the last frame with silence, as the whole WAV is', async () => {
    const { clock, cockpit, speaker } = setUp();
    const speech = speaker.start();

    speech.write(encodeWav(makePcm(2).slice(0, INTERCOM_FRAME_BYTES + 200), 48_000));
    const finishing = finishAndTime(speech);
    await clock.advance(1_000);

    expect(await finishing).toEqual({ ok: true, completed: true, firstFrameAt: 0 });
    expect(cockpit.audio).toHaveLength(2);
    expect(cockpit.audio[1]?.slice(0, 200)).toEqual(
      makePcm(2).slice(INTERCOM_FRAME_BYTES).slice(0, 200),
    );
    expect(cockpit.audio[1]?.slice(200)).toEqual(new Uint8Array(INTERCOM_FRAME_BYTES - 200));
  });

  it('says that the robot said nothing, and sends nothing, when no piece was written', async () => {
    const { clock, cockpit, speaker } = setUp();

    const finishing = finishAndTime(speaker.start());
    await clock.advance(1_000);

    expect(await finishing).toEqual({ ok: true, completed: true, firstFrameAt: null });
    expect(cockpit.story).toEqual([]);
  });

  it('tells when the first frame went, which is once the robot has handed over its speaker, and not before', async () => {
    const { clock, cockpit, speaker } = setUp();
    cockpit.holdsAnswerToTalk = true;
    const speech = speaker.start();

    const firstFrameBeforeAnyPiece = speech.firstFrameAt;
    speech.write(makeWav(5));
    const finishing = finishAndTime(speech);
    await clock.advance(30);
    const firstFrameBeforeTheReport = speech.firstFrameAt;
    cockpit.answerHeldTalks();
    await clock.advance(1_000);

    expect(firstFrameBeforeAnyPiece).toBeNull();
    expect(firstFrameBeforeTheReport).toBeNull();
    expect(await finishing).toEqual({ ok: true, completed: true, firstFrameAt: 30 });
  });

  it.each([
    {
      what: 'a stereo WAV',
      piece: ((): Uint8Array => {
        const wav = makeWav(2);
        new DataView(wav.buffer).setUint16(22, 2, true);
        return wav;
      })(),
    },
    { what: 'bytes that are no WAV', piece: new TextEncoder().encode('no audio here, at all') },
  ])('refuses $what, which its first piece shows, and sends nothing', async ({ piece }) => {
    const { clock, cockpit, speaker } = setUp();
    const speech = speaker.start();

    speech.write(piece);
    speech.write(makeWav(2));
    const finishing = finishAndTime(speech);
    await clock.advance(1_000);

    expect(await finishing).toEqual({ ok: false, error: 'the audio is no 16-bit mono WAV' });
    expect(cockpit.story).toEqual([]);
  });

  it('refuses a WAV with no sample, as there is nothing to say', async () => {
    const { clock, cockpit, speaker } = setUp();
    const speech = speaker.start();

    speech.write(encodeWav(new Uint8Array(0), 24_000));
    const finishing = finishAndTime(speech);
    await clock.advance(1_000);

    expect(await finishing).toEqual({ ok: false, error: 'the audio holds no sample' });
    expect(cockpit.story).toEqual([]);
  });

  it("says why the robot did not speak, with nebi-cockpit's own reason, when it does not take the speaker", async () => {
    const { clock, cockpit, speaker } = setUp();
    cockpit.speakerHeldElsewhere = true;
    const speech = speaker.start();

    speech.write(makeWav(5));
    speech.write(makePcm(5, 6));
    const finishing = finishAndTime(speech);
    await clock.advance(1_000);

    expect(await finishing).toEqual({ ok: false, error: 'Another cockpit tab is talking' });
    expect(cockpit.audio).toEqual([]);
  });

  it('cuts the talk when it stops, says that it stops talking at once, and says it was cut', async () => {
    const { clock, cockpit, speaker } = setUp();
    const speech = speaker.start();
    speech.write(makeWav(50));
    await clock.advance(40);

    const stopping = speech.stop();
    await clock.advance(0);
    await stopping;
    const finishing = finishAndTime(speech);
    await clock.advance(1_000);

    expect(await finishing).toEqual({ ok: true, completed: false, firstFrameAt: 0 });
    // By 40 ms, the frames due by 120 ms have gone: the first 7.
    expect(cockpit.audio).toHaveLength(7);
    expect(timesOf(cockpit, 'talk off')).toEqual([40]);
  });

  it('is stopped once the talk has stopped, for the turn to go on from the robot being quiet', async () => {
    const { clock, cockpit, speaker } = setUp();
    const speech = speaker.start();
    speech.write(makeWav(50));
    await clock.advance(40);
    let storyWhenStopped: string[] = [];

    const stopping = speech.stop().then(() => {
      storyWhenStopped = [...cockpit.story];
    });
    await clock.advance(0);
    await stopping;

    expect(storyWhenStopped.at(-1)).toBe('talk off');
  });

  it('is stopped at once while the robot has not handed over its speaker, which it then gets back, and says it was cut', async () => {
    const { clock, cockpit, speaker } = setUp();
    cockpit.holdsAnswerToTalk = true;
    const speech = speaker.start();
    speech.write(makeWav(5));
    await clock.advance(10);
    let hasStopped = false;

    const stopping = speech.stop().then(() => {
      hasStopped = true;
    });
    await clock.advance(0);
    const wasStopped = hasStopped;
    cockpit.answerHeldTalks();
    await clock.advance(10);
    await stopping;

    expect(wasStopped).toBe(true);
    expect(await finishAndTime(speech)).toEqual({ ok: true, completed: false, firstFrameAt: null });
    expect(cockpit.audio).toEqual([]);
    expect(cockpit.story).toEqual(['start', 'talk on', 'talk off']);
  });

  it('is stopped at once while the cockpit has not answered its start, which a turn that is stopped would wait 5 s for', async () => {
    const { clock, cockpit, speaker } = setUp();
    cockpit.answersCommands = false;
    const speech = speaker.start();
    speech.write(makeWav(5));
    await clock.advance(10);
    let hasStopped = false;

    const stopping = speech.stop().then(() => {
      hasStopped = true;
    });
    await clock.advance(0);
    const wasStopped = hasStopped;
    await clock.advance(5_000);
    await stopping;

    expect(wasStopped).toBe(true);
    expect(await finishAndTime(speech)).toEqual({ ok: true, completed: false, firstFrameAt: null });
    // The intercom that did not start is left as the start that failed leaves it, and no talk is asked.
    expect(cockpit.story).toEqual(['start', 'stop']);
  });

  it('stops before it began to talk with nothing sent, and writes nothing after it stopped', async () => {
    const { clock, cockpit, speaker } = setUp();
    const speech = speaker.start();

    await speech.stop();
    speech.write(makeWav(5));
    const finishing = finishAndTime(speech);
    await clock.advance(1_000);

    expect(await finishing).toEqual({ ok: true, completed: false, firstFrameAt: null });
    expect(cockpit.story).toEqual([]);
  });

  it('is cut by a newer speech, which talks once it has stopped, and says it was cut', async () => {
    const { clock, cockpit, speaker } = setUp();
    const first = speaker.start();
    first.write(makeWav(50));
    await clock.advance(40);

    const second = speaker.start();
    second.write(encodeWav(makePcm(1, 51), 48_000));
    const secondFinishing = finishAndTime(second);
    const firstFinishing = finishAndTime(first);
    await clock.advance(1_000);

    expect(await firstFinishing).toEqual({ ok: true, completed: false, firstFrameAt: 0 });
    expect(await secondFinishing).toEqual({ ok: true, completed: true, firstFrameAt: 40 });
    expect(cockpit.story.filter((heard) => heard !== 'audio')).toEqual([
      'start',
      'talk on',
      'talk off',
      'talk on',
      'talk off',
    ]);
    expect(numbersOf(cockpit).at(-1)).toBe(51);
  });

  it('says its speeches one after the other, each from its own first frame', async () => {
    const { clock, cockpit, speaker } = setUp();

    const first = speaker.start();
    first.write(makeWav(5));
    const firstFinishing = finishAndTime(first);
    await clock.advance(200);
    const second = speaker.start();
    second.write(encodeWav(makePcm(3, 11), 48_000));
    const secondFinishing = finishAndTime(second);
    await clock.advance(1_000);

    expect(await firstFinishing).toEqual({ ok: true, completed: true, firstFrameAt: 0 });
    expect(await secondFinishing).toEqual({ ok: true, completed: true, firstFrameAt: 200 });
    expect(numbersOf(cockpit)).toEqual([1, 2, 3, 4, 5, 11, 12, 13]);
    expect(cockpit.story.filter((heard) => heard !== 'audio')).toEqual([
      'start',
      'talk on',
      'talk off',
      'talk on',
      'talk off',
    ]);
  });
});
