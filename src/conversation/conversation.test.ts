import { describe, expect, it } from 'vitest';

import { Conversation } from './conversation.ts';
import type { SessionLanguage } from './language.ts';
import type {
  BodyCommandResult,
  Clock,
  LogFields,
  OutputTarget,
  Playback,
  RecordedAudio,
  RecorderStart,
  SpeechSwayReading,
  Synthesis,
  Transcription,
  TurnEvent,
  WarmPeriod,
} from './ports.ts';

const QUESTION_WAV = new Uint8Array([82, 73, 70, 70]);

class FakeClock implements Clock {
  #now = 0;

  now(): number {
    return this.#now;
  }

  advance(ms: number): void {
    this.#now += ms;
  }
}

interface Script {
  readonly language?: SessionLanguage;
  readonly microphoneError?: string;
  readonly stopError?: string;
  /** What the keep-warm request returns; 'no answer' leaves it pending forever. */
  readonly warmPeriod?: WarmPeriod | 'no answer';
  readonly transcription?: Transcription;
  /** The transcription waits for this promise, to hold a turn in the transcribing phase. */
  readonly transcriptionGate?: Promise<unknown>;
  readonly voiceError?: string;
  readonly playbackError?: string;
  /** Where Beni speaks; on the robot, its body is a fake of the daemon. */
  readonly output?: 'mac' | 'robot';
  readonly robot?: RobotScript;
  /** How long each fake takes, in clock milliseconds. */
  readonly durations?: {
    readonly stop?: number;
    readonly transcription?: number;
    readonly synthesis?: number;
    readonly playback?: number;
  };
}

interface RobotScript {
  /** What the daemon reads back once asked to keep the body still; 'unreadable' fails the read. */
  readonly swayReadBack?: boolean | 'unreadable';
  readonly swayRequestError?: string;
  readonly ledError?: string;
  /** Each LED command waits for the promise this returns, and throws when it rejects. */
  readonly ledsGate?: () => Promise<void>;
  readonly sayError?: string;
  /** false for a daemon that speaks without fetching the audio from beni-voice. */
  readonly fetchesAudio?: boolean;
}

interface LogRecord {
  readonly level: 'info' | 'warn';
  readonly event: string;
  readonly fields: LogFields;
}

interface Beni {
  readonly conversation: Conversation;
  readonly clock: FakeClock;
  readonly microphone: ('start' | 'stop' | 'discard')[];
  /** For each keep-warm request, the microphone events that came before it. */
  readonly keepWarmRequests: string[][];
  readonly transcribed: { wav: Uint8Array; language: SessionLanguage }[];
  readonly synthesized: { text: string; language: SessionLanguage }[];
  /** What was heard, on the Mac's speaker or through the robot. */
  readonly played: string[];
  /** What Beni asked the robot to say. */
  readonly said: string[];
  /** The phases shown and the commands to the robot's body, in order. */
  readonly timeline: string[];
  readonly shown: TurnEvent[];
  readonly logs: LogRecord[];
}

