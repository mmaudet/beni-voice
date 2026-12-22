import { describe, expect, it } from 'vitest';

import type {
  BodyCommandResult,
  LogFields,
  Logger,
  OutputTarget,
  RobotBody,
} from './conversation/ports.ts';
import { pauseTheRobotsOwnWakeUp, resumeTheRobotsOwnWakeUp } from './robot-wake-up.ts';

interface LogRecord {
  readonly level: 'info' | 'warn' | 'error';
  readonly event: string;
  readonly fields: LogFields;
}

/** A logger whose records go to logs. */
function makeLogger(logs: LogRecord[]): Logger {
  return {
    info: (event, fields = {}) => {
      logs.push({ level: 'info', event, fields });
    },
    warn: (event, fields = {}) => {
      logs.push({ level: 'warn', event, fields });
    },
    error: (event, fields = {}) => {
      logs.push({ level: 'error', event, fields });
    },
  };
}

/** What the robot answers to the pause and to the resume of its own wake-up: done, by default. */
interface WakeUpAnswers {
  readonly paused?: BodyCommandResult;
  readonly resumed?: BodyCommandResult;
}

/**
 * The robot's output, whose body does as told and answers the pause and the resume of its own
 * wake-up as given, with the calls made to them.
 */
function makeRobotOutput(answers: WakeUpAnswers = {}): { output: OutputTarget; calls: string[] } {
  const calls: string[] = [];
  const ok = (): Promise<BodyCommandResult> => Promise.resolve({ ok: true });
  const body: RobotBody = {
    lightLeds: ok,
    releaseLeds: ok,
    releaseLedsForGood: ok,
    turnLedsOff: ok,
    say: () => Promise.resolve({ ok: true, completed: true }),
    cancelSpeech: ok,
    prepare: ok,
    pauseOwnWakeUp: () => {
      calls.push('pauseOwnWakeUp');
      return Promise.resolve(answers.paused ?? { ok: true });
    },
    resumeOwnWakeUp: () => {
      calls.push('resumeOwnWakeUp');
      return Promise.resolve(answers.resumed ?? { ok: true });
    },
  };
  return { output: { kind: 'robot', body }, calls };
}

/** The Mac's output, whose speaker no test starts. */
const MAC_OUTPUT: OutputTarget = {
  kind: 'mac',
  speaker: {
    start: () => {
      throw new Error('no speaker in this test');
    },
  },
};

describe("the robot's own voice wake-up, paused at startup", () => {
  it('pauses it through the robot, and warns of nothing once it is paused', async () => {
    const { output, calls } = makeRobotOutput();

    const warnings = await pauseTheRobotsOwnWakeUp(output);

    expect(calls).toEqual(['pauseOwnWakeUp']);
    expect(warnings).toEqual([]);
  });

  it('warns, on a line and in the logs, when nebi-cockpit refuses to pause it, and the startup goes on', async () => {
    const { output } = makeRobotOutput({ paused: { ok: false, error: 'robot not connected' } });

    const warnings = await pauseTheRobotsOwnWakeUp(output);

    expect(warnings).toEqual([
      {
        line:
          "The robot's own voice wake-up could not be paused (robot not connected): the robot's " +
          "own assistant may answer to Beni's wake phrase too.",
        event: 'robot_wake_up_not_paused',
        fields: { message: 'robot not connected' },
      },
    ]);
  });

  it("leaves the Mac's output alone", async () => {
    expect(await pauseTheRobotsOwnWakeUp(MAC_OUTPUT)).toEqual([]);
  });
});

describe("the robot's own voice wake-up, resumed on exit", () => {
  it('resumes it through the robot, and logs nothing once it is resumed', async () => {
    const { output, calls } = makeRobotOutput();
    const logs: LogRecord[] = [];

    await resumeTheRobotsOwnWakeUp(output, makeLogger(logs));

    expect(calls).toEqual(['resumeOwnWakeUp']);
    expect(logs).toEqual([]);
  });

  it('logs a warning when nebi-cockpit refuses to resume it', async () => {
    const { output } = makeRobotOutput({ resumed: { ok: false, error: 'robot not connected' } });
    const logs: LogRecord[] = [];

    await resumeTheRobotsOwnWakeUp(output, makeLogger(logs));

    expect(logs).toEqual([
      {
        level: 'warn',
        event: 'robot_wake_up_not_resumed',
        fields: { message: 'robot not connected' },
      },
    ]);
  });

  it("leaves the Mac's output alone", async () => {
    const logs: LogRecord[] = [];

    await resumeTheRobotsOwnWakeUp(MAC_OUTPUT, makeLogger(logs));

    expect(logs).toEqual([]);
  });
});
