import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { type AudioFrame, FRAME_SAMPLES } from '../audio/frames.ts';
import type { LogFields, Recording } from '../conversation/ports.ts';
import { makeFfmpegRecorder } from './ffmpeg-recorder.ts';

// The recorder runs whatever command is called ffmpeg first on the PATH, so these tests put a
// script of their own there, which writes silence like the microphone's capture, then does what the
// test needs: no microphone, and no real ffmpeg, is involved.

/** Four whole frames of 16-bit samples, which is what the script writes before anything else. */
const FOUR_FRAMES_BYTES = 4 * FRAME_SAMPLES * 2;

/** How long a test waits to be sure that a capture that ended on purpose never tells a loss. */
const QUIET_PERIOD_MS = 300;

const folder = mkdtempSync(join(tmpdir(), 'beni-voice-ffmpeg-test-'));
const originalPath = process.env.PATH;

beforeAll(() => {
  process.env.PATH = `${folder}${delimiter}${originalPath ?? ''}`;
});

afterAll(() => {
  process.env.PATH = originalPath;
  rmSync(folder, { recursive: true, force: true });
});

/** Makes `ffmpeg` a script that writes four frames of silence, then runs the given commands. */
function stubFfmpeg(commands: string): void {
  const path = join(folder, 'ffmpeg');
  writeFileSync(path, `#!/bin/sh\nhead -c ${String(FOUR_FRAMES_BYTES)} /dev/zero\n${commands}\n`);
  chmodSync(path, 0o755);
}

interface Capture {
  readonly recording: Recording;
  readonly frames: AudioFrame[];
  /** Why the capture said that it stopped on its own, each time it did. */
  readonly losses: string[];
  /** The errors that the recorder logged, with their fields. */
  readonly errors: { readonly event: string; readonly fields: LogFields | undefined }[];
}

/** Starts a capture whose loss listener notes why, then does what the test says, if anything. */
async function startCapture(
  afterNoting: (reason: string) => void = () => undefined,
): Promise<Capture> {
  const frames: AudioFrame[] = [];
  const losses: string[] = [];
  const errors: Capture['errors'] = [];
  const recorder = makeFfmpegRecorder({
    signal: new AbortController().signal,
    startTimeoutMs: 5_000,
    logger: {
      info: () => undefined,
      warn: () => undefined,
      error: (event, fields) => {
        errors.push({ event, fields });
      },
    },
  });
  const started = await recorder.start(
    (frame) => {
      frames.push(frame);
    },
    (reason) => {
      losses.push(reason);
      afterNoting(reason);
    },
  );
  if (!started.ok) {
    throw new Error(started.error);
  }
  return { recording: started.recording, frames, losses, errors };
}

describe('the microphone capture', () => {
  it('tells the loss listener, once, when it stops on its own, with why', async () => {
    stubFfmpeg('sleep 0.2\necho "the device went away" >&2\nexit 1');

    const { frames, losses } = await startCapture();

    await vi.waitFor(() => {
      expect(losses).toHaveLength(1);
    });
    await sleep(QUIET_PERIOD_MS);
    expect(frames).toHaveLength(4);
    expect(losses).toEqual(['the capture stopped: the device went away']);
  });

  it('does not tell it that the recording was stopped', async () => {
    // Waits for its input to close, as ffmpeg does for the "q" that stop writes.
    stubFfmpeg('cat > /dev/null');
    const { recording, losses } = await startCapture();

    const stopped = await recording.stop();
    await sleep(QUIET_PERIOD_MS);

    expect(stopped).toEqual({ ok: true });
    expect(losses).toEqual([]);
  });

  it('does not tell it that the recording was discarded', async () => {
    stubFfmpeg('exec sleep 30');
    const { recording, losses } = await startCapture();

    await recording.discard();
    await sleep(QUIET_PERIOD_MS);

    expect(losses).toEqual([]);
  });

  it('logs what the loss listener throws, which nobody else could be told of', async () => {
    stubFfmpeg('sleep 0.2\necho "the device went away" >&2\nexit 1');

    const { errors } = await startCapture(() => {
      throw new Error('the listener broke');
    });

    await vi.waitFor(() => {
      expect(errors).toHaveLength(1);
    });
    expect(errors).toEqual([
      { event: 'capture_loss_listener_failed', fields: { message: 'the listener broke' } },
    ]);
  });

  it('records without a loss listener, as the question that Enter asks for does', async () => {
    stubFfmpeg('cat > /dev/null');
    const recorder = makeFfmpegRecorder({
      signal: new AbortController().signal,
      startTimeoutMs: 5_000,
      logger: { info: () => undefined, warn: () => undefined, error: () => undefined },
    });

    const started = await recorder.start(() => undefined);

    expect(started.ok).toBe(true);
    expect(started.ok && (await started.recording.stop())).toEqual({ ok: true });
  });
});
