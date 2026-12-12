import { PassThrough } from 'node:stream';

import { describe, expect, it } from 'vitest';

import type { SynthesisAttempt } from '../conversation/ports.ts';
import { makeTerminalDisplay } from './terminal-display.ts';

/** The timings line of a turn whose voices were asked as given. */
function showTimings(synthesis: readonly SynthesisAttempt[]): string {
  const output = new PassThrough();
  makeTerminalDisplay(output).show({
    type: 'timings',
    timings: {
      recordingMs: 2500,
      transcriptionMs: 420,
      thinkingMs: 650,
      synthesis,
      firstAudioMs: synthesis.some((attempt) => attempt.succeeded) ? 11_420 : null,
    },
  });
  return String(output.read());
}

describe('the timings line', () => {
  it('times each stage, with the voice that spoke', () => {
    expect(showTimings([{ voice: 'gradium', durationMs: 2300, succeeded: true }])).toBe(
      'recording 2.50 s · transcription 0.42 s · thinking 0.65 s · synthesis gradium 2.30 s · ' +
        'first audio 11.42 s\n',
    );
  });

  it('shows the voices that failed before the one that spoke', () => {
    const line = showTimings([
      { voice: 'gradium', durationMs: 10_000, succeeded: false },
      { voice: 'say', durationMs: 310, succeeded: true },
    ]);

    expect(line).toContain('· synthesis gradium failed 10.00 s, say 0.31 s ·');
  });

  it('shows every voice failing, and no synthesis when none was asked', () => {
    const failed = showTimings([
      { voice: 'gradium', durationMs: 120, succeeded: false },
      { voice: 'say', durationMs: 30, succeeded: false },
    ]);
    const unasked = showTimings([]);

    expect(failed).toContain(
      '· synthesis gradium failed 0.12 s, say failed 0.03 s · first audio n/a',
    );
    expect(unasked).toContain('· synthesis n/a ·');
  });
});
