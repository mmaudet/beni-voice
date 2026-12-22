// Before the library, which loads onnxruntime, so that onnxruntime starts with its telemetry
// switched off.
import './onnxruntime-telemetry-off.ts';

import { InferenceSession, Tensor } from 'onnxruntime-node';

import { type AudioFrame, FRAME_SAMPLES, MICROPHONE_SAMPLE_RATE } from '../audio/frames.ts';
import type {
  VoiceActivity,
  VoiceDetection,
  VoiceDetector,
  VoiceReading,
} from '../conversation/ports.ts';
import { describeError } from '../errors.ts';
import type { VoiceFigures, VoiceMeter, VoiceMetering } from '../measuring/meters.ts';
import { fetchStoredModel, SILERO_MODEL } from './silero-model.ts';

/** The last samples of the frame before, which the model is given in front of each frame. */
const CONTEXT_SAMPLES = 64;

/** What the model remembers of the audio so far: 2 by 128 numbers, for one stream of audio. */
const STATE_DIMENSIONS = [2, 1, 128] as const;
const STATE_SIZE = STATE_DIMENSIONS.reduce<number>((size, dimension) => size * dimension, 1);

/** A probability of speech from which a frame is speech, as in Silero VAD's own iterator. */
const SPEECH_THRESHOLD = 0.5;
/**
 * A probability of speech under which a frame is silence. Between the two, a frame is what the
 * frame before was, so that the dip of a stressed syllable does not look like the end of a word.
 */
const SILENCE_THRESHOLD = 0.35;

/** What a signed 16-bit sample is divided by to land between -1 and 1. */
const SAMPLE_SCALE = 32_768;

export interface SileroVoiceDetectorOptions {
  /** Where the model file is, which must be the pinned one. */
  readonly modelPath: string;
}

export type StartedVoiceDetector =
  | {
      readonly ok: true;
      readonly detector: VoiceDetector;
      /** The same detector, as the command that measures reads it: its figures beside its verdict. */
      readonly meter: VoiceMeter;
    }
  | { readonly ok: false; readonly error: string };

/**
 * Starts a voice detector that runs Silero VAD on this machine, on the CPU. It refuses a model
 * that is not the pinned one, and runs the very bytes that it checked.
 */
export async function startSileroVoiceDetector(
  options: SileroVoiceDetectorOptions,
): Promise<StartedVoiceDetector> {
  const model = await fetchStoredModel(options.modelPath, SILERO_MODEL.sha256);
  if (!model.ok) {
    return { ok: false, error: model.error };
  }
  let session: InferenceSession;
  try {
    // One thread, as a frame is a few hundred samples: more would cost more than they save.
    session = await InferenceSession.create(model.bytes, {
      executionProviders: ['cpu'],
      intraOpNumThreads: 1,
      interOpNumThreads: 1,
      logSeverityLevel: 3,
    });
  } catch (error: unknown) {
    return {
      ok: false,
      error: `the voice detection model could not be loaded: ${describeError(error)}`,
    };
  }
  const detector = new SileroVoiceDetector(session);
  return { ok: true, detector, meter: detector };
}

class SileroVoiceDetector implements VoiceDetector, VoiceMeter {
  readonly #session: InferenceSession;
  readonly #sampleRate = new Tensor('int64', BigInt64Array.of(BigInt(MICROPHONE_SAMPLE_RATE)), []);

  constructor(session: InferenceSession) {
    this.#session = session;
  }

  start(): SileroDetection {
    return new SileroDetection(this.#session, this.#sampleRate);
  }
}

/** A stream of audio, whose state and context are its own: no other question shares them. */
class SileroDetection implements VoiceDetection, VoiceMetering {
  readonly #session: InferenceSession;
  readonly #sampleRate: Tensor;
  /** What the model is given: the context, then the frame, as numbers from -1 to 1. */
  readonly #input = new Float32Array(CONTEXT_SAMPLES + FRAME_SAMPLES);
  readonly #state = new Float32Array(STATE_SIZE);
  #activity: VoiceActivity = 'silence';

  constructor(session: InferenceSession, sampleRate: Tensor) {
    this.#session = session;
    this.#sampleRate = sampleRate;
  }

  /** The verdict of read, which is all that the conversation core asks of a frame. */
  async detect(frame: AudioFrame): Promise<VoiceReading> {
    const figures = await this.read(frame);
    return figures.ok ? { ok: true, activity: figures.activity } : figures;
  }

  async read(frame: AudioFrame): Promise<VoiceFigures> {
    if (frame.length !== FRAME_SAMPLES) {
      return {
        ok: false,
        error:
          `the voice detector takes frames of ${String(FRAME_SAMPLES)} samples, ` +
          `not ${String(frame.length)}`,
      };
    }
    try {
      const probability = await this.#advanceModel(frame);
      return { ok: true, probability, activity: this.#updateActivity(probability) };
    } catch (error: unknown) {
      return { ok: false, error: `the voice detector failed: ${describeError(error)}` };
    }
  }

  /**
   * Runs the model on the next frame, which moves its state and the context on, and gives the
   * probability that the frame holds speech.
   */
  async #advanceModel(frame: AudioFrame): Promise<number> {
    for (const [index, sample] of frame.entries()) {
      this.#input[CONTEXT_SAMPLES + index] = sample / SAMPLE_SCALE;
    }
    const outputs = await this.#session.run({
      input: new Tensor('float32', this.#input, [1, this.#input.length]),
      state: new Tensor('float32', this.#state, STATE_DIMENSIONS),
      sr: this.#sampleRate,
    });
    const probability = readFloats(outputs.output, 'output')[0];
    if (probability === undefined) {
      throw new Error('the model gave no probability');
    }
    this.#state.set(readFloats(outputs.stateN, 'stateN'));
    this.#input.copyWithin(0, FRAME_SAMPLES, FRAME_SAMPLES + CONTEXT_SAMPLES);
    return probability;
  }

  /** Moves the activity on with the frame's probability, and gives what the frame is. */
  #updateActivity(probability: number): VoiceActivity {
    if (probability >= SPEECH_THRESHOLD) {
      this.#activity = 'speech';
    } else if (probability < SILENCE_THRESHOLD) {
      this.#activity = 'silence';
    }
    return this.#activity;
  }
}

function readFloats(value: Tensor | undefined, name: string): Float32Array {
  if (value === undefined || !(value.data instanceof Float32Array)) {
    throw new Error(`the model's ${name} is not a tensor of floats`);
  }
  return value.data;
}
