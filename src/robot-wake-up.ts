import type { Logger, OutputTarget } from './conversation/ports.ts';
import type { StartupWarning } from './startup.ts';

// The robot's own offline voice wake-up, which beni-voice pauses while it drives the robot (#159).
// The robot is called Beni too, and its own assistant may answer to the same phrase as Beni: next
// to the real robot, on 2026-12-20, it changed its posture by itself once with the wake-up on, and
// did not move once it was paused. The pause does not change how the robot's eyes look.

/**
 * Pauses the robot's own voice wake-up, with the robot's output. A refusal is no reason to stop:
 * the startup warns of it, and goes on with the robot's own assistant awake.
 */
export async function pauseTheRobotsOwnWakeUp(output: OutputTarget): Promise<StartupWarning[]> {
  if (output.kind !== 'robot') {
    return [];
  }
  const paused = await output.body.pauseOwnWakeUp();
  if (paused.ok) {
    return [];
  }
  return [
    {
      line:
        `The robot's own voice wake-up could not be paused (${paused.error}): the robot's own ` +
        "assistant may answer to Beni's wake phrase too.",
      event: 'robot_wake_up_not_paused',
      fields: { message: paused.error },
    },
  ];
}

/**
 * Resumes the robot's own voice wake-up, with the robot's output, as beni-voice lets the robot go:
 * nebi-cockpit cannot read whether it was on, so it is resumed whatever it was before the pause. A
 * refusal is logged, and the exit goes on.
 */
export async function resumeTheRobotsOwnWakeUp(
  output: OutputTarget,
  logger: Logger,
): Promise<void> {
  if (output.kind !== 'robot') {
    return;
  }
  const resumed = await output.body.resumeOwnWakeUp();
  if (!resumed.ok) {
    logger.warn('robot_wake_up_not_resumed', { message: resumed.error });
  }
}
