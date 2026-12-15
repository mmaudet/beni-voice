import { describe, expect, it } from 'vitest';

import { type AudioFrame, FRAME_SAMPLES } from '../audio/frames.ts';
import { encodeWav } from '../audio/wav.ts';
import type { Recorder, RecorderStart, RecordingStop } from '../conversation/ports.ts';
import { joinPieces } from '../conversation/speech.ts';
import { findLatePieces, hasWholePhrase, makeReplayRecorder } from './support.ts';

/** Log lines as beni-voice writes them. */
const LOGS = [
  '{"time":"2026-12-13T04:49:51.974Z","level":"info","event":"phase","phase":"thinking"}',
  '{"time":"2026-12-13T04:49:52.501Z","level":"info","event":"turn","outcome":"answered"}',
].join('\n');

describe('a phrase looked for as whole words', () => {
  it('is not found inside other words, accented ones included, nor in another case', () => {
    expect(hasWholePhrase(LOGS, 'se')).toBe(false);
    expect(hasWholePhrase(LOGS, 'Se.')).toBe(false);
    expect(hasWholePhrase('{"text":"Le réseau est lent."}', 'se')).toBe(false);
    expect(hasWholePhrase(LOGS, 'Turn.')).toBe(false);
  });

  it('is found as whole words, the punctuation around it aside', () => {
    expect(hasWholePhrase(`${LOGS}\n{"text":"se"}`, 'se.')).toBe(true);
    expect(hasWholePhrase('{"text":"Qui es-tu ?"}', 'Qui es-tu ?')).toBe(true);
    expect(hasWholePhrase('{"text":"Il a été là."}', 'été')).toBe(true);
    expect(hasWholePhrase('{"text":"C\'est (presque) fini ?"}', "C'est (presque) fini ?")).toBe(
      true,
    );
  });

  it('is found escaped as in a JSON string', () => {
    expect(hasWholePhrase('{"text":"Il a dit \\"oui\\"."}', 'Il a dit "oui".')).toBe(true);
  });

  it('is never found when it has no words', () => {
    expect(hasWholePhrase(LOGS, ' … ')).toBe(false);
  });
});

describe('the pieces of audio that came late', () => {
  it('are none while each piece comes before the audio before it has played', () => {
    const writes = [
      { atMs: 100, audioMs: 250 },
      { atMs: 300, audioMs: 500 },
      { atMs: 600, audioMs: 750 },
    ];

    expect(findLatePieces(writes)).toEqual([]);
  });

  it('are those that came once the audio before them had played, from the first piece', () => {
    const writes = [
      { atMs: 100, audioMs: 250 },
      { atMs: 400, audioMs: 500 },
      { atMs: 500, audioMs: 750 },
    ];

    expect(findLatePieces(writes)).toEqual([{ atMs: 400, audioMs: 500 }]);
  });
});

/** A WAV of 16-bit mono samples 0, 1, 2 and so on, as many as asked, at the sample rate given. */
function makeCountingWav(length: number, sampleRate: number): Uint8Array {
  const samples = Int16Array.from({ length }, (_, index) => index);
  return encodeWav(new Uint8Array(samples.buffer), sampleRate);
}

/** A WAV as say writes it, with a filler chunk between its format and its data. */
function withFillerChunk(wav: Uint8Array): Uint8Array {
  const filler = new Uint8Array(12);
  filler.set(new TextEncoder().encode('FLLR'));
  new DataView(filler.buffer).setUint32(4, 4, true);
  // The format chunk ends at the 36th byte of a WAV that encodeWav writes.
  const filled = joinPieces([wav.subarray(0, 36), filler, wav.subarray(36)]);
  new DataView(filled.buffer).setUint32(4, filled.length - 8, true);
  return filled;
}

/**
 * Starts the recorder, and returns how it started, and the frames it handed out, which go on
 * filling as it records.
 */
async function startAndCollect(
  recorder: Recorder,
): Promise<{ started: RecorderStart; frames: AudioFrame[] }> {
  const frames: AudioFrame[] = [];
  const started = await recorder.start((frame) => {
    frames.push(frame);
  });
  return { started, frames };
}

/** Stops the recording of a recorder that started. */
async function stopStarted(started: RecorderStart): Promise<RecordingStop> {
  if (!started.ok) {
    throw new Error(`the recorder did not start: ${started.error}`);
  }
  return started.recording.stop();
}

describe('the replay recorder', () => {
  it('hands out a question as whole frames of its samples, in order, by the time it starts', async () => {
    const question = withFillerChunk(makeCountingWav(2.5 * FRAME_SAMPLES, 16_000));
    const recorder = makeReplayRecorder([question]);

    const { started, frames } = await startAndCollect(recorder);

    expect(started.ok).toBe(true);
    expect(frames.map((frame) => [frame[0], frame.at(-1)])).toEqual([
      [0, 511],
      [512, 1023],
    ]);
  });

  it('hands out what is left of its last frame, padded with zeros, as it stops', async () => {
    const recorder = makeReplayRecorder([makeCountingWav(2.5 * FRAME_SAMPLES, 16_000)]);
    const { started, frames } = await startAndCollect(recorder);
    const handedOutAtStart = frames.length;

    const stopped = await stopStarted(started);

    expect(stopped).toEqual({ ok: true });
    expect(handedOutAtStart).toBe(2);
    expect(frames).toHaveLength(3);
    expect(frames.at(-1)).toEqual(
      Int16Array.from({ length: FRAME_SAMPLES }, (_, index) =>
        index < FRAME_SAMPLES / 2 ? 2 * FRAME_SAMPLES + index : 0,
      ),
    );
  });

  it('hands out a question that is shorter than a frame as one padded frame, as it stops', async () => {
    const recorder = makeReplayRecorder([makeCountingWav(3, 16_000)]);
    const { started, frames } = await startAndCollect(recorder);
    const handedOutAtStart = frames.length;

    await stopStarted(started);

    expect(handedOutAtStart).toBe(0);
    expect(frames.map((frame) => [...frame.subarray(0, 4)])).toEqual([[0, 1, 2, 0]]);
  });

  it('hands out its questions in turn, one at each start, then has none left', async () => {
    const recorder = makeReplayRecorder([
      makeCountingWav(FRAME_SAMPLES, 16_000),
      makeCountingWav(2 * FRAME_SAMPLES, 16_000),
    ]);

    const first = await startAndCollect(recorder);
    const second = await startAndCollect(recorder);
    const third = await startAndCollect(recorder);

    expect([first.frames.length, second.frames.length, third.frames.length]).toEqual([1, 2, 0]);
    expect(third.started).toEqual({ ok: false, error: 'the test has no question left to replay' });
  });

  it('refuses a question that is not at the microphone rate, which would play too slow or fast', () => {
    expect(() => makeReplayRecorder([makeCountingWav(2 * FRAME_SAMPLES, 22_050)])).toThrow(
      /16 kHz mono 16-bit/,
    );
  });

  it('refuses a question that holds no samples', () => {
    expect(() => makeReplayRecorder([makeCountingWav(0, 16_000)])).toThrow(/holds no samples/);
  });
});