function setUp(script: Script = {}): Beni {
  const clock = new FakeClock();
  const beni: Omit<Beni, 'conversation'> = {
    clock,
    microphone: [],
    keepWarmRequests: [],
    transcribed: [],
    synthesized: [],
    played: [],
    said: [],
    timeline: [],
    shown: [],
    logs: [],
  };
  const speaker = {
    play: (wav: Uint8Array): Promise<Playback> => {
      beni.played.push(new TextDecoder().decode(wav));
      clock.advance(script.durations?.playback ?? 0);
      if (script.playbackError !== undefined) {
        return Promise.resolve({ ok: false, error: script.playbackError });
      }
      return Promise.resolve({ ok: true });
    },
  };
  const robot = script.robot ?? {};
  const command = (name: string, error?: string): Promise<BodyCommandResult> => {
    beni.timeline.push(name);
    return Promise.resolve(error === undefined ? { ok: true } : { ok: false, error });
  };
  const ledCommand = async (name: string): Promise<BodyCommandResult> => {
    beni.timeline.push(name);
    await robot.ledsGate?.();
    return robot.ledError === undefined ? { ok: true } : { ok: false, error: robot.ledError };
  };
  const body = {
    disableSpeechSway: () => command('disableSpeechSway', robot.swayRequestError),
    fetchSpeechSway: (): Promise<SpeechSwayReading> => {
      beni.timeline.push('fetchSpeechSway');
      const readBack = robot.swayReadBack ?? false;
      return Promise.resolve(
        readBack === 'unreadable'
          ? { ok: false, error: 'HTTP 500' }
          : { ok: true, enabled: readBack },
      );
    },
    lightLeds: (color: string) => ledCommand(`lightLeds ${color}`),
    releaseLeds: () => ledCommand('releaseLeds'),
    turnLedsOff: () => ledCommand('turnLedsOff'),
    // Like the daemon, refuses a paused robot at once, or else fetches the audio and plays it.
    say: async (text: string): Promise<BodyCommandResult> => {
      beni.timeline.push('say');
      beni.said.push(text);
      if (robot.sayError !== undefined) {
        return { ok: false, error: robot.sayError };
      }
      if (robot.fetchesAudio === false) {
        return { ok: true };
      }
      const audio = await conversation.renderSpeech(text);
      if (!audio.ok) {
        return { ok: false, error: 'HTTP status server error (500 Internal Server Error)' };
      }
      beni.played.push(new TextDecoder().decode(audio.wav));
      clock.advance(script.durations?.playback ?? 0);
      return { ok: true };
    },
  };
  const output: OutputTarget =
    script.output === 'robot' ? { kind: 'robot', body } : { kind: 'mac', speaker };
  const conversation = new Conversation(
    {
      clock,
      recorder: {
        start: (): Promise<RecorderStart> => {
          beni.microphone.push('start');
          if (script.microphoneError !== undefined) {
            return Promise.resolve({ ok: false, error: script.microphoneError });
          }
          return Promise.resolve({
            ok: true,
            recording: {
              stop: (): Promise<RecordedAudio> => {
                beni.microphone.push('stop');
                clock.advance(script.durations?.stop ?? 0);
                if (script.stopError !== undefined) {
                  return Promise.resolve({ ok: false, error: script.stopError });
                }
                return Promise.resolve({ ok: true, wav: QUESTION_WAV });
              },
              discard: () => {
                beni.microphone.push('discard');
                return Promise.resolve();
              },
            },
          });
        },
      },
      transcriber: {
        keepWarm: (): Promise<WarmPeriod> => {
          beni.keepWarmRequests.push([...beni.microphone]);
          if (script.warmPeriod === 'no answer') {
            return new Promise(() => undefined);
          }
          return Promise.resolve(script.warmPeriod ?? { ok: true, opened: true });
        },
        transcribe: async (wav, language) => {
          beni.transcribed.push({ wav, language });
          await script.transcriptionGate;
          clock.advance(script.durations?.transcription ?? 0);
          return script.transcription ?? { ok: true, text: 'Bonjour Beni' };
        },
      },
      voices: [
        {
          name: 'fake voice',
          synthesize: (text, language): Promise<Synthesis> => {
            beni.synthesized.push({ text, language });
            clock.advance(script.durations?.synthesis ?? 0);
            if (script.voiceError !== undefined) {
              return Promise.resolve({ ok: false, error: script.voiceError });
            }
            return Promise.resolve({ ok: true, wav: new TextEncoder().encode(text) });
          },
        },
      ],
      output,
      display: {
        show: (event) => {
          beni.shown.push(event);
          if (event.type === 'phase') {
            beni.timeline.push(`phase ${event.phase}`);
          }
        },
      },
      logger: {
        info: (event, fields = {}) => {
          beni.logs.push({ level: 'info', event, fields });
        },
        warn: (event, fields = {}) => {
          beni.logs.push({ level: 'warn', event, fields });
        },
      },
    },
    { language: script.language ?? 'fr' },
  );
  return { ...beni, conversation };
}

async function askAQuestion(beni: Beni): Promise<void> {
  await beni.conversation.pushToTalk();
  await beni.conversation.pushToTalk();
}

function problemsOf(beni: Beni): TurnEvent[] {
  return beni.shown.filter((event) => event.type === 'problem');
}

