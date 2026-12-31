import { encodeIntercomFrames } from '../audio/intercom-frames.ts';
import type {
  BodyCommandResult,
  BodySayResult,
  Clock,
  LedColor,
  Logger,
  RobotBody,
  Synthesis,
} from '../conversation/ports.ts';
import { fetchServiceAnswer, isSuccess, makeServiceUrl, type ServiceAnswer } from '../http.ts';
import { isRecord } from '../json.ts';
import type { SpeechMeter } from '../measuring/meters.ts';
import { makeLedGate, type BodyReading } from './led-gate.ts';
import type { IntercomSession } from './nebi-intercom.ts';

// nebi-cockpit answers a command at once, from the robot link it holds.
const COMMAND_TIMEOUT_MS = 2_000;

// nebi's LED ring takes red, green, blue and white; these are beni-voice's colors. The cockpit's
// POST /api/eyes/color holds a color until POST /api/eyes/release, with hold_sec null, as
// beni-voice locks the LEDs against the robot's own animations. The real colors on the ring are
// checked next to the robot in #77.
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

// How many times a second nebi-cockpit sends the robot each color that Beni holds, from 5, nebi's
// own rate, to 50. Beni holds a color only while the robot sits, where it was seen steady at 25
// (#77); while the robot stands, any color held on its eyes flickers, broken up by the robot's own
// eye animation, for a reason that is not known (ADR 0003), so Beni leaves a standing robot's eyes
// to it. Black is held at nebi's rate.
const HELD_COLOR_REFRESH_HZ = 25;

// The robot is stopped, its LEDs left alone and a color of Beni's on them handed back to it, when it
// is faulted (a fatal HMS alert) or paused (an emergency stop, is_paused): its own light shows the
// stop. Its other alerts, such as a low battery or its charging cable, last long and leave it
// running, so they leave the LEDs to Beni, and so does is_locked, which only says that the robot is
// not standing: it sits to rest and to charge (#164). Of the alerts, only one that nebi calls Fatal
// makes the body FAULT, and is_paused makes it PAUSED. nebi calls an alert by the severity that the
// robot sends with it, and by its fault table's only when the robot sends none (mmaudet/nebi#115).
// A Fatal alert lasts until a "cleared" event or a ready snapshot without it, and Beni's LED
// changes stay skipped meanwhile. From the commit that robot/ takes on, nebi reports is_paused when
// the robot's telemetry holds it, which the simulator's emergency stop sets. Next to the real robot
// on 2026-12-21, nebi-cockpit's status reported is_paused true at an emergency stop and false at
// Resume (#77); a fatal alert has not been seen there yet. See Through nebi-cockpit in the README.
const FATAL_SEVERITY = 'Fatal';
const FAULT_MODE = 'FAULT';
const PAUSED_MODE = 'PAUSED';
const READY_MODE = 'READY';
const STOPPED_MODES: readonly string[] = [FAULT_MODE, PAUSED_MODE];

// nebi's telemetry names the posture of a robot that sits FOLDED; it names BALANCING one that
// stands, and the postures of its stand-up, MOTOR_RESET and JOINT_POS_CTRL, on the way.
const FOLDED_POSTURE = 'FOLDED';

export interface NebiBodyOptions {
  /** Base URL of nebi-cockpit's HTTP API, such as http://127.0.0.1:8000. */
  readonly url: string;
  /** Aborting it cancels any request, and stops waiting for the robot to be resumed. */
  readonly signal: AbortSignal;
  /**
   * Logs what happens to the LEDs of a robot that is paused or faulted: the color of Beni's that is
   * handed back as the robot is found stopped (leds_handed_back, or leds_failed if the hand-back
   * goes wrong, which is asked again at the next check), each change that is asked then and left
   * undone (leds_skipped), and the newest change, which is made once the robot runs again
   * (leds_restored).
   */
  readonly logger: Logger;
  /**
   * How often the body's mode and posture are read while an LED change waits for the resume, or
   * the newest LED change follows the robot's posture; 500 ms if unset.
   */
  readonly bodyCheckMs?: number | undefined;
  /** Renders what Beni says with its voice chain, as Conversation.renderSpeech does. */
  readonly renderSpeech: (text: string) => Promise<Synthesis>;
  /** Paces Beni's audio to the robot, and times how long the intercom stays open. */
  readonly clock: Clock;
  /**
   * The robot's intercom, which Beni's voice shares with the robot's microphone, so that it is made
   * once, by makeNebiIntercom, and given to everything that needs it.
   */
  readonly intercom: IntercomSession;
}

