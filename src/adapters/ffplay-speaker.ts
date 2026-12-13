import { spawn } from 'node:child_process';

import type { Playback, PlayingAudio, Speaker } from '../conversation/ports.ts';
import { describeFailedExit, describeProcessError } from './processes.ts';

export interface FfplaySpeakerOptions {
  /** Aborting it stops any playback. */
  readonly signal: AbortSignal;
}

/** ffplay waiting for more of its input ignores SIGTERM until the input ends. */
const STOP_SIGNAL = 'SIGKILL';

/** Plays WAV on the Mac speaker as its pieces come, through ffplay reading stdin. */
export function makeFfplaySpeaker(options: FfplaySpeakerOptions): Speaker {
  return {
    start: (): PlayingAudio => {
      const ffplay = spawn('ffplay', ['-nodisp', '-autoexit', '-loglevel', 'error', '-'], {
        stdio: ['pipe', 'ignore', 'pipe'],
        signal: options.signal,
        killSignal: STOP_SIGNAL,
      });
      let stderr = '';
      ffplay.stderr.on('data', (chunk: Buffer) => {
        stderr += chunk.toString();
      });
      ffplay.stdin.on('error', () => {
        // ffplay may stop reading early; its exit status says why.
      });
      const played = new Promise<Playback>((resolve) => {
        ffplay.on('error', (error) => {
          resolve({ ok: false, error: describeProcessError('ffplay', error) });
        });
        ffplay.on('close', (code, signal) => {
          resolve(
            code === 0
              ? { ok: true }
              : { ok: false, error: describeFailedExit('ffplay', stderr, code, signal) },
          );
        });
      });
      return {
        write: (piece: Uint8Array): void => {
          ffplay.stdin.write(piece);
        },
        finish: (): Promise<Playback> => {
          ffplay.stdin.end();
          return played;
        },
        stop: async (): Promise<void> => {
          ffplay.kill(STOP_SIGNAL);
          await played;
        },
      };
    },
  };
}
