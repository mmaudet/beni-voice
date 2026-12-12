import { type ChildProcessWithoutNullStreams, spawn } from 'node:child_process';

import { encodeWav } from '../audio/wav.ts';
import type { RecordedAudio, Recorder, RecorderStart, Recording } from '../conversation/ports.ts';
import { describeFailedExit, describeProcessError } from './processes.ts';

const SAMPLE_RATE = 16_000;
const STOP_TIMEOUT_MS = 2_000;

/** Captures the macOS default input device as 16 kHz mono 16-bit PCM on stdout. */
const CAPTURE_ARGS = [
  ...['-hide_banner', '-loglevel', 'error'],
  ...['-f', 'avfoundation', '-i', ':default'],
  ...['-ac', '1', '-ar', String(SAMPLE_RATE), '-f', 's16le', 'pipe:1'],
];

export interface FfmpegRecorderOptions {
  /** Aborting it stops any capture. */
  readonly signal: AbortSignal;
  /** How long to wait for the first audio before giving up on the microphone. */
  readonly startTimeoutMs: number;
}

/** A running ffmpeg capture and the audio it has sent so far. */
interface Capture {
  readonly ffmpeg: ChildProcessWithoutNullStreams;
  readonly chunks: Buffer[];
  /** Resolves once ffmpeg is gone: null after a clean exit, otherwise why it failed. */
  readonly exited: Promise<string | null>;
}

/** Records the Mac microphone into memory with ffmpeg; no audio touches the disk. */
export function makeFfmpegRecorder(options: FfmpegRecorderOptions): Recorder {
  return { start: () => startCapture(options) };
}

function startCapture(options: FfmpegRecorderOptions): Promise<RecorderStart> {
  const ffmpeg = spawn('ffmpeg', CAPTURE_ARGS, { stdio: 'pipe', signal: options.signal });
  const chunks: Buffer[] = [];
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
    const giveUp = setTimeout(() => {
      ffmpeg.kill('SIGKILL');
      resolve({
        ok: false,
        error: `the microphone sent no audio within ${String(options.startTimeoutMs / 1000)} s`,
      });
    }, options.startTimeoutMs);
    ffmpeg.stdout.on('data', (chunk: Buffer) => {
      chunks.push(chunk);
      if (chunks.length === 1) {
        clearTimeout(giveUp);
        resolve({ ok: true, recording: makeRecording({ ffmpeg, chunks, exited }) });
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
  const { ffmpeg, chunks, exited } = capture;
  return {
    stop: async (): Promise<RecordedAudio> => {
      const stoppedEarly = ffmpeg.exitCode !== null || ffmpeg.signalCode !== null;
      if (!stoppedEarly) {
        // ffmpeg quits on "q" after writing out the audio it still holds.
        ffmpeg.stdin.end('q');
      }
      const forceStop = setTimeout(() => ffmpeg.kill('SIGKILL'), STOP_TIMEOUT_MS);
      const failure = await exited;
      clearTimeout(forceStop);
      const captured = chunks.splice(0);
      if (stoppedEarly) {
        const why = failure ?? 'ffmpeg exited';
        return { ok: false, error: `the capture stopped during the question: ${why}` };
      }
      if (failure !== null) {
        return { ok: false, error: failure };
      }
      const pcm = Buffer.concat(captured);
      return {
        ok: true,
        wav: encodeWav(pcm.subarray(0, pcm.length - (pcm.length % 2)), SAMPLE_RATE),
      };
    },
    discard: async () => {
      ffmpeg.kill('SIGKILL');
      await exited;
      chunks.length = 0;
    },
  };
}