/** A request to nebi-cockpit: a GET, or a POST of a JSON payload. */
type CockpitRequest =
  { readonly method: 'GET' } | { readonly method: 'POST'; readonly payload: object };

/** What the presenter does once the robot was switched off, which takes it off the home Wi-Fi. */
export const SETUP_WIFI_HINT =
  'After the robot was switched off, put it back on the Wi-Fi with: uv run --locked --project robot nebi setup-wifi';

/** What the presenter does when nebi-cockpit, or the robot behind it, is not ready. */
const WHAT_TO_DO =
  'Start nebi-cockpit with: scripts/robot-cockpit.sh start, which runs its simulator, or ' +
  'BENI_COCKPIT_SIM=off scripts/robot-cockpit.sh start for the real robot, which you then ' +
  `connect from the cockpit's page. ${SETUP_WIFI_HINT} (see Robot output in the README).`;

/**
 * The robot's body through nebi-cockpit. Its LEDs go through /api/eyes/color and
 * /api/eyes/release, the robot's mode and posture come from /api/status, the robot's own voice
 * wake-up is paused and resumed through /api/audio/voice_wakeup, and Beni's voice goes over
 * /ws/intercom: beni-voice renders it, and nebi-cockpit's own text-to-speech is never used. It
 * never calls a route that moves the robot, standing or sitting included.
 */
export function makeNebiBody(options: NebiBodyOptions): RobotBody {
  return makeNebiBodyWithMeter(options).body;
}

/** The robot's body, and what the command that measures reads of the speech that the body says. */
export interface NebiBody {
  readonly body: RobotBody;
  /** The same speech as `body.say`, with the take of the robot's speaker read beside its outcome. */
  readonly speech: SpeechMeter;
}

/**
 * The robot's body as makeNebiBody makes it, with the second, narrower interface of its speech,
 * which only the command that measures uses: the body says a text with the same code through both,
 * and the meter adds the time that the robot took to hand over its speaker.
 */