/** The timeline from the moment Beni starts speaking. */
function speakingTimelineOf(beni: Beni): string[] {
  return beni.timeline.slice(beni.timeline.indexOf('phase speaking'));
}

describe('an echo turn', () => {
  it('repeats what Beni heard, in the voice of the session language', async () => {
    const beni = setUp({ transcription: { ok: true, text: 'Quelle heure est-il ?' } });

    await askAQuestion(beni);

    expect(beni.transcribed).toEqual([{ wav: QUESTION_WAV, language: 'fr' }]);
    expect(beni.synthesized).toEqual([{ text: 'Quelle heure est-il ?', language: 'fr' }]);
    expect(beni.played).toEqual(['Quelle heure est-il ?']);
    expect(beni.shown).toContainEqual({ type: 'heard', text: 'Quelle heure est-il ?' });
    expect(beni.shown).toContainEqual({ type: 'answer', text: 'Quelle heure est-il ?' });
  });
});

describe('a question Beni did not understand', () => {
  it.each(['', '   ', '...'])('says so in French when the transcript is %j', async (text) => {
    const beni = setUp({ transcription: { ok: true, text } });

    await askAQuestion(beni);

    expect(beni.synthesized).toEqual([
      { text: "Désolé, je n'ai pas compris. Pouvez-vous répéter ?", language: 'fr' },
    ]);
    expect(beni.played).toEqual(["Désolé, je n'ai pas compris. Pouvez-vous répéter ?"]);
  });

  it('says so in English in an English session', async () => {
    const beni = setUp({ language: 'en', transcription: { ok: true, text: '' } });

    await askAQuestion(beni);

    expect(beni.synthesized).toEqual([
      { text: "Sorry, I didn't catch that. Could you say it again?", language: 'en' },
    ]);
  });

  it('says so when the transcription fails, and shows why', async () => {
    const beni = setUp({
      transcription: { ok: false, error: 'the transcription service is unreachable' },
    });

    await askAQuestion(beni);

    expect(beni.synthesized).toEqual([
      { text: "Désolé, je n'ai pas compris. Pouvez-vous répéter ?", language: 'fr' },
    ]);
    expect(beni.shown).toContainEqual({
      type: 'problem',
      stage: 'transcription',
      message: 'the transcription service is unreachable',
    });
  });

  it('says so when the recording fails, and shows why', async () => {
    const beni = setUp({ stopError: 'the capture stopped during the question' });

    await askAQuestion(beni);

    expect(beni.transcribed).toEqual([]);
    expect(beni.synthesized).toEqual([
      { text: "Désolé, je n'ai pas compris. Pouvez-vous répéter ?", language: 'fr' },
    ]);
    expect(beni.shown).toContainEqual({
      type: 'problem',
      stage: 'recording',
      message: 'the capture stopped during the question',
    });
  });
});

describe('stage timings', () => {
  it('times each stage on the clock, and the first audio from the end of the question', async () => {
    const beni = setUp({
      durations: { stop: 40, transcription: 420, synthesis: 310, playback: 1800 },
    });

    await beni.conversation.pushToTalk();
    beni.clock.advance(2500);
    await beni.conversation.pushToTalk();

    expect(beni.shown).toContainEqual({
      type: 'timings',
      timings: { recordingMs: 2500, transcriptionMs: 420, synthesisMs: 310, firstAudioMs: 770 },
    });
  });

  it('rounds them to whole milliseconds', async () => {
    const beni = setUp({ durations: { stop: 40.2, transcription: 420.4, synthesis: 310.3 } });

    await beni.conversation.pushToTalk();
    beni.clock.advance(2500.6);
    await beni.conversation.pushToTalk();

    expect(beni.shown).toContainEqual({
      type: 'timings',
      timings: { recordingMs: 2501, transcriptionMs: 420, synthesisMs: 310, firstAudioMs: 771 },
    });
  });
});

