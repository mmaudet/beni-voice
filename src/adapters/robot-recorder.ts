import { MicrophoneDownsampler } from '../audio/downsample.ts';
import type { Clock, Recorder, RecordingStop } from '../conversation/ports.ts';
import type { IntercomSession } from './nebi-intercom.ts';

export interface RobotRecorderOptions {
  /** The robot's intercom, which Beni's voice shares. */
  readonly session: Pick<IntercomSession, 'listen'>;
  readonly clock: Clock;
  /** How long the robot's microphone may take to give its first frame once the intercom starts. */
  readonly startTimeoutMs: number;
  /**
   * Told, as it records, that the robot is gone, false, when no frame of its microphone has come for
   * 2 s, as when it drops off the Wi-Fi, and that it is back, true, once one comes again. The
   * recording goes on: nebi-cockpit reconnects the robot by itself.
   */
  readonly onPresence?: ((present: boolean) => void) | undefined;
}

/** How long the robot's microphone may stay silent, as it records, before the robot counts as gone. */
const PRESENCE_TIMEOUT_MS = 2_000;

/** Where a capture of the robot's microphone stands. */
type CaptureState = 'starting' | 'recording' | 'ended';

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
      const capture: {
        state: CaptureState;
        lost: string | null;
        gone: boolean;
        cancelWatch: () => void;
      } = { state: 'starting', lost: null, gone: false, cancelWatch: () => undefined };
      /** Says once, as it records, that the robot is gone, until its microphone comes again. */
      const reportGone = (): void => {
        if (capture.state === 'recording' && !capture.gone) {
          capture.gone = true;
          options.onPresence?.(false);
        }
      };
      /** Counts the robot as gone once no frame has come for a while, as it records. */
      const watchPresence = (): void => {
        capture.cancelWatch();
        capture.cancelWatch = options.clock.after(PRESENCE_TIMEOUT_MS, reportGone);
      };
      const end = (state: CaptureState): void => {
        capture.state = state;
        capture.cancelWatch();
      };
      const firstFrame = Promise.withResolvers<RecordingStop>();
      const listening = await options.session.listen(
        (pcm) => {
          if (capture.state === 'ended') {
            return;
          }
          if (capture.state === 'recording') {
            if (capture.gone) {
              capture.gone = false;
              options.onPresence?.(true);
            }
            watchPresence();
          }
          for (const frame of downsampler.push(pcm)) {
            onFrame(frame);
            firstFrame.resolve({ ok: true });
          }
        },
        (reason) => {
          capture.lost = reason;
          if (capture.state === 'recording') {
            end('ended');
            onLost?.(reason);
          }
          firstFrame.resolve({ ok: false, error: reason });
        },
        // nebi-cockpit says at once that the robot dropped, before its microphone has been silent
        // for long; the robot is back once its microphone comes again.
        (connected) => {
          if (!connected) {
            reportGone();
          }
        },
      );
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
        end('ended');
        listening.stop();
        return first;
      }
      capture.state = 'recording';
      watchPresence();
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
            end('ended');
            for (const frame of downsampler.flush()) {
              onFrame(frame);
            }
            listening.stop();
            return Promise.resolve({ ok: true });
          },
          discard: (): Promise<void> => {
            end('ended');
            listening.stop();
            return Promise.resolve();
          },
        },
      };
    },
  };
}
