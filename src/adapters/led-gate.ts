import { setTimeout as sleep } from 'node:timers/promises';

import type { BodyCommandResult, LedState, Logger } from '../conversation/ports.ts';
import { describeError } from '../errors.ts';

// Once resumed, a robot relights the LEDs that beni-voice locked while it was stopped, so an LED
// change skipped meanwhile is made as soon as the body's mode, read this often, shows it resumed.
// The same reading, this often, shows a change of the robot's posture to a change that follows it,
// and a stop of the robot to a color of Beni's that is on its eyes, which is handed back then. The
// red light of an emergency stop lasts about 2 s, as seen next to the real robot (see
// handBackAsTheRobotIsStopped), of which at most this often is lost.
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

/**
 * The LED change that the gate follows the posture for, and the posture it was last made for,
 * whether or not the request went well. The change shows its color while the robot sits, and the
 * robot's own eyes while it stands. What is on the eyes is kept apart, as a request can fail: see
 * colorOnTheEyes in makeLedGate.
 */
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
   * Hands the eyes back to the robot's own, which the gate asks for each stop that it finds while a
   * color of Beni's is on them, as that color would hide the stopped robot's light: once, and again
   * at each check while the stop holds and the color is on them still, if it went wrong.
   */
  readonly handBack: () => Promise<BodyCommandResult>;
  /**
   * How often the body's mode and posture are read while a skipped change waits for the resume, or
   * a change follows the robot's posture; 500 ms if unset.
   */
  readonly bodyCheckMs?: number | undefined;
}

