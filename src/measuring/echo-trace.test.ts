import { describe, expect, it } from 'vitest';

import {
  ECHO_DELAY_MS,
  ECHO_SCALE,
  makeScenario,
  type Scenario,
  SMEARED_ECHO,
} from './echo-scenario.ts';
import { EchoTrace } from './echo-trace.ts';

// Beni sends 20 ms frames of 48 kHz audio to the robot, the first five at once and then one every 20
// ms, 80 ms ahead of where each plays. The robot's microphone comes back in frames of 32 ms of 16
// kHz audio, and the trace is told how many it had heard as each sent frame went. From that alone,
// it places the sent audio among the microphone's and finds the delay at which the microphone hears
// it. The scenarios (echo-scenario.ts) are built from the delay that they give the echo, 360 ms, and
// its scale, 0.5.

/** The most that the trace's anchor may be out by: it places frames sent on a 20 ms grid among frames of 32 ms. */
const ANCHOR_TOLERANCE_MS = 3;

/** Tells the trace of the scenario, and gives it the microphone's frames in blocks of a second. */
function readScenario(trace: EchoTrace, scenario: Scenario): void {
  for (const { frame, heard } of scenario.sent) {
    trace.sent(frame, heard);
  }
  trace.finishSending();
  const { microphone, answerStart } = scenario;
  for (let first = answerStart; first < microphone.length; first += 32) {
    trace.addBlock(microphone.slice(first, first + 32), first);
  }
}

describe('the echo of the audio that is sent to the robot', () => {
  it.each([1000, 1007, 1013, 1021, 1030, 1044, 1051])(
    'is found 360 ms behind it, as built, when the first frame goes at %d ms, within the anchor tolerance',
    (firstSentMs) => {
      const trace = new EchoTrace();
      readScenario(trace, makeScenario({ firstSentMs, frames: 200, echo: true }));

      const reading = trace.read();

      expect(reading.delayMs).not.toBeNull();
      expect(Math.abs((reading.delayMs ?? 0) - ECHO_DELAY_MS)).toBeLessThanOrEqual(
        ANCHOR_TOLERANCE_MS,
      );
      expect(reading.scale).toBeCloseTo(ECHO_SCALE, 2);
    },
  );

  it('leaves in each block what the microphone holds but the echo: the room, far under the echo', () => {
    const trace = new EchoTrace();
    readScenario(trace, makeScenario({ firstSentMs: 1013, frames: 200, echo: true }));

    const { blocks } = trace.read();

    // The room is a noise that spreads over 62.5 steps, so that its rms is 62.5 / sqrt(12) = 18. The
    // sent noise has an rms of 1155 over the 24 kHz that it is sent in, of which the 6 kHz that
    // the microphone's rate keeps is a quarter of the power: 577, and the echo is half of it, 289.
    // What is left in the blocks that the echo fills is the room's 18, and the rounding of the echo's
    // samples, which is 0.3.
    expect(blocks.length).toBeGreaterThan(3);
    const middle = blocks.slice(1, 4);
    for (const { micRms, leftRms } of middle) {
      expect(micRms).toBeGreaterThan(270);
      expect(micRms).toBeLessThan(310);
      expect(leftRms).toBeGreaterThan(16);
      expect(leftRms).toBeLessThan(20);
    }
  });

  it('reads the level of the whole answer too, from every frame of the microphone since it began', () => {
    const trace = new EchoTrace();
    const scenario = makeScenario({ firstSentMs: 1013, frames: 200, echo: true });
    readScenario(trace, scenario);

    const { answer } = trace.read();

    // The first sent frame went at 1,013 ms, as the 31st frame of the microphone was coming, so
    // the answer is the 220 frames of 512 samples from it to the 251st, the last. The echo is 4 s of
    // the 7.04 s that they hold, at 289 of rms, so that the microphone's level over them is
    // 289 x sqrt(4 / 7.04) = 218 with the room's 18 beside it, and what is left is the room's 18.
    expect(answer.samples).toBe(220 * 512);
    expect(answer.micRms).toBeGreaterThan(205);
    expect(answer.micRms).toBeLessThan(230);
    expect(answer.leftRms).toBeGreaterThan(16);
    expect(answer.leftRms).toBeLessThan(20);
  });

  it('is left to the room alone by a short filter when the echo is smeared a few samples, where the single delay and scale leave most of it', () => {
    const trace = new EchoTrace();
    readScenario(
      trace,
      makeScenario({ firstSentMs: 1013, frames: 200, echo: true, taps: SMEARED_ECHO }),
    );

    const { delayMs, scale, blocks, answer } = trace.read();

    // The echo is three copies of the sent audio, 6 samples apart, at 0.3, 0.5 and -0.2 of its
    // level, which the 6 kHz of the audio keeps from being the same: the strongest is the delay
    // that is found, and its scale is about its own. The sent noise's rms of 577 gives the
    // microphone an echo of 577 * sqrt(0.09 + 0.25 + 0.04) = 356. The delay and the scale of the
    // strongest copy leave the other two, 577 * sqrt(0.09 + 0.04) = 208, with the room's 18 beside
    // them; the filter, which has all three taps, leaves the room's 18 alone.
    expect(Math.abs((delayMs ?? 0) - ECHO_DELAY_MS)).toBeLessThanOrEqual(ANCHOR_TOLERANCE_MS);
    expect(scale).toBeCloseTo(0.5, 1);
    for (const { micRms, leftRms, filteredRms } of blocks.slice(1, 4)) {
      expect(micRms).toBeGreaterThan(330);
      expect(micRms).toBeLessThan(380);
      expect(leftRms).toBeGreaterThan(190);
      expect(leftRms).toBeLessThan(230);
      expect(filteredRms).toBeGreaterThan(16);
      expect(filteredRms).toBeLessThan(20);
    }
    // Over the whole answer, with the seconds before and after the echo, where only the room is.
    expect(answer.leftRms).toBeGreaterThan(140);
    expect(answer.filteredRms).toBeGreaterThan(16);
    expect(answer.filteredRms).toBeLessThan(20);
  });

  it('is not found when the microphone hears none, and then all of each block is left', () => {
    const trace = new EchoTrace();
    readScenario(trace, makeScenario({ firstSentMs: 1013, frames: 200, echo: false }));

    const reading = trace.read();

    expect(reading.delayMs).toBeNull();
    expect(reading.scale).toBeNull();
    for (const { micRms, leftRms } of reading.blocks) {
      expect(leftRms).toBe(micRms);
    }
    expect(reading.answer.leftRms).toBe(reading.answer.micRms);
    expect(reading.answer.filteredRms).toBe(reading.answer.micRms);
  });

  it('cannot be placed before enough of the sent audio has gone to place it', () => {
    const trace = new EchoTrace();
    const scenario = makeScenario({ firstSentMs: 1013, frames: 200, echo: true });
    // Only the five frames of the burst, and two more, have gone.
    for (const { frame, heard } of scenario.sent.slice(0, 7)) {
      trace.sent(frame, heard);
    }

    expect(trace.addBlock(scenario.microphone.slice(32, 64), 32)).toBe(false);
  });
});