describe('a speaker that cannot play', () => {
  it('shows why, and reports no first audio', async () => {
    const beni = setUp({
      playbackError: 'ffplay is not installed',
      durations: { transcription: 420, synthesis: 310 },
    });

    await askAQuestion(beni);

    expect(beni.shown).toContainEqual({
      type: 'problem',
      stage: 'playback',
      message: 'ffplay is not installed',
    });
    expect(beni.shown).toContainEqual({
      type: 'timings',
      timings: { recordingMs: 0, transcriptionMs: 420, synthesisMs: 310, firstAudioMs: null },
    });
  });
});

describe('keeping the transcription service warm', () => {
  it('is asked for as soon as the microphone is open', async () => {
    const beni = setUp();

    await beni.conversation.pushToTalk();

    expect(beni.keepWarmRequests).toEqual([['start']]);
  });

  it('is not asked for when the microphone cannot start', async () => {
    const beni = setUp({ microphoneError: 'the microphone sent no audio' });

    await beni.conversation.pushToTalk();

    expect(beni.keepWarmRequests).toEqual([]);
  });

  it('delays nothing when the service does not answer', async () => {
    const beni = setUp({
      warmPeriod: 'no answer',
      durations: { transcription: 420, synthesis: 310 },
    });

    await askAQuestion(beni);

    expect(beni.played).toEqual(['Bonjour Beni']);
    expect(beni.shown).toContainEqual({
      type: 'timings',
      timings: { recordingMs: 0, transcriptionMs: 420, synthesisMs: 310, firstAudioMs: 730 },
    });
  });

  it('is logged when it fails, and the turn goes on', async () => {
    const beni = setUp({ warmPeriod: { ok: false, error: 'HTTP 500' } });

    await askAQuestion(beni);

    expect(beni.logs).toContainEqual({
      level: 'warn',
      event: 'keep_warm_failed',
      fields: { message: 'HTTP 500' },
    });
    expect(beni.played).toEqual(['Bonjour Beni']);
  });

  it('is no failure with a service that has no warm periods, only a note in the logs', async () => {
    const beni = setUp({ warmPeriod: { ok: true, opened: false } });

    await askAQuestion(beni);

    expect(beni.logs).toContainEqual({ level: 'info', event: 'keep_warm_unavailable', fields: {} });
    expect(beni.logs.filter((log) => log.level === 'warn')).toEqual([]);
    expect(beni.played).toEqual(['Bonjour Beni']);
  });
});