/**
 * Makes a robot's LED changes in order, skipping each while the robot is paused or faulted so that
 * the operator keeps seeing its stopped light, and making the newest skipped change once the robot
 * is resumed, never after a newer one. The stopped light must show, so a color of Beni's that is on
 * the eyes as the robot is found stopped is handed back to the robot, once for the stop, by the
 * reading that finds it, whichever of a check and an LED change makes it first, and is kept as the
 * newest change to make once the robot runs again. A hand-back that goes wrong is asked again at
 * the next check, one request for each, for as long as the stop holds and the color is on the eyes
 * still. A change that looks one way on a robot that sits and another on one that stands is made
 * the way of the posture that the robot has then, and again the other way whenever the posture
 * changes, for as long as it is the newest change. A status that cannot be read names no posture
 * and counts as a robot that sits, unless the robot was found stopped: it may still be, and the
 * change then fails as any other does, and it is no stop either.
 * The robot's body gives how it reads the body's mode and posture and how it applies one change.
 * The last change, as beni-voice ends, is made whatever the robot is, and nothing is made after it.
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
  /**
   * The LED change whose color is on the robot's eyes, as far as the gate knows. A request that goes
   * well sets it, if it shows a color, or clears it, if it hands the eyes back, and one that fails
   * changes nothing: the color that a stand-up's release or a hand-back failed to take off is on the
   * eyes still, for a stop to find, whatever posture the followed change was last made for.
   */
  let colorOnTheEyes: LedChange | null = null;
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
        // unless it was found stopped: it may still be. It is no stop either.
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
        // The change is left undone, but a color that an older change left on the eyes would hide
        // the stopped robot's light, as it would if a check had read the stop first.
        await handBackAsTheRobotIsStopped(reading.mode);
        return { ok: true };
      }
      skippedChange = null;
      return makeChange(change, reading.isStanding);
    });

  /**
   * Hands the eyes back to the robot, as it is found stopped while a color of Beni's is on them, if
   * one is, so that the stopped robot's own light, which its operator reads, shows: a color held on
   * the eyes hides it. Seen next to the real robot (an LZ100, firmware V26.11.19.01) on 2026-12-21,
   * seated, with the emergency stop of nebi-cockpit's page: with no client holding the eyes, they
   * blink red for about 2 s, then go back to white; with a client holding a soft white on them, the
   * presenter saw no change (mmaudet/nebi#10, #77). On 2026-12-22 the presenter checked that the
   * eyes are handed back as beni-voice exits during an emergency stop (#77). That the red light
   * shows under a hand-back that is made as the stop is found, and how it ends, has not been seen
   * yet: it is checked next to the robot in #189.
   *
   * A hand-back that goes wrong leaves the color on the eyes, so the next check that finds the robot
   * stopped still asks it again, one request for each check, until it goes well or the robot runs
   * again: one timeout must not keep the color over the red light for the whole stop.
   */
  const handBackAsTheRobotIsStopped = async (mode: string): Promise<BodyCommandResult> => {
    const color = colorOnTheEyes;
    if (color === null) {
      return { ok: true };
    }
    const done = await options.handBack();
    if (done.ok) {
      colorOnTheEyes = null;
      options.logger.info('leds_handed_back', { leds: color.leds, mode });
    } else {
      options.logger.warn('leds_failed', {
        leds: color.leds,
        request: 'release',
        message: done.error,
      });
    }
    return done;
  };

  /**
   * Makes the change for the posture, and notes what is on the eyes once the request has gone well:
   * the change's color, unless the request hands the eyes back, which it does for a robot that
   * stands, and for the hand-back itself.
   */
  const applyChange = async (
    change: LedChange,
    isStanding: boolean,
  ): Promise<BodyCommandResult> => {
    const done = await change.apply(isStanding);
    if (done.ok) {
      const handsTheEyesBack = change.leds === 'released' || (change.followsPosture && isStanding);
      colorOnTheEyes = handsTheEyesBack ? null : change;
    }
    return done;
  };

  /** Makes the change for the posture, then follows the posture if the change asks to. */
  const makeChange = (change: LedChange, isStanding: boolean): Promise<BodyCommandResult> => {
    if (change.followsPosture) {
      followedChange = { change, isStanding };
      watchTheBodyAndForget();
    }
    return applyChange(change, isStanding);
  };

  /**
   * Makes the skipped change once the robot is neither paused nor faulted, or, while it is still,
   * hands the eyes back again if a color is on them still, as the first hand-back went wrong.
   */
  const restoreSkippedChangeIfResumed = async (): Promise<BodyCommandResult> => {
    const change = skippedChange;
    if (change === null) {
      return { ok: true };
    }
    const reading = await options.readBody();
    if (!reading.ok) {
      return { ok: true };
    }
    if (options.isStopped(reading.mode)) {
      return handBackAsTheRobotIsStopped(reading.mode);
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

  /**
   * Takes the color off the eyes, as the robot is found stopped: the robot's own light shows,
   * whatever its posture, and its posture is looked at once it runs. When a color is on the eyes,
   * the followed change is the newest to make once the robot runs again, as if it had been asked
   * while the robot was stopped, and the eyes are handed back. When none is, as for a robot that
   * stands, nothing is asked, nor made while it is stopped.
   */
  const takeTheFollowedColorBack = (
    followed: FollowedChange,
    mode: string,
  ): Promise<BodyCommandResult> => {
    if (colorOnTheEyes !== null) {
      skippedChange = followed.change;
      followedChange = null;
    }
    return handBackAsTheRobotIsStopped(mode);
  };

  /** Makes the followed change again once the robot's posture is not the one it was made for. */
  const switchFollowedChangeIfPostureChanged = async (
    followed: FollowedChange,
    isStanding: boolean,
  ): Promise<BodyCommandResult> => {
    if (isStanding === followed.isStanding) {
      return { ok: true };
    }
    followed.isStanding = isStanding;
    const done = await applyChange(followed.change, isStanding);
    if (!done.ok) {
      options.logger.warn('leds_failed', { leds: followed.change.leds, message: done.error });
    }
    return done;
  };

  /**
   * Reads the body once for the followed change, to tell whether the robot is stopped, which takes
   * the change's color back, or else whether its posture has changed. A status that cannot be read
   * shows neither.
   */
  const catchUpWithTheFollowedChange = async (): Promise<BodyCommandResult> => {
    const followed = followedChange;
    if (followed === null) {
      return { ok: true };
    }
    const reading = await options.readBody();
    if (!reading.ok) {
      return { ok: true };
    }
    return options.isStopped(reading.mode)
      ? takeTheFollowedColorBack(followed, reading.mode)
      : switchFollowedChangeIfPostureChanged(followed, reading.isStanding);
  };

  /**
   * Catches up with what the body's mode shows: the stop of the robot, its resume, or its new
   * posture.
   */
  const catchUpWithTheBody = (): Promise<BodyCommandResult> =>
    skippedChange === null ? catchUpWithTheFollowedChange() : restoreSkippedChangeIfResumed();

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
