import { describe, expect, it } from 'vitest';

import { MicrophoneDownsampler } from '../audio/downsample.ts';
import { type AudioFrame, FRAME_MS, FRAME_SAMPLES } from '../audio/frames.ts';
import { INTERCOM_FRAME_MS, INTERCOM_FRAME_SAMPLES } from '../audio/intercom-frames.ts';
import { EchoTrace } from './echo-trace.ts';

// Beni sends 20 ms frames of 48 kHz audio to the robot, the first five at once and then one every 20
// ms, 80 ms ahead of where each plays. The robot's microphone comes back in frames of 32 ms of 16
// kHz audio, and the trace is told how many it had heard as each sent frame went. From that alone,
// it places the sent audio among the microphone's and finds the delay at which the microphone hears
// it. The scenarios are built from the delay that the test gives the echo, 360 ms, and the scale 0.5.

const SENT_FRAME_SAMPLES = INTERCOM_FRAME_SAMPLES;
const ECHO_DELAY_MS = 360;
const ECHO_SCALE = 0.5;
/** The most that the trace's anchor may be out by: it places frames sent on a 20 ms grid among frames of 32 ms. */
const ANCHOR_TOLERANCE_MS = 3;

/** Noise that no delay but its own matches: the same for the same seed, whatever the platform. */
function makeNoise(length: number, seed: number): Int16Array {
  const noise = new Int16Array(length);
  let state = seed;
  for (let index = 0; index < length; index += 1) {
    state = (Math.imul(state, 1_103_515_245) + 12_345) >>> 0;
    noise[index] = ((state >>> 16) % 4001) - 2000;
  }
  return noise;
}

function toBytes(samples: Int16Array): Uint8Array {
  return new Uint8Array(samples.buffer, samples.byteOffset, samples.byteLength);
}

interface Scenario {
  /** What the trace was told of each sent frame, in order: the frame and the frames heard then. */
  readonly sent: readonly { readonly frame: Uint8Array; readonly heard: number }[];
  /** The microphone's frames, from the try's first. */
  readonly microphone: readonly AudioFrame[];
  /** The try's frame at which the first sent frame went. */
  readonly answerStart: number;
}

/**
 * A try in which the first of `frames` sent frames goes at `firstSentMs` and the sent audio is heard
 * by the microphone `ECHO_DELAY_MS` after the slot that it plays in, at `ECHO_SCALE` of its level
 * when `echo` is true, with a noise of its own added. The sent frames go at the real schedule: five
 * at once, then one every 20 ms, so that each plays 80 ms after it goes.
 */
function makeScenario({
  firstSentMs,
  frames,
  echo,
}: {
  firstSentMs: number;
  frames: number;
  echo: boolean;
}): Scenario {
  const sentSamples = makeNoise(frames * SENT_FRAME_SAMPLES, 7);
  const sent = Array.from({ length: frames }, (_, index) => {
    const goesAtMs = firstSentMs + Math.max(0, (index - 4) * INTERCOM_FRAME_MS);
    return {
      frame: toBytes(
        sentSamples.slice(index * SENT_FRAME_SAMPLES, (index + 1) * SENT_FRAME_SAMPLES),
      ),
      heard: Math.floor(goesAtMs / FRAME_MS),
    };
  });
  // The robot plays the audio as one stream whose start is 80 ms before the first frame of the
  // schedule goes, and the microphone hears the stream a delay later.
  const downsampler = new MicrophoneDownsampler();
  const heardSent = [
    ...sent.flatMap(({ frame }) => downsampler.push(frame)),
    ...downsampler.flush(),
  ];
  const streamAt = ((firstSentMs - 4 * INTERCOM_FRAME_MS) * 16 + ECHO_DELAY_MS * 16) | 0;
  const length = Math.ceil((frames * INTERCOM_FRAME_MS + 2000) / FRAME_MS) * FRAME_SAMPLES;
  const room = makeNoise(length, 99);
  const samples = new Int16Array(length);
  for (let index = 0; index < length; index += 1) {
    samples[index] = (room[index] ?? 0) >> 6;
  }
  if (echo) {
    for (const [frameIndex, frame] of heardSent.entries()) {
      for (const [offset, sample] of frame.entries()) {
        const at = streamAt + frameIndex * FRAME_SAMPLES + offset;
        samples[at] = (samples[at] ?? 0) + Math.round(ECHO_SCALE * sample);
      }
    }
  }
  const microphone = Array.from({ length: length / FRAME_SAMPLES }, (_, index) =>
    samples.slice(index * FRAME_SAMPLES, (index + 1) * FRAME_SAMPLES),
  );
  return { sent, microphone, answerStart: sent[0]?.heard ?? 0 };
}

