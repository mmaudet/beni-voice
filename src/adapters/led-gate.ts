import { setTimeout as sleep } from 'node:timers/promises';

import type { BodyCommandResult, LedState, Logger } from '../conversation/ports.ts';
import { describeError } from '../errors.ts';

// Once resumed, a robot relights the LEDs that beni-voice locked while it was stopped, so an LED
// change skipped meanwhile is made as soon as the body's mode, read this often, shows it resumed.
// The same reading, this often, shows a change of the robot's posture to a change that follows it.
const BODY_CHECK_MS = 500;

/**
 * The body's mode, such as READY or PAUSED, and whether the robot stands, or why it could not be
 * read.
 */
export type BodyReading =
  | { readonly ok: true; readonly mode: string; readonly isStanding: boolean }
  | { readonly ok: false; readonly error: string };

/**
 * The requests that show an LED change that looks one way on a robot that sits, and another on one
 * that stands.
 */
export interface PostureRequests {
  readonly whenSeated: () => Promise<BodyCommandResult>;
  readonly whenStanding: () => Promise<BodyCommandResult>;
}

/** An LED change to make, and the request to the robot that makes it, for its posture. */
interface LedChange {
  readonly leds: LedState;
  readonly apply: (isStanding: boolean) => Promise<BodyCommandResult>;
  /** Whether the change is made again when the robot's posture changes, while it is the newest. */
  readonly followsPosture: boolean;
}

/** The LED change that the gate follows the posture for, and the posture it was last made for. */
interface FollowedChange {
  readonly change: LedChange;
  isStanding: boolean;
}

export interface LedGateOptions {
  readonly logger: Logger;
  /** Aborting it stops waiting for the robot to be resumed, and following its posture. */
  readonly signal: AbortSignal;
  /** Reads the body's mode and posture, to tell whether the robot is stopped, and whether it stands. */
  readonly readBody: () => Promise<BodyReading>;
  /** Whether the robot is stopped, paused or faulted, in this mode, so its LEDs are left alone. */
  readonly isStopped: (mode: string) => boolean;
  /**
   * How often the body's mode and posture are read while a skipped change waits for the resume, or
   * a change follows the robot's posture; 500 ms if unset.
   */
  readonly bodyCheckMs?: number | undefined;
}

/**
 * Makes a robot's LED changes in order, skipping each while the robot is paused or faulted so that
 * the operator keeps seeing its stopped light, and making the newest skipped change once the robot
 * is resumed, never after a newer one. A change that looks one way on a robot that sits and another
 * on one that stands is made the way of the posture that the robot has then, and again the other
 * way whenever the posture changes, for as long as it is the newest change. A status that cannot be
 * read names no posture and counts as a robot that sits, unless the robot was found stopped: it may
 * still be, and the change then fails as any other does. The robot's body gives how it reads the
 * body's mode and posture and how it applies one change. The last change, as beni-voice ends, is
 * made whatever the robot is, and nothing is made after it.
 */
export interface LedGate {
  /**
   * Makes a change that looks the same whatever the posture, such as handing the eyes back to the
   * robot, unless the robot is stopped, else holds it for the resume. It ends the following of the
   * change before it, as nobody follows the posture once the eyes are the robot's.
   */
  change(leds: LedState, apply: () => Promise<BodyCommandResult>): Promise<BodyCommandResult>;
  /**
   * Makes the change, which looks one way on a robot that sits and another on one that stands,
   * unless the robot is stopped, else holds it for the resume. The robot's posture when the change
   * is made, and while it is the newest, decides which way it looks.
   */
  changeByPosture(leds: LedState, requests: PostureRequests): Promise<BodyCommandResult>;
  /**
   * Makes the last change, which hands the eyes back to the robot as beni-voice ends, after the
   * changes that were asked before it. It is made whatever the robot is, paused or faulted too, as
   * the robot's own light is never hidden by a hand-back, and without reading the robot, which a
   * quit that cancels the session would fail. Nothing is made after it: not the change that waited
   * for the resume, not the one that followed the posture, and no later change, which is dropped
   * and said to have gone well, as it asks nothing of the robot.
   */
  handBackForGood(apply: () => Promise<BodyCommandResult>): Promise<BodyCommandResult>;
}

/**
 * The gate that the LED changes of a robot body go through: one at a time, in order, and none
 * while the robot is stopped, as its own LEDs then show it, but the newest, once it runs again.
 */
