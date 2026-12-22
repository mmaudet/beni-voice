import { PassThrough } from 'node:stream';

import { describe, expect, it } from 'vitest';

import type { ModelCall, SynthesisAttempt, ToolUse } from '../conversation/ports.ts';
import { makeTerminalDisplay } from './terminal-display.ts';

/**
 * The timings line of a turn whose voices were asked, and tools called, as given, in which Beni
 * began the phrase it says while it reads Twake as given, and the language model was called as
 * given.
 */
function showTimings(
  synthesis: readonly SynthesisAttempt[],
  tools: readonly ToolUse[] = [],
  acknowledgementMs: number | null = null,
  modelCalls: readonly ModelCall[] = [],
): string {
  const output = new PassThrough();
  makeTerminalDisplay(output).show({
    type: 'timings',
    timings: {
      recordingMs: 2500,
      transcriptionMs: 420,
      thinkingMs: 650,
      modelCalls,
      tools,
      synthesis,
      acknowledgementMs,
      firstAudioMs: synthesis.some((attempt) => attempt.outcome !== 'failed') ? 11_420 : null,
    },
  });
  return String(output.read());
}

describe('the lines of what Beni says', () => {
  it('shows the phrase that Beni says while it reads Twake on its own line, as Beni', () => {
    const output = new PassThrough();

    makeTerminalDisplay(output).show({ type: 'acknowledgement', text: 'Je regarde votre agenda.' });

    expect(String(output.read())).toBe('Beni: Je regarde votre agenda.\n');
  });

  it('says that the presenter stopped the turn', () => {
    const output = new PassThrough();

    makeTerminalDisplay(output).show({ type: 'stopped' });

    expect(String(output.read())).toBe('Stopped.\n');
  });
});

describe('the lines of hands-free listening', () => {
  it('says that Beni waits for the wake word, and how to talk instead, mute and quit', () => {
    const output = new PassThrough();

    makeTerminalDisplay(output).show({ type: 'phase', phase: 'waiting' });

    expect(String(output.read())).toBe(
      'Waiting for "Hé Beni". Press Enter to talk instead, M to mute, Ctrl-C to quit.\n',
    );
  });

  it('says that Beni listens, as for a follow-up or after the cue, that the wake word is not needed, and how to talk and mute', () => {
    const output = new PassThrough();

    makeTerminalDisplay(output).show({ type: 'phase', phase: 'following-up' });

    expect(String(output.read())).toBe(
      'Listening, no need to say "Hé Beni". Press Enter to talk, M to mute.\n',
    );
  });

  it('says that Beni tells that it listens, and that Enter has it talk at once, instead of "Listening", which would have Enter end a question that is not recorded yet', () => {
    const output = new PassThrough();

    makeTerminalDisplay(output).show({ type: 'phase', phase: 'cueing' });

    expect(String(output.read())).toBe(
      'Saying that it listens. Press Enter to talk at once, M to mute.\n',
    );
  });

  it('says that hands-free listening is muted, and how to turn it back on', () => {
    const output = new PassThrough();

    makeTerminalDisplay(output).show({ type: 'hands-free', muted: true });

    expect(String(output.read())).toBe(
      'Hands-free listening is muted. Press M to turn it back on.\n',
    );
  });

  it('says that hands-free listening is on again', () => {
    const output = new PassThrough();

    makeTerminalDisplay(output).show({ type: 'hands-free', muted: false });

    expect(String(output.read())).toBe('Hands-free listening is on.\n');
  });

  it('names the wake word detection when it is the stage that failed', () => {
    const output = new PassThrough();

    makeTerminalDisplay(output).show({
      type: 'problem',
      stage: 'wake word detection',
      message: 'the detector went on to another detection',
    });

    expect(String(output.read())).toBe(
      'Problem with wake word detection: the detector went on to another detection\n',
    );
  });
});

describe('the timings line', () => {
  it('times each stage, with the voice that spoke', () => {
    expect(showTimings([{ voice: 'gradium', durationMs: 2300, outcome: 'spoke' }])).toBe(
      'recording 2.50 s · transcription 0.42 s · thinking 0.65 s · synthesis gradium 2.30 s · ' +
        'first audio 11.42 s\n',
    );
  });

  it('shows the voices that failed before the one that spoke', () => {
    const line = showTimings([
      { voice: 'gradium', durationMs: 10_000, outcome: 'failed' },
      { voice: 'say', durationMs: 310, outcome: 'spoke' },
    ]);

    expect(line).toContain('· synthesis gradium failed 10.00 s, say 0.31 s ·');
  });

  it('shows every voice failing, and no synthesis when none was asked', () => {
    const failed = showTimings([
      { voice: 'gradium', durationMs: 120, outcome: 'failed' },
      { voice: 'say', durationMs: 30, outcome: 'failed' },
    ]);
    const unasked = showTimings([]);

    expect(failed).toContain(
      '· synthesis gradium failed 0.12 s, say failed 0.03 s · first audio n/a',
    );
    expect(unasked).toContain('· synthesis n/a ·');
  });

  it('shows a voice cut once Beni had begun to speak with it', () => {
    const line = showTimings([{ voice: 'gradium', durationMs: 4_200, outcome: 'cut' }]);

    expect(line).toContain('· synthesis gradium cut 4.20 s · first audio 11.42 s');
  });

  it('shows the tools called while thinking, refused and failed ones too', () => {
    const line = showTimings(
      [{ voice: 'gradium', durationMs: 2300, outcome: 'spoke' }],
      [
        { tool: 'twake-dav__get_todays_schedule', durationMs: 250, outcome: 'succeeded' },
        { tool: 'twake-dav__create_event', durationMs: 0, outcome: 'refused' },
        { tool: 'twake-dav__get_next_event', durationMs: 5000, outcome: 'failed' },
      ],
    );

    expect(line).toContain(
      '· thinking 0.65 s · tools twake-dav__get_todays_schedule 0.25 s, twake-dav__create_event ' +
        'refused, twake-dav__get_next_event failed 5.00 s · synthesis',
    );
  });

  it('shows how long each call to the language model took, in order, right after the thinking', () => {
    const line = showTimings(
      [{ voice: 'gradium', durationMs: 2300, outcome: 'spoke' }],
      [{ tool: 'twake-dav__get_todays_schedule', durationMs: 250, outcome: 'succeeded' }],
      null,
      [{ durationMs: 620 }, { durationMs: 1100 }],
    );

    expect(line).toContain(
      '· thinking 0.65 s · model 0.62 s, 1.10 s · tools twake-dav__get_todays_schedule 0.25 s · ' +
        'synthesis',
    );
  });

  it('shows no call to the language model when the turn made none', () => {
    const line = showTimings([{ voice: 'gradium', durationMs: 2300, outcome: 'spoke' }]);

    expect(line).not.toContain('model');
  });

  it('shows when Beni began the phrase it says while it reads Twake, before the answer', () => {
    const line = showTimings([{ voice: 'gradium', durationMs: 2300, outcome: 'spoke' }], [], 1300);

    expect(line).toContain(
      '· synthesis gradium 2.30 s · acknowledgement 1.30 s · first audio 11.42 s',
    );
  });
});