describe('the robot output target', () => {
  it('speaks once the daemon reads back that the body will not sway, with LEDs for each phase', async () => {
    const beni = setUp({
      output: 'robot',
      transcription: { ok: true, text: 'Quelle heure est-il ?' },
    });

    await askAQuestion(beni);

    expect(beni.timeline).toEqual([
      'phase opening',
      'phase listening',
      'lightLeds blue',
      'phase transcribing',
      'lightLeds amber',
      'phase speaking',
      'disableSpeechSway',
      'fetchSpeechSway',
      'releaseLeds',
      'say',
      'phase idle',
      'turnLedsOff',
    ]);
    expect(beni.said).toEqual(['Quelle heure est-il ?']);
    expect(beni.synthesized).toEqual([{ text: 'Quelle heure est-il ?', language: 'fr' }]);
    expect(beni.played).toEqual(['Quelle heure est-il ?']);
    expect(problemsOf(beni)).toEqual([]);
  });

  it.each([
    { swayReadBack: true, why: 'the robot still sways its body when it speaks' },
    { swayReadBack: 'unreadable', why: 'the speech sway could not be read back: HTTP 500' },
  ] as const)(
    'stays silent when the read-back is $swayReadBack, turns the LEDs off and says why',
    async ({ swayReadBack, why }) => {
      const beni = setUp({ output: 'robot', robot: { swayReadBack } });

      await askAQuestion(beni);

      expect(speakingTimelineOf(beni)).toEqual([
        'phase speaking',
        'disableSpeechSway',
        'fetchSpeechSway',
        'phase idle',
        'turnLedsOff',
      ]);
      expect(beni.said).toEqual([]);
      expect(problemsOf(beni)).toEqual([
        { type: 'problem', stage: 'robot', message: `Beni stays silent, as ${why}` },
      ]);
    },
  );

  it('speaks when the request to keep the body still fails but the read-back is false', async () => {
    const swayRequestError = 'Only `debug` role may change T2/T3/companion locks';
    const beni = setUp({ output: 'robot', robot: { swayRequestError } });

    await askAQuestion(beni);

    expect(beni.played).toEqual(['Bonjour Beni']);
    expect(problemsOf(beni)).toEqual([]);
    expect(beni.logs).toContainEqual({
      level: 'warn',
      event: 'speech_sway_request_failed',
      fields: { message: swayRequestError },
    });
  });

  it('reports in the terminal that a paused robot did not speak', async () => {
    const beni = setUp({
      output: 'robot',
      robot: { sayError: 'Robot is PAUSED; resume required before speaking' },
    });

    await askAQuestion(beni);

    expect(beni.played).toEqual([]);
    expect(problemsOf(beni)).toEqual([
      {
        type: 'problem',
        stage: 'robot',
        message: 'the robot did not speak: Robot is PAUSED; resume required before speaking',
      },
    ]);
    expect(beni.timeline.slice(-3)).toEqual(['say', 'phase idle', 'turnLedsOff']);
  });

  it('reports a daemon that speaks without fetching the audio from beni-voice', async () => {
    const beni = setUp({ output: 'robot', robot: { fetchesAudio: false } });

    await askAQuestion(beni);

    expect(problemsOf(beni)).toEqual([
      {
        type: 'problem',
        stage: 'robot',
        message:
          'the daemon did not fetch the audio from beni-voice, so the robot may have said ' +
          'something else. Start the daemon with scripts/robot-daemon.sh, which points its TTS ' +
          'at beni-voice.',
      },
    ]);
  });

  it('times the synthesis the daemon fetches, and the first audio from the end of the question', async () => {
    const beni = setUp({
      output: 'robot',
      durations: { stop: 40, transcription: 420, synthesis: 310, playback: 1800 },
    });

    await beni.conversation.pushToTalk();
    beni.clock.advance(2500);
    await beni.conversation.pushToTalk();

    expect(beni.shown).toContainEqual({
      type: 'timings',
      timings: { recordingMs: 2500, transcriptionMs: 420, synthesisMs: 310, firstAudioMs: 770 },
    });
  });

  it('goes on when the LEDs fail, and logs it', async () => {
    const beni = setUp({ output: 'robot', robot: { ledError: 'HTTP 400' } });

    await askAQuestion(beni);

    expect(beni.played).toEqual(['Bonjour Beni']);
    expect(beni.logs).toContainEqual({
      level: 'warn',
      event: 'leds_failed',
      fields: { leds: 'blue', message: 'HTTP 400' },
    });
  });

  it('goes on when an LED change throws, and logs it', async () => {
    const beni = setUp({
      output: 'robot',
      robot: { ledsGate: () => Promise.reject(new Error('socket hang up')) },
    });

    await askAQuestion(beni);

    expect(beni.played).toEqual(['Bonjour Beni']);
    expect(beni.logs).toContainEqual({
      level: 'warn',
      event: 'leds_failed',
      fields: { leds: 'released', message: 'socket hang up' },
    });
  });

  it('transcribes without waiting for the LEDs, then gives the daemon the turn in order', async () => {
    let openLeds = (): void => undefined;
    const leds = new Promise<void>((resolve) => {
      openLeds = resolve;
    });
    const beni = setUp({ output: 'robot', robot: { ledsGate: () => leds } });

    await beni.conversation.pushToTalk();
    const answering = beni.conversation.pushToTalk();
    await new Promise(setImmediate);
    const whileTheLedsHang = { transcribed: beni.transcribed.length, said: [...beni.said] };
    openLeds();
    await answering;

    expect(whileTheLedsHang).toEqual({ transcribed: 1, said: [] });
    expect(beni.timeline).toEqual([
      'phase opening',
      'phase listening',
      'lightLeds blue',
      'phase transcribing',
      'phase speaking',
      'lightLeds amber',
      'disableSpeechSway',
      'fetchSpeechSway',
      'releaseLeds',
      'say',
      'phase idle',
      'turnLedsOff',
    ]);
  });

  it('turns the LEDs off on exit', async () => {
    const beni = setUp({ output: 'robot' });

    await beni.conversation.pushToTalk();
    await beni.conversation.shutdown();

    expect(beni.timeline.slice(-2)).toEqual(['lightLeds blue', 'turnLedsOff']);
    expect(beni.microphone).toEqual(['start', 'discard']);
  });
});