export function makeLedGate(options: LedGateOptions): LedGate {
  /** The newest LED change skipped while the robot is stopped, made once it is resumed. */
  let skippedChange: LedChange | null = null;
  /** The newest LED change made, when it shows as the robot's posture asks. */
  let followedChange: FollowedChange | null = null;
  /** Whether the eyes were handed back for good, so that no change is made after it. */
  let hasEnded = false;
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
      if (hasEnded) {
        return { ok: true };
      }
      // A newer change ends the following of the one before it, whatever comes of the newer one.
      followedChange = null;
      const reading = await options.readBody();
      if (!reading.ok) {
        // A status that cannot be read names no posture, so the robot counts as one that sits,
        // unless it was found stopped: it may still be.
        if (skippedChange === null) {
          return makeChange(change, false);
        }
        // The change that waits would show an older state than this one.
        skippedChange = change;
        return { ok: false, error: `the body mode could not be read: ${reading.error}` };
      }
      if (options.isStopped(reading.mode)) {
        options.logger.info('leds_skipped', { leds: change.leds, mode: reading.mode });
        skippedChange = change;
        watchTheBodyAndForget();
        return { ok: true };
      }
      skippedChange = null;
      return makeChange(change, reading.isStanding);
    });

  /** Makes the change for the posture, then follows the posture if the change asks to. */
  const makeChange = (change: LedChange, isStanding: boolean): Promise<BodyCommandResult> => {
    if (change.followsPosture) {
      followedChange = { change, isStanding };
      watchTheBodyAndForget();
    }
    return change.apply(isStanding);
  };

  /** Makes the skipped change once the robot is neither paused nor faulted. */
  const restoreSkippedChangeIfResumed = async (): Promise<BodyCommandResult> => {
    const change = skippedChange;
    if (change === null) {
      return { ok: true };
    }
    const reading = await options.readBody();
    if (!reading.ok || options.isStopped(reading.mode)) {
      return { ok: true };
    }
    skippedChange = null;
    const done = await makeChange(change, reading.isStanding);
    if (done.ok) {
      options.logger.info('leds_restored', { leds: change.leds, mode: reading.mode });
    } else {
      options.logger.warn('leds_failed', { leds: change.leds, message: done.error });
    }
    return done;
  };

  /** Makes the followed change again once the robot's posture is not the one it was made for. */
  const switchFollowedChangeIfPostureChanged = async (): Promise<BodyCommandResult> => {
    const followed = followedChange;
    if (followed === null) {
      return { ok: true };
    }
    const reading = await options.readBody();
    // A stopped robot shows its own light, whatever its posture, which is looked at once it runs.
    if (
      !reading.ok ||
      options.isStopped(reading.mode) ||
      reading.isStanding === followed.isStanding
    ) {
      return { ok: true };
    }
    followed.isStanding = reading.isStanding;
    const done = await followed.change.apply(reading.isStanding);
    if (!done.ok) {
      options.logger.warn('leds_failed', { leds: followed.change.leds, message: done.error });
    }
    return done;
  };

  /** Catches up with what the body's mode shows: the resume of the robot, or its new posture. */
  const catchUpWithTheBody = (): Promise<BodyCommandResult> =>
    skippedChange === null
      ? switchFollowedChangeIfPostureChanged()
      : restoreSkippedChangeIfResumed();

  /**
   * Reads the body's mode while a skipped change waits for the resume, or a change follows the
   * posture, until the session ends.
   */
  const watchTheBody = async (): Promise<void> => {
    try {
      while (skippedChange !== null || followedChange !== null) {
        // Unreferenced, so that the wait never holds beni-voice open on exit.
        await sleep(options.bodyCheckMs ?? BODY_CHECK_MS, undefined, { ref: false });
        if (options.signal.aborted) {
          return;
        }
        await queueLedChange(catchUpWithTheBody);
      }
    } finally {
      isWatching = false;
    }
  };

  /**
   * Starts reading the body's mode unless it is read already. The reading outlives the LED change
   * that started it, so a failure is only logged.
   */
  const watchTheBodyAndForget = (): void => {
    if (isWatching) {
      return;
    }
    isWatching = true;
    watchTheBody().catch((error: unknown) => {
      options.logger.warn('leds_failed', { message: describeError(error) });
    });
  };

  /** Ends the changes with the hand-back, whatever the robot is, once those before it are made. */
  const handBackWhateverTheRobotIs = (
    apply: () => Promise<BodyCommandResult>,
  ): Promise<BodyCommandResult> =>
    queueLedChange(async () => {
      if (hasEnded) {
        return { ok: true };
      }
      hasEnded = true;
      // What waited for the resume, or followed the posture, would hide the hand-back if it came
      // after it, and the watch of the body ends with nothing left to watch for.
      skippedChange = null;
      followedChange = null;
      return apply();
    });

  return {
    change: (leds, apply) =>
      changeLedsUnlessStopped({ leds, apply: () => apply(), followsPosture: false }),
    changeByPosture: (leds, { whenSeated, whenStanding }) =>
      changeLedsUnlessStopped({
        leds,
        apply: (isStanding) => (isStanding ? whenStanding() : whenSeated()),
        followsPosture: true,
      }),
    handBackForGood: handBackWhateverTheRobotIs,
  };
}