export function makeNebiBodyWithMeter(options: NebiBodyOptions): NebiBody {
  const fetchAnswer = (
    path: string,
    request: CockpitRequest,
    timeoutMs: number,
    signal: AbortSignal = options.signal,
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
      { signal, timeoutMs, service: `nebi-cockpit at ${options.url}` },
    );

  /**
   * Posts the payload for a command, successful when nebi-cockpit answers with a 2xx. Aborting the
   * session cancels it, unless the command is given a signal of its own.
   */
  const command = async (
    path: string,
    payload: object,
    signal?: AbortSignal,
  ): Promise<BodyCommandResult> => {
    const answer = await fetchAnswer(path, { method: 'POST', payload }, COMMAND_TIMEOUT_MS, signal);
    if (!answer.ok) {
      return answer;
    }
    if (!isSuccess(answer.status)) {
      return { ok: false, error: describeRefusal(answer.status, answer.body) };
    }
    return { ok: true };
  };

  const fetchBodyReading = async (): Promise<BodyReading> => {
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
    return { ok: true, mode: bodyMode(telemetry), isStanding: isStanding(telemetry) };
  };

  const showOwnEyes = (): Promise<BodyCommandResult> => command('api/eyes/release', {});

  const ledGate = makeLedGate({
    logger: options.logger,
    signal: options.signal,
    readBody: fetchBodyReading,
    isStopped: isStoppedMode,
    handBack: showOwnEyes,
    bodyCheckMs: options.bodyCheckMs,
  });

  const { intercom } = options;

  const showColor = (color: LedColor): Promise<BodyCommandResult> =>
    command('api/eyes/color', {
      ...LED_RGBW[color],
      hold_sec: null,
      refresh_hz: HELD_COLOR_REFRESH_HZ,
    });

  const showBlack = (): Promise<BodyCommandResult> =>
    command('api/eyes/color', { r: 0, g: 0, b: 0, w: 0, hold_sec: null });

  /**
   * The hand-back as beni-voice ends, which is the only request that the abort of the session does
   * not cancel: a quit during the startup checks, after they turned the LEDs off, aborts the
   * session before the exit hands the eyes back, and nebi-cockpit then goes on holding black once
   * beni-voice has gone. The request still ends within the time that any command has.
   */
  const handEyesBackAtExit = (): Promise<BodyCommandResult> =>
    command('api/eyes/release', {}, new AbortController().signal);

  /**
   * Shows what Beni asks of the eyes, a color or black, as the robot's posture lets it: a robot
   * that sits shows it, and one that stands keeps its own eyes, which Beni hands back to it, as any
   * color held on them flickers (ADR 0003). The gate shows it the other way when the posture
   * changes, for as long as it is the newest change, and hands the eyes back, as it does for a
   * robot that stands, when the robot is found stopped while the color is on them.
   */
  const showUnlessStanding = (
    leds: LedColor | 'off',
    showWhenSeated: () => Promise<BodyCommandResult>,
  ): Promise<BodyCommandResult> =>
    ledGate.changeByPosture(leds, { whenSeated: showWhenSeated, whenStanding: showOwnEyes });

  const turnLedsOff = (): Promise<BodyCommandResult> => showUnlessStanding('off', showBlack);

  /**
   * Has the robot say the text: the voice chain renders it, and the intercom plays it. What the
   * command that measures asks to be told of the take is told once the robot has handed over its
   * speaker, and what the body says to the conversation is told none.
   */
  const say = async (text: string, onTake?: (takeMs: number) => void): Promise<BodySayResult> => {
    const speech = await options.renderSpeech(text);
    if (!speech.ok) {
      return speech;
    }
    const audio = encodeIntercomFrames(speech.wav);
    return audio.ok ? intercom.talk(audio.frames, onTake) : audio;
  };

  const body: RobotBody = {
    lightLeds: (color: LedColor) => showUnlessStanding(color, () => showColor(color)),
    // The hand-back looks the same whatever the posture, so there is none to follow.
    releaseLeds: () => ledGate.change('released', showOwnEyes),
    releaseLedsForGood: () => ledGate.handBackForGood(handEyesBackAtExit),
    turnLedsOff,
    say: (text: string) => say(text),
    // The robot then plays what it holds in its buffer, about 0.1 to 0.3 s, and falls silent.
    cancelSpeech: () => {
      intercom.stopTalking();
      return Promise.resolve({ ok: true });
    },
    prepare: async (): Promise<BodyCommandResult> => {
      const lights = await turnLedsOff();
      if (!lights.ok) {
        return {
          ok: false,
          error: `The robot is not ready, as its LEDs could not be turned off: ${lights.error}. ${WHAT_TO_DO}`,
        };
      }
      const voice = await intercom.check();
      if (!voice.ok) {
        return {
          ok: false,
          error: `The robot cannot speak, as nebi-cockpit's intercom did not start: ${voice.error}. ${WHAT_TO_DO}`,
        };
      }
      return { ok: true };
    },
    // nebi pauses or resumes the robot's offline wake-word session (its set_voice_wakeup); it cannot
    // read whether the session runs.
    pauseOwnWakeUp: () => command('api/audio/voice_wakeup', { enabled: false }),
    resumeOwnWakeUp: () => command('api/audio/voice_wakeup', { enabled: true }),
  };

  const speech: SpeechMeter = {
    say: async (text, onTalking) => {
      let takeMs: number | null = null;
      const said = await say(text, (take) => {
        takeMs = take;
        onTalking?.();
      });
      return { said, takeMs };
    },
  };

  return { body, speech };
}

/**
 * The body's mode from nebi's telemetry: faulted when it has a fatal alert, paused when it is in
 * emergency stop.
 */
function bodyMode(telemetry: Readonly<Record<string, unknown>>): string {
  const alerts = telemetry.hms_alerts;
  if (Array.isArray(alerts) && alerts.some(isFatalAlert)) {
    return FAULT_MODE;
  }
  if (telemetry.is_paused === true) {
    return PAUSED_MODE;
  }
  return READY_MODE;
}

/**
 * Whether the robot stands, from the posture that nebi's telemetry names: in any posture but
 * FOLDED, the stand-up's and one that nebi does not name included. A status with no posture counts
 * as a seated robot.
 */
function isStanding(telemetry: Readonly<Record<string, unknown>>): boolean {
  const posture = telemetry.posture_name;
  return typeof posture === 'string' && posture !== FOLDED_POSTURE;
}

/** Whether an HMS alert of nebi's telemetry is fatal. */
function isFatalAlert(alert: unknown): boolean {
  return isRecord(alert) && alert.severity === FATAL_SEVERITY;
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
