import { setTimeout as sleep } from 'node:timers/promises';
import { describe, expect, it } from 'vitest';

import { makeFfplaySpeaker } from '../adapters/ffplay-speaker.ts';
import { encodeWav, WAV_HEADER_BYTES } from '../audio/wav.ts';
import { findChildPids, SILENT_PLAYBACK } from './support.ts';

process.env.SDL_AUDIODRIVER = SILENT_PLAYBACK.SDL_AUDIODRIVER;

const SAMPLE_RATE = 48_000;

/** Ten seconds of silence, far longer than the tests let it play. */
const LONG_SILENCE = encodeWav(new Uint8Array(SAMPLE_RATE * 2 * 10), SAMPLE_RATE);

/** The header and the first half second of the silence: once it has played, ffplay waits. */
const FIRST_HALF_SECOND = LONG_SILENCE.subarray(0, WAV_HEADER_BYTES + SAMPLE_RATE);

describe('the ffplay speaker', () => {
  it('stops where it is while it waits for the rest of the audio', async () => {
    const audio = makeFfplaySpeaker({ signal: new AbortController().signal }).start();
    audio.write(FIRST_HALF_SECOND);
    await sleep(1_500);
    const waiting = findFfplayPids();

    const stopping = audio.stop();
    const stopped = await isMetWithin(() => findFfplayPids().length === 0, 1_000);
    await stopping;

    expect(waiting).toHaveLength(1);
    expect(stopped).toBe(true);
  });

  it('stops where it plays when the session ends, as on Ctrl-C', async () => {
    const session = new AbortController();
    const audio = makeFfplaySpeaker({ signal: session.signal }).start();
    audio.write(LONG_SILENCE);
    await sleep(500);
    const playing = findFfplayPids();

    session.abort();
    const playback = await audio.finish();
    const stopped = await isMetWithin(() => findFfplayPids().length === 0, 1_000);

    expect(playing).toHaveLength(1);
    expect(playback.ok).toBe(false);
    expect(stopped).toBe(true);
  });
});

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
