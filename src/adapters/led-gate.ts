import { setTimeout as sleep } from 'node:timers/promises';

import type { BodyCommandResult, LedState, Logger } from '../conversation/ports.ts';
import { describeError } from '../errors.ts';

// Once resumed, a robot relights the LEDs that beni-voice locked while it was stopped, so an LED
// change skipped meanwhile is made as soon as the body's mode, read this often, shows it resumed.
const RESUME_CHECK_MS = 500;

/** The body's mode, such as READY or PAUSED, or why it could not be read. */
export type ModeReading =
  { readonly ok: true; readonly mode: string } | { readonly ok: false; readonly error: string };

/** An LED change to make, and the backend request that makes it. */
interface LedChange {
  readonly leds: LedState;
  readonly apply: () => Promise<BodyCommandResult>;
}

export interface LedGateOptions {
  readonly logger: Logger;
  /** Aborting it stops waiting for the robot to be resumed. */
  readonly signal: AbortSignal;
  /** Reads the body's mode, to tell whether the robot is stopped. */
  readonly readMode: () => Promise<ModeReading>;
  /** Whether the robot is stopped, paused or faulted, in this mode, so its LEDs are left alone. */
  readonly isStopped: (mode: string) => boolean;
  /** How often the mode is read while a skipped change waits for the resume; 500 ms if unset. */
  readonly resumeCheckMs?: number | undefined;
}

/**
 * Makes a robot's LED changes in order, skipping each while the robot is paused or faulted so that
 * the operator keeps seeing its stopped light, and making the newest skipped change once the robot
 * is resumed, never after a newer one. Shared by the oh-my-beni and nebi robot backends: each gives
 * how it reads the body's mode and how it applies one change.
 */
export interface LedGate {
  /** Makes the change unless the robot is stopped, else holds it for the resume. */
  change(leds: LedState, apply: () => Promise<BodyCommandResult>): Promise<BodyCommandResult>;
}

/**
 * The gate that the LED changes of a robot body go through: one at a time, in order, and none
 * while the robot is stopped, as its own LEDs then show it, but the newest, once it runs again.
 */
export function makeLedGate(options: LedGateOptions): LedGate {
  /** The newest LED change skipped while the robot is stopped, made once it is resumed. */
  let skippedChange: LedChange | null = null;
  let isWatching = false;
  let ledChanges: Promise<unknown> = Promise.resolve();

  /** Runs an LED change after the others, so that a skipped one is never made after a newer one. */
  const queueLedChange = (change: () => Promise<BodyCommandResult>): Promise<BodyCommandResult> => {
    const done = ledChanges.then(change);
    // The caller sees a failure; the changes queued after it still run.
    ledChanges = done.catch(() => null);
    return done;
  };

  const changeLedsUnlessStopped = (change: LedChange): Promise<BodyCommandResult> =>
    queueLedChange(async () => {
      const reading = await options.readMode();
      if (!reading.ok) {
        // The change that waits would show an older state than this one.
        if (skippedChange !== null) {
          skippedChange = change;
        }
        return { ok: false, error: `the body mode could not be read: ${reading.error}` };
      }
      if (options.isStopped(reading.mode)) {
        options.logger.info('leds_skipped', { leds: change.leds, mode: reading.mode });
        skippedChange = change;
        watchForResumeAndForget();
        return { ok: true };
      }
      skippedChange = null;
      return change.apply();
    });

  /** Makes the skipped change once the robot is neither paused nor faulted. */
  const restoreSkippedChangeIfResumed = async (): Promise<BodyCommandResult> => {
    const change = skippedChange;
    if (change === null) {
      return { ok: true };
    }
    const reading = await options.readMode();
    if (!reading.ok || options.isStopped(reading.mode)) {
      return { ok: true };
    }
    skippedChange = null;
    const done = await change.apply();
    if (done.ok) {
      options.logger.info('leds_restored', { leds: change.leds, mode: reading.mode });
    } else {
      options.logger.warn('leds_failed', { leds: change.leds, message: done.error });
    }
    return done;
  };

  /** Reads the body's mode while a skipped change waits, until the session ends. */
  const watchForResume = async (): Promise<void> => {
    try {
      while (skippedChange !== null) {
        // Unreferenced, so that the wait never holds beni-voice open on exit.
        await sleep(options.resumeCheckMs ?? RESUME_CHECK_MS, undefined, { ref: false });
        if (options.signal.aborted) {
          return;
        }
        await queueLedChange(restoreSkippedChangeIfResumed);
      }
    } finally {
      isWatching = false;
    }
  };

  /**
   * Starts reading the body's mode unless it is read already. The reading outlives the LED change
   * that started it, so a failure is only logged.
   */
  const watchForResumeAndForget = (): void => {
    if (isWatching) {
      return;
    }
    isWatching = true;
    watchForResume().catch((error: unknown) => {
      options.logger.warn('leds_failed', { message: describeError(error) });
    });
  };

  return {
    change: (leds, apply) => changeLedsUnlessStopped({ leds, apply }),
  };
}
