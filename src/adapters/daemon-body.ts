import { setTimeout as sleep } from 'node:timers/promises';

import type {
  BodyCommandResult,
  BodySayResult,
  LedColor,
  LedState,
  Logger,
  RobotBody,
  SpeechSwayReading,
} from '../conversation/ports.ts';
import { describeError } from '../errors.ts';
import { fetchServiceAnswer, isSuccess, makeServiceUrl, type ServiceAnswer } from '../http.ts';
import { isRecord } from '../json.ts';

// The daemon answers these at once, from its own state.
const COMMAND_TIMEOUT_MS = 2_000;
// The daemon answers a say request once Beni has spoken: after fetching the audio, which it
// allows 15 s, and playing it.
const SAY_TIMEOUT_MS = 60_000;
// The robot's LED ring: the daemon takes up to 14 pixels (oh-my-beni core.rs, set_led_pixels).
// A pixel holds red, green, blue and white from its top byte down, as the daemon's pack_rgbw packs
// it, but the docs of its ROS 2 bridge give 0xWWRRGGBB for the pixels of its led/pixels topic. The
// robot has not shown which is right, for any of these colors (#77).
const LED_COUNT = 14;
const LED_PIXELS: Readonly<Record<LedColor, number>> = {
  blue: packRgbw(0, 60, 255, 0),
  amber: packRgbw(255, 110, 0, 0),
  // A quarter of the brightness of the daemon's warm_white preset, which fills the LEDs with 255,
  // 170, 68 and 180 (oh-my-beni core.rs, render_led_preset), rounded as its scale_rgbw rounds.
  // The daemon's own idle_breath, which breathes as softly, peaks at 52 of 255 in its blue.
  'soft-white': packRgbw(64, 43, 17, 45),
};
// The daemon shows a paused or faulted body with its alert_red LED preset, which its LED routes
// paint over, as they do not look at the body's mode (oh-my-beni core.rs, pause and HMS faults;
// http_api.rs). It reports the mode as soon as it pauses, while the digest's is_paused only
// follows the robot's telemetry.
const STOPPED_MODES: readonly string[] = ['PAUSED', 'FAULT'];
// Once resumed, the daemon relights the LEDs that beni-voice locked on the last red frame of the
// pause (oh-my-beni core.rs, resume), so an LED change skipped meanwhile is made as soon as the
// body's mode, read this often, shows the robot resumed.
const RESUME_CHECK_MS = 500;

export interface DaemonBodyOptions {
  /** Base URL of the oh-my-beni daemon's HTTP API. */
  readonly url: string;
  /** Aborting it cancels any request, and stops waiting for the robot to be resumed. */
  readonly signal: AbortSignal;
  /** Logs each LED change left undone while the robot is paused or faulted, then made. */
  readonly logger: Logger;
  /** How often the body's mode is read while an LED change waits for the resume; 500 ms if unset. */
  readonly resumeCheckMs?: number;
}

/** An LED change, and the daemon request that makes it. */
interface LedChange {
  readonly leds: LedState;
  readonly path: string;
  readonly payload: object;
}

/** The daemon's state, or why it could not be read. */
type StateReading =
  { readonly ok: true; readonly state: unknown } | { readonly ok: false; readonly error: string };

/** The daemon's answer to a command that it took, or why it did not. */
type CommandAnswer =
  { readonly ok: true; readonly body: unknown } | { readonly ok: false; readonly error: string };

/** A request to the daemon: a GET, or a POST of a JSON payload, or of nothing when it is null. */
type DaemonRequest =
  { readonly method: 'GET' } | { readonly method: 'POST'; readonly payload: object | null };

/** The body's mode as the daemon names it, such as READY or PAUSED, or why it could not be read. */
type ModeReading =
  { readonly ok: true; readonly mode: string } | { readonly ok: false; readonly error: string };

/**
 * The robot's body through the oh-my-beni daemon's HTTP API. It calls only /api/safety,
 * /api/state, /api/led/pixels, /api/led/preset, /api/voice/say and /api/voice/cancel.
 */
