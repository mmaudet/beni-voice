import type { Playback, Speaker } from '../conversation/ports.ts';
import { runProcess } from './processes.ts';

export interface FfplaySpeakerOptions {
  /** Aborting it stops any playback. */
  readonly signal: AbortSignal;
}

/** Plays WAV on the Mac speaker from memory, through ffplay reading stdin. */
export function makeFfplaySpeaker(options: FfplaySpeakerOptions): Speaker {
  return {
    play: async (wav: Uint8Array): Promise<Playback> => {
      const played = await runProcess(
        'ffplay',
        ['-nodisp', '-autoexit', '-loglevel', 'error', '-'],
        { input: wav, signal: options.signal },
      );
      return played.ok ? { ok: true } : { ok: false, error: played.error };
    },
  };
}
