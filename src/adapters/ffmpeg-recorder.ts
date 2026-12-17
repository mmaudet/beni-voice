import { type ChildProcessWithoutNullStreams, spawn } from 'node:child_process';

import { FrameCutter, MICROPHONE_SAMPLE_RATE } from '../audio/frames.ts';
import type {
  FrameListener,
  Logger,
  LossListener,
  Recorder,
  RecorderStart,
  Recording,
  RecordingStop,
} from '../conversation/ports.ts';
import { makeFailureLogger } from '../errors.ts';
import { describeFailedExit, describeProcessError } from './processes.ts';

const STOP_TIMEOUT_MS = 2_000;

/** Captures the macOS default input device as 16 kHz mono 16-bit PCM on stdout. */
const CAPTURE_ARGS = [
  ...['-hide_banner', '-loglevel', 'error'],
  ...['-f', 'avfoundation', '-i', ':default'],
  ...['-ac', '1', '-ar', String(MICROPHONE_SAMPLE_RATE), '-f', 's16le', 'pipe:1'],
];

export interface FfmpegRecorderOptions {
  /** Aborting it stops any capture. */
  readonly signal: AbortSignal;
  /** How long to wait for the first audio before giving up on the microphone. */
  readonly startTimeoutMs: number;
  /** Where a failure of the listener that is told of a loss is logged, as nobody waits for it. */
  readonly logger: Logger;
}

/** A running ffmpeg capture. */
interface Capture {
  readonly ffmpeg: ChildProcessWithoutNullStreams;
  /** Resolves once ffmpeg is gone: null after a clean exit, otherwise why it failed. */
  readonly exited: Promise<string | null>;
  /** Holds what has come of the next frame, which only the end of the audio completes. */
  readonly cutter: FrameCutter;
  readonly onFrame: FrameListener;
  readonly onLost: LossListener | undefined;
  readonly logger: Logger;
}

/**
 * Hands out the Mac microphone's audio in frames, as ffmpeg captures it; nothing is kept, so no
 * audio touches the disk.
 */
export function makeFfmpegRecorder(options: FfmpegRecorderOptions): Recorder {
  return { start: (onFrame, onLost) => startCapture(options, onFrame, onLost) };
}

function startCapture(
  options: FfmpegRecorderOptions,
  onFrame: FrameListener,
  onLost: LossListener | undefined,
): Promise<RecorderStart> {
  const ffmpeg = spawn('ffmpeg', CAPTURE_ARGS, { stdio: 'pipe', signal: options.signal });
  const cutter = new FrameCutter();
  let stderr = '';
  const exited = new Promise<string | null>((resolve) => {
    ffmpeg.on('close', (code, signal) => {
      resolve(code === 0 ? null : describeFailedExit('ffmpeg', stderr, code, signal));
    });
  });
  ffmpeg.stderr.on('data', (chunk: Buffer) => {
    stderr += chunk.toString();
  });
  ffmpeg.stdin.on('error', () => {
    // ffmpeg may have exited already; its exit status tells what happened.
  });

  return new Promise((resolve) => {
    let isFlowing = false;
    const giveUp = setTimeout(() => {
      ffmpeg.kill('SIGKILL');
      resolve({
        ok: false,
        error: `the microphone sent no audio within ${String(options.startTimeoutMs / 1000)} s`,
      });
    }, options.startTimeoutMs);
    ffmpeg.stdout.on('data', (chunk: Buffer) => {
      const frames = cutter.push(chunk);
      for (const frame of frames) {
        onFrame(frame);
      }
      if (!isFlowing && frames.length > 0) {
        isFlowing = true;
        clearTimeout(giveUp);
        resolve({
          ok: true,
          recording: makeRecording({
            ffmpeg,
            exited,
            cutter,
            onFrame,
            onLost,
            logger: options.logger,
          }),
        });
      }
    });
    ffmpeg.on('error', (error) => {
      clearTimeout(giveUp);
      resolve({ ok: false, error: describeProcessError('ffmpeg', error) });
    });
    ffmpeg.on('close', (code, signal) => {
      clearTimeout(giveUp);
      resolve({ ok: false, error: describeFailedExit('ffmpeg', stderr, code, signal) });
    });
  });
}

function makeRecording(capture: Capture): Recording {
  const { ffmpeg, exited, cutter, onFrame, onLost, logger } = capture;
  /** Whether stop or discard ended the recording, as opposed to ffmpeg exiting on its own. */
  let isEnded = false;
  const tellTheLoss = async (): Promise<void> => {
    const failure = await exited;
    if (!isEnded) {
      onLost?.(`the capture stopped: ${failure ?? 'ffmpeg exited'}`);
    }
  };
  // No caller waits for the capture to end, so what the listener throws is logged.
  tellTheLoss().catch(makeFailureLogger(logger, 'capture_loss_listener_failed'));
  return {
    stop: async (): Promise<RecordingStop> => {
      isEnded = true;
      const stoppedEarly = ffmpeg.exitCode !== null || ffmpeg.signalCode !== null;
      if (!stoppedEarly) {
        // ffmpeg quits on "q" after writing out the audio it still holds, which becomes the last
        // frames, all cut by the time ffmpeg is gone.
        ffmpeg.stdin.end('q');
      }
      const forceStop = setTimeout(() => ffmpeg.kill('SIGKILL'), STOP_TIMEOUT_MS);
      const failure = await exited;
      clearTimeout(forceStop);
      if (stoppedEarly) {
        const why = failure ?? 'ffmpeg exited';
        return { ok: false, error: `the capture stopped during the question: ${why}` };
      }
      if (failure !== null) {
        return { ok: false, error: failure };
      }
      // The audio has ended, so the last, partial frame will never be completed: it is handed out
      // padded with zeros, rather than dropped, so that no captured sample is lost.
      for (const frame of cutter.flush()) {
        onFrame(frame);
      }
      return { ok: true };
    },
    discard: async () => {
      isEnded = true;
      ffmpeg.kill('SIGKILL');
      await exited;
    },
  };
}
