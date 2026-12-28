import { describe, expect, it } from 'vitest';

import type {
  BodyCommandResult,
  BodySayResult,
  RobotSpeaker,
  RobotSpeech,
} from '../conversation/ports.ts';
import { type AnswerWay, makeRobotAnswerOutput } from './answer-output.ts';
import type { AnswerSaid, SentFrames } from './answers.ts';
import type { MeteredSaying, SpeechMeter } from './meters.ts';
import type { RenderedAnswer } from './render-answers.ts';

const ANSWERS: readonly RenderedAnswer[] = [
  { text: 'First answer.', wav: Uint8Array.of(1, 1) },
  { text: 'Second answer.', wav: Uint8Array.of(2, 2) },
  { text: 'Third answer.', wav: Uint8Array.of(3, 3) },
];
const FRAMES = [Uint8Array.of(10), Uint8Array.of(11), Uint8Array.of(12)];

/** What tells of the frames that go to the robot, as the tap on the intercom does, and what a test sends through it. */
class FakeTap implements SentFrames {
  listener: ((frame: Uint8Array) => void) | null = null;

  listen(listener: (frame: Uint8Array) => void): () => void {
    this.listener = listener;
    return () => {
      if (this.listener === listener) {
        this.listener = null;
      }
    };
  }

  /** A frame goes to the robot. */
  send(frame: Uint8Array): void {
    this.listener?.(frame);
  }
}

/**
 * The robot, as the output says an answer to it, in one of its two ways: what a test needs of
 * either, to say the same of both. The robot ends the saying when the test says so.
 */
interface ScriptedWay {
  readonly way: AnswerWay;
  /** The answers that were asked for, by their index in the set, in order. */
  asked(): number[];
  /** The robot has said what it was asked to say, as given. */
  ends(said: BodySayResult): void;
  /** How many times the saying was cut. */
  cuts(): number;
}

/** The body's way: it is asked to say a text, and the robot hands its answer once it has played it. */
function makeBodyWay(): ScriptedWay {
  const texts: string[] = [];
  const waiting: ((saying: MeteredSaying) => void)[] = [];
  let cancels = 0;
  const speech: SpeechMeter = {
    say: (text) => {
      texts.push(text);
      return new Promise((resolve) => {
        waiting.push(resolve);
      });
    },
  };
  const body = {
    cancelSpeech: (): Promise<BodyCommandResult> => {
      cancels += 1;
      return Promise.resolve({ ok: true });
    },
  };
  return {
    way: { kind: 'body', speech, body },
    asked: () => texts.map((text) => ANSWERS.findIndex((answer) => answer.text === text)),
    ends: (said) => {
      waiting.shift()?.({ said, takeMs: 200 });
    },
    cuts: () => cancels,
  };
}

/** The speaker's way: a speech is begun, the WAV is written to it, and it is finished. */
function makeSpeakerWay(): ScriptedWay {
  const written: Uint8Array[][] = [];
  const waiting: ((said: BodySayResult) => void)[] = [];
  let stops = 0;
  const speaker: RobotSpeaker = {
    start: (): RobotSpeech => {
      const pieces: Uint8Array[] = [];
      written.push(pieces);
      return {
        write: (piece) => {
          pieces.push(piece);
        },
        finish: () =>
          new Promise((resolve) => {
            waiting.push(resolve);
          }),
        stop: () => {
          stops += 1;
          waiting.shift()?.({ ok: true, completed: false });
          return Promise.resolve();
        },
        firstFrameAt: null,
      };
    },
  };
  return {
    way: { kind: 'speaker', speaker },
    asked: () => written.map(([first]) => ANSWERS.findIndex((answer) => answer.wav === first)),
    ends: (said) => {
      waiting.shift()?.(said);
    },
    cuts: () => stops,
  };
}