export function makeDaemonBody(options: DaemonBodyOptions): RobotBody {
  const fetchAnswer = (
    path: string,
    request: DaemonRequest,
    timeoutMs: number,
  ): Promise<ServiceAnswer> =>
    fetchServiceAnswer(
      makeServiceUrl(options.url, path),
      request.method === 'GET' || request.payload === null
        ? { method: request.method }
        : {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(request.payload),
          },
      { signal: options.signal, timeoutMs, service: `the robot's daemon at ${options.url}` },
    );

  /** Posts the payload as JSON, or nothing when it is null, and gives the daemon's answer. */
  const post = async (
    path: string,
    payload: object | null,
    timeoutMs = COMMAND_TIMEOUT_MS,
  ): Promise<CommandAnswer> => {
    const answer = await fetchAnswer(path, { method: 'POST', payload }, timeoutMs);
    if (!answer.ok) {
      return answer;
    }
    if (!isSuccess(answer.status) || !isDaemonSuccess(answer.body)) {
      return { ok: false, error: describeRefusal(answer.status, answer.body) };
    }
    return { ok: true, body: answer.body };
  };

  /**
   * Posts the payload as JSON, or nothing when it is null, for a command whose answer says no more
   * than that the daemon took it.
   */
  const command = async (
    path: string,
    payload: object | null,
    timeoutMs = COMMAND_TIMEOUT_MS,
  ): Promise<BodyCommandResult> => {
    const answer = await post(path, payload, timeoutMs);
    return answer.ok ? { ok: true } : answer;
  };

  const fetchState = async (): Promise<StateReading> => {
    const answer = await fetchAnswer('api/state', { method: 'GET' }, COMMAND_TIMEOUT_MS);
    if (!answer.ok) {
      return answer;
    }
    if (!isSuccess(answer.status)) {
      return { ok: false, error: describeRefusal(answer.status, answer.body) };
    }
    return { ok: true, state: answer.body };
  };

  const fetchBodyMode = async (): Promise<ModeReading> => {
    const reading = await fetchState();
    if (!reading.ok) {
      return reading;
    }
    const mode = findAnswerValue(reading.state, ['data', 'body_state', 'mode']);
    if (typeof mode !== 'string') {
      return { ok: false, error: 'the daemon state has no body mode' };
    }
    return { ok: true, mode };
  };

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

  /**
   * The operator must keep seeing the red of a stopped robot, so an LED change is then skipped,
   * logged, and made once the robot is resumed. When the body's mode cannot be read, the LEDs are
   * left alone too, and the change fails.
   */
  const changeLedsUnlessStopped = (change: LedChange): Promise<BodyCommandResult> =>
    queueLedChange(async () => {
      const reading = await fetchBodyMode();
      if (!reading.ok) {
        // The change that waits would show an older state than this one.
        if (skippedChange !== null) {
          skippedChange = change;
        }
        return { ok: false, error: `the body mode could not be read: ${reading.error}` };
      }
      if (isStoppedMode(reading.mode)) {
        options.logger.info('leds_skipped', { leds: change.leds, mode: reading.mode });
        skippedChange = change;
        watchForResumeAndForget();
        return { ok: true };
      }
      skippedChange = null;
      return command(change.path, change.payload);
    });

  /** Makes the skipped change once the robot is neither paused nor faulted. */
  const restoreSkippedChangeIfResumed = async (): Promise<BodyCommandResult> => {
    const change = skippedChange;
    if (change === null) {
      return { ok: true };
    }
    const reading = await fetchBodyMode();
    if (!reading.ok || isStoppedMode(reading.mode)) {
      return { ok: true };
    }
    skippedChange = null;
    const done = await command(change.path, change.payload);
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
    disableSpeechSway: () => command('api/safety', { speech_body_sway: false }),
    fetchSpeechSway: async (): Promise<SpeechSwayReading> => {
      const reading = await fetchState();
      if (!reading.ok) {
        return reading;
      }
      const keys = ['data', 'body_state', 'digest', 'speech_body_sway'];
      const enabled = findAnswerValue(reading.state, keys);
      if (typeof enabled !== 'boolean') {
        return { ok: false, error: 'the daemon state has no speech_body_sway setting' };
      }
      return { ok: true, enabled };
    },
    lightLeds: (color: LedColor) =>
      changeLedsUnlessStopped({
        leds: color,
        path: 'api/led/pixels',
        payload: { pixels: Array.from({ length: LED_COUNT }, () => LED_PIXELS[color]) },
      }),
    // "auto" hands the LEDs back to the daemon's voice animations; "off" locks them off
    // (oh-my-beni core.rs, set_led_preset).
    releaseLeds: () =>
      changeLedsUnlessStopped({
        leds: 'released',
        path: 'api/led/preset',
        payload: { preset: 'auto' },
      }),
    turnLedsOff: () =>
      changeLedsUnlessStopped({ leds: 'off', path: 'api/led/preset', payload: { preset: 'off' } }),
    // An explicit provider: without one, the daemon would fall back to its own cloud voices.
    say: async (text: string): Promise<BodySayResult> => {
      const answer = await post('api/voice/say', { text, provider: 'http' }, SAY_TIMEOUT_MS);
      return answer.ok ? { ok: true, completed: isSaidWhole(answer.body) } : answer;
    },
    // The daemon then answers the request to speak that it cut short (oh-my-beni http_api.rs,
    // post_voice_cancel), shows its barge-in cue and its idle_breath preset.
    cancelSpeech: () => command('api/voice/cancel', null),
  };
}

/** A pixel as the daemon packs it: 0xRRGGBBWW (oh-my-beni core.rs, pack_rgbw). */
function packRgbw(red: number, green: number, blue: number, white: number): number {
  return ((red << 24) | (green << 16) | (blue << 8) | white) >>> 0;
}

/** Whether the robot is stopped in this mode, paused or faulted, which its LEDs show. */
function isStoppedMode(mode: string): boolean {
  return STOPPED_MODES.includes(mode);
}

/** The daemon answers {"ok": true, ...}, or {"ok": false, "error": "..."} with a 4xx status. */
function isDaemonSuccess(answer: unknown): boolean {
  return isRecord(answer) && answer.ok === true;
}

/** Why the daemon refused a command: the error it gave, or else the status. */
function describeRefusal(status: number, answer: unknown): string {
  const error = isRecord(answer) ? answer.error : null;
  return typeof error === 'string' && error !== '' ? error : `HTTP ${String(status)}`;
}

/**
 * Whether the daemon's answer to a request to speak tells that it said all of the text. Its data
 * says `completed: false` when the playback was invalidated before its end, as a newer speech, a
 * cancel or the robot's disconnection does (oh-my-beni core.rs, speak_now; audio.rs,
 * invalidate_playback). Only a false cuts the speech: an answer without a `completed` counts as
 * said.
 */
function isSaidWhole(answer: unknown): boolean {
  return findAnswerValue(answer, ['data', 'completed']) !== false;
}

/** The value at a path of keys in an answer of the daemon, such as its state; null when missing. */
function findAnswerValue(answer: unknown, keys: readonly string[]): unknown {
  let value = answer;
  for (const key of keys) {
    value = isRecord(value) ? value[key] : null;
  }
  return value ?? null;
}
