import type {
  BodyCommandResult,
  LedColor,
  LedState,
  Logger,
  RobotBody,
  SpeechSwayReading,
} from '../conversation/ports.ts';
import { isRecord } from '../json.ts';
import { fetchServiceAnswer, isSuccess, makeServiceUrl, type ServiceAnswer } from './http.ts';

// The daemon answers these at once, from its own state.
const COMMAND_TIMEOUT_MS = 2_000;
// The daemon answers a say request once Beni has spoken: after fetching the audio, which it
// allows 15 s, and playing it.
const SAY_TIMEOUT_MS = 60_000;
// The robot's LED ring: the daemon takes up to 14 pixels (oh-my-beni core.rs, set_led_pixels).
const LED_COUNT = 14;
const LED_PIXELS: Readonly<Record<LedColor, number>> = {
  blue: packRgbw(0, 60, 255, 0),
  amber: packRgbw(255, 110, 0, 0),
};
// The daemon shows a paused or faulted body with its alert_red LED preset, which its LED routes
// paint over, as they do not look at the body's mode (oh-my-beni core.rs, pause and HMS faults;
// http_api.rs). It reports the mode as soon as it pauses, while the digest's is_paused only
// follows the robot's telemetry.
const STOPPED_MODES: readonly string[] = ['PAUSED', 'FAULT'];

export interface DaemonBodyOptions {
  /** Base URL of the oh-my-beni daemon's HTTP API. */
  readonly url: string;
  /** Aborting it cancels any request. */
  readonly signal: AbortSignal;
  /** Logs each LED change left undone while the robot is paused or faulted. */
  readonly logger: Logger;
}

/** The daemon's state, or why it could not be read. */
type StateReading =
  { readonly ok: true; readonly state: unknown } | { readonly ok: false; readonly error: string };

/** The body's mode as the daemon names it, such as READY or PAUSED, or why it could not be read. */
type ModeReading =
  { readonly ok: true; readonly mode: string } | { readonly ok: false; readonly error: string };

/**
 * The robot's body through the oh-my-beni daemon's HTTP API. It calls only /api/safety,
 * /api/state, /api/led/pixels, /api/led/preset and /api/voice/say.
 */
export function makeDaemonBody(options: DaemonBodyOptions): RobotBody {
  /** Sends the payload as JSON, or makes a GET without one. */
  const fetchAnswer = (
    path: string,
    payload: object | null,
    timeoutMs: number,
  ): Promise<ServiceAnswer> =>
    fetchServiceAnswer(
      makeServiceUrl(options.url, path),
      payload === null
        ? { method: 'GET' }
        : {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload),
          },
      { signal: options.signal, timeoutMs, service: `the robot's daemon at ${options.url}` },
    );

  const command = async (
    path: string,
    payload: object,
    timeoutMs = COMMAND_TIMEOUT_MS,
  ): Promise<BodyCommandResult> => {
    const answer = await fetchAnswer(path, payload, timeoutMs);
    if (!answer.ok) {
      return answer;
    }
    if (!isSuccess(answer.status) || !isDaemonSuccess(answer.body)) {
      return { ok: false, error: describeRefusal(answer.status, answer.body) };
    }
    return { ok: true };
  };

  const fetchState = async (): Promise<StateReading> => {
    const answer = await fetchAnswer('api/state', null, COMMAND_TIMEOUT_MS);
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
    const mode = findStateValue(reading.state, ['data', 'body_state', 'mode']);
    if (typeof mode !== 'string') {
      return { ok: false, error: 'the daemon state has no body mode' };
    }
    return { ok: true, mode };
  };

  /**
   * The operator must keep seeing the red of a stopped robot, so an LED change is then skipped and
   * logged. When the body's mode cannot be read, the LEDs are left alone too, and the change fails.
   */
  const changeLedsUnlessStopped = async (
    leds: LedState,
    path: string,
    payload: object,
  ): Promise<BodyCommandResult> => {
    const reading = await fetchBodyMode();
    if (!reading.ok) {
      return { ok: false, error: `the body mode could not be read: ${reading.error}` };
    }
    if (isStoppedMode(reading.mode)) {
      options.logger.info('leds_skipped', { leds, mode: reading.mode });
      return { ok: true };
    }
    return command(path, payload);
  };

  return {
    disableSpeechSway: () => command('api/safety', { speech_body_sway: false }),
    fetchSpeechSway: async (): Promise<SpeechSwayReading> => {
      const reading = await fetchState();
      if (!reading.ok) {
        return reading;
      }
      const keys = ['data', 'body_state', 'digest', 'speech_body_sway'];
      const enabled = findStateValue(reading.state, keys);
      if (typeof enabled !== 'boolean') {
        return { ok: false, error: 'the daemon state has no speech_body_sway setting' };
      }
      return { ok: true, enabled };
    },
    lightLeds: (color: LedColor) =>
      changeLedsUnlessStopped(color, 'api/led/pixels', {
        pixels: Array.from({ length: LED_COUNT }, () => LED_PIXELS[color]),
      }),
    // "auto" hands the LEDs back to the daemon's voice animations; "off" locks them off
    // (oh-my-beni core.rs, set_led_preset).
    releaseLeds: () => changeLedsUnlessStopped('released', 'api/led/preset', { preset: 'auto' }),
    turnLedsOff: () => changeLedsUnlessStopped('off', 'api/led/preset', { preset: 'off' }),
    // An explicit provider: without one, the daemon would fall back to its own cloud voices.
    say: (text: string) => command('api/voice/say', { text, provider: 'http' }, SAY_TIMEOUT_MS),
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

/** The value at a path of keys in the daemon's state; null when the path is missing. */
function findStateValue(state: unknown, keys: readonly string[]): unknown {
  let value = state;
  for (const key of keys) {
    value = isRecord(value) ? value[key] : null;
  }
  return value ?? null;
}
