import { MicrophoneDownsampler } from '../audio/downsample.ts';
import { type AudioFrame, FRAME_MS, FRAME_SAMPLES } from '../audio/frames.ts';
import { INTERCOM_FRAME_MS, INTERCOM_FRAME_SAMPLES, LEAD_MS } from '../audio/intercom-frames.ts';

// What the tests of the echo of Beni's own voice share: a try as it goes when Beni sends an answer
// to the robot, and the robot's microphone hears it back. The scenarios are built from the delay that
// they give the echo, 360 ms, and the scale, 0.5, and from nothing that the code under test works
// out: the answer is noise, and each sample of the echo is half a sample of it.

/** The delay that the scenarios give the echo, from where the sent stream starts: 18 frames of 20 ms. */
export const ECHO_DELAY_MS = 360;
export const ECHO_SCALE = 0.5;

/** One copy of the sent audio in the echo: where it lies, in samples of the microphone, and its scale. */
export interface EchoTap {
  /** How many samples after the echo's delay the copy lies; before it when negative. */
  readonly offsetSamples: number;
  readonly scale: number;
}

/** An echo that is one copy of the sent audio, at the delay and scale of the scenarios. */
export const SINGLE_ECHO: readonly EchoTap[] = [{ offsetSamples: 0, scale: ECHO_SCALE }];

/**
 * An echo that is three copies of the sent audio, 6 samples (0.375 ms) apart, at 0.3, 0.5 and -0.2 of
 * its level: how a speaker and a room smear an echo. The 6 kHz of the audio that the microphone
 * keeps makes copies 6 samples apart all but unlike one another.
 */
export const SMEARED_ECHO: readonly EchoTap[] = [
  { offsetSamples: -6, scale: 0.3 },
  { offsetSamples: 0, scale: ECHO_SCALE },
  { offsetSamples: 6, scale: -0.2 },
];

/** Noise that no delay but its own matches: the same for the same seed, whatever the platform. */
export function makeNoise(length: number, seed: number): Int16Array {
  const noise = new Int16Array(length);
  let state = seed;
  for (let index = 0; index < length; index += 1) {
    state = (Math.imul(state, 1_103_515_245) + 12_345) >>> 0;
    noise[index] = ((state >>> 16) % 4001) - 2000;
  }
  return noise;
}

export function toBytes(samples: Int16Array): Uint8Array {
  return new Uint8Array(samples.buffer, samples.byteOffset, samples.byteLength);
}

/** A try's audio: the frames that went to the robot, and the frames that the microphone heard. */
export interface Scenario {
  /** Each frame that was sent, in order, with how many frames the microphone had heard as it went. */
  readonly sent: readonly { readonly frame: Uint8Array; readonly heard: number }[];
  /** The microphone's frames, from the try's first. */
  readonly microphone: readonly AudioFrame[];
  /** The number of the try's frame at which the first sent frame went. */
  readonly answerStart: number;
}

export interface ScenarioOptions {
  /** When the first sent frame goes, in ms from the try's start. */
  readonly firstSentMs: number;
  /** How many frames of 20 ms are sent. */
  readonly frames: number;
  /** Whether the microphone hears the sent audio back, at `ECHO_DELAY_MS`, as `taps` say. */
  readonly echo: boolean;
  /** The copies of the sent audio that make the echo: a single one at `ECHO_SCALE` by default. */
  readonly taps?: readonly EchoTap[];
}

/**
 * A try in which `frames` frames are sent from `firstSentMs`, at the speaker's schedule: each goes
 * `LEAD_MS` before its slot, one every 20 ms, so that those whose slot is less than `LEAD_MS` from
 * the first go at once with the first, five of them for the 80 ms of the lead. The sent audio is
 * laid out from where the schedule puts its first frame, `LEAD_MS` before the first goes, and the
 * microphone hears it `ECHO_DELAY_MS` later, at `ECHO_SCALE` of its level when `echo` is true, or
 * through the copies that `taps` give, with the noise of a room of its own beside it, 18 of rms.
 */
export function makeScenario({
  firstSentMs,
  frames,
  echo,
  taps = SINGLE_ECHO,
}: ScenarioOptions): Scenario {
  const sentSamples = makeNoise(frames * INTERCOM_FRAME_SAMPLES, 7);
  const sent = Array.from({ length: frames }, (_, index) => {
    const goesAtMs = firstSentMs + Math.max(0, index * INTERCOM_FRAME_MS - LEAD_MS);
    return {
      frame: toBytes(
        sentSamples.slice(index * INTERCOM_FRAME_SAMPLES, (index + 1) * INTERCOM_FRAME_SAMPLES),
      ),
      heard: Math.floor(goesAtMs / FRAME_MS),
    };
  });
  const downsampler = new MicrophoneDownsampler();
  const heardSent = [
    ...sent.flatMap(({ frame }) => downsampler.push(frame)),
    ...downsampler.flush(),
  ];
  const streamAt = ((firstSentMs - LEAD_MS) * 16 + ECHO_DELAY_MS * 16) | 0;
  const length =
    Math.ceil((firstSentMs + frames * INTERCOM_FRAME_MS + 3000) / FRAME_MS) * FRAME_SAMPLES;
  const room = makeNoise(length, 99);
  const samples = new Int16Array(length);
  for (let index = 0; index < length; index += 1) {
    samples[index] = (room[index] ?? 0) >> 6;
  }
  if (echo) {
    for (const [frameIndex, frame] of heardSent.entries()) {
      for (const [offset, sample] of frame.entries()) {
        for (const tap of taps) {
          const at = streamAt + tap.offsetSamples + frameIndex * FRAME_SAMPLES + offset;
          samples[at] = (samples[at] ?? 0) + Math.round(tap.scale * sample);
        }
      }
    }
  }
  const microphone = Array.from({ length: length / FRAME_SAMPLES }, (_, index) =>
    samples.slice(index * FRAME_SAMPLES, (index + 1) * FRAME_SAMPLES),
  );
  return { sent, microphone, answerStart: sent[0]?.heard ?? 0 };
}
