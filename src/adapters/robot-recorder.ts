import { MicrophoneDownsampler } from '../audio/downsample.ts';
import type { Clock, Recorder, RecordingStop } from '../conversation/ports.ts';
import type { IntercomSession, RobotLinkListener } from './nebi-intercom.ts';

export interface RobotRecorderOptions {
  /** The robot's intercom, which Beni's voice shares. */
  readonly intercom: Pick<IntercomSession, 'listen'>;
  readonly clock: Clock;
  /** How long the robot's microphone may take to give its first frame once the intercom starts. */
  readonly startTimeoutMs: number;
  /**
   * Told, as it records, that the robot is gone, false, when nebi-cockpit says that it dropped or no
   * frame of its microphone has come for 2 s, as when it drops off the Wi-Fi, and that it is back,
   * true, once a frame comes again while the cockpit says that it is connected. The recording goes
   * on: nebi-cockpit reconnects the robot by itself.
   */
  readonly onPresence?: ((present: boolean) => void) | undefined;
}

/** How long the robot's microphone may stay silent, as it records, before the robot counts as gone. */
const PRESENCE_TIMEOUT_MS = 2_000;

/** Where a capture of the robot's microphone stands. */
type CaptureState = 'starting' | 'recording' | 'ended';

/**
 * Whether the robot is there while its microphone is recorded: it is gone once nebi-cockpit says
 * that it dropped, or once no frame has come for a while, and back once a frame comes while the
 * cockpit says that it is connected. Each change is told once.
 */
interface PresenceWatch {
  /** The recording begins: the robot is there until it is gone. */
  begin(): void;
  /** The recording ends, and the robot is no longer watched. */
  end(): void;
  /** A frame of the robot's microphone has come. */
  hearFrame(): void;
  /** nebi-cockpit says whether the robot is connected to it. */
  hearLink: RobotLinkListener;
}

function makePresenceWatch(
  clock: Clock,
  onPresence: ((present: boolean) => void) | undefined,
): PresenceWatch {
  let watching = false;
  let gone = false;
  // What nebi-cockpit last said of the link, which holds when the intercom starts: it refuses to
  // start without a robot.
  let linked = true;
  let cancelTimeout: () => void = () => undefined;
  const reportGone = (): void => {
    if (watching && !gone) {
      gone = true;
      onPresence?.(false);
    }
  };
  /** Counts the robot as gone once no frame has come for a while. */
  const watchTheSilence = (): void => {
    cancelTimeout();
    cancelTimeout = clock.after(PRESENCE_TIMEOUT_MS, reportGone);
  };
  return {
    begin: () => {
      watching = true;
      watchTheSilence();
    },
    end: () => {
      watching = false;
      cancelTimeout();
    },
    hearFrame: () => {
      if (!watching) {
        return;
      }
      // A frame that comes while the cockpit says that the robot is not connected is no sign of it.
      if (gone && linked) {
        gone = false;
        onPresence?.(true);
      }
      watchTheSilence();
    },
    hearLink: (connected) => {
      linked = connected;
      if (!connected) {
        reportGone();
      }
    },
  };
}

/**
 * The robot's microphone as Beni's ear: the frames that nebi-cockpit's intercom streams once it is
 * started, turned into the Mac's frames. A recording holds the intercom, which turns the robot's
 * microphone on, and stopping or discarding it lets the intercom go as after a talk. The frames are
 * only held in memory, as the Mac's are.
 */
export function makeRobotRecorder(options: RobotRecorderOptions): Recorder {
  return {
    start: async (onFrame, onLost) => {
      const downsampler = new MicrophoneDownsampler();
      const presence = makePresenceWatch(options.clock, options.onPresence);
      const capture: { state: CaptureState; lost: string | null } = {
        state: 'starting',
        lost: null,
      };
      const end = (): void => {
        capture.state = 'ended';
        presence.end();
      };
      const firstFrame = Promise.withResolvers<RecordingStop>();
      const listening = await options.intercom.listen({
        onFrame: (pcm) => {
          if (capture.state === 'ended') {
            return;
          }
          if (capture.state === 'recording') {
            presence.hearFrame();
          }
          for (const frame of downsampler.push(pcm)) {
            onFrame(frame);
            firstFrame.resolve({ ok: true });
          }
        },
        onClosed: (reason) => {
          capture.lost = reason;
          if (capture.state === 'recording') {
            end();
            onLost?.(reason);
          }
          firstFrame.resolve({ ok: false, error: reason });
        },
        onRobotLink: presence.hearLink,
      });
      if (!listening.ok) {
        return listening;
      }
      const seconds = String(options.startTimeoutMs / 1_000);
      const cancelTimeout = options.clock.after(options.startTimeoutMs, () => {
        firstFrame.resolve({
          ok: false,
          error: `the robot's microphone gave no audio within ${seconds} s`,
        });
      });
      const first = await firstFrame.promise;
      cancelTimeout();
      if (!first.ok) {
        end();
        listening.stop();
        return first;
      }
      capture.state = 'recording';
      presence.begin();
      return {
        ok: true,
        recording: {
          stop: (): Promise<RecordingStop> => {
            if (capture.state === 'ended') {
              return Promise.resolve(
                capture.lost === null
                  ? { ok: true }
                  : { ok: false, error: `the capture stopped: ${capture.lost}` },
              );
            }
            end();
            for (const frame of downsampler.flush()) {
              onFrame(frame);
            }
            listening.stop();
            return Promise.resolve({ ok: true });
          },
          discard: (): Promise<void> => {
            end();
            listening.stop();
            return Promise.resolve();
          },
        },
      };
    },
  };
}
