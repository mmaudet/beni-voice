import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

// Before the library, which loads onnxruntime, so that onnxruntime starts with its telemetry
// switched off.
import './onnxruntime-telemetry-off.ts';

import { DetectionGate, WakeWordModel } from '@livekit/wakeword';

import { type AudioFrame, MICROPHONE_SAMPLE_RATE } from '../audio/frames.ts';
import type {
  WakeWordDetection,
  WakeWordDetector,
  WakeWordReading,
} from '../conversation/ports.ts';
import { describeError, isNotFoundError } from '../errors.ts';
import type { WakeWordFigures, WakeWordMeter, WakeWordMetering } from '../measuring/meters.ts';

/** Where the model is kept, in a folder that git ignores. */
export const WAKE_WORD_MODEL_PATH: string = fileURLToPath(
  new URL('../../models/he_beni.onnx', import.meta.url),
);

/** The command that trains the model, which the message that says it is missing gives. */
const TRAIN_COMMAND = 'npm run wake-word-model';

/**
 * The score from which the model hears its phrase, and how long it hears no other after one: the
 * rule that counts the wake-ups of the recipe's measurement, which the README's "Wake word model"
 * section gives.
 */
const SCORE_THRESHOLD = 0.5;
const DEBOUNCE_SECONDS = 2;

/** What the model's scores go by, whatever the file is called. */
const MODEL_NAME = 'he_beni';

export interface LivekitWakeWordOptions {
  /** Where the model file is, as `npm run wake-word-model` writes it. */
  readonly modelPath: string;
}

export type StartedWakeWordDetector =
  | {
      readonly ok: true;
      readonly detector: WakeWordDetector;
      /** The same detector, as the command that measures reads it: its figures beside its verdict. */
      readonly meter: WakeWordMeter;
    }
  | { readonly ok: false; readonly error: string };

/**
 * Starts a wake word detector that runs the "Hé Beni" model on this machine, on the CPU, with
 * livekit-wakeword's runtime. Nothing leaves the process: the frames go to the model and no
 * further. The error of a model that is missing says how to train it.
 */
export async function startLivekitWakeWordDetector(
  options: LivekitWakeWordOptions,
): Promise<StartedWakeWordDetector> {
  const { modelPath } = options;
  let bytes: Uint8Array;
  try {
    bytes = await readFile(modelPath);
  } catch (error: unknown) {
    return {
      ok: false,
      error: isNotFoundError(error)
        ? `the wake word model is missing at ${modelPath}. Train it with: ${TRAIN_COMMAND}`
        : `the wake word model at ${modelPath} could not be read: ${describeError(error)}`,
    };
  }
  const model = new WakeWordModel({
    sampleRate: MICROPHONE_SAMPLE_RATE,
    // One thread, as the model takes 80 ms of audio at a time: more would cost more than they save.
    sessionOptions: { intraOpNumThreads: 1, interOpNumThreads: 1, logSeverityLevel: 3 },
  });
  try {
    await model.loadModel(bytes, MODEL_NAME);
  } catch (error: unknown) {
    return {
      ok: false,
      error: `the wake word model at ${modelPath} could not be loaded: ${describeError(error)}`,
    };
  }
  const detector = new LivekitWakeWordDetector(model);
  return { ok: true, detector, meter: detector };
}

class LivekitWakeWordDetector implements WakeWordDetector, WakeWordMeter {
  /** The debounce that the gate of each detection applies, which the measuring counts its waits by. */
  readonly debounceMs = DEBOUNCE_SECONDS * 1000;
  /** The score that the gate of each detection applies, which the measuring counts by. */
  readonly threshold = SCORE_THRESHOLD;
  readonly #model: WakeWordModel;
  /**
   * How many detections have started. The model remembers the audio that it heard, which makes it
   * the memory of one detection at a time: the last one that started.
   */
  #started = 0;

  constructor(model: WakeWordModel) {
    this.#model = model;
  }

  start(): LivekitWakeWordDetection {
    this.#started += 1;
    const number = this.#started;
    return new LivekitWakeWordDetection(this.#model, () => this.#started === number);
  }
}

/**
 * A stretch of audio, which the model hears from a clean memory. The time that the debounce counts
 * is the audio's, not the clock's, so that frames handed over faster than a microphone hands them
 * count as much.
 */
class LivekitWakeWordDetection implements WakeWordDetection, WakeWordMetering {
  readonly #model: WakeWordModel;
  /** Whether no other detection has started since, so that the model still has this one's audio. */
  readonly #hasTheModel: () => boolean;
  readonly #gate = new DetectionGate(SCORE_THRESHOLD, DEBOUNCE_SECONDS);
  /** Settles once the model has forgotten the audio that it heard for the detection before. */
  readonly #forgotten: Promise<void>;
  #samplesHeard = 0;

  constructor(model: WakeWordModel, hasTheModel: () => boolean) {
    this.#model = model;
    this.#hasTheModel = hasTheModel;
    // The model queues its calls, so what the detection before had asked of it is done first.
    this.#forgotten = model.reset();
  }

  /** The verdict of read, which is all that the conversation core asks of a frame. */
  async detect(frame: AudioFrame): Promise<WakeWordReading> {
    const figures = await this.read(frame);
    return figures.ok ? { ok: true, woke: figures.woke } : figures;
  }

  async read(frame: AudioFrame): Promise<WakeWordFigures> {
    try {
      await this.#forgotten;
      // Nothing is awaited between this check and the model's queue, which another detection that
      // has started since would have reset: this frame would then be part of its audio.
      if (!this.#hasTheModel()) {
        return {
          ok: false,
          error: 'the wake word detector went on to another detection, which has the model now',
        };
      }
      const scores = await this.#model.predict(frame);
      this.#samplesHeard += frame.length;
      const heardAtMs = (this.#samplesHeard * 1000) / MICROPHONE_SAMPLE_RATE;
      return {
        ok: true,
        // The model scores each model that it holds, this one's under its name, and 0 for a frame
        // that completes no step of 80 ms. A score that is missing could not wake anyone.
        score: scores[MODEL_NAME] ?? 0,
        woke: this.#gate.check(scores, heardAtMs) !== null,
      };
    } catch (error: unknown) {
      return { ok: false, error: `the wake word detector failed: ${describeError(error)}` };
    }
  }
}