describe.each([
  ['the body says it, once the audio is whole', makeBodyWay],
  ['the speaker says it, as the audio comes', makeSpeakerWay],
])('an answer that %s', (_description, makeWay) => {
  function makeOutput(): {
    readonly scripted: ScriptedWay;
    readonly tap: FakeTap;
    readonly output: ReturnType<typeof makeRobotAnswerOutput>;
  } {
    const scripted = makeWay();
    const tap = new FakeTap();
    const output = makeRobotAnswerOutput({ answers: ANSWERS, way: scripted.way, tap });
    return { scripted, tap, output };
  }

  it('counts the answers that the set holds', () => {
    expect(makeOutput().output.count).toBe(3);
  });

  it('has the robot say the answer at the index, and is said once the robot has said all of it', async () => {
    const { scripted, output } = makeOutput();
    let isSaid = false;

    const saying = output.say(1, () => undefined);
    void saying.then(() => {
      isSaid = true;
    });
    await Promise.resolve();
    const askedWhileItSays = scripted.asked();
    const isSaidWhileItSays = isSaid;
    scripted.ends({ ok: true, completed: true });
    const said: AnswerSaid = await saying;

    expect(askedWhileItSays).toEqual([1]);
    expect(isSaidWhileItSays).toBe(false);
    expect(said).toEqual({ ok: true });
  });

  it('tells of each frame that goes to the robot while it is said, in order, and of none after', async () => {
    const { scripted, tap, output } = makeOutput();
    const told: Uint8Array[] = [];

    const saying = output.say(0, (frame) => {
      told.push(frame);
    });
    await Promise.resolve();
    for (const frame of FRAMES) {
      tap.send(frame);
    }
    scripted.ends({ ok: true, completed: true });
    await saying;
    tap.send(Uint8Array.of(99));

    expect(told).toEqual(FRAMES);
    expect(tap.listener).toBeNull();
  });

  it('says why when the robot does not take the speaker, and listens to nothing after', async () => {
    const { scripted, tap, output } = makeOutput();

    const saying = output.say(0, () => undefined);
    await Promise.resolve();
    scripted.ends({ ok: false, error: 'Another cockpit tab is talking' });

    expect(await saying).toEqual({ ok: false, error: 'Another cockpit tab is talking' });
    expect(tap.listener).toBeNull();
  });

  it('says that it was cut when the robot did not say all of it', async () => {
    const { scripted, output } = makeOutput();

    const saying = output.say(0, () => undefined);
    await Promise.resolve();
    scripted.ends({ ok: true, completed: false });

    expect(await saying).toEqual({
      ok: false,
      error: "the robot's voice was cut before its end",
    });
  });

  it('is cut by silencing the robot, which then ends what it says', async () => {
    const { scripted, output } = makeOutput();

    const saying = output.say(2, () => undefined);
    await Promise.resolve();
    output.cut();
    // The robot ends the saying that was cut, as the cut makes it do.
    scripted.ends({ ok: true, completed: false });

    expect(scripted.cuts()).toBe(1);
    expect(await saying).toEqual({
      ok: false,
      error: "the robot's voice was cut before its end",
    });
  });

  it('is cut with nothing under way without a word, and says that it was not said when the answer does not exist', async () => {
    const { scripted, output } = makeOutput();

    output.cut();
    const saying = await output.say(3, () => undefined);

    expect(saying).toEqual({ ok: false, error: 'the set holds no answer 4' });
    expect(scripted.asked()).toEqual([]);
  });

  it('does not let the end of a saying that was cut end the listening of the one after it', async () => {
    const { scripted, tap, output } = makeOutput();
    const told: Uint8Array[] = [];
    const first = output.say(0, () => undefined);
    await Promise.resolve();
    output.cut();
    const second = output.say(1, (frame) => {
      told.push(frame);
    });
    await Promise.resolve();

    // The robot ends the first saying after the second has begun.
    scripted.ends({ ok: true, completed: false });
    await first;
    tap.send(FRAMES[0] ?? Uint8Array.of());
    scripted.ends({ ok: true, completed: true });
    await second;

    expect(told).toEqual([FRAMES[0]]);
  });
});

describe('an answer that the robot cannot be asked to say', () => {
  it('is not said, and its failure is said, when the body breaks its contract and throws', async () => {
    const speech: SpeechMeter = {
      say: () => Promise.reject(new Error('the intercom exploded')),
    };
    const output = makeRobotAnswerOutput({
      answers: ANSWERS,
      way: { kind: 'body', speech, body: { cancelSpeech: () => Promise.resolve({ ok: true }) } },
      tap: new FakeTap(),
    });

    expect(await output.say(0, () => undefined)).toEqual({
      ok: false,
      error: 'the intercom exploded',
    });
  });

  it('does not fail to be cut when the body fails to cancel, even by throwing', async () => {
    const speech: SpeechMeter = { say: () => new Promise(() => undefined) };
    const output = makeRobotAnswerOutput({
      answers: ANSWERS,
      way: {
        kind: 'body',
        speech,
        body: { cancelSpeech: () => Promise.reject(new Error('the cockpit is gone')) },
      },
      tap: new FakeTap(),
    });
    void output.say(0, () => undefined);
    await Promise.resolve();

    expect(() => {
      output.cut();
    }).not.toThrow();
    await Promise.resolve();
  });

  it('writes the whole answer to the speaker in one piece, and says nothing else of the audio', async () => {
    const written: Uint8Array[] = [];
    const speaker: RobotSpeaker = {
      start: () => ({
        write: (piece) => {
          written.push(piece);
        },
        finish: () => Promise.resolve({ ok: true, completed: true }),
        stop: () => Promise.resolve(),
        firstFrameAt: null,
      }),
    };
    const output = makeRobotAnswerOutput({
      answers: ANSWERS,
      way: { kind: 'speaker', speaker },
      tap: new FakeTap(),
    });

    await output.say(2, () => undefined);

    expect(written).toEqual([ANSWERS[2]?.wav]);
  });
});