describe('phases', () => {
  it('go from idle through listening, transcribing and speaking, back to idle', async () => {
    const beni = setUp();

    await askAQuestion(beni);

    const phases = beni.shown.flatMap((event) => (event.type === 'phase' ? [event.phase] : []));
    expect(phases).toEqual(['opening', 'listening', 'transcribing', 'speaking', 'idle']);
  });
});

describe('when no voice can speak', () => {
  it('leaves the answer in the terminal and shows why', async () => {
    const beni = setUp({ voiceError: 'say is not available' });

    await askAQuestion(beni);

    expect(beni.played).toEqual([]);
    expect(beni.shown).toContainEqual({ type: 'answer', text: 'Bonjour Beni' });
    expect(beni.shown).toContainEqual({
      type: 'problem',
      stage: 'synthesis',
      message: 'fake voice: say is not available',
    });
    expect(beni.shown).toContainEqual({
      type: 'timings',
      timings: { recordingMs: 0, transcriptionMs: 0, synthesisMs: null, firstAudioMs: null },
    });
  });
});

describe('logs', () => {
  it('carry the phases, durations and outcome of a turn, never what was said', async () => {
    const beni = setUp({
      transcription: { ok: true, text: 'Quel temps fait-il à Paris ?' },
      durations: { transcription: 420, synthesis: 310 },
    });

    await askAQuestion(beni);

    expect(beni.logs).toContainEqual({
      level: 'info',
      event: 'phase',
      fields: { phase: 'transcribing' },
    });
    expect(beni.logs).toContainEqual({
      level: 'info',
      event: 'turn',
      fields: {
        outcome: 'echoed',
        recordingMs: 0,
        transcriptionMs: 420,
        synthesisMs: 310,
        firstAudioMs: 730,
      },
    });
    expect(JSON.stringify(beni.logs)).not.toContain('Paris');
  });

  it('carry the stage of a problem and the outcome of the turn', async () => {
    const beni = setUp({ transcription: { ok: false, error: 'HTTP 503' } });

    await askAQuestion(beni);

    expect(beni.logs).toContainEqual({
      level: 'warn',
      event: 'problem',
      fields: { stage: 'transcription', message: 'HTTP 503' },
    });
    const turn = beni.logs.find((record) => record.event === 'turn');
    expect(turn?.fields.outcome).toBe('not-understood');
  });
});

describe('the talk key', () => {
  it('is ignored while Beni is busy with a turn', async () => {
    const transcriptionGate = Promise.withResolvers<undefined>();
    const beni = setUp({ transcriptionGate: transcriptionGate.promise });

    await beni.conversation.pushToTalk();
    const turn = beni.conversation.pushToTalk();
    await beni.conversation.pushToTalk();
    transcriptionGate.resolve(undefined);
    await turn;

    expect(beni.microphone).toEqual(['start', 'stop']);
    expect(beni.transcribed).toHaveLength(1);
  });
});

describe('a microphone that cannot start', () => {
  it('shows why and lets the presenter try again', async () => {
    const beni = setUp({ microphoneError: 'the microphone sent no audio' });

    await beni.conversation.pushToTalk();
    await beni.conversation.pushToTalk();

    expect(beni.microphone).toEqual(['start', 'start']);
    expect(beni.shown).toContainEqual({
      type: 'problem',
      stage: 'recording',
      message: 'the microphone sent no audio',
    });
    expect(beni.shown.at(-1)).toEqual({ type: 'phase', phase: 'idle' });
  });
});

describe('shutting down', () => {
  it('stops listening and drops the question', async () => {
    const beni = setUp();

    await beni.conversation.pushToTalk();
    await beni.conversation.shutdown();
    await beni.conversation.pushToTalk();

    expect(beni.microphone).toEqual(['start', 'discard']);
    expect(beni.transcribed).toEqual([]);
  });
});
