import { MicrophoneDownsampler } from '../audio/downsample.ts';
import type { Clock, Recorder, RecordingStop } from '../conversation/ports.ts';
import type { IntercomSession } from './nebi-intercom.ts';

export interface RobotRecorderOptions {
  /** The robot's intercom, which Beni's voice shares. */
  readonly session: Pick<IntercomSession, 'listen'>;
  readonly clock: Clock;
  /** How long the robot's microphone may take to give its first frame once the intercom starts. */
  readonly startTimeoutMs: number;
}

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
      const capture: { state: CaptureState; lost: string | null } = {
        state: 'starting',
        lost: null,
      };
      const firstFrame = Promise.withResolvers<RecordingStop>();
      const listening = await options.session.listen(
        (pcm) => {
          if (capture.state === 'ended') {
            return;
          }
          for (const frame of downsampler.push(pcm)) {
            onFrame(frame);
            firstFrame.resolve({ ok: true });
          }
        },
        (reason) => {
          capture.lost = reason;
          if (capture.state === 'recording') {
            capture.state = 'ended';
            onLost?.(reason);
          }
          firstFrame.resolve({ ok: false, error: reason });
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
        capture.state = 'ended';
        listening.stop();
        return first;
      }
      capture.state = 'recording';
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
            capture.state = 'ended';
            for (const frame of downsampler.flush()) {
              onFrame(frame);
            }
            listening.stop();
            return Promise.resolve({ ok: true });
          },
          discard: (): Promise<void> => {
            capture.state = 'ended';
            listening.stop();
            return Promise.resolve();
          },
        },
      };
    },
  };
}