/** Tells the trace of the scenario, and gives it the microphone's frames in blocks of a second. */
function readScenario(trace: EchoTrace, scenario: Scenario): void {
  for (const { frame, heard } of scenario.sent) {
    trace.sent(frame, heard);
  }
  trace.finishSending();
  const { microphone, answerStart } = scenario;
  for (let first = answerStart; first < microphone.length; first += 32) {
    trace.addBlock(microphone.slice(first, first + 32), first);
  }
}

describe('the echo of the audio that is sent to the robot', () => {
  it.each([1000, 1007, 1013, 1021, 1030, 1044, 1051])(
    'is found 360 ms behind it, as built, when the first frame goes at %d ms, within the anchor tolerance',
    (firstSentMs) => {
      const trace = new EchoTrace();
      readScenario(trace, makeScenario({ firstSentMs, frames: 200, echo: true }));

      const reading = trace.read();

      expect(reading.delayMs).not.toBeNull();
      expect(Math.abs((reading.delayMs ?? 0) - ECHO_DELAY_MS)).toBeLessThanOrEqual(
        ANCHOR_TOLERANCE_MS,
      );
      expect(reading.scale).toBeCloseTo(ECHO_SCALE, 2);
    },
  );

  it('leaves in each block what the microphone holds but the echo: the room, far under the echo', () => {
    const trace = new EchoTrace();
    readScenario(trace, makeScenario({ firstSentMs: 1013, frames: 200, echo: true }));

    const { blocks } = trace.read();

    // The room is a noise that spreads over 62.5 steps, so that its rms is 62.5 / sqrt(12) = 18. The
    // sent noise has an rms of 1155 over the 24 kHz that it is sent in, of which the 6 kHz that
    // the microphone's rate keeps is a quarter of the power: 577, and the echo is half of it, 289.
    // What is left in the blocks that the echo fills is the room's 18, and the rounding of the echo's
    // samples, which is 0.3.
    expect(blocks.length).toBeGreaterThan(3);
    const middle = blocks.slice(1, 4);
    for (const { micRms, leftRms } of middle) {
      expect(micRms).toBeGreaterThan(270);
      expect(micRms).toBeLessThan(310);
      expect(leftRms).toBeGreaterThan(16);
      expect(leftRms).toBeLessThan(20);
    }
  });

  it('is not found when the microphone hears none, and then all of each block is left', () => {
    const trace = new EchoTrace();
    readScenario(trace, makeScenario({ firstSentMs: 1013, frames: 200, echo: false }));

    const reading = trace.read();

    expect(reading.delayMs).toBeNull();
    expect(reading.scale).toBeNull();
    for (const { micRms, leftRms } of reading.blocks) {
      expect(leftRms).toBe(micRms);
    }
  });

  it('cannot be placed before enough of the sent audio has gone to place it', () => {
    const trace = new EchoTrace();
    const scenario = makeScenario({ firstSentMs: 1013, frames: 200, echo: true });
    // Only the five frames of the burst, and two more, have gone.
    for (const { frame, heard } of scenario.sent.slice(0, 7)) {
      trace.sent(frame, heard);
    }

    expect(trace.addBlock(scenario.microphone.slice(32, 64), 32)).toBe(false);
  });
});
