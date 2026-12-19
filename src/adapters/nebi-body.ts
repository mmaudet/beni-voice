import type {
  BodyCommandResult,
  BodySayResult,
  LedColor,
  Logger,
  RobotBody,
  SpeechSwayReading,
} from '../conversation/ports.ts';
import { fetchServiceAnswer, isSuccess, makeServiceUrl, type ServiceAnswer } from '../http.ts';
import { isRecord } from '../json.ts';
import { makeLedGate, type ModeReading } from './led-gate.ts';

// nebi-cockpit answers a command at once, from the robot link it holds.
const COMMAND_TIMEOUT_MS = 2_000;

// nebi's LED ring takes red, green, blue and white; these are beni-voice's colors, as daemon-body.ts
// packs them for oh-my-beni. The cockpit's POST /api/eyes/color holds a color until
// POST /api/eyes/release, with hold_sec null, as beni-voice locks the LEDs against the robot's own
// animations. The real colors on the ring are checked next to the robot in #77.
const LED_RGBW: Readonly<
  Record<
    LedColor,
    { readonly r: number; readonly g: number; readonly b: number; readonly w: number }
  >
> = {
  blue: { r: 0, g: 60, b: 255, w: 0 },
  amber: { r: 255, g: 110, b: 0, w: 0 },
  'soft-white': { r: 64, g: 43, b: 17, w: 45 },
};

// The robot is stopped, its LEDs left alone, when it is faulted (an HMS alert) or paused (locked).
// The exact telemetry fields are checked against the real robot in #77.
const FAULT_MODE = 'FAULT';
const PAUSED_MODE = 'PAUSED';
const READY_MODE = 'READY';
const STOPPED_MODES: readonly string[] = [FAULT_MODE, PAUSED_MODE];

export interface NebiBodyOptions {
  /** Base URL of nebi-cockpit's HTTP API, such as http://127.0.0.1:8000. */
  readonly url: string;
  /** Aborting it cancels any request, and stops waiting for the robot to be resumed. */
  readonly signal: AbortSignal;
  /** Logs each LED change left undone while the robot is paused or faulted, then made. */
  readonly logger: Logger;
  /** How often the body's mode is read while an LED change waits for the resume; 500 ms if unset. */
  readonly resumeCheckMs?: number | undefined;
}

/** A request to nebi-cockpit: a GET, or a POST of a JSON payload. */
type CockpitRequest =
  { readonly method: 'GET' } | { readonly method: 'POST'; readonly payload: object };

/**
 * The robot's body through nebi-cockpit's HTTP API, an alternative to the oh-my-beni daemon. It
 * calls only /api/eyes/color, /api/eyes/release and /api/status, and never a route that moves the
 * robot. Beni keeps its own voice: say sends beni-voice's audio to the robot output only, which is
 * not built yet (see #145), so nebi-cockpit's own text-to-speech is never used.
 */
export function makeNebiBody(options: NebiBodyOptions): RobotBody {
  const fetchAnswer = (
    path: string,
    request: CockpitRequest,
    timeoutMs: number,
  ): Promise<ServiceAnswer> =>
    fetchServiceAnswer(
      makeServiceUrl(options.url, path),
      request.method === 'GET'
        ? { method: 'GET' }
        : {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(request.payload),
          },
      { signal: options.signal, timeoutMs, service: `nebi-cockpit at ${options.url}` },
    );

  /** Posts the payload for a command, successful when nebi-cockpit answers with a 2xx. */
  const command = async (path: string, payload: object): Promise<BodyCommandResult> => {
    const answer = await fetchAnswer(path, { method: 'POST', payload }, COMMAND_TIMEOUT_MS);
    if (!answer.ok) {
      return answer;
    }
    if (!isSuccess(answer.status)) {
      return { ok: false, error: describeRefusal(answer.status, answer.body) };
    }
    return { ok: true };
  };

  const fetchBodyMode = async (): Promise<ModeReading> => {
    const answer = await fetchAnswer('api/status', { method: 'GET' }, COMMAND_TIMEOUT_MS);
    if (!answer.ok) {
      return answer;
    }
    if (!isSuccess(answer.status)) {
      return { ok: false, error: describeRefusal(answer.status, answer.body) };
    }
    const telemetry = isRecord(answer.body) ? answer.body.telemetry : null;
    if (!isRecord(telemetry)) {
      return { ok: false, error: 'nebi-cockpit reports no robot telemetry' };
    }
    return { ok: true, mode: bodyMode(telemetry) };
  };

  const ledGate = makeLedGate({
    logger: options.logger,
    signal: options.signal,
    readMode: fetchBodyMode,
    isStopped: isStoppedMode,
    resumeCheckMs: options.resumeCheckMs,
  });

  return {
    // nebi does not sway the robot's body while it speaks, so there is nothing to turn off, and the
    // setting always reads off. That the body stays still while speaking is checked in #77.
    disableSpeechSway: () => Promise.resolve({ ok: true }),
    fetchSpeechSway: (): Promise<SpeechSwayReading> =>
      Promise.resolve({ ok: true, enabled: false }),
    lightLeds: (color: LedColor) =>
      ledGate.change(color, () =>
        command('api/eyes/color', { ...LED_RGBW[color], hold_sec: null }),
      ),
    releaseLeds: () => ledGate.change('released', () => command('api/eyes/release', {})),
    turnLedsOff: () =>
      ledGate.change('off', () =>
        command('api/eyes/color', { r: 0, g: 0, b: 0, w: 0, hold_sec: null }),
      ),
    // TODO(#145): render Beni's Phonon audio and send it to the robot's speaker over
    // nebi-cockpit's /ws/intercom downlink, output only, so the mic is never turned on.
    // eslint-disable-next-line @typescript-eslint/no-unused-vars -- say is built in a later increment
    say: (text: string): Promise<BodySayResult> =>
      Promise.resolve({ ok: false, error: 'the nebi backend does not speak yet (see #145)' }),
    // TODO(#145): cancel the /ws/intercom speech session once say is built; nothing plays yet.
    cancelSpeech: () => Promise.resolve({ ok: true }),
  };
}

/** The body's mode from nebi's telemetry: faulted when it has an alert, paused when it is locked. */
function bodyMode(telemetry: Readonly<Record<string, unknown>>): string {
  const faults = telemetry.hms_alerts;
  if (Array.isArray(faults) && faults.length > 0) {
    return FAULT_MODE;
  }
  if (telemetry.is_locked === true) {
    return PAUSED_MODE;
  }
  return READY_MODE;
}

/** Whether the robot is stopped in this mode, paused or faulted, which its LEDs show. */
function isStoppedMode(mode: string): boolean {
  return STOPPED_MODES.includes(mode);
}

/** Why nebi-cockpit refused a request: the detail it gave, or else the status. */
function describeRefusal(status: number, body: unknown): string {
  if (isRecord(body)) {
    const detail = body.detail ?? body.error;
    if (typeof detail === 'string' && detail !== '') {
      return detail;
    }
  }
  return `HTTP ${String(status)}`;
}
