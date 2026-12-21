import { describe, expect, it } from 'vitest';

import type { BodyCommandResult, Playback, PlayingAudio, Speaker } from '../conversation/ports.ts';
import { makeMacCueOutput, makeRobotCueOutput } from './cue.ts';
import type { MeteredSaying, SpeechMeter } from './meters.ts';

const CUE_WAV = new Uint8Array([82, 73, 70, 70, 1, 2, 3]);

/** A speaker whose playing audio ends when the test says so, and notes what it was handed. */
class FakeSpeaker implements Speaker {
  readonly started: FakePlaying[] = [];

  start(): PlayingAudio {
    const playing = new FakePlaying();
    this.started.push(playing);
    return playing;
  }
}

class FakePlaying implements PlayingAudio {
  readonly written: Uint8Array[] = [];
  finishCalls = 0;
  stopCalls = 0;
  /** Set to make stop reject, as a speaker that cannot stop does. */
  stopFails = false;
  #ends!: (playback: Playback) => void;
  readonly #ended = new Promise<Playback>((resolve) => {
    this.#ends = resolve;
  });

  write(piece: Uint8Array): void {
    this.written.push(piece);
  }

  finish(): Promise<Playback> {
    this.finishCalls += 1;
    return this.#ended;
  }

  stop(): Promise<void> {
    this.stopCalls += 1;
    this.#ends({ ok: true });
    return this.stopFails
      ? Promise.reject(new Error('the speaker would not stop'))
      : Promise.resolve();
  }

  /** The audio has played to its end, or fails to. */
  ends(playback: Playback = { ok: true }): void {
    this.#ends(playback);
  }
}

/** A speech meter whose sayings end when the test says so. */
class FakeSpeechMeter implements SpeechMeter {
  readonly texts: string[] = [];
  readonly #waiting: ((saying: MeteredSaying) => void)[] = [];

  say(text: string): Promise<MeteredSaying> {
    this.texts.push(text);
    return new Promise((resolve) => {
      this.#waiting.push(resolve);
    });
  }

  /** The oldest saying that waits ends as given. */
  ends(saying: MeteredSaying): void {
    this.#waiting.shift()?.(saying);
  }
}

/** A body that notes the cancels of the speech, and whether each succeeds. */
class FakeBody {
  cancels = 0;
  cancelResult: Promise<BodyCommandResult> = Promise.resolve({ ok: true });

  cancelSpeech(): Promise<BodyCommandResult> {
    this.cancels += 1;
    return this.cancelResult;
  }
}

