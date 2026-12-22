import { setTimeout as sleep } from 'node:timers/promises';
import { describe, expect, it } from 'vitest';

import { makeFfplaySpeaker } from '../adapters/ffplay-speaker.ts';
import { encodeWav, WAV_HEADER_BYTES } from '../audio/wav.ts';
import type { PlayingAudio } from '../conversation/ports.ts';
import { findChildPids, SILENT_PLAYBACK } from './support.ts';

process.env.SDL_AUDIODRIVER = SILENT_PLAYBACK.SDL_AUDIODRIVER;

const SAMPLE_RATE = 48_000;

/** Ten seconds of silence, far longer than the tests let it play. */
const LONG_SILENCE = encodeWav(new Uint8Array(SAMPLE_RATE * 2 * 10), SAMPLE_RATE);

/** The header and the first half second of the silence: once it has played, ffplay waits. */
const FIRST_HALF_SECOND = LONG_SILENCE.subarray(0, WAV_HEADER_BYTES + SAMPLE_RATE);

/** Where ffplay is when it is stopped: the audio it got, if any, and how long it ran with it. */
const MOMENTS = [
  { moment: 'before its first samples', audio: null, runMs: 500 },
  { moment: 'while it plays', audio: LONG_SILENCE, runMs: 500 },
  { moment: 'while it waits for the rest of the audio', audio: FIRST_HALF_SECOND, runMs: 1_500 },
] as const;

describe('the ffplay speaker', () => {
  it.each(MOMENTS)('stops where it is when told to, $moment', async ({ audio, runMs }) => {
    const playing = await startFfplay(new AbortController().signal, audio, runMs);
    const running = findFfplayPids();

    const stopping = playing.stop();
    const stopped = await isMetWithin(() => findFfplayPids().length === 0, 1_000);
    await stopping;

    expect(running).toHaveLength(1);
    expect(stopped).toBe(true);
  });

  it.each(MOMENTS)(
    'stops where it is when the session ends, as on Ctrl-C, $moment',
    async ({ audio, runMs }) => {
      const session = new AbortController();
      const playing = await startFfplay(session.signal, audio, runMs);
      const running = findFfplayPids();

      session.abort();
      const stopped = await isMetWithin(() => findFfplayPids().length === 0, 1_000);
      const playback = await playing.finish();

      expect(running).toHaveLength(1);
      expect(stopped).toBe(true);
      expect(playback.ok).toBe(false);
    },
  );

  it('plays audio that ends before the samples its header says, as audio with its silence cut does, and ends well', async () => {
    const playing = makeFfplaySpeaker({ signal: new AbortController().signal }).start();
    playing.write(FIRST_HALF_SECOND);

    const playback = await playing.finish();

    expect(playback).toEqual({ ok: true });
  });
});

/** Starts ffplay, gives it the audio if any, and lets it run so many milliseconds. */
async function startFfplay(
  signal: AbortSignal,
  audio: Uint8Array | null,
  runMs: number,
): Promise<PlayingAudio> {
  const playing = makeFfplaySpeaker({ signal }).start();
  if (audio !== null) {
    playing.write(audio);
  }
  await sleep(runMs);
  return playing;
}

/** Whether the condition is met within so many milliseconds. */
async function isMetWithin(condition: () => boolean, ms: number): Promise<boolean> {
  const deadline = performance.now() + ms;
  while (!condition()) {
    if (performance.now() > deadline) {
      return false;
    }
    await sleep(20);
  }
  return true;
}

/** The ffplay processes that this test runs. */
function findFfplayPids(): number[] {
  return findChildPids(process.pid, 'ffplay');
}