describe('the cue said through the Mac', () => {
  it('plays the cue in one piece on the speaker and is said once the audio has played', async () => {
    const speaker = new FakeSpeaker();
    const output = makeMacCueOutput({ speaker, wav: CUE_WAV });
    let said: unknown = null;

    void output.say().then((result) => {
      said = result;
    });
    await Promise.resolve();
    const [playing] = speaker.started;
    const writtenWhileItPlays = [...(playing?.written ?? [])];
    const saidWhileItPlays = said;
    playing?.ends();
    await Promise.resolve();
    await Promise.resolve();

    expect(speaker.started).toHaveLength(1);
    expect(writtenWhileItPlays).toEqual([CUE_WAV]);
    expect(playing?.finishCalls).toBe(1);
    expect(saidWhileItPlays).toBeNull();
    expect(said).toEqual({ ok: true, takeMs: null });
  });

  it('has no take, and says why in a line that the command prints', () => {
    const output = makeMacCueOutput({ speaker: new FakeSpeaker(), wav: CUE_WAV });

    expect(output.noTakeBecause).toBe(
      'the Mac plays the cue on its own speaker, with no request to talk to hand it over',
    );
  });

  it('is not said when the speaker fails to play it, and says what the speaker said', async () => {
    const speaker = new FakeSpeaker();
    const output = makeMacCueOutput({ speaker, wav: CUE_WAV });

    const saying = output.say();
    speaker.started[0]?.ends({ ok: false, error: 'ffplay exited with code 1' });

    expect(await saying).toEqual({ ok: false, error: 'ffplay exited with code 1' });
  });

  it('stops the audio that plays when it is cut, so that what it says resolves', async () => {
    const speaker = new FakeSpeaker();
    const output = makeMacCueOutput({ speaker, wav: CUE_WAV });

    const saying = output.say();
    output.cut();

    expect(speaker.started[0]?.stopCalls).toBe(1);
    expect(await saying).toEqual({ ok: true, takeMs: null });
  });

  it('does nothing when it is cut with no audio playing', () => {
    const speaker = new FakeSpeaker();
    const output = makeMacCueOutput({ speaker, wav: CUE_WAV });

    expect(() => {
      output.cut();
    }).not.toThrow();
    expect(speaker.started).toEqual([]);
  });

  it('does not stop the audio of an earlier say that is over when it is cut again', async () => {
    const speaker = new FakeSpeaker();
    const output = makeMacCueOutput({ speaker, wav: CUE_WAV });
    const first = output.say();
    speaker.started[0]?.ends();
    await first;

    output.cut();

    expect(speaker.started[0]?.stopCalls).toBe(0);
  });

  it('survives a speaker that cannot stop', async () => {
    const speaker = new FakeSpeaker();
    const output = makeMacCueOutput({ speaker, wav: CUE_WAV });
    const saying = output.say();
    const playing = speaker.started[0];
    if (playing !== undefined) {
      playing.stopFails = true;
    }

    output.cut();
    await saying;
    await new Promise((resolve) => setImmediate(resolve));

    expect(playing?.stopCalls).toBe(1);
  });

  it('says the cue as often as it is asked, each time on a speaker of its own', async () => {
    const speaker = new FakeSpeaker();
    const output = makeMacCueOutput({ speaker, wav: CUE_WAV });

    const first = output.say();
    speaker.started[0]?.ends();
    await first;
    const second = output.say();
    speaker.started[1]?.ends();
    await second;

    expect(speaker.started).toHaveLength(2);
    expect(speaker.started[1]?.written).toEqual([CUE_WAV]);
  });
});

describe('the cue said through the robot', () => {
  it('has the robot say the text of the cue and gives its take once it is said', async () => {
    const speech = new FakeSpeechMeter();
    const output = makeRobotCueOutput({ speech, body: new FakeBody(), text: "Je t'écoute." });

    const saying = output.say();
    speech.ends({ said: { ok: true, completed: true }, takeMs: 112 });

    expect(speech.texts).toEqual(["Je t'écoute."]);
    expect(await saying).toEqual({ ok: true, takeMs: 112 });
  });

  it('has a take, so it has no reason for none', () => {
    const output = makeRobotCueOutput({
      speech: new FakeSpeechMeter(),
      body: new FakeBody(),
      text: "I'm listening.",
    });

    expect(output.noTakeBecause).toBeNull();
  });

  it('is not said when the robot refuses to talk, and says what the robot said', async () => {
    const speech = new FakeSpeechMeter();
    const output = makeRobotCueOutput({ speech, body: new FakeBody(), text: "I'm listening." });

    const saying = output.say();
    speech.ends({ said: { ok: false, error: 'Another cockpit tab is talking' }, takeMs: null });

    expect(await saying).toEqual({ ok: false, error: 'Another cockpit tab is talking' });
  });

  it("is not said when the robot's voice was cut before its end, as the conversation tells it", async () => {
    const speech = new FakeSpeechMeter();
    const output = makeRobotCueOutput({ speech, body: new FakeBody(), text: "I'm listening." });

    const saying = output.say();
    speech.ends({ said: { ok: true, completed: false }, takeMs: 90 });

    expect(await saying).toEqual({ ok: false, error: "the robot's voice was cut before its end" });
  });

  it("cancels the robot's speech when it is cut", () => {
    const body = new FakeBody();
    const output = makeRobotCueOutput({
      speech: new FakeSpeechMeter(),
      body,
      text: "I'm listening.",
    });

    output.cut();

    expect(body.cancels).toBe(1);
  });

  it('survives a body whose cancel fails or throws', async () => {
    const body = new FakeBody();
    const output = makeRobotCueOutput({
      speech: new FakeSpeechMeter(),
      body,
      text: "I'm listening.",
    });

    body.cancelResult = Promise.resolve({ ok: false, error: 'the cockpit refused' });
    output.cut();
    body.cancelResult = Promise.reject(new Error('the socket broke'));
    output.cut();
    await new Promise((resolve) => setImmediate(resolve));

    expect(body.cancels).toBe(2);
  });
});
