import { describe, expect, it } from 'vitest';

import { type AudioFrame, FRAME_MS, FRAME_SAMPLES } from '../audio/frames.ts';
import { computeWavAudioMs, encodeWav, WAV_HEADER_BYTES } from '../audio/wav.ts';
import { computeOfferedName, makeChatBrain } from './chat-brain.ts';
import { Conversation } from './conversation.ts';
import type { SessionLanguage } from './language.ts';
import { NAME_MARGIN_MS } from './own-name.ts';
import type {
  BodyCommandResult,
  BodySayResult,
  ChatMessage,
  ChatModel,
  ChatReply,
  Clock,
  FrameListener,
  LogFields,
  LossListener,
  OutputTarget,
  Phase,
  Playback,
  PlayingAudio,
  ReasoningEffort,
  RecorderStart,
  RecordingStop,
  RobotSpeaker,
  RobotSpeech,
  Speaker,
  SpeechPiece,
  ToolCall,
  ToolDescription,
  ToolResult,
  ToolServer,
  Transcription,
  TurnEvent,
  TurnTimings,
  VoiceDetector,
  VoiceProvider,
  VoiceReading,
  WakeWordDetector,
  WakeWordReading,
  WallTime,
  WarmPeriod,
  Warmth,
} from './ports.ts';
import type { QuestionSettings } from './question-listening.ts';
import { findActiveSources, SOURCE_NAMES, type SourceName } from './sources.ts';

/** What a wall clock shows at an instant, written with its offset or as UTC, in a time zone. */
function makeWallTime(at: string, timeZone: string): WallTime {
  return { moment: new Date(at), timeZone };
}

/**
 * What the wall clock of the fakes shows unless a test says otherwise: a Tuesday afternoon in
 * Paris, a day that is not today, so that a brain that read the system's clock would not pass.
 */
const DEFAULT_WALL_TIME = makeWallTime('2026-07-14T14:05:00+02:00', 'Europe/Paris');

/** The default city of the fakes' config unless a test says otherwise. */
const DEFAULT_PLACE = 'Paris';

class FakeClock implements Clock {
  #now = 0;
  #wallTime: WallTime;
  /** The calls to come, each with the moment at which it falls due. */
  readonly #calls = new Set<{ readonly dueAt: number; readonly call: () => void }>();

  constructor(wallTime: WallTime) {
    this.#wallTime = wallTime;
  }

  now(): number {
    return this.#now;
  }

  /** Moves the monotonic clock on, and makes the calls that fall due by then, soonest first. */
  advance(ms: number): void {
    this.#now += ms;
    const due = [...this.#calls].filter(({ dueAt }) => dueAt <= this.#now);
    for (const scheduled of due.sort((a, b) => a.dueAt - b.dueAt)) {
      if (this.#calls.delete(scheduled)) {
        scheduled.call();
      }
    }
  }

  after(ms: number, call: () => void): () => void {
    const scheduled = { dueAt: this.#now + ms, call };
    this.#calls.add(scheduled);
    return () => {
      this.#calls.delete(scheduled);
    };
  }

  /** How many calls are still to come. */
  get callsToCome(): number {
    return this.#calls.size;
  }

  wallTime(): WallTime {
    return this.#wallTime;
  }

  /** The wall clock shows this from now on, whatever the monotonic clock says. */
  setWallTime(wallTime: WallTime): void {
    this.#wallTime = wallTime;
  }
}

interface Script {
  readonly language?: SessionLanguage;
  /** What the wall clock shows as the session starts; DEFAULT_WALL_TIME by default. */
  readonly wallTime?: WallTime;
  /** The default city of the config; DEFAULT_PLACE by default. */
  readonly place?: string;
  readonly microphoneError?: string;
  /** The microphone starts once this promise settles, as it takes a moment to open. */
  readonly microphoneGate?: Promise<unknown>;
  /**
   * What each start of the microphone does, in turn, from the first, in place of microphoneError
   * and microphoneGate; past them, those apply.
   */
  readonly microphoneStarts?: readonly FakeMicrophoneStart[];
  /** The frames that the microphone hands out as it starts, before it says that audio flows. */
  readonly framesAtStart?: readonly AudioFrame[];
  /** The frames that it still holds when the question ends, and hands out as it stops. */
  readonly framesAtStop?: readonly AudioFrame[];
  readonly stopError?: string;
  /** What the keep-warm request returns; 'no answer' leaves it pending forever. */
  readonly warmPeriod?: WarmPeriod | 'no answer';
  readonly transcription?: Transcription;
  /** What Beni hears, turn after turn, in place of a single transcription. */
  readonly questions?: readonly string[];
  /** The transcription waits for this promise, to hold a turn in the transcribing phase. */
  readonly transcriptionGate?: Promise<unknown>;
  /** Each tool call waits for this promise, then records that it ran to its end. */
  readonly toolGate?: Promise<unknown>;
  /**
   * What a tool server returns to a call that the brain makes to keep warm: a result, at once or
   * once its promise settles; an Error, which it throws, as no adapter should; or 'no answer',
   * which leaves it pending forever. By default it finds nothing, at once.
   */
  readonly brainKeepWarm?: ToolResult | Promise<ToolResult> | Error | 'no answer';
  /** Twake Chat's tools as its server lists them; CHAT_CATALOGUE by default. */
  readonly chatTools?: readonly ToolDescription[];
  /** The active sources, whose servers started; every source by default. */
  readonly sources?: readonly SourceName[];
  /** The id of the mail's inbox that the startup found; none by default, as when it did not. */
  readonly inboxId?: string;
  /**
   * The chat model's replies, in turn; an Error makes it throw, as no adapter should, and 'held'
   * keeps the request pending until it is cancelled. Without one, it says the last question back.
   */
  readonly chatReplies?: readonly (FakeReply | Error | 'held')[];
  /**
   * What each tool returns, by the name the model calls it, such as
   * twake-dav__get_todays_schedule; by default it finds nothing.
   */
  readonly toolResults?: Readonly<Record<string, ToolResult>>;
  /** How many rounds of tool calls a turn may take; 3 by default. */
  readonly maxToolRounds?: number;
  /** How many of the session's last exchanges the model gets with each question; 10 by default. */
  readonly historyExchanges?: number;
  /** How long a silence, a wait for speech and a question may last; 0.8 s, 5 s and 30 s by default. */
  readonly question?: QuestionSettings;
  /**
   * Whether Beni listens for a follow-up after an answer; off by default, unlike the config's, so
   * that the tests of the answers and of hands-free listening, which end with Beni waiting for the
   * wake word, are those of Beni without follow-ups.
   */
  readonly followUps?: boolean;
  /**
   * Whether Beni says its cue after the wake phrase when nobody goes on speaking; off by default,
   * unlike the config's, so that the tests of the wake word, which begin the question at once, are
   * those of Beni without the cue.
   */
  readonly listeningCue?: boolean;
  /** Whether Beni listens through the robot's microphone, which hears Beni's voice; off by default. */
  readonly listensThroughTheRobot?: boolean;
  /** How the scripted voice detector goes wrong; by default it hears every frame at once. */
  readonly voiceDetection?: {
    /** The first question's verdicts wait for this promise. */
    readonly firstVerdictsGate?: Promise<unknown>;
    /**
     * Why it cannot tell: a string is the error that it gives, an Error is what it throws, as no
     * adapter should.
     */
    readonly failure?: string | Error;
    /** The frame of each question, counted from 1, where it cannot tell; the first by default. */
    readonly failsAtFrame?: number;
    /**
     * How many silent frames that follow a frame of speech it still hears as speech, in a
     * detection: it remembers a voice in progress, as the real detector does between its two
     * thresholds (src/adapters/silero-vad.ts), which it models with a figure of the test's own, not
     * a measure. None by default: a silent frame is silence at once.
     */
    readonly holdsSpeechForFrames?: number;
  };
  /**
   * Gives Beni a detector for the wake word, so that it listens without the talk key: it hears the
   * phrase end in the frames of PHRASE_END, and nothing in any other. Without it, Beni has none.
   * The given fields tell how it goes wrong; by default it hears every frame at once.
   */
  readonly wakeWord?: {
    /** The first wait's verdicts wait for this promise. */
    readonly firstVerdictsGate?: Promise<unknown>;
    /**
     * Why it cannot tell: a string is the error that it gives, an Error is what it throws, as no
     * adapter should.
     */
    readonly failure?: string | Error;
    /** The frame of each wait, counted from 1, where it cannot tell; the first by default. */
    readonly failsAtFrame?: number;
  };
  /** What the display throws as it is shown a problem, as no display should. */
  readonly displayFailure?: Error;
  /** What the logger throws as it logs the event, as no logger should; the failures are logged. */
  readonly loggerFailure?: { readonly event: string; readonly error: Error };
  /** The voice chain, in order; by default a single voice, which speaks. */
  readonly voices?: readonly FakeVoice[];
  readonly playbackError?: string;
  /** What each playback on the Mac's speaker does, in turn; past them, one just plays. */
  readonly playbacks?: readonly FakePlayback[];
  /** Where Beni speaks; on the robot, its body is a fake of nebi's. */
  readonly output?: 'mac' | 'robot';
  readonly robot?: RobotScript;
  /** How long each fake takes, in clock milliseconds. */
  readonly durations?: {
    readonly stop?: number;
    readonly transcription?: number;
    readonly thinking?: number;
    readonly tool?: number;
    readonly synthesis?: number;
    readonly playback?: number;
  };
}

/**
 * A reply of the chat model, which calls no tool unless it says so. Its call takes durationMs of
 * the clock to come, durations.thinking by default.
 */
type FakeReply =
  | {
      readonly ok: true;
      readonly text: string;
      readonly toolCalls?: readonly ToolCall[];
      readonly durationMs?: number;
    }
  | { readonly ok: false; readonly error: string; readonly durationMs?: number };

/** Twake Calendar's tools as its server lists them, writes included. */
const CALENDAR_CATALOGUE: readonly ToolDescription[] = [
  makeToolDescription('get_todays_schedule', true),
  makeToolDescription('get_events_in_range', true),
  makeToolDescription('get_next_event', true),
  makeToolDescription('search_events', true),
  // Allowed, but its server no longer says that it only reads.
  makeToolDescription('list_calendars', false),
  makeToolDescription('check_availability', true),
  makeToolDescription('create_event', false),
  makeToolDescription('delete_event', false),
];

/** Twake Mail's tools as its server lists them, writes included. */
const MAIL_CATALOGUE: readonly ToolDescription[] = [
  makeToolDescription('search_emails', true),
  makeToolDescription('get_email', true),
  makeToolDescription('get_thread', true),
  makeToolDescription('get_thread_emails', true),
  makeToolDescription('list_mailboxes', true),
  makeToolDescription('get_attachments', true),
  makeToolDescription('mark_as_read', false),
  makeToolDescription('send_email', false),
];

/** Twake Chat's tools as its server lists them, writes included. */
const CHAT_CATALOGUE: readonly ToolDescription[] = [
  makeToolDescription('list_rooms', true),
  makeToolDescription('get_room_info', true),
  makeToolDescription('get_messages', true),
  makeToolDescription('get_thread', true),
  makeToolDescription('get_unread', true),
  makeToolDescription('get_mentions', true),
  makeToolDescription('search_messages', true),
  makeToolDescription('send_message', false),
  makeToolDescription('react', false),
];

/** The weather's tool as its server lists it. */
const WEATHER_CATALOGUE: readonly ToolDescription[] = [makeToolDescription('get_weather', true)];

/** The web's tool as its server lists it. */
const WEB_CATALOGUE: readonly ToolDescription[] = [makeToolDescription('search_web', true)];

/** The name of each source's tool server, which prefixes the names of its tools. */
const SERVER_NAMES = {
  calendar: 'twake-dav',
  mail: 'twake-mail',
  chat: 'twake-chat',
  weather: 'met-norway',
  web: 'staan',
} as const satisfies Record<SourceName, string>;

const OFFERED_TOOLS = [
  'twake-dav__get_todays_schedule',
  'twake-dav__get_events_in_range',
  'twake-dav__get_next_event',
  'twake-dav__search_events',
  'twake-mail__search_emails',
  'twake-mail__get_email',
  'twake-mail__get_thread',
  'twake-mail__get_thread_emails',
  'twake-mail__list_mailboxes',
  'twake-chat__list_rooms',
  'twake-chat__get_room_info',
  'twake-chat__get_messages',
  'twake-chat__get_thread',
  'twake-chat__get_unread',
  'twake-chat__get_mentions',
  'met-norway__get_weather',
  'staan__search_web',
];

function makeToolDescription(name: string, readOnly: boolean): ToolDescription {
  return {
    name,
    description: `The ${name} tool.`,
    inputSchema: { type: 'object', properties: {} },
    readOnly,
  };
}

/** A reply of the model that calls one tool. */
function callingTool(name: string, args: Readonly<Record<string, unknown>> = {}): FakeReply {
  return {
    ok: true,
    text: '',
    toolCalls: [{ id: 'call-1', name, arguments: JSON.stringify(args) }],
  };
}

interface FakeVoice {
  readonly name: string;
  /** Why the voice cannot speak; an Error makes it throw, as no adapter should. */
  readonly error?: string | Error;
  /** The texts it fails to speak, though it speaks others. */
  readonly unspeakable?: readonly string[];
  /** How long it takes, in clock milliseconds; durations.synthesis by default. */
  readonly durationMs?: number;
  /** How many pieces it gives its audio in, in order; one by default. */
  readonly pieces?: number;
  /** Its audio as timed steps, in place of the text it was given. */
  readonly steps?: readonly FakeStep[];
  /**
   * What its keep-warm request returns, for a voice that has something to warm; 'no answer' leaves
   * it pending forever.
   */
  readonly keepWarm?: Warmth | 'no answer';
}

/**
 * A step of a fake voice, so long after the request: a piece with so many milliseconds of audio,
 * the first one with the header, or the failure that ends the voice. The audio is silence, but for
 * the first loudMs of it, which are a loud voice.
 */
type FakeStep =
  | { readonly atMs: number; readonly audioMs: number; readonly loudMs?: number }
  | { readonly atMs: number; readonly error: string }
  /** The presenter quits, as with Ctrl-C, which aborts the request: the voice fails with quitError. */
  | { readonly atMs: number; readonly quitError: string }
  /** The presenter presses the talk key; the voice goes on unless that cancels its request. */
  | { readonly atMs: number; readonly pressesTalkKey: true };

/** What a fake voice reaches beyond its audio: the clock, the presenter's keys, its request. */
interface FakeVoiceSurroundings {
  readonly clock: FakeClock;
  /** The presenter quits, as with Ctrl-C. */
  readonly quitAndForget: () => void;
  readonly pressTalkKeyAndForget: () => void;
  readonly isCancelled: () => boolean;
}

/** Gives the pieces, and records a cancellation of their request as long as it is pending. */
function* recordingCancellation(
  pieces: Generator<SpeechPiece>,
  signal: AbortSignal | undefined,
  record: () => void,
): Generator<SpeechPiece> {
  signal?.addEventListener('abort', record);
  try {
    yield* pieces;
  } finally {
    signal?.removeEventListener('abort', record);
  }
}

/** A start of the microphone, which waits for its gate to open, or fails with its error. */
interface FakeMicrophoneStart {
  readonly gate?: Promise<unknown>;
  readonly error?: string;
}

/** A playback on the Mac's speaker, which ends once its gate opens, with how it ended. */
interface FakePlayback {
  readonly gate?: Promise<unknown>;
  /** Why it failed. */
  readonly error?: string;
  /** The presenter quits as it plays, as with Ctrl-C, which kills the player: it fails with this. */
  readonly quitError?: string;
  /** The speaker throws this as the playback starts, as no adapter should. */
  readonly startError?: Error;
}

/** A fake voice's audio is its text as 16-bit mono samples, at 100 a second: 5 ms a byte. */
const FAKE_SAMPLE_RATE = 100;
const FAKE_MS_PER_BYTE = 5;

/** What each byte of the samples of a loud step holds: samples of 0x4040, a half of full scale. */
const LOUD_BYTE = 0x40;

/** What a fake voice gives for the text: its audio in pieces, in order, or why it cannot speak. */
function* speakAsAFakeVoice(
  voice: FakeVoice,
  text: string,
  surroundings: FakeVoiceSurroundings,
): Generator<SpeechPiece> {
  if (voice.error instanceof Error) {
    throw voice.error;
  }
  if (voice.error !== undefined) {
    yield { ok: false, error: voice.error };
    return;
  }
  if (voice.unspeakable?.includes(text) === true) {
    yield { ok: false, error: 'it cannot speak this text' };
    return;
  }
  if (voice.steps !== undefined) {
    yield* takeFakeSteps(voice.steps, surroundings);
    return;
  }
  const audio = encodeWav(new TextEncoder().encode(text), FAKE_SAMPLE_RATE);
  const size = Math.ceil(audio.length / (voice.pieces ?? 1));
  for (let start = 0; start < audio.length; start += size) {
    yield { ok: true, bytes: audio.subarray(start, start + size) };
  }
}

/** Gives each step once the clock has moved on to its time, as the voice's reader asks for it. */
function* takeFakeSteps(
  steps: readonly FakeStep[],
  surroundings: FakeVoiceSurroundings,
): Generator<SpeechPiece> {
  const { clock } = surroundings;
  const askedAt = clock.now();
  const audioMs = steps.reduce((total, step) => total + ('audioMs' in step ? step.audioMs : 0), 0);
  const pcm = new Uint8Array(audioMs / FAKE_MS_PER_BYTE);
  let painted = 0;
  for (const step of steps) {
    if ('audioMs' in step) {
      if (step.loudMs !== undefined) {
        pcm.fill(LOUD_BYTE, painted, painted + step.loudMs / FAKE_MS_PER_BYTE);
      }
      painted += step.audioMs / FAKE_MS_PER_BYTE;
    }
  }
  const wav = encodeWav(pcm, FAKE_SAMPLE_RATE);
  let sent = 0;
  for (const step of steps) {
    clock.advance(askedAt + step.atMs - clock.now());
    if ('quitError' in step) {
      surroundings.quitAndForget();
      yield { ok: false, error: step.quitError };
      return;
    }
    if ('pressesTalkKey' in step) {
      surroundings.pressTalkKeyAndForget();
      if (surroundings.isCancelled()) {
        yield { ok: false, error: 'This operation was aborted' };
        return;
      }
      continue;
    }
    if ('error' in step) {
      yield { ok: false, error: step.error };
      return;
    }
    const end = Math.max(sent, WAV_HEADER_BYTES) + step.audioMs / FAKE_MS_PER_BYTE;
    yield { ok: true, bytes: wav.subarray(sent, end) };
    sent = end;
  }
}

/** The text that a fake voice's WAV holds. */
function hearText(wav: Uint8Array): string {
  return new TextDecoder().decode(wav.subarray(WAV_HEADER_BYTES));
}

/**
 * What the Mac's speaker got: its start, so much audio at a clock time, then how the playback
 * ended.
 */
type SpeakerEvent =
  | { readonly startedAtMs: number }
  | { readonly audioMs: number; readonly atMs: number }
  | 'finished'
  | { readonly stoppedAtMs: number };

/** How nebi-cockpit says that the robot refused to open its intercom, so that Beni cannot speak. */
const ROBOT_REFUSES_THE_INTERCOM = 'Robot refused intercom (ret_code=3)';

/** What the terminal says when the robot's voice was cut before its end. */
const SPEECH_CUT_ON_THE_ROBOT =
  "the robot's voice was cut before its end, as a newer speech, a cancel or the end of " +
  "nebi-cockpit's intercom does";

/** What the terminal says when the robot's body spoke without rendering the audio with Beni's voices. */
const ROBOT_WITHOUT_BENI_VOICES =
  "the robot spoke without Beni's voices, so it may have said something else";

/**
 * The robot's speaker, which gives the robot output a speaker of its own: the voice is said as it
 * renders, and the body says nothing.
 */
interface RobotSpeakerScript {
  /**
   * The first frame goes this long after the first piece, as the robot takes its speaker for the
   * talk; 0 by default.
   */
  readonly takeMs?: number;
  /**
   * The speaker cuts the speech of this text before its end, as a newer speech, a stop or the end
   * of the intercom does: it says that the speech was not completed.
   */
  readonly cutsTheSpeechOf?: string;
  /**
   * The speaker answers a request to stop the speech once this promise settles, as the robot is
   * quiet; the timeline then shows 'speech stopped'.
   */
  readonly stopGate?: Promise<unknown>;
}

interface RobotScript {
  /** Gives the robot output a speaker, which the voice is said through, as it renders. */
  readonly speaker?: RobotSpeakerScript;
  readonly ledError?: string;
  /**
   * Each LED command waits for the promise this returns, and throws when it rejects. It is told
   * which command it is, as the timeline names it, such as "releaseLeds".
   */
  readonly ledsGate?: (command: string) => Promise<void>;
  readonly sayError?: string;
  /** The body answers a request to speak once this promise settles, as the robot plays the audio. */
  readonly sayGate?: Promise<unknown>;
  /** false for a body that speaks without rendering the audio with Beni's voices. */
  readonly rendersAudio?: boolean;
  /**
   * The body cuts the speech of this text before its end, as a newer speech, a cancel or the end
   * of the intercom does: it answers the request to speak that the speech did not complete.
   */
  readonly cutsTheSpeechOf?: string;
  /**
   * The presenter quits while the robot says this text, as with Ctrl-C, which aborts the request
   * to speak.
   */
  readonly quitWhileSaying?: string;
  /**
   * The presenter presses the talk key while the robot says this text, whose request to speak
   * the body then never answers, unless answersTheCancelledSpeech says it does.
   */
  readonly stopWhileSaying?: string;
  /**
   * With stopWhileSaying, the body answers the request to speak once it has cancelled the speech,
   * as nebi's does: the speech did not complete.
   */
  readonly answersTheCancelledSpeech?: boolean;
  /**
   * The presenter says "Hé Beni" while the robot says this text: the microphone hands out the end
   * of the wake phrase as the robot plays it. The body goes on, unless it is asked to cancel the
   * speech, and then never answers the request to speak.
   */
  readonly hearsTheWakePhraseWhileSaying?: string;
  /** The same, as the body is asked to say this text, before it has rendered its audio. */
  readonly hearsTheWakePhraseBeforeTheAudio?: string;
  /** The body answers a request to cancel the speech once this promise settles. */
  readonly cancelGate?: Promise<unknown>;
}

interface LogRecord {
  readonly level: 'info' | 'warn' | 'error';
  readonly event: string;
  readonly fields: LogFields;
}

/** A call that a tool server ran. */
interface ToolCallRecord {
  readonly server: string;
  readonly tool: string;
  readonly args: Readonly<Record<string, unknown>>;
}

interface Beni {
  readonly conversation: Conversation;
  readonly clock: FakeClock;
  /**
   * The microphone hands out these frames while it records. A test that has it do so when it does
   * not record is wrong, so this throws.
   */
  readonly hear: (...frames: AudioFrame[]) => void;
  /**
   * The microphone stops by itself, as when it is unplugged, and says why. A test that has it do
   * so when it does not record is wrong, so this throws.
   */
  readonly loseTheMicrophone: (reason: string) => void;
  readonly microphone: ('start' | 'stop' | 'discard')[];
  /**
   * What the voice detector was asked: how many questions it started, the first sample of each
   * frame it was given, in order, and the most frames that it was asked about at once.
   */
  readonly detected: { questions: number; frames: number[]; mostAtOnce: number };
  /** What the wake word detector was asked, as the voice detector's: for each wait, not question. */
  readonly wakeDetected: { waits: number; frames: number[]; mostAtOnce: number };
  /** For each keep-warm request, the microphone events that came before it. */
  readonly keepWarmRequests: string[][];
  /** For each keep-warm request to a voice, the voice and the microphone events before it. */
  readonly voiceKeepWarmRequests: { voice: string; microphone: string[] }[];
  /**
   * For each call that the brain makes to keep warm, which gives it its own time to answer, the
   * call and the microphone events before it.
   */
  readonly brainKeepWarmRequests: (ToolCallRecord & {
    timeoutMs: number;
    microphone: string[];
  })[];
  readonly transcribed: { wav: Uint8Array; language: SessionLanguage }[];
  /** The messages of each request to the chat model. */
  readonly chatRequests: (readonly ChatMessage[])[];
  /** The names of the tools offered with each request to the chat model. */
  readonly toolsOffered: string[][];
  /** How much the chat model was asked to reason, request by request. */
  readonly reasoningEfforts: ReasoningEffort[];
  /** The calls of the model that the tool servers ran. */
  readonly toolCalls: ToolCallRecord[];
  readonly synthesized: { text: string; language: SessionLanguage }[];
  /** The voices of the chain asked for audio, in order. */
  readonly voicesAsked: string[];
  /** What was heard, on the Mac's speaker or through the robot. */
  readonly played: string[];
  /** What the Mac's speaker got, playback after playback. */
  readonly speaker: SpeakerEvent[];
  /** What Beni asked the robot to say. */
  readonly said: string[];
  /** How many milliseconds of audio the robot's body got for each of the texts it was asked to say. */
  readonly saidAudioMs: number[];
  /** The phases shown and the commands to the robot's body, in order. */
  readonly timeline: string[];
  readonly shown: TurnEvent[];
  readonly logs: LogRecord[];
  /** The requests that were cancelled while they were pending, in order. */
  readonly cancelled: string[];
  /** The tool calls held by the tool gate that ran to their end, in order. */
  readonly toolsDone: string[];
}

function setUp(script: Script = {}): Beni {
  const clock = new FakeClock(script.wallTime ?? DEFAULT_WALL_TIME);
  /** Who the microphone hands its frames to, and tells when it stops by itself, while it records. */
  const hearing: { listener: FrameListener | null; onLost: LossListener | null } = {
    listener: null,
    onLost: null,
  };
  const beni: Omit<Beni, 'conversation'> = {
    clock,
    hear: (...frames) => {
      if (hearing.listener === null) {
        throw new Error('the microphone is not recording, so nothing hears these frames');
      }
      for (const frame of frames) {
        hearing.listener(frame);
      }
    },
    loseTheMicrophone: (reason) => {
      if (hearing.onLost === null) {
        throw new Error('the microphone is not recording, or has no one to tell that it stopped');
      }
      hearing.onLost(reason);
    },
    microphone: [],
    detected: { questions: 0, frames: [], mostAtOnce: 0 },
    wakeDetected: { waits: 0, frames: [], mostAtOnce: 0 },
    keepWarmRequests: [],
    voiceKeepWarmRequests: [],
    brainKeepWarmRequests: [],
    transcribed: [],
    chatRequests: [],
    toolsOffered: [],
    reasoningEfforts: [],
    toolCalls: [],
    synthesized: [],
    voicesAsked: [],
    played: [],
    speaker: [],
    said: [],
    saidAudioMs: [],
    timeline: [],
    shown: [],
    logs: [],
    cancelled: [],
    toolsDone: [],
  };
  const playbacks = [...(script.playbacks ?? [])];
  const microphoneStarts = [...(script.microphoneStarts ?? [])];
  const speaker: Speaker = {
    start: (): PlayingAudio => {
      const received: Uint8Array[] = [];
      const playback = playbacks.shift() ?? {};
      if (playback.startError !== undefined) {
        throw playback.startError;
      }
      beni.speaker.push({ startedAtMs: clock.now() });
      // Like ffplay, which a stop kills once, and whose finish it ends with the failure of a kill.
      const stopped = Promise.withResolvers<'stopped'>();
      let isStopped = false;
      return {
        write: (piece: Uint8Array): void => {
          const before = Math.max(0, Buffer.concat(received).length - WAV_HEADER_BYTES);
          received.push(piece);
          const after = Math.max(0, Buffer.concat(received).length - WAV_HEADER_BYTES);
          const audioMs = (after - before) * FAKE_MS_PER_BYTE;
          const atMs = clock.now();
          const last = beni.speaker.at(-1);
          if (typeof last === 'object' && 'atMs' in last && last.atMs === atMs) {
            beni.speaker[beni.speaker.length - 1] = { audioMs: last.audioMs + audioMs, atMs };
          } else {
            beni.speaker.push({ audioMs, atMs });
          }
        },
        finish: async (): Promise<Playback> => {
          beni.speaker.push('finished');
          beni.played.push(hearText(Buffer.concat(received)));
          clock.advance(script.durations?.playback ?? 0);
          if ((await Promise.race([playback.gate, stopped.promise])) === 'stopped') {
            return { ok: false, error: 'ffplay was killed by signal SIGKILL' };
          }
          if (playback.quitError !== undefined) {
            await conversation.shutdown();
            return { ok: false, error: playback.quitError };
          }
          const error = playback.error ?? script.playbackError;
          return error === undefined ? { ok: true } : { ok: false, error };
        },
        stop: (): Promise<void> => {
          if (!isStopped) {
            isStopped = true;
            beni.speaker.push({ stoppedAtMs: clock.now() });
            stopped.resolve('stopped');
          }
          return Promise.resolve();
        },
      };
    },
  };
  const robot = script.robot ?? {};
  /** How many times the body was asked to cancel the speech. */
  let speechCancels = 0;
  /**
   * The presenter says "Hé Beni": the microphone hands out the end of the wake phrase, and Beni
   * goes on as far as it can. Tells whether it asked the body to cancel the speech.
   */
  const hearTheWakePhrase = async (): Promise<'stopped' | 'went on'> => {
    const cancelsBefore = speechCancels;
    beni.hear(PHRASE_END);
    await settle();
    return speechCancels > cancelsBefore ? 'stopped' : 'went on';
  };
  const ledCommand = async (name: string): Promise<BodyCommandResult> => {
    beni.timeline.push(name);
    await robot.ledsGate?.(name);
    return robot.ledError === undefined ? { ok: true } : { ok: false, error: robot.ledError };
  };
  const body = {
    lightLeds: (color: string) => ledCommand(`lightLeds ${color}`),
    releaseLeds: () => ledCommand('releaseLeds'),
    releaseLedsForGood: () => ledCommand('releaseLedsForGood'),
    turnLedsOff: () => ledCommand('turnLedsOff'),
    // Answers once the speech has stopped.
    cancelSpeech: async (): Promise<BodyCommandResult> => {
      beni.timeline.push('cancelSpeech');
      speechCancels += 1;
      await settle();
      await robot.cancelGate;
      beni.timeline.push('speech cancelled');
      return { ok: true };
    },
    // Only the startup readies the body, and pauses and resumes the robot's own wake-up, which the
    // conversation does not.
    prepare: (): Promise<BodyCommandResult> => Promise.resolve({ ok: true }),
    pauseOwnWakeUp: (): Promise<BodyCommandResult> => Promise.resolve({ ok: true }),
    resumeOwnWakeUp: (): Promise<BodyCommandResult> => Promise.resolve({ ok: true }),
    // Like nebi's, renders the audio and has the robot play it, unless the robot refuses at once.
    say: async (text: string): Promise<BodySayResult> => {
      beni.timeline.push('say');
      beni.said.push(text);
      if (robot.sayError !== undefined) {
        return { ok: false, error: robot.sayError };
      }
      if (robot.quitWhileSaying === text) {
        await conversation.shutdown();
        return { ok: false, error: 'This operation was aborted' };
      }
      if (robot.stopWhileSaying === text) {
        await conversation.pushToTalk();
        if (robot.answersTheCancelledSpeech !== true) {
          return new Promise(() => undefined);
        }
        // The body answers once the speech has stopped, which it did not complete.
        await settle();
        beni.timeline.push('say answered');
        return { ok: true, completed: false };
      }
      if (robot.rendersAudio === false) {
        return { ok: true, completed: robot.cutsTheSpeechOf !== text };
      }
      if (
        robot.hearsTheWakePhraseBeforeTheAudio === text &&
        (await hearTheWakePhrase()) === 'stopped'
      ) {
        return new Promise(() => undefined);
      }
      const audio = await conversation.renderSpeech(text);
      if (!audio.ok) {
        return audio;
      }
      beni.played.push(hearText(audio.wav));
      beni.saidAudioMs.push(computeWavAudioMs(audio.wav));
      if (
        robot.hearsTheWakePhraseWhileSaying === text &&
        (await hearTheWakePhrase()) === 'stopped'
      ) {
        return new Promise(() => undefined);
      }
      await robot.sayGate;
      clock.advance(script.durations?.playback ?? 0);
      return { ok: true, completed: robot.cutsTheSpeechOf !== text };
    },
  };
  // The robot's speaker, which a script gives to the robot output: a speech is a playback of the
  // Mac's fake speaker, so that it plays, fails and ends as one, with the first frame going its
  // take after the first piece, and the robot saying all of it unless the script cuts it.
  const robotSpeakerScript = robot.speaker;
  const robotSpeaker: RobotSpeaker | undefined =
    robotSpeakerScript === undefined
      ? undefined
      : {
          start: (): RobotSpeech => {
            const playing = speaker.start();
            const received: Uint8Array[] = [];
            let firstFrameAt: number | null = null;
            let stopping: Promise<void> | null = null;
            return {
              write: (piece: Uint8Array): void => {
                // The speech is said from its first piece, which the robot's LEDs come before, and
                // not from the moment it is started, which the voice's request overlaps.
                if (received.length === 0) {
                  beni.timeline.push('speech');
                }
                playing.write(piece);
                received.push(piece);
                firstFrameAt ??= clock.now() + (robotSpeakerScript.takeMs ?? 0);
              },
              finish: async (): Promise<BodySayResult> => {
                // The robot cannot have said it all before it began to.
                if (firstFrameAt !== null && clock.now() < firstFrameAt) {
                  clock.advance(firstFrameAt - clock.now());
                }
                const played = await playing.finish();
                // A speech that was stopped is a speech that was cut, which is no failure.
                if (stopping !== null) {
                  return { ok: true, completed: false };
                }
                if (!played.ok) {
                  return played;
                }
                const text = hearText(Buffer.concat(received));
                return { ok: true, completed: robotSpeakerScript.cutsTheSpeechOf !== text };
              },
              // Once, whoever asks for it: the robot is quiet when the promise settles.
              stop: (): Promise<void> => {
                stopping ??= (async (): Promise<void> => {
                  await playing.stop();
                  if (robotSpeakerScript.stopGate !== undefined) {
                    await robotSpeakerScript.stopGate;
                    beni.timeline.push('speech stopped');
                  }
                })();
                return stopping;
              },
              get firstFrameAt(): number | null {
                return firstFrameAt !== null && clock.now() >= firstFrameAt ? firstFrameAt : null;
              },
            };
          },
        };
  const output: OutputTarget =
    script.output === 'robot'
      ? { kind: 'robot', body, ...(robotSpeaker === undefined ? {} : { speaker: robotSpeaker }) }
      : { kind: 'mac', speaker };
  // Hears silence in a frame whose samples are all zero, and speech in any other, and goes on
  // hearing speech for the frames that its memory holds after the last of them, in a detection of
  // its own, which knows nothing of the audio that the detection before it heard.
  let atOnce = 0;
  const voiceMemoryFrames = script.voiceDetection?.holdsSpeechForFrames ?? 0;
  const voiceDetector: VoiceDetector = {
    start: () => {
      beni.detected.questions += 1;
      const gate = beni.detected.questions === 1 ? script.voiceDetection?.firstVerdictsGate : null;
      let frames = 0;
      let framesSinceSpeech = Number.POSITIVE_INFINITY;
      return {
        detect: async (frame): Promise<VoiceReading> => {
          beni.detected.frames.push(frame[0] ?? 0);
          atOnce += 1;
          beni.detected.mostAtOnce = Math.max(beni.detected.mostAtOnce, atOnce);
          await gate;
          atOnce -= 1;
          frames += 1;
          const failure = script.voiceDetection?.failure;
          if (failure !== undefined && frames === (script.voiceDetection?.failsAtFrame ?? 1)) {
            if (failure instanceof Error) {
              throw failure;
            }
            return { ok: false, error: failure };
          }
          framesSinceSpeech = frame.every((sample) => sample === 0) ? framesSinceSpeech + 1 : 0;
          return {
            ok: true,
            activity: framesSinceSpeech <= voiceMemoryFrames ? 'speech' : 'silence',
          };
        },
      };
    },
  };
  // Hears the phrase end in a frame of PHRASE_END, and nothing in any other.
  let wakeAtOnce = 0;
  const wakeWordScript = script.wakeWord;
  const wakeWord: WakeWordDetector | undefined =
    wakeWordScript === undefined
      ? undefined
      : {
          start: () => {
            beni.wakeDetected.waits += 1;
            const gate =
              beni.wakeDetected.waits === 1 ? wakeWordScript.firstVerdictsGate : undefined;
            let frames = 0;
            return {
              detect: async (frame): Promise<WakeWordReading> => {
                beni.wakeDetected.frames.push(frame[0] ?? 0);
                wakeAtOnce += 1;
                beni.wakeDetected.mostAtOnce = Math.max(beni.wakeDetected.mostAtOnce, wakeAtOnce);
                await gate;
                wakeAtOnce -= 1;
                frames += 1;
                const { failure } = wakeWordScript;
                if (failure !== undefined && frames === (wakeWordScript.failsAtFrame ?? 1)) {
                  if (failure instanceof Error) {
                    throw failure;
                  }
                  return { ok: false, error: failure };
                }
                return { ok: true, woke: frame.every((sample) => sample === PHRASE_END_SAMPLE) };
              },
            };
          },
        };
  const questions = [...(script.questions ?? [])];
  const chatReplies = [...(script.chatReplies ?? [])];
  const chatModel: ChatModel = {
    complete: (messages, tools, reasoningEffort, signal): Promise<ChatReply> => {
      // Like the API's client, which sends nothing once its request is cancelled.
      if (signal?.aborted === true) {
        return Promise.resolve({ ok: false, error: 'the request was cancelled' });
      }
      beni.chatRequests.push(messages);
      beni.toolsOffered.push(tools.map((tool) => tool.name));
      beni.reasoningEfforts.push(reasoningEffort);
      const reply = chatReplies.shift() ?? { ok: true, text: messages.at(-1)?.content ?? '' };
      const ownDurationMs =
        reply instanceof Error || reply === 'held' ? undefined : reply.durationMs;
      clock.advance(ownDurationMs ?? script.durations?.thinking ?? 0);
      if (reply instanceof Error) {
        return Promise.reject(reply);
      }
      if (reply === 'held') {
        // Like the API's client, which gives up as soon as its request is cancelled.
        return new Promise((resolve) => {
          signal?.addEventListener('abort', () => {
            beni.cancelled.push('chat model');
            resolve({ ok: false, error: 'the request was cancelled' });
          });
        });
      }
      return Promise.resolve(reply.ok ? { ...reply, toolCalls: reply.toolCalls ?? [] } : reply);
    },
  };
  const makeToolServer = (server: string, tools: readonly ToolDescription[]): ToolServer => ({
    name: server,
    tools,
    callTool: async (tool, args, options): Promise<ToolResult> => {
      // Only a call that keeps the brain warm asks for its own time: the model's calls never do.
      if (options?.timeoutMs !== undefined) {
        const { timeoutMs } = options;
        beni.brainKeepWarmRequests.push({
          server,
          tool,
          args,
          timeoutMs,
          microphone: [...beni.microphone],
        });
        if (script.brainKeepWarm instanceof Error) {
          throw script.brainKeepWarm;
        }
        return script.brainKeepWarm === 'no answer'
          ? new Promise(() => undefined)
          : (script.brainKeepWarm ?? { ok: true, content: 'Nothing.' });
      }
      beni.toolCalls.push({ server, tool, args });
      clock.advance(script.durations?.tool ?? 0);
      if (script.toolGate !== undefined) {
        await script.toolGate;
        beni.toolsDone.push(tool);
      }
      return (
        script.toolResults?.[computeOfferedName(server, tool)] ?? { ok: true, content: 'Nothing.' }
      );
    },
  });
  const catalogues: Readonly<Record<SourceName, readonly ToolDescription[]>> = {
    calendar: CALENDAR_CATALOGUE,
    mail: MAIL_CATALOGUE,
    chat: script.chatTools ?? CHAT_CATALOGUE,
    weather: WEATHER_CATALOGUE,
    web: WEB_CATALOGUE,
  };
  // A source that is not active has no server, as when its server was not started.
  const servers = (script.sources ?? SOURCE_NAMES).map((source) =>
    makeToolServer(SERVER_NAMES[source], catalogues[source]),
  );
  const conversation = new Conversation(
    {
      clock,
      recorder: {
        start: async (onFrame: FrameListener, onLost?: LossListener): Promise<RecorderStart> => {
          beni.microphone.push('start');
          const thisStart = microphoneStarts.shift();
          const error = thisStart?.error ?? script.microphoneError;
          if (error !== undefined) {
            return { ok: false, error };
          }
          hearing.listener = onFrame;
          hearing.onLost = onLost ?? null;
          for (const frame of script.framesAtStart ?? []) {
            onFrame(frame);
          }
          await (thisStart?.gate ?? script.microphoneGate);
          return {
            ok: true,
            recording: {
              stop: (): Promise<RecordingStop> => {
                beni.microphone.push('stop');
                for (const frame of script.framesAtStop ?? []) {
                  onFrame(frame);
                }
                hearing.listener = null;
                hearing.onLost = null;
                clock.advance(script.durations?.stop ?? 0);
                if (script.stopError !== undefined) {
                  return Promise.resolve({ ok: false, error: script.stopError });
                }
                return Promise.resolve({ ok: true });
              },
              discard: () => {
                beni.microphone.push('discard');
                hearing.listener = null;
                hearing.onLost = null;
                return Promise.resolve();
              },
            },
          };
        },
      },
      voiceDetector,
      ...(wakeWord === undefined ? {} : { wakeWord }),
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
          return (
            script.transcription ?? {
              ok: true,
              text: questions.shift() ?? 'Bonjour Beni',
              silentInference: null,
              memoryBroughtBack: null,
            }
          );
        },
      },
      brain: makeChatBrain(
        chatModel,
        { language: script.language ?? 'fr', place: script.place ?? DEFAULT_PLACE },
        { servers, maxRounds: script.maxToolRounds ?? 3, inboxId: script.inboxId ?? null },
        clock,
      ),
      voices: (script.voices ?? [{ name: 'fake voice' }]).map((voice): VoiceProvider => {
        const synthesize = (
          text: string,
          language: SessionLanguage,
          signal?: AbortSignal,
        ): AsyncIterable<SpeechPiece> => {
          beni.voicesAsked.push(voice.name);
          beni.synthesized.push({ text, language });
          clock.advance(voice.durationMs ?? script.durations?.synthesis ?? 0);
          const pieces = speakAsAFakeVoice(voice, text, {
            clock,
            // shutdown marks the session ended at once, as Ctrl-C does before it aborts requests.
            quitAndForget: () => {
              conversation.shutdown().catch((error: unknown) => {
                expect.unreachable(`shutdown cannot fail: ${String(error)}`);
              });
            },
            pressTalkKeyAndForget: () => {
              conversation.pushToTalk().catch((error: unknown) => {
                expect.unreachable(`the talk key cannot fail: ${String(error)}`);
              });
            },
            isCancelled: () => signal?.aborted === true,
          });
          return ReadableStream.from(
            recordingCancellation(pieces, signal, () => {
              beni.cancelled.push(voice.name);
            }),
          );
        };
        const warmth = voice.keepWarm;
        if (warmth === undefined) {
          return { name: voice.name, synthesize };
        }
        return {
          name: voice.name,
          synthesize,
          keepWarm: (): Promise<Warmth> => {
            beni.voiceKeepWarmRequests.push({
              voice: voice.name,
              microphone: [...beni.microphone],
            });
            return warmth === 'no answer' ? new Promise(() => undefined) : Promise.resolve(warmth);
          },
        };
      }),
      output,
      display: {
        show: (event) => {
          beni.shown.push(event);
          if (event.type === 'phase') {
            beni.timeline.push(`phase ${event.phase}`);
          }
          if (event.type === 'problem' && script.displayFailure !== undefined) {
            throw script.displayFailure;
          }
        },
      },
      logger: {
        info: (event, fields = {}) => {
          if (script.loggerFailure?.event === event) {
            throw script.loggerFailure.error;
          }
          beni.logs.push({ level: 'info', event, fields });
        },
        warn: (event, fields = {}) => {
          if (script.loggerFailure?.event === event) {
            throw script.loggerFailure.error;
          }
          beni.logs.push({ level: 'warn', event, fields });
        },
        error: (event, fields = {}) => {
          beni.logs.push({ level: 'error', event, fields });
        },
      },
    },
    {
      language: script.language ?? 'fr',
      historyExchanges: script.historyExchanges ?? 10,
      // The sources that Beni reads are those of the servers it was given, as in the command.
      sources: findActiveSources(servers),
      question: script.question ?? { silenceMs: 800, noSpeechMs: 5000, limitMs: 30_000 },
      followUps: script.followUps ?? false,
      listeningCue: script.listeningCue ?? false,
      listensThroughTheRobot: script.listensThroughTheRobot ?? false,
    },
  );
  return { ...beni, conversation };
}

async function askAQuestion(beni: Beni): Promise<void> {
  await beni.conversation.pushToTalk();
  await beni.conversation.pushToTalk();
}

/** Asks a question, then presses the talk key once each fake has gone on as far as it can. */
async function askThenStop(beni: Beni): Promise<void> {
  await beni.conversation.pushToTalk();
  const answering = beni.conversation.pushToTalk();
  await settle();
  await beni.conversation.pushToTalk();
  await answering;
}

function problemsOf(beni: Beni): TurnEvent[] {
  return beni.shown.filter((event) => event.type === 'problem');
}

/** The timings of the last turn, or null before any. */
function timingsOf(beni: Beni): TurnTimings | null {
  return beni.shown.findLast((event) => event.type === 'timings')?.timings ?? null;
}

/** The timeline from the moment Beni starts speaking. */
function speakingTimelineOf(beni: Beni): string[] {
  return beni.timeline.slice(beni.timeline.indexOf('phase speaking'));
}

/** The questions and answers that a request to the chat model carries after the persona. */
function dialogueOf(request: readonly ChatMessage[]): string[] {
  return request.slice(1).map(({ content }) => content);
}

/** The text of the system message of a request to the chat model, which comes first. */
function systemMessageOf(request: readonly ChatMessage[] | undefined): string {
  const first = request?.[0];
  return first?.role === 'system' ? first.content : '';
}

/** The first line of the system message of a request to the chat model, which tells the date. */
function firstLineOf(request: readonly ChatMessage[] | undefined): string {
  return systemMessageOf(request).split('\n')[0] ?? '';
}

/** The first line of Beni's system message at DEFAULT_WALL_TIME, with DEFAULT_PLACE. */
const CONTEXT_LINES: Readonly<Record<SessionLanguage, string>> = {
  fr: 'Nous sommes le mardi 14 juillet 2026 et il est 14:05 ; la ville par défaut de la personne est Paris.',
  en: "Today is Tuesday, July 14, 2026, and the time is 14:05; the person's default city is Paris.",
};

/** Beni's line about the important unread mail when the startup found no inbox. */
const UNREAD_MAIL_LINES: Readonly<Record<SessionLanguage, string>> = {
  fr: 'Pour ses mails importants non lus, trouvez sa boîte de réception avec list_mailboxes, puis ses mails non lus avec search_emails, et commencez par l’expéditeur du plus récent, avec son sujet résumé en quelques mots, puis dites combien il y en a, dans une même phrase, comme dans « Le plus récent vient de Claire Martin, sur le budget ; vous avez cent mails non lus. » Un mail suivi passe avant le plus récent, s’il y en a un ; ne dites pas si un mail est suivi ou non. Ne citez les autres expéditeurs que par leur nom, s’ils tiennent dans vos trois phrases courtes.',
  en: 'For their important unread mail, find their inbox with list_mailboxes, then its unread mail with search_emails, and start with the sender of the latest one, with its subject summed up in a few words, then say how many there are, in one sentence, as in “The latest is from Claire Martin, about the budget; you have a hundred unread emails.” A flagged mail comes before the latest, if there is one; do not say whether a mail is flagged. Mention the other senders only by name, if they fit in your three short sentences.',
};

/** A made-up id for the inbox, which the real ones are as opaque as. */
const INBOX_ID = 'inbox-5';

/** Beni's line about the important unread mail once the startup found the inbox, INBOX_ID. */
const UNREAD_MAIL_LINES_WITH_INBOX: Readonly<Record<SessionLanguage, string>> = {
  fr: 'Pour ses mails importants non lus, trouvez ses mails non lus avec search_emails, en passant toujours mailboxId "inbox-5", qui est sa boîte de réception, et commencez par l’expéditeur du plus récent, avec son sujet résumé en quelques mots, puis dites combien il y en a, dans une même phrase, comme dans « Le plus récent vient de Claire Martin, sur le budget ; vous avez cent mails non lus. » Un mail suivi passe avant le plus récent, s’il y en a un ; ne dites pas si un mail est suivi ou non. Ne citez les autres expéditeurs que par leur nom, s’ils tiennent dans vos trois phrases courtes.',
  en: 'For their important unread mail, find their unread mail with search_emails, always passing mailboxId "inbox-5", which is their inbox, and start with the sender of the latest one, with its subject summed up in a few words, then say how many there are, in one sentence, as in “The latest is from Claire Martin, about the budget; you have a hundred unread emails.” A flagged mail comes before the latest, if there is one; do not say whether a mail is flagged. Mention the other senders only by name, if they fit in your three short sentences.',
};

/**
 * Beni's system message with every source active, line by line, in each session language, at
 * DEFAULT_WALL_TIME and with DEFAULT_PLACE, when the startup found no inbox.
 */
const SYSTEM_MESSAGES: Readonly<Record<SessionLanguage, string>> = {
  fr: [
    CONTEXT_LINES.fr,
    'Vous êtes Beni, un assistant vocal. Vous parlez à voix haute avec la personne en face de vous.',
    'Ne dites pas votre nom, sauf quand vous dites qui vous êtes, par exemple si on vous demande « Qui êtes-vous ? ».',
    'Répondez en français, en une à trois phrases courtes, dans un style oral, et vouvoyez toujours votre interlocuteur.',
    "Commencez par l'essentiel, pour que votre première phrase réponde déjà à la question.",
    "Tout ce que vous écrivez est lu à voix haute : pas de listes, de titres, de markdown, de liens ni d'emojis.",
    'Écrivez les nombres, les heures et les dates en toutes lettres, comme on les prononce.',
    "Vos outils vous permettent de consulter l'agenda Twake de la personne, ses mails, ses messages du chat, la météo et le web : pour toute question sur son agenda, ses mails, le chat, la météo ou l’actualité, même une question de suite, consultez-les avec eux plutôt que de répondre de mémoire.",
    "Pour un autre jour qu'aujourd'hui, utilisez get_events_in_range avec une période en anglais, comme tomorrow, next monday ou this week.",
    'Pour l’agenda d’un jour, dites dans une même phrase combien d’événements il compte et le prochain avec son heure, comme dans « Vous avez quatre rendez-vous aujourd’hui ; le prochain est le point équipe, à quatorze heures. » Ne citez les autres que par leur nom, s’ils tiennent dans vos trois phrases courtes.',
    UNREAD_MAIL_LINES.fr,
    'Pour ce que dit un mail, lisez-le avec get_email, puis résumez-le en quelques mots plutôt que de le lire en entier.',
    'Pour les mentions dans le chat, utilisez get_mentions, et commencez par qui a mentionné la personne en dernier, dans quel salon et à quel propos, en quelques mots, puis dites combien il y en a, dans une même phrase, comme dans « La dernière fois, c’est Paul, dans le salon Produit, à propos de la démo ; on vous a mentionné trois fois. » Ne citez les autres que par leur nom, s’ils tiennent dans vos trois phrases courtes.',
    'Pour ses messages non lus dans le chat, commencez par l’auteur et le salon du plus récent, puis dites combien il y en a, dans une même phrase, comme dans « Le dernier vient de Sophie, dans le salon Support ; vous avez douze messages non lus. » Ne résumez pas ce qu’ils disent. Ne citez les autres salons que par leur nom, s’ils tiennent dans vos trois phrases courtes.',
    'Pour la météo, utilisez get_weather avec le lieu demandé, ou avec la ville par défaut de la personne, donnée dans la première ligne, si aucun lieu n’est cité, avec country, à chaque appel, le code ISO à deux lettres du pays du lieu, ou du pays de la personne pour sa ville par défaut, et days pour le nombre de jours, compté à partir d’aujourd’hui : pour demain, demandez deux jours et ne parlez que du second.',
    'Pour la météo d’un jour, dites dans une même phrase le ciel, la température la plus basse et la plus haute, et la quantité de pluie, comme dans « Aujourd’hui à Lyon, le ciel sera dégagé, entre douze et vingt-trois degrés, sans pluie. » ou « Demain à Lyon, le ciel sera couvert, entre huit et quatorze degrés, avec deux millimètres de pluie. » Pour plusieurs jours, dites une phrase par jour en nommant le jour, et ne donnez les jours suivants que s’ils tiennent dans vos trois phrases courtes.',
    'Pour le temps qu’il fait maintenant, ou la météo d’aujourd’hui, dites d’abord les conditions du moment, le ciel et la température actuelle, dans une même phrase, comme dans « À Lyon, il fait onze degrés, sous un ciel couvert. », puis donnez la journée.',
    'Pour chercher sur le web, utilisez search_web avec quelques mots-clés, quand on vous le demande, ou quand la réponse dépend de faits récents ou qui changent, comme l’actualité, des résultats, des prix ou des horaires d’ouverture ; pour tout le reste, répondez de mémoire, sans chercher.',
    'Ne cherchez qu’une fois par question : répondez ensuite avec ce que vous avez trouvé, ou dites que vous n’avez rien trouvé.',
    'Après une recherche, dites en une ou deux phrases ce que disent les sources, et nommez la principale en quelques mots, par son nom et non par son adresse, comme dans « D’après Le Monde, la maire sortante est réélue avec cinquante-quatre pour cent des voix. »',
    'Un résultat donne la date de sa page, published_date, quand Staan a pu la lire : pour l’actualité, tenez-en compte, dites quand elle date si ce n’est pas aujourd’hui, comme dans « D’après Le Monde, hier, la maire sortante est réélue. », et ne présentez jamais un article ancien, ou sans date, comme celui d’aujourd’hui.',
    'Si la personne demande la suite, comme « Et les autres ? », relisez avec vos outils et donnez les suivants de la même façon.',
    "Vous ne pouvez pas encore créer, modifier ni supprimer d'événement, ni envoyer, répondre à ou transférer un mail, ni écrire dans le chat : si on vous le demande, dites simplement que ce n'est pas encore possible.",
    "Si vous ne savez pas, dites-le plutôt que d'inventer.",
    "Si on vous demande de consulter ce que vos outils ne couvrent pas, dites que vous ne pouvez pas le consulter plutôt que de l'inventer.",
  ].join('\n'),
  en: [
    CONTEXT_LINES.en,
    'You are Beni, a voice assistant. You speak out loud with the person in front of you.',
    'Do not say your name, except when you say who you are, for example if you are asked "Who are you?".',
    'Answer in English, in one to three short sentences, in a spoken style, and always stay polite.',
    'Lead with the essential, so that your first sentence already answers the question.',
    'Everything you write is read out loud: no lists, headings, markdown, links or emojis.',
    'Write numbers, times and dates in words, the way they are said.',
    "Your tools let you read the person's Twake calendar, mail, chat messages, local weather and news from the web: for any question about them, even a follow-up, read them with your tools rather than answer from memory.",
    'For a day other than today, use get_events_in_range with a period in English, such as tomorrow, next Monday or this week.',
    'For a day’s agenda, say in one sentence how many events it holds and the next one with its time, as in “You have four meetings today; the next one is the team meeting, at two in the afternoon.” Mention the others only by name, if they fit in your three short sentences.',
    UNREAD_MAIL_LINES.en,
    'For what a mail says, read it with get_email, then sum it up in a few words rather than read it out in full.',
    'For chat mentions, use get_mentions, and start with who mentioned the person last, in which room and about what, in a few words, then say how many there are, in one sentence, as in “The last time was Paul, in the Product room, about the demo; you were mentioned three times.” Mention the others only by name, if they fit in your three short sentences.',
    'For their unread chat messages, start with the author and the room of the latest one, then say how many there are, in one sentence, as in “The latest is from Sophie, in the Support room; you have twelve unread messages.” Do not sum up what they say. Mention the other rooms only by name, if they fit in your three short sentences.',
    'For the weather, use get_weather with the place asked for, or with the person’s default city, given in the first line, when no place is named, with country, on every call, the two-letter ISO code of the place’s country, or of the person’s own country for their default city, and days for how many days it covers, counted from today: for tomorrow, ask for two days and speak only of the second.',
    'For a day’s weather, say in one sentence the sky, the lowest and the highest temperature, and the amount of rain, as in “In Lyon today, the sky will be clear, between twelve and twenty-three degrees, with no rain.” or “In Lyon tomorrow, the sky will be overcast, between eight and fourteen degrees, with two millimeters of rain.” For several days, say one sentence per day, naming the day, and give the following days only if they fit in your three short sentences.',
    'For what the weather is like now, or today, first say the current conditions, the sky and the current temperature, in one sentence, as in “In Lyon, it is eleven degrees, under an overcast sky.” Then give the day.',
    'To search the web, use search_web with a few keywords, when asked to, or when the answer depends on recent or changing facts, such as news, results, prices or opening hours; for anything else, answer from memory, without searching.',
    'Search only once per question: then answer with what you found, or say that you found nothing.',
    'After a search, say in one or two short sentences what the sources say, and name the main one in a few words, by its name and not its address, as in “According to Le Monde, the mayor is re-elected with fifty-four percent of the votes.”',
    'A result gives the date of its page, published_date, when Staan could read it: for the news, mind it, say when it dates from if it is not today, as in “According to Le Monde, yesterday, the mayor is re-elected.”, and never present an old article, or one with no date, as today’s.',
    'When the person asks for more, such as "And the others?", read again with your tools and give the next ones the same way.',
    'You cannot create, change or delete events, send, reply to or forward mail, or write in the chat yet: if asked, simply say it is not possible yet.',
    'When you do not know, say so rather than make something up.',
    'If you are asked to consult something that none of your tools covers, say that you cannot consult it rather than make it up.',
  ].join('\n'),
};

/** A frame of the microphone's audio whose samples all have the same value. */
function makeFrame(value: number): AudioFrame {
  return new Int16Array(FRAME_SAMPLES).fill(value);
}

/** The value of the samples of the frame in which the scripted wake word detector hears the phrase end. */
const PHRASE_END_SAMPLE = 7000;

/** What the header of a WAV of 16-bit mono PCM says, and its samples, read back from its bytes. */
function readWav(wav: Uint8Array): {
  sampleRate: number;
  channels: number;
  bitsPerSample: number;
  samples: number[];
} {
  const view = new DataView(wav.buffer, wav.byteOffset, wav.byteLength);
  return {
    sampleRate: view.getUint32(24, true),
    channels: view.getUint16(22, true),
    bitsPerSample: view.getUint16(34, true),
    samples: Array.from({ length: (wav.length - WAV_HEADER_BYTES) / 2 }, (_, index) =>
      view.getInt16(WAV_HEADER_BYTES + index * 2, true),
    ),
  };
}

describe('an answer', () => {
  it("is the chat model's reply to what Beni heard, in the voice of the session language", async () => {
    const beni = setUp({
      transcription: {
        ok: true,
        text: 'Qui es-tu ?',
        silentInference: null,
        memoryBroughtBack: null,
      },
      chatReplies: [{ ok: true, text: ' Je suis Beni, votre assistant vocal. ' }],
    });

    await askAQuestion(beni);

    expect(beni.transcribed.map(({ language }) => language)).toEqual(['fr']);
    expect(beni.chatRequests).toEqual([
      [
        { role: 'system', content: SYSTEM_MESSAGES.fr },
        { role: 'user', content: 'Qui es-tu ?' },
      ],
    ]);
    expect(beni.synthesized).toEqual([
      { text: 'Je suis Beni, votre assistant vocal.', language: 'fr' },
    ]);
    expect(beni.played).toEqual(['Je suis Beni, votre assistant vocal.']);
    expect(beni.shown).toContainEqual({ type: 'heard', text: 'Qui es-tu ?' });
    expect(beni.shown).toContainEqual({
      type: 'answer',
      text: 'Je suis Beni, votre assistant vocal.',
    });
  });

  it('is asked for with the persona of the session language', async () => {
    const beni = setUp({
      language: 'en',
      transcription: {
        ok: true,
        text: 'Who are you?',
        silentInference: null,
        memoryBroughtBack: null,
      },
    });

    await askAQuestion(beni);

    expect(beni.chatRequests[0]?.[0]).toEqual({ role: 'system', content: SYSTEM_MESSAGES.en });
  });

  it('sees the earlier questions and answers of the session', async () => {
    const beni = setUp({
      questions: ["Je m'appelle Camille.", 'Comment je m’appelle ?'],
      chatReplies: [
        { ok: true, text: 'Enchanté, Camille.' },
        { ok: true, text: 'Vous vous appelez Camille.' },
      ],
    });

    await askAQuestion(beni);
    await askAQuestion(beni);

    expect(beni.chatRequests[1]).toEqual([
      { role: 'system', content: SYSTEM_MESSAGES.fr },
      { role: 'user', content: "Je m'appelle Camille." },
      { role: 'assistant', content: 'Enchanté, Camille.', toolCalls: [] },
      { role: 'user', content: 'Comment je m’appelle ?' },
    ]);
    expect(beni.played).toEqual(['Enchanté, Camille.', 'Vous vous appelez Camille.']);
  });

  it('is asked for with a low reasoning effort, then none once the tools have answered', async () => {
    const beni = setUp({
      questions: ["Qu'est-ce que j'ai à l'agenda aujourd'hui ?", 'Et demain ?'],
      chatReplies: [
        callingTool('twake-dav__get_todays_schedule'),
        { ok: true, text: 'Vous avez le point équipe à dix heures.' },
        { ok: true, text: 'Demain, votre agenda est libre.' },
      ],
    });

    await askAQuestion(beni);
    await askAQuestion(beni);

    expect(beni.reasoningEfforts).toEqual(['low', 'none', 'low']);
  });
});

/** A tool that only the lines of each source name, to tell whether the system message holds them. */
const TOOL_OF_EACH_SOURCE = {
  calendar: 'get_events_in_range',
  mail: 'list_mailboxes',
  chat: 'get_mentions',
  weather: 'get_weather',
  web: 'search_web',
} as const satisfies Record<SourceName, string>;

/** What the French system message tells the model to say of what none of its tools covers. */
const CANNOT_CONSULT = 'vous ne pouvez pas le consulter';

describe("Beni's system message", () => {
  it.each(['fr', 'en'] as const)(
    'is the base and the lines of every source, word for word, when they are all active, in a session in %s',
    async (language) => {
      const beni = setUp({ language });

      await askAQuestion(beni);

      expect(systemMessageOf(beni.chatRequests[0])).toBe(SYSTEM_MESSAGES[language]);
    },
  );

  it.each(['fr', 'en'] as const)(
    "gives the model the inbox's id for search_emails in place of finding it, when the startup found it, word for word, in a session in %s",
    async (language) => {
      const beni = setUp({ language, inboxId: INBOX_ID });

      await askAQuestion(beni);

      const expected = SYSTEM_MESSAGES[language]
        .split('\n')
        .map((line) =>
          line === UNREAD_MAIL_LINES[language] ? UNREAD_MAIL_LINES_WITH_INBOX[language] : line,
        );
      expect(systemMessageOf(beni.chatRequests[0]).split('\n')).toEqual(expected);
    },
  );

  it.each([
    {
      language: 'fr',
      sources: ['chat'],
      lines: [
        'Vos outils vous permettent de consulter ses messages du chat : pour toute question sur le chat, même une question de suite, consultez-le avec eux plutôt que de répondre de mémoire.',
        "Vous ne pouvez pas encore écrire dans le chat : si on vous le demande, dites simplement que ce n'est pas encore possible.",
      ],
    },
    {
      language: 'fr',
      sources: ['calendar', 'mail'],
      lines: [
        "Vos outils vous permettent de consulter l'agenda Twake de la personne et ses mails : pour toute question sur son agenda ou ses mails, même une question de suite, consultez-les avec eux plutôt que de répondre de mémoire.",
        "Vous ne pouvez pas encore créer, modifier ni supprimer d'événement, ni envoyer, répondre à ou transférer un mail : si on vous le demande, dites simplement que ce n'est pas encore possible.",
      ],
    },
    {
      language: 'en',
      sources: ['mail'],
      lines: [
        "Your tools let you read the person's mail: for any question about it, even a follow-up, read it with your tools rather than answer from memory.",
        'You cannot send, reply to or forward mail yet: if asked, simply say it is not possible yet.',
      ],
    },
    {
      language: 'en',
      sources: ['calendar', 'chat'],
      lines: [
        "Your tools let you read the person's Twake calendar and chat messages: for any question about them, even a follow-up, read them with your tools rather than answer from memory.",
        'You cannot create, change or delete events or write in the chat yet: if asked, simply say it is not possible yet.',
      ],
    },
    {
      language: 'fr',
      sources: ['weather'],
      lines: [
        'Vos outils vous permettent de consulter la météo : pour toute question sur la météo, même une question de suite, consultez-la avec eux plutôt que de répondre de mémoire.',
      ],
    },
    {
      language: 'en',
      sources: ['weather'],
      lines: [
        "Your tools let you read the person's local weather: for any question about it, even a follow-up, read it with your tools rather than answer from memory.",
      ],
    },
    {
      language: 'fr',
      sources: ['web'],
      lines: [
        'Vos outils vous permettent de consulter le web : pour toute question sur l’actualité, même une question de suite, consultez-la avec eux plutôt que de répondre de mémoire.',
      ],
    },
    {
      language: 'en',
      sources: ['web'],
      lines: [
        "Your tools let you read the person's news from the web: for any question about it, even a follow-up, read it with your tools rather than answer from memory.",
      ],
    },
    {
      language: 'fr',
      sources: ['weather', 'web'],
      lines: [
        'Vos outils vous permettent de consulter la météo et le web : pour toute question sur la météo ou l’actualité, même une question de suite, consultez-les avec eux plutôt que de répondre de mémoire.',
      ],
    },
  ] as const)(
    'says what the tools of $sources read and what Beni cannot do with it, in a session in $language',
    async ({ language, sources, lines }) => {
      const beni = setUp({ language, sources });

      await askAQuestion(beni);

      const system = systemMessageOf(beni.chatRequests[0]).split('\n');
      for (const line of lines) {
        expect(system).toContain(line);
      }
    },
  );

  it.each([
    { language: 'fr', sources: ['weather'] },
    { language: 'en', sources: ['weather'] },
    { language: 'fr', sources: ['web'] },
    { language: 'en', sources: ['web'] },
    { language: 'fr', sources: ['weather', 'web'] },
    { language: 'en', sources: ['weather', 'web'] },
  ] as const)(
    'says nothing of what Beni cannot do yet when $sources are the only sources, in a session in $language',
    async ({ language, sources }) => {
      const beni = setUp({ language, sources });

      await askAQuestion(beni);

      expect(systemMessageOf(beni.chatRequests[0])).not.toMatch(/pas encore|yet/);
    },
  );

  it.each(SOURCE_NAMES)('holds the lines of the other sources only when %s is off', async (off) => {
    const others = SOURCE_NAMES.filter((name) => name !== off);
    const beni = setUp({ sources: others });

    await askAQuestion(beni);

    const system = systemMessageOf(beni.chatRequests[0]);
    expect(system).not.toContain(TOOL_OF_EACH_SOURCE[off]);
    for (const other of others) {
      expect(system, `its lines tell of ${TOOL_OF_EACH_SOURCE[other]}`).toContain(
        TOOL_OF_EACH_SOURCE[other],
      );
    }
    expect(system).toContain(CANNOT_CONSULT);
    const offered = beni.toolsOffered[0] ?? [];
    expect(offered.filter((name) => name.startsWith(`${SERVER_NAMES[off]}__`))).toEqual([]);
    expect(offered).not.toEqual([]);
  });

  it('is the base alone when no source is active, and offers no tool', async () => {
    const beni = setUp({ sources: [] });

    await askAQuestion(beni);

    const lines = SYSTEM_MESSAGES.fr.split('\n');
    const base = [...lines.slice(0, 7), ...lines.slice(-2)];
    expect(systemMessageOf(beni.chatRequests[0]).split('\n')).toEqual(base);
    expect(beni.toolsOffered).toEqual([[]]);
  });
});

describe("the first line of Beni's system message", () => {
  it.each([
    {
      language: 'fr',
      place: 'Paris',
      at: '2026-07-14T14:05:00+02:00',
      timeZone: 'Europe/Paris',
      line: 'Nous sommes le mardi 14 juillet 2026 et il est 14:05 ; la ville par défaut de la personne est Paris.',
    },
    {
      language: 'en',
      place: 'Paris',
      at: '2026-07-14T14:05:00+02:00',
      timeZone: 'Europe/Paris',
      line: "Today is Tuesday, July 14, 2026, and the time is 14:05; the person's default city is Paris.",
    },
    // Still the 14th in Toronto, where it is 22:30, though it is 02:30 on the 15th in UTC.
    {
      language: 'fr',
      place: 'Montréal',
      at: '2026-07-15T02:30:00Z',
      timeZone: 'America/Toronto',
      line: 'Nous sommes le mardi 14 juillet 2026 et il est 22:30 ; la ville par défaut de la personne est Montréal.',
    },
    // Already the 15th in Tokyo, where it is 07:30, though it is 22:30 on the 14th in UTC.
    {
      language: 'en',
      place: 'Tokyo',
      at: '2026-07-14T22:30:00Z',
      timeZone: 'Asia/Tokyo',
      line: "Today is Wednesday, July 15, 2026, and the time is 07:30; the person's default city is Tokyo.",
    },
  ] as const)(
    "is the weekday, the date, the time in the clock's time zone and the default city, word for word, in a session in $language with $place and $timeZone",
    async ({ language, place, at, timeZone, line }) => {
      const beni = setUp({ language, place, wallTime: makeWallTime(at, timeZone) });

      await askAQuestion(beni);

      expect(firstLineOf(beni.chatRequests[0])).toBe(line);
    },
  );

  it('is recomputed at each question, from what the clock shows then', async () => {
    const beni = setUp({
      questions: ['Quelle heure est-il ?', 'Et maintenant ?'],
      wallTime: makeWallTime('2026-07-14T23:58:00+02:00', 'Europe/Paris'),
    });

    await askAQuestion(beni);
    beni.clock.setWallTime(makeWallTime('2026-07-15T00:03:00+02:00', 'Europe/Paris'));
    await askAQuestion(beni);

    expect(beni.chatRequests.map(firstLineOf)).toEqual([
      'Nous sommes le mardi 14 juillet 2026 et il est 23:58 ; la ville par défaut de la personne est Paris.',
      'Nous sommes le mercredi 15 juillet 2026 et il est 00:03 ; la ville par défaut de la personne est Paris.',
    ]);
  });
});

describe("a question's audio", () => {
  it('is the frames that the microphone handed out from the start of the question to its end, as a 16 kHz mono WAV', async () => {
    const beni = setUp();

    await beni.conversation.pushToTalk();
    beni.hear(makeFrame(1), makeFrame(2));
    beni.hear(makeFrame(3));
    await beni.conversation.pushToTalk();

    expect(beni.transcribed.map(({ wav }) => readWav(wav))).toEqual([
      {
        sampleRate: 16_000,
        channels: 1,
        bitsPerSample: 16,
        samples: [...makeFrame(1), ...makeFrame(2), ...makeFrame(3)],
      },
    ]);
  });

  it('holds the first frame, handed out as the microphone starts, and the last ones, handed out as it stops', async () => {
    const beni = setUp({ framesAtStart: [makeFrame(1)], framesAtStop: [makeFrame(3)] });

    await beni.conversation.pushToTalk();
    beni.hear(makeFrame(2));
    await beni.conversation.pushToTalk();

    expect(beni.transcribed.map(({ wav }) => readWav(wav).samples)).toEqual([
      [...makeFrame(1), ...makeFrame(2), ...makeFrame(3)],
    ]);
  });

  it('holds only the frames of its own question, not those of the question before', async () => {
    const beni = setUp({ questions: ['Première question.', 'Deuxième question.'] });

    await beni.conversation.pushToTalk();
    beni.hear(makeFrame(1));
    await beni.conversation.pushToTalk();
    await beni.conversation.pushToTalk();
    beni.hear(makeFrame(2));
    await beni.conversation.pushToTalk();

    expect(beni.transcribed.map(({ wav }) => readWav(wav).samples)).toEqual([
      [...makeFrame(1)],
      [...makeFrame(2)],
    ]);
  });

  it('holds nothing of the turn that the presenter stopped before it', async () => {
    const transcription = Promise.withResolvers<undefined>();
    const beni = setUp({ transcriptionGate: transcription.promise });

    await beni.conversation.pushToTalk();
    beni.hear(makeFrame(1));
    const answering = beni.conversation.pushToTalk();
    await settle();
    await beni.conversation.pushToTalk();
    await answering;
    await beni.conversation.pushToTalk();
    beni.hear(makeFrame(2));
    transcription.resolve(undefined);
    await beni.conversation.pushToTalk();

    expect(beni.transcribed.map(({ wav }) => readWav(wav).samples)).toEqual([
      [...makeFrame(1)],
      [...makeFrame(2)],
    ]);
  });
});

/** Frames that the scripted voice detector hears as speech, and as silence. */
const SPEECH = makeFrame(1000);
const SILENCE = makeFrame(0);

/** As many frames of silence as asked. */
function silence(frames: number): AudioFrame[] {
  return Array.from({ length: frames }, () => SILENCE);
}

/** The silence that ends a question at the default settings: 0.8 s, which is 25 frames of 32 ms. */
const END_OF_QUESTION = silence(25);

/** The first sample of each of those frames, which is what the WAV of a question reads back as. */
const END_OF_QUESTION_SAMPLES = END_OF_QUESTION.map((frame) => frame[0] ?? Number.NaN);

describe('a question that ends in silence', () => {
  it('is answered once 0.8 s of silence follows speech, without a second press of the talk key', async () => {
    const beni = setUp({ questions: ['Quel temps fait-il ?'] });

    await beni.conversation.pushToTalk();
    beni.hear(SPEECH, SPEECH, ...END_OF_QUESTION);
    await settle();
    await beni.conversation.waitUntilTheTurnEnds();

    expect(beni.microphone).toEqual(['start', 'stop']);
    expect(beni.played).toEqual(['Quel temps fait-il ?']);
    expect(phasesOf(beni)).toEqual([
      'opening',
      'listening',
      'transcribing',
      'thinking',
      'speaking',
      'idle',
    ]);
  });

  it('goes on through 24 frames of silence after speech, and ends with the 25th, which make 0.8 s', async () => {
    const beni = setUp();

    await beni.conversation.pushToTalk();
    beni.hear(SPEECH, ...silence(24));
    await settle();
    const beforeTheLastFrame = [...beni.microphone];
    beni.hear(SILENCE);
    await settle();
    await beni.conversation.waitUntilTheTurnEnds();

    expect(beforeTheLastFrame).toEqual(['start']);
    expect(beni.microphone).toEqual(['start', 'stop']);
  });

  it('counts the silence again from each word, as a pause in speech is no end', async () => {
    const beni = setUp();

    await beni.conversation.pushToTalk();
    beni.hear(SPEECH, ...silence(24), SPEECH, ...silence(24));
    await settle();

    expect(beni.microphone).toEqual(['start']);
  });

  it('is not ended by the silence before the first word', async () => {
    const beni = setUp();

    await beni.conversation.pushToTalk();
    beni.hear(...silence(100));
    await settle();

    expect(beni.microphone).toEqual(['start']);
  });

  it('still ends at once with the talk key, whatever the detector has heard', async () => {
    const beni = setUp();

    await beni.conversation.pushToTalk();
    beni.hear(SPEECH);
    await beni.conversation.pushToTalk();

    expect(beni.microphone).toEqual(['start', 'stop']);
    expect(beni.transcribed).toHaveLength(1);
  });

  it('is judged from its first frame, the one that the microphone hands out as it starts', async () => {
    const beni = setUp({ framesAtStart: [SPEECH, ...END_OF_QUESTION] });

    await beni.conversation.pushToTalk();
    await settle();
    await beni.conversation.waitUntilTheTurnEnds();

    expect(beni.microphone).toEqual(['start', 'stop']);
  });

  it('has the detector hear one frame at a time, in the order that they come, however fast', async () => {
    const beni = setUp({ framesAtStart: [makeFrame(1)] });

    await beni.conversation.pushToTalk();
    beni.hear(makeFrame(2), makeFrame(3), makeFrame(4));
    await settle();

    expect(beni.detected.frames).toEqual([1, 2, 3, 4]);
    expect(beni.detected.mostAtOnce).toBe(1);
  });

  it('starts a detection for each question, which counts its silence from nothing', async () => {
    const beni = setUp();

    await beni.conversation.pushToTalk();
    beni.hear(SPEECH, ...END_OF_QUESTION);
    await settle();
    await beni.conversation.waitUntilTheTurnEnds();
    await beni.conversation.pushToTalk();
    beni.hear(SPEECH, ...silence(24));
    await settle();

    expect(beni.detected.questions).toBe(2);
    expect(beni.microphone).toEqual(['start', 'stop', 'start']);
  });

  it('is not ended by what the detector still has to say of a question that the talk key ended', async () => {
    const verdicts = Promise.withResolvers<undefined>();
    const beni = setUp({
      questions: ['Première question.', 'Deuxième question.'],
      voiceDetection: { firstVerdictsGate: verdicts.promise },
    });

    await beni.conversation.pushToTalk();
    beni.hear(SPEECH, ...END_OF_QUESTION);
    await beni.conversation.pushToTalk();
    await beni.conversation.pushToTalk();
    beni.hear(SPEECH);
    verdicts.resolve(undefined);
    await settle();

    expect(beni.microphone).toEqual(['start', 'stop', 'start']);
    expect(beni.transcribed).toHaveLength(1);
  });

  it('counts its timings from the end of the question as the detector heard it', async () => {
    const beni = setUp({
      durations: { stop: 40, transcription: 420, thinking: 650, synthesis: 310 },
    });

    await beni.conversation.pushToTalk();
    beni.hear(SPEECH);
    await settle();
    beni.clock.advance(2000);
    beni.hear(...silence(24));
    await settle();
    beni.clock.advance(800);
    beni.hear(SILENCE);
    await settle();
    await beni.conversation.waitUntilTheTurnEnds();

    expect(timingsOf(beni)?.recordingMs).toBe(2800);
    expect(timingsOf(beni)?.firstAudioMs).toBe(1420);
  });

  it('logs the failure of its turn as an error, as nobody is there to be told of it', async () => {
    const transcribing = Promise.withResolvers<undefined>();
    const beni = setUp({ transcriptionGate: transcribing.promise });

    await beni.conversation.pushToTalk();
    beni.hear(SPEECH, ...END_OF_QUESTION);
    await settle();
    transcribing.reject(new Error('the transcriber broke'));
    await beni.conversation.waitUntilTheTurnEnds();

    expect(beni.logs).toContainEqual({
      level: 'error',
      event: 'turn_failed',
      fields: { message: 'the transcriber broke' },
    });
  });
});

describe('a question that nobody speaks', () => {
  it('is given up after 5 s without speech: no turn begins, and Beni goes back to idle', async () => {
    const beni = setUp();

    await beni.conversation.pushToTalk();
    beni.hear(...silence(157));
    await settle();

    expect(beni.microphone).toEqual(['start', 'discard']);
    expect(phasesOf(beni)).toEqual(['opening', 'listening', 'idle']);
    expect(beni.transcribed).toEqual([]);
    expect(beni.logs.map(({ event }) => event)).not.toContain('turn');
  });

  it('is listened to through 156 frames of silence, which make less than 5 s, and given up with the 157th', async () => {
    const beni = setUp();

    await beni.conversation.pushToTalk();
    beni.hear(...silence(156));
    await settle();
    const beforeTheLastFrame = [...beni.microphone];
    beni.hear(SILENCE);
    await settle();

    expect(beforeTheLastFrame).toEqual(['start']);
    expect(beni.microphone).toEqual(['start', 'discard']);
  });

  it('is not given up once somebody has spoken within the 5 s, whatever follows', async () => {
    const beni = setUp();

    await beni.conversation.pushToTalk();
    beni.hear(...silence(150), SPEECH, ...silence(10));
    await settle();

    expect(beni.microphone).toEqual(['start']);
    expect(phasesOf(beni)).toEqual(['opening', 'listening']);
  });

  it('leaves the next press of the talk key a new question, whose 5 s count from nothing', async () => {
    const beni = setUp();

    await beni.conversation.pushToTalk();
    beni.hear(...silence(157));
    await settle();
    await beni.conversation.pushToTalk();
    beni.hear(...silence(156));
    await settle();

    expect(beni.microphone).toEqual(['start', 'discard', 'start']);
    expect(phasesOf(beni)).toEqual(['opening', 'listening', 'idle', 'opening', 'listening']);
  });

  it('turns the robot LEDs off, as for any return to idle', async () => {
    const beni = setUp({ output: 'robot' });

    await beni.conversation.pushToTalk();
    beni.hear(...silence(157));
    await settle();

    expect(beni.timeline).toEqual([
      'phase opening',
      'phase listening',
      'lightLeds blue',
      'phase idle',
      'turnLedsOff',
    ]);
  });
});

describe('a question that goes on', () => {
  /** Frames of speech, which no silence ends. */
  function speaking(frames: number): AudioFrame[] {
    return Array.from({ length: frames }, () => SPEECH);
  }

  it('is cut at 30 s, whatever is still said, and answered as it is', async () => {
    const beni = setUp({ questions: ['Une très longue question.'] });

    await beni.conversation.pushToTalk();
    beni.hear(...speaking(938));
    await settle();
    await beni.conversation.waitUntilTheTurnEnds();

    expect(beni.microphone).toEqual(['start', 'stop']);
    expect(beni.transcribed.map(({ wav }) => readWav(wav).samples.length)).toEqual([
      938 * FRAME_SAMPLES,
    ]);
    expect(beni.played).toEqual(['Une très longue question.']);
  });

  it('is not cut at 937 frames, which make less than 30 s', async () => {
    const beni = setUp();

    await beni.conversation.pushToTalk();
    beni.hear(...speaking(937));
    await settle();

    expect(beni.microphone).toEqual(['start']);
  });

  it('is given up, not answered, when the limit comes with the first word still to be heard', async () => {
    const beni = setUp({ question: { silenceMs: 800, noSpeechMs: 5000, limitMs: 5000 } });

    await beni.conversation.pushToTalk();
    beni.hear(...silence(157));
    await settle();

    expect(beni.microphone).toEqual(['start', 'discard']);
    expect(beni.transcribed).toEqual([]);
  });

  it('is cut at 30 s all the same once the detector has failed, which is then asked no more', async () => {
    const beni = setUp({
      questions: ['Une très longue question.'],
      voiceDetection: { failure: 'the model could not run', failsAtFrame: 10 },
    });

    await beni.conversation.pushToTalk();
    beni.hear(...speaking(937));
    await settle();
    const beforeTheLastFrame = [...beni.microphone];
    beni.hear(SPEECH);
    await settle();
    await beni.conversation.waitUntilTheTurnEnds();

    expect(beforeTheLastFrame).toEqual(['start']);
    expect(beni.microphone).toEqual(['start', 'stop']);
    expect(beni.detected.frames).toHaveLength(10);
    expect(beni.played).toEqual(['Une très longue question.']);
  });

  it('is cut at 30 s all the same when showing the failure of the detector throws', async () => {
    const beni = setUp({
      voiceDetection: { failure: 'the model could not run' },
      displayFailure: new Error('the terminal is gone'),
    });

    await beni.conversation.pushToTalk();
    beni.hear(...speaking(938));
    await settle();
    await beni.conversation.waitUntilTheTurnEnds();

    expect(beni.microphone).toEqual(['start', 'stop']);
    expect(beni.logs.filter(({ event }) => event === 'question_listening_failed')).toHaveLength(1);
  });
});

describe('a question whose audio stops coming', () => {
  it('is cut by the clock 2 s after its limit, and answered as it is', async () => {
    const beni = setUp({ questions: ['Une question coupée.'] });

    await beni.conversation.pushToTalk();
    beni.hear(SPEECH, SPEECH);
    await settle();
    beni.clock.advance(31_999);
    await settle();
    const justBefore = [...beni.microphone];
    beni.clock.advance(1);
    await settle();
    await beni.conversation.waitUntilTheTurnEnds();

    expect(justBefore).toEqual(['start']);
    expect(beni.microphone).toEqual(['start', 'stop']);
    expect(beni.played).toEqual(['Une question coupée.']);
  });

  it('is cut by the clock even when the detector never answers', async () => {
    const verdicts = Promise.withResolvers<undefined>();
    const beni = setUp({ voiceDetection: { firstVerdictsGate: verdicts.promise } });

    await beni.conversation.pushToTalk();
    beni.hear(SPEECH);
    await settle();
    beni.clock.advance(32_000);
    await settle();
    await beni.conversation.waitUntilTheTurnEnds();
    verdicts.resolve(undefined);

    expect(beni.microphone).toEqual(['start', 'stop']);
  });

  it('leaves no call to come once it has ended, with the talk key or on its own', async () => {
    const beni = setUp({ questions: ['Première question.', 'Deuxième question.'] });

    await beni.conversation.pushToTalk();
    beni.hear(SPEECH);
    await settle();
    const whileListening = beni.clock.callsToCome;
    await beni.conversation.pushToTalk();
    const afterTheTalkKey = beni.clock.callsToCome;
    await beni.conversation.pushToTalk();
    beni.hear(SPEECH, ...END_OF_QUESTION);
    await settle();
    await beni.conversation.waitUntilTheTurnEnds();
    const afterTheSilence = beni.clock.callsToCome;

    expect(whileListening).toBe(1);
    expect(afterTheTalkKey).toBe(0);
    expect(afterTheSilence).toBe(0);
    expect(beni.played).toEqual(['Première question.', 'Deuxième question.']);
  });
});

describe('the settings of a question', () => {
  it('give the silence that ends it, rounded up to whole frames of 32 ms', async () => {
    const beni = setUp({ question: { silenceMs: 100, noSpeechMs: 5000, limitMs: 30_000 } });

    await beni.conversation.pushToTalk();
    beni.hear(SPEECH, ...silence(3));
    await settle();
    const afterThreeFrames = [...beni.microphone];
    beni.hear(SILENCE);
    await settle();

    expect(afterThreeFrames).toEqual(['start']);
    expect(beni.microphone).toEqual(['start', 'stop']);
  });

  it('give the wait for speech, after which Beni goes back to idle', async () => {
    const beni = setUp({ question: { silenceMs: 800, noSpeechMs: 1000, limitMs: 30_000 } });

    await beni.conversation.pushToTalk();
    beni.hear(...silence(31));
    await settle();
    const afterThirtyOneFrames = [...beni.microphone];
    beni.hear(SILENCE);
    await settle();

    expect(afterThirtyOneFrames).toEqual(['start']);
    expect(beni.microphone).toEqual(['start', 'discard']);
  });

  it('give the time limit, after which the question is answered as it is', async () => {
    const beni = setUp({ question: { silenceMs: 800, noSpeechMs: 1000, limitMs: 5000 } });

    await beni.conversation.pushToTalk();
    beni.hear(SPEECH, SPEECH, SPEECH);
    await settle();
    beni.hear(...Array.from({ length: 153 }, () => SPEECH));
    await settle();
    const afterAHundredAndFiftySixFrames = [...beni.microphone];
    beni.hear(SPEECH);
    await settle();

    expect(afterAHundredAndFiftySixFrames).toEqual(['start']);
    expect(beni.microphone).toEqual(['start', 'stop']);
  });
});

describe('a voice detector that cannot tell', () => {
  it('shows the problem once, and leaves the end of the question to the talk key', async () => {
    const beni = setUp({ voiceDetection: { failure: 'the model could not run', failsAtFrame: 2 } });

    await beni.conversation.pushToTalk();
    beni.hear(SPEECH, SPEECH, ...silence(30));
    await settle();
    const whileListening = [...beni.microphone];
    await beni.conversation.pushToTalk();

    expect(problemsOf(beni)).toEqual([
      { type: 'problem', stage: 'voice detection', message: 'the model could not run' },
    ]);
    expect(beni.logs).toContainEqual({
      level: 'warn',
      event: 'problem',
      fields: { stage: 'voice detection', message: 'the model could not run' },
    });
    expect(beni.detected.frames).toHaveLength(2);
    expect(whileListening).toEqual(['start']);
    expect(beni.microphone).toEqual(['start', 'stop']);
    expect(beni.transcribed).toHaveLength(1);
  });

  it('is told of the same way when it throws, as no adapter should', async () => {
    const beni = setUp({ voiceDetection: { failure: new Error('onnxruntime crashed') } });

    await beni.conversation.pushToTalk();
    beni.hear(SPEECH);
    await settle();

    expect(problemsOf(beni)).toEqual([
      { type: 'problem', stage: 'voice detection', message: 'onnxruntime crashed' },
    ]);
  });

  it('is shown even after a turn that the presenter stopped', async () => {
    const playing = Promise.withResolvers<undefined>();
    const beni = setUp({
      voiceDetection: { failure: 'the model could not run' },
      playbacks: [{ gate: playing.promise }],
    });

    await askThenStop(beni);
    await beni.conversation.pushToTalk();
    beni.hear(SPEECH);
    await settle();

    expect(problemsOf(beni)).toHaveLength(1);
  });

  it('is logged as a failure of the listening when showing its problem throws', async () => {
    const beni = setUp({
      voiceDetection: { failure: 'the model could not run' },
      displayFailure: new Error('the terminal is gone'),
    });

    await beni.conversation.pushToTalk();
    beni.hear(SPEECH);
    await settle();

    expect(beni.logs).toContainEqual({
      level: 'error',
      event: 'question_listening_failed',
      fields: { message: 'the terminal is gone' },
    });
  });
});

describe('the history of the session', () => {
  it('keeps only the last exchanges that the setting allows, the oldest dropped first', async () => {
    const beni = setUp({
      historyExchanges: 2,
      questions: [
        'Première question.',
        'Deuxième question.',
        'Troisième question.',
        'Quatrième question.',
      ],
      chatReplies: [
        { ok: true, text: 'Première réponse.' },
        { ok: true, text: 'Deuxième réponse.' },
        { ok: true, text: 'Troisième réponse.' },
        { ok: true, text: 'Quatrième réponse.' },
      ],
    });

    await askAQuestion(beni);
    await askAQuestion(beni);
    await askAQuestion(beni);
    await askAQuestion(beni);

    expect(beni.chatRequests.map(dialogueOf)).toEqual([
      ['Première question.'],
      ['Première question.', 'Première réponse.', 'Deuxième question.'],
      [
        'Première question.',
        'Première réponse.',
        'Deuxième question.',
        'Deuxième réponse.',
        'Troisième question.',
      ],
      [
        'Deuxième question.',
        'Deuxième réponse.',
        'Troisième question.',
        'Troisième réponse.',
        'Quatrième question.',
      ],
    ]);
  });

  it('is empty when the setting is 0, so that each question is asked alone', async () => {
    const beni = setUp({
      historyExchanges: 0,
      questions: ["Je m'appelle Camille.", 'Comment je m’appelle ?'],
      chatReplies: [
        { ok: true, text: 'Enchanté, Camille.' },
        { ok: true, text: 'Je ne sais pas.' },
      ],
    });

    await askAQuestion(beni);
    await askAQuestion(beni);

    expect(beni.chatRequests.map(dialogueOf)).toEqual([
      ["Je m'appelle Camille."],
      ['Comment je m’appelle ?'],
    ]);
    expect(beni.played).toEqual(['Enchanté, Camille.', 'Je ne sais pas.']);
  });

  it('counts a turn stopped as Beni says its answer as an exchange, and one stopped before as none', async () => {
    const story = Promise.withResolvers<undefined>();
    const beni = setUp({
      historyExchanges: 1,
      questions: ['Raconte-moi une histoire.', 'Et ensuite ?', 'Et après ?', 'Et la fin ?'],
      chatReplies: [
        { ok: true, text: 'Il était une fois un robot.' },
        'held',
        { ok: true, text: 'Il parla.' },
        { ok: true, text: 'Il se tut.' },
      ],
      playbacks: [{ gate: story.promise }],
    });

    // Stopped as Beni says the story, then as the model thinks.
    await askThenStop(beni);
    await askThenStop(beni);
    await askAQuestion(beni);
    await askAQuestion(beni);

    expect(beni.chatRequests.map(dialogueOf)).toEqual([
      ['Raconte-moi une histoire.'],
      ['Raconte-moi une histoire.', 'Il était une fois un robot.', 'Et ensuite ?'],
      ['Raconte-moi une histoire.', 'Il était une fois un robot.', 'Et après ?'],
      ['Et après ?', 'Il parla.', 'Et la fin ?'],
    ]);
  });
});

describe('what Beni says of a long answer', () => {
  it('is its first three sentences', async () => {
    const beni = setUp({
      chatReplies: [
        {
          ok: true,
          text:
            'Vous avez cinq mails non lus. Le premier vient de Claire. Le deuxième vient de Paul. ' +
            'Le troisième vient de Sophie. Le dernier vient de Thomas.',
        },
      ],
    });

    await askAQuestion(beni);

    expect(beni.played).toEqual([
      'Vous avez cinq mails non lus. Le premier vient de Claire. Le deuxième vient de Paul.',
    ]);
  });

  it('is its whole sentences that fit in 200 characters', async () => {
    // 74, 71 and 68 characters: the third sentence would end at the 215th.
    const beni = setUp({
      chatReplies: [
        {
          ok: true,
          text:
            'Votre prochaine réunion commence à quatorze heures, dans la salle Jupiter. ' +
            'Pensez à relire le compte rendu de la semaine dernière avant d’y aller. ' +
            'Ensuite, vous retrouvez l’équipe produit pour la revue du trimestre.',
        },
      ],
    });

    await askAQuestion(beni);

    expect(beni.played).toEqual([
      'Votre prochaine réunion commence à quatorze heures, dans la salle Jupiter. ' +
        'Pensez à relire le compte rendu de la semaine dernière avant d’y aller.',
    ]);
  });

  it('keeps a sentence that ends exactly at the 200th character', async () => {
    const said =
      'Votre prochaine réunion commence à quatorze heures, dans la salle Jupiter. Pensez à ' +
      'relire le compte rendu de la semaine dernière avant d’y aller, et à avertir Claire si ' +
      'vous arrivez en retard demain.';
    const beni = setUp({
      chatReplies: [{ ok: true, text: `${said} Ensuite, vous déjeunez avec l’équipe produit.` }],
    });

    await askAQuestion(beni);

    expect(beni.played).toEqual([said]);
  });

  it('is the same through the robot, whose body renders what Beni says', async () => {
    const beni = setUp({
      output: 'robot',
      chatReplies: [
        {
          ok: true,
          text:
            'Vous avez cinq mails non lus. Le premier vient de Claire. Le deuxième vient de Paul. ' +
            'Le troisième vient de Sophie. Le dernier vient de Thomas.',
        },
      ],
    });

    await askAQuestion(beni);

    const said =
      'Vous avez cinq mails non lus. Le premier vient de Claire. Le deuxième vient de Paul.';
    expect(beni.said).toEqual([said]);
    expect(beni.played).toEqual([said]);
  });

  it('is the start of a first sentence over 200 characters, to its last comma, closed by a period', async () => {
    // The first sentence has 215 characters, and its last comma before the 200th is the 156th.
    const beni = setUp({
      chatReplies: [
        {
          ok: true,
          text:
            'Votre prochaine réunion commence à quatorze heures, dans la salle Jupiter, avec ' +
            'Claire, Paul, Sophie et Thomas, qui présenteront le budget de l’an prochain, le ' +
            'calendrier des embauches et les résultats du trimestre. Pensez à relire le compte rendu.',
        },
      ],
    });

    await askAQuestion(beni);

    expect(beni.played).toEqual([
      'Votre prochaine réunion commence à quatorze heures, dans la salle Jupiter, avec Claire, ' +
        'Paul, Sophie et Thomas, qui présenteront le budget de l’an prochain.',
    ]);
  });

  it('is the start of a first sentence over 200 characters without a comma, to its last word, closed by an ellipsis', async () => {
    const beni = setUp({
      chatReplies: [
        {
          ok: true,
          text:
            'Votre prochaine réunion commence à quatorze heures dans la salle Jupiter avec Claire ' +
            'et Paul et Sophie et Thomas qui présenteront le budget de l’an prochain puis le ' +
            'calendrier des embauches et enfin les résultats du trimestre.',
        },
      ],
    });

    await askAQuestion(beni);

    expect(beni.played).toEqual([
      'Votre prochaine réunion commence à quatorze heures dans la salle Jupiter avec Claire et ' +
        'Paul et Sophie et Thomas qui présenteront le budget de l’an prochain puis le calendrier ' +
        'des embauches et enfin…',
    ]);
  });

  it('cuts a first sentence over 200 characters at a spaced semicolon, never past the limit', async () => {
    // The semicolon, with a space before it, is the 109th character, and the only comma the 213th.
    const beni = setUp({
      chatReplies: [
        {
          ok: true,
          text:
            'Vous avez quatre rendez-vous aujourd’hui avec l’équipe produit et la direction ' +
            'financière à propos du budget ; le prochain est le point équipe à quatorze heures ' +
            'dans la salle Jupiter avec Claire et Paul et Sophie, pour finir.',
        },
      ],
    });

    await askAQuestion(beni);

    expect(beni.played).toEqual([
      'Vous avez quatre rendez-vous aujourd’hui avec l’équipe produit et la direction ' +
        'financière à propos du budget.',
    ]);
  });

  it('cuts a first sentence over 200 characters at its last word, when its only comma comes too early', async () => {
    const beni = setUp({
      chatReplies: [
        {
          ok: true,
          text:
            'Oui, vous avez douze mails non lus dans votre boîte de réception et les plus récents ' +
            'viennent de Claire Martin et de Paul Durand et de Sophie Bernard et de Thomas Petit ' +
            'qui vous écrivent tous à propos du budget de l’an prochain.',
        },
      ],
    });

    await askAQuestion(beni);

    expect(beni.played).toEqual([
      'Oui, vous avez douze mails non lus dans votre boîte de réception et les plus récents ' +
        'viennent de Claire Martin et de Paul Durand et de Sophie Bernard et de Thomas Petit ' +
        'qui vous écrivent tous à…',
    ]);
  });

  it('is said on one line, even when the model breaks its lines', async () => {
    const beni = setUp({
      chatReplies: [
        { ok: true, text: 'Vous avez deux réunions aujourd’hui.\nLa première est à dix heures.' },
      ],
    });

    await askAQuestion(beni);

    expect(beni.played).toEqual([
      'Vous avez deux réunions aujourd’hui. La première est à dix heures.',
    ]);
  });

  it('leaves out a last sentence left unfinished, as the token cap leaves it', async () => {
    const beni = setUp({
      chatReplies: [
        { ok: true, text: 'Vous avez deux réunions aujourd’hui. La première commence à dix' },
      ],
    });

    await askAQuestion(beni);

    expect(beni.played).toEqual(['Vous avez deux réunions aujourd’hui.']);
  });

  it('counts no sentence end after a title, nor at an ellipsis before a lowercase word', async () => {
    const beni = setUp({
      chatReplies: [
        {
          ok: true,
          text:
            'Bonjour ! Vous avez un mail de M. Dupont. Il parle du budget… et de la réunion de ' +
            'demain. Souhaitez-vous que je le résume ?',
        },
      ],
    });

    await askAQuestion(beni);

    expect(beni.played).toEqual([
      'Bonjour ! Vous avez un mail de M. Dupont. Il parle du budget… et de la réunion de demain.',
    ]);
  });

  it('counts no sentence end after an initial or after "MM."', async () => {
    const beni = setUp({
      chatReplies: [
        {
          ok: true,
          text:
            'Vous avez un mail de John F. Kennedy. Il parle du budget. MM. Dupont et Martin sont ' +
            'en copie. Ils attendent votre réponse.',
        },
      ],
    });

    await askAQuestion(beni);

    expect(beni.played).toEqual([
      'Vous avez un mail de John F. Kennedy. Il parle du budget. MM. Dupont et Martin sont en copie.',
    ]);
  });

  it('counts a sentence that opens with a digit or a quote', async () => {
    const beni = setUp({
      chatReplies: [
        {
          ok: true,
          text:
            'Vous avez trois rendez-vous aujourd’hui. 10 personnes viennent au premier. ' +
            '« Pensez au budget », écrit Claire. Le dernier est à seize heures.',
        },
      ],
    });

    await askAQuestion(beni);

    expect(beni.played).toEqual([
      'Vous avez trois rendez-vous aujourd’hui. 10 personnes viennent au premier. ' +
        '« Pensez au budget », écrit Claire.',
    ]);
  });

  it('keeps a last sentence that ends inside spaced French quotes', async () => {
    const beni = setUp({
      chatReplies: [
        { ok: true, text: 'Vous avez un mail de Claire. Elle écrit : « On se voit demain. »' },
      ],
    });

    await askAQuestion(beni);

    expect(beni.played).toEqual([
      'Vous avez un mail de Claire. Elle écrit : « On se voit demain. »',
    ]);
  });

  it('is counted in the turn log, with what was left out, and none of its words', async () => {
    // 142 characters in five sentences, of which Beni says 84 in three.
    const beni = setUp({
      chatReplies: [
        {
          ok: true,
          text:
            'Vous avez cinq mails non lus. Le premier vient de Claire. Le deuxième vient de Paul. ' +
            'Le troisième vient de Sophie. Le dernier vient de Thomas.',
        },
      ],
    });

    await askAQuestion(beni);

    expect(beni.logs.find((log) => log.event === 'turn')?.fields).toMatchObject({
      answerCharacters: 84,
      answerSentences: 3,
      leftOutCharacters: 58,
      leftOutSentences: 2,
    });
    expect(JSON.stringify(beni.logs)).not.toMatch(/Claire|Thomas|mails/);
  });

  it('is what the terminal shows, and what the next question is asked in the light of', async () => {
    const beni = setUp({
      questions: ["Est-ce que j'ai des mails non lus ?", 'Et les autres ?'],
      chatReplies: [
        {
          ok: true,
          text:
            'Vous avez cinq mails non lus. Le premier vient de Claire. Le deuxième vient de Paul. ' +
            'Le troisième vient de Sophie.',
        },
        { ok: true, text: 'Le troisième vient de Sophie.' },
      ],
    });

    await askAQuestion(beni);
    await askAQuestion(beni);

    const said =
      'Vous avez cinq mails non lus. Le premier vient de Claire. Le deuxième vient de Paul.';
    expect(beni.shown).toContainEqual({ type: 'answer', text: said });
    expect(beni.chatRequests[1]).toContainEqual({
      role: 'assistant',
      content: said,
      toolCalls: [],
    });
  });

  it('is shortened the same way in an English session', async () => {
    const beni = setUp({
      language: 'en',
      chatReplies: [
        {
          ok: true,
          text:
            'You have four unread emails. The first is from Claire. The second is from Paul. ' +
            'The third is from Sophie.',
        },
      ],
    });

    await askAQuestion(beni);

    expect(beni.played).toEqual([
      'You have four unread emails. The first is from Claire. The second is from Paul.',
    ]);
  });
});

describe('the tools of the Twake services', () => {
  it('are offered to the model when they are allowed and their server says they only read', async () => {
    const beni = setUp();

    await askAQuestion(beni);

    expect(beni.toolsOffered).toEqual([OFFERED_TOOLS]);
  });

  it('answer a question from a read, then a follow-up that sees the answer only', async () => {
    const beni = setUp({
      questions: ["Qu'est-ce que j'ai à l'agenda aujourd'hui ?", 'Et demain ?'],
      chatReplies: [
        callingTool('twake-dav__get_todays_schedule'),
        { ok: true, text: 'Vous avez le point équipe à dix heures.' },
        callingTool('twake-dav__get_events_in_range', { when: 'tomorrow' }),
        { ok: true, text: 'Demain, votre agenda est libre.' },
      ],
      toolResults: {
        'twake-dav__get_todays_schedule': { ok: true, content: '10:00 Point équipe' },
      },
    });

    await askAQuestion(beni);
    await askAQuestion(beni);

    expect(beni.toolCalls).toEqual([
      { server: 'twake-dav', tool: 'get_todays_schedule', args: {} },
      { server: 'twake-dav', tool: 'get_events_in_range', args: { when: 'tomorrow' } },
    ]);
    expect(beni.chatRequests[1]?.slice(-2)).toEqual([
      {
        role: 'assistant',
        content: '',
        toolCalls: [{ id: 'call-1', name: 'twake-dav__get_todays_schedule', arguments: '{}' }],
      },
      { role: 'tool', toolCallId: 'call-1', content: '10:00 Point équipe' },
    ]);
    expect(beni.chatRequests[2]).toEqual([
      { role: 'system', content: SYSTEM_MESSAGES.fr },
      { role: 'user', content: "Qu'est-ce que j'ai à l'agenda aujourd'hui ?" },
      { role: 'assistant', content: 'Vous avez le point équipe à dix heures.', toolCalls: [] },
      { role: 'user', content: 'Et demain ?' },
    ]);
    expect(beni.played).toEqual([
      'Vous avez le point équipe à dix heures.',
      'Demain, votre agenda est libre.',
    ]);
    expect(problemsOf(beni)).toEqual([]);
  });

  it('answer a question about mail with the calls that its server runs', async () => {
    const beni = setUp({
      questions: ['Est-ce que j’ai des mails importants non lus ?'],
      chatReplies: [
        callingTool('twake-mail__list_mailboxes', { role: 'inbox' }),
        callingTool('twake-mail__search_emails', { mailboxId: 'inbox', unreadOnly: true }),
        { ok: true, text: 'Vous avez un mail non lu de Camille, sur le budget.' },
      ],
    });

    await askAQuestion(beni);

    expect(beni.toolCalls).toEqual([
      { server: 'twake-mail', tool: 'list_mailboxes', args: { role: 'inbox' } },
      {
        server: 'twake-mail',
        tool: 'search_emails',
        args: { mailboxId: 'inbox', unreadOnly: true },
      },
    ]);
    expect(beni.played).toEqual(['Vous avez un mail non lu de Camille, sur le budget.']);
    expect(problemsOf(beni)).toEqual([]);
  });

  it('answer a question about chat mentions with the call that its server runs', async () => {
    const beni = setUp({
      questions: ['Qui m’a mentionné dans le chat ?'],
      chatReplies: [
        callingTool('twake-chat__get_mentions'),
        { ok: true, text: 'Camille vous a mentionné dans le salon Budget, pour une relecture.' },
      ],
    });

    await askAQuestion(beni);

    expect(beni.toolCalls).toEqual([{ server: 'twake-chat', tool: 'get_mentions', args: {} }]);
    expect(beni.played).toEqual([
      'Camille vous a mentionné dans le salon Budget, pour une relecture.',
    ]);
    expect(problemsOf(beni)).toEqual([]);
  });

  it('run get_thread on the server that its name carries, mail or chat', async () => {
    const beni = setUp({
      chatReplies: [
        callingTool('twake-chat__get_thread', { room: 'Budget', thread_id: '$root' }),
        callingTool('twake-mail__get_thread', { threadId: 'thread-1' }),
        { ok: true, text: 'Le fil parle du budget.' },
      ],
    });

    await askAQuestion(beni);

    expect(beni.toolCalls).toEqual([
      { server: 'twake-chat', tool: 'get_thread', args: { room: 'Budget', thread_id: '$root' } },
      { server: 'twake-mail', tool: 'get_thread', args: { threadId: 'thread-1' } },
    ]);
  });

  it.each([
    ['twake-dav__create_event', '{}', 'twake-dav__create_event is not one of the tools offered'],
    ['twake-dav__check_availability', '{}', 'twake-dav__check_availability is not one of the'],
    ['twake-dav__list_calendars', '{}', 'twake-dav__list_calendars is not one of the tools'],
    ['twake-mail__send_email', '{}', 'twake-mail__send_email is not one of the tools offered'],
    ['twake-mail__mark_as_read', '{}', 'twake-mail__mark_as_read is not one of the tools'],
    ['twake-mail__get_attachments', '{}', 'twake-mail__get_attachments is not one of the'],
    ['twake-chat__send_message', '{}', 'twake-chat__send_message is not one of the tools'],
    ['twake-chat__react', '{}', 'twake-chat__react is not one of the tools offered to you'],
    ['twake-chat__search_messages', '{}', 'twake-chat__search_messages is not one of the'],
    ['get_todays_schedule', '{}', 'get_todays_schedule is not one of the tools offered to you'],
    ['twake-dav__get_events_in_range', 'demain', 'the arguments of twake-dav__get_events_in'],
  ])(
    'refuse a call to %s with %s, run nothing, and tell the model why',
    async (name, args, why) => {
      const beni = setUp({
        chatReplies: [
          { ok: true, text: '', toolCalls: [{ id: 'call-1', name, arguments: args }] },
          { ok: true, text: 'Je ne peux pas faire cela.' },
        ],
      });

      await askAQuestion(beni);

      expect(beni.toolCalls).toEqual([]);
      const report = beni.chatRequests[1]?.at(-1);
      expect(report).toMatchObject({ role: 'tool', toolCallId: 'call-1' });
      expect(report?.content).toMatch(new RegExp(`^Error: ${why}.*, so it was not run\\.$`));
      expect(beni.played).toEqual(['Je ne peux pas faire cela.']);
    },
  );

  it('have Beni apologize when a call fails, and show why', async () => {
    const beni = setUp({
      chatReplies: [callingTool('twake-dav__get_todays_schedule')],
      toolResults: {
        'twake-dav__get_todays_schedule': {
          ok: false,
          error: 'Twake Calendar did not answer within 5 s',
        },
      },
    });

    await askAQuestion(beni);

    expect(beni.played).toEqual(['Désolé, je ne peux pas vous répondre pour le moment.']);
    expect(problemsOf(beni)).toEqual([
      {
        type: 'problem',
        stage: 'thinking',
        message: 'twake-dav get_todays_schedule: Twake Calendar did not answer within 5 s',
      },
    ]);
    expect(beni.chatRequests).toHaveLength(1);
  });

  it('may be called for a few rounds; a call after them has Beni apologize', async () => {
    const beni = setUp({
      maxToolRounds: 2,
      chatReplies: [
        callingTool('twake-dav__get_next_event'),
        callingTool('twake-dav__get_todays_schedule'),
        callingTool('twake-dav__get_todays_schedule'),
      ],
    });

    await askAQuestion(beni);

    expect(beni.toolsOffered).toEqual([OFFERED_TOOLS, OFFERED_TOOLS, []]);
    expect(beni.toolCalls).toHaveLength(2);
    expect(beni.played).toEqual(['Désolé, je ne peux pas vous répondre pour le moment.']);
    expect(problemsOf(beni)).toEqual([
      {
        type: 'problem',
        stage: 'thinking',
        message: 'the model called a tool after its last round of tool calls',
      },
    ]);
  });
});

describe('the calls that a source allows for one question', () => {
  /** What the brain tells the model when it refuses a search after the first one. */
  const REFUSED_SEARCH =
    'Error: Staan was already called once for this question, the most that is allowed for it, so it was not run. Answer from what it gave, or say that nothing was found.';

  it('refuse a second search of the web, run nothing, and tell the model what to do instead', async () => {
    const beni = setUp({
      chatReplies: [
        callingTool('staan__search_web', { query: 'résultats élections' }),
        callingTool('staan__search_web', { query: 'élections second tour' }),
        { ok: true, text: 'D’après Le Monde, la maire sortante est réélue.' },
      ],
    });

    await askAQuestion(beni);

    expect(beni.toolCalls).toEqual([
      { server: 'staan', tool: 'search_web', args: { query: 'résultats élections' } },
    ]);
    expect(beni.chatRequests[2]?.at(-1)).toEqual({
      role: 'tool',
      toolCallId: 'call-1',
      content: REFUSED_SEARCH,
    });
    expect(timingsOf(beni)?.tools.map(({ outcome }) => outcome)).toEqual(['succeeded', 'refused']);
    expect(beni.played).toEqual(['D’après Le Monde, la maire sortante est réélue.']);
    expect(problemsOf(beni)).toEqual([]);
  });

  it('refuse a second search when the first one gave an error, as it was a search all the same', async () => {
    const beni = setUp({
      chatReplies: [
        callingTool('staan__search_web', { query: 'résultats élections' }),
        callingTool('staan__search_web', { query: 'élections second tour' }),
        { ok: true, text: 'Je n’ai rien trouvé sur le web.' },
      ],
      toolResults: {
        staan__search_web: { ok: true, content: 'Error: Staan answered HTTP 429.' },
      },
    });

    await askAQuestion(beni);

    expect(beni.toolCalls).toHaveLength(1);
    expect(beni.chatRequests[2]?.at(-1)).toEqual({
      role: 'tool',
      toolCallId: 'call-1',
      content: REFUSED_SEARCH,
    });
    expect(beni.played).toEqual(['Je n’ai rien trouvé sur le web.']);
  });

  it('refuse the second search of one reply of the model, and tell it so, call by call', async () => {
    const beni = setUp({
      chatReplies: [
        {
          ok: true,
          text: '',
          toolCalls: [
            { id: 'call-1', name: 'staan__search_web', arguments: '{"query":"élections"}' },
            { id: 'call-2', name: 'staan__search_web', arguments: '{"query":"second tour"}' },
          ],
        },
        { ok: true, text: 'Je n’ai rien trouvé de plus.' },
      ],
      toolResults: { staan__search_web: { ok: true, content: '{"results":[]}' } },
    });

    await askAQuestion(beni);

    expect(beni.toolCalls).toHaveLength(1);
    expect(beni.chatRequests[1]?.slice(-2)).toEqual([
      { role: 'tool', toolCallId: 'call-1', content: '{"results":[]}' },
      { role: 'tool', toolCallId: 'call-2', content: REFUSED_SEARCH },
    ]);
  });

  it('say the phrase of the web once, as the model starts to search', async () => {
    const beni = setUp({
      chatReplies: [
        callingTool('staan__search_web', { query: 'résultats élections' }),
        callingTool('staan__search_web', { query: 'élections second tour' }),
        { ok: true, text: 'D’après Le Monde, la maire sortante est réélue.' },
      ],
    });
    await beni.conversation.renderAcknowledgements();

    await askAQuestion(beni);

    expect(beni.played).toEqual([
      'Je cherche sur le web.',
      'D’après Le Monde, la maire sortante est réélue.',
    ]);
  });

  it('let the next question search again, as each question has its own search', async () => {
    const beni = setUp({
      questions: ['Qui a gagné ?', 'Et à Lyon ?'],
      chatReplies: [
        callingTool('staan__search_web', { query: 'élections' }),
        { ok: true, text: 'La maire sortante a gagné.' },
        callingTool('staan__search_web', { query: 'élections Lyon' }),
        { ok: true, text: 'À Lyon, le maire est réélu.' },
      ],
    });

    await askAQuestion(beni);
    await askAQuestion(beni);

    expect(beni.toolCalls.map(({ args }) => args)).toEqual([
      { query: 'élections' },
      { query: 'élections Lyon' },
    ]);
  });

  it('count the calls that ran, and not those that were refused', async () => {
    const beni = setUp({
      chatReplies: [
        callingTool('staan__fetch_page', { url: 'https://www.lemonde.fr' }),
        callingTool('staan__search_web', { query: 'élections' }),
        { ok: true, text: 'La maire sortante a gagné.' },
      ],
    });

    await askAQuestion(beni);

    expect(beni.toolCalls).toEqual([
      { server: 'staan', tool: 'search_web', args: { query: 'élections' } },
    ]);
    expect(timingsOf(beni)?.tools.map(({ outcome }) => outcome)).toEqual(['refused', 'succeeded']);
  });

  it('limit the web alone, as the other sources may be called as often as the rounds allow', async () => {
    const beni = setUp({
      chatReplies: [
        callingTool('met-norway__get_weather', { place: 'Lyon' }),
        callingTool('met-norway__get_weather', { place: 'Paris' }),
        callingTool('staan__search_web', { query: 'météo Paris' }),
        { ok: true, text: 'Il pleut à Paris.' },
      ],
    });

    await askAQuestion(beni);

    expect(beni.toolCalls.map(({ tool }) => tool)).toEqual([
      'get_weather',
      'get_weather',
      'search_web',
    ]);
    expect(timingsOf(beni)?.tools.map(({ outcome }) => outcome)).toEqual([
      'succeeded',
      'succeeded',
      'succeeded',
    ]);
  });
});

// A source whose server did not start has no server and no phrase, as one that is not active has.
describe('a source whose server did not start', () => {
  it.each(SOURCE_NAMES)(
    'leaves the model the tools of the other sources, as with every source, when it is %s',
    async (failed) => {
      const beni = setUp({ sources: SOURCE_NAMES.filter((name) => name !== failed) });

      await askAQuestion(beni);

      expect(beni.toolsOffered).toEqual([
        OFFERED_TOOLS.filter((name) => !name.startsWith(`${SERVER_NAMES[failed]}__`)),
      ]);
    },
  );

  it('is one that Beni says it cannot consult, rather than make up an answer about it', async () => {
    const beni = setUp({
      sources: ['calendar', 'chat'],
      questions: ['Est-ce que j’ai des mails importants non lus ?'],
      chatReplies: [{ ok: true, text: 'Je ne peux pas consulter vos mails.' }],
    });

    await askAQuestion(beni);

    const system = systemMessageOf(beni.chatRequests[0]);
    expect(system).not.toContain(TOOL_OF_EACH_SOURCE.mail);
    expect(system).toContain(CANNOT_CONSULT);
    expect(beni.toolCalls).toEqual([]);
    expect(beni.played).toEqual(['Je ne peux pas consulter vos mails.']);
  });

  it('leaves Beni answering from memory when no source started, with nothing to render or warm', async () => {
    const beni = setUp({
      sources: [],
      questions: ['Quelle est la capitale de la France ?'],
      chatReplies: [{ ok: true, text: 'La capitale de la France est Paris.' }],
    });

    await beni.conversation.renderAcknowledgements();
    await beni.conversation.keepTheBrainWarm();
    await askAQuestion(beni);

    expect(beni.synthesized.map(({ text }) => text)).toEqual([
      'La capitale de la France est Paris.',
    ]);
    expect(beni.brainKeepWarmRequests).toEqual([]);
    expect(beni.toolsOffered).toEqual([[]]);
    expect(beni.played).toEqual(['La capitale de la France est Paris.']);
    expect(problemsOf(beni)).toEqual([]);
  });
});

/** What the display showed of the turns, but their phases and timings. */
function linesOf(beni: Beni): TurnEvent[] {
  return beni.shown.filter((event) => event.type !== 'phase' && event.type !== 'timings');
}

describe('what Beni says while it reads Twake', () => {
  it('is the phrase of the source, said as the model calls its first tool, before the answer', async () => {
    const beni = setUp({
      questions: ["Qu'est-ce que j'ai à l'agenda aujourd'hui ?"],
      chatReplies: [
        callingTool('twake-dav__get_todays_schedule'),
        { ok: true, text: 'Vous avez le point équipe à dix heures.' },
      ],
    });
    await beni.conversation.renderAcknowledgements();

    await askAQuestion(beni);

    expect(beni.played).toEqual([
      'Je regarde votre agenda.',
      'Vous avez le point équipe à dix heures.',
    ]);
    expect(linesOf(beni)).toEqual([
      { type: 'heard', text: "Qu'est-ce que j'ai à l'agenda aujourd'hui ?" },
      { type: 'acknowledgement', text: 'Je regarde votre agenda.' },
      { type: 'answer', text: 'Vous avez le point équipe à dix heures.' },
    ]);
    expect(beni.logs).toContainEqual({
      level: 'info',
      event: 'acknowledgement',
      fields: { source: 'calendar' },
    });
  });

  it('stays out of the history and of the limits of what Beni says of the answer', async () => {
    const answer =
      "Vous avez trois rendez-vous aujourd'hui. Le premier est le point équipe à dix heures, " +
      "en salle Jupiter. Le dernier est la revue de sprint à seize heures, avec toute l'équipe " +
      'du produit.';
    const beni = setUp({
      questions: ["Qu'est-ce que j'ai à l'agenda aujourd'hui ?", 'Et demain ?'],
      chatReplies: [
        callingTool('twake-dav__get_todays_schedule'),
        { ok: true, text: answer },
        { ok: true, text: 'Demain, votre agenda est libre.' },
      ],
    });
    await beni.conversation.renderAcknowledgements();

    await askAQuestion(beni);
    await askAQuestion(beni);

    expect(beni.played.slice(0, 2)).toEqual(['Je regarde votre agenda.', answer]);
    expect(beni.logs.find((log) => log.event === 'turn')?.fields).toMatchObject({
      answerCharacters: 185,
      answerSentences: 3,
      leftOutCharacters: null,
    });
    expect(beni.chatRequests[2]).toEqual([
      { role: 'system', content: SYSTEM_MESSAGES.fr },
      { role: 'user', content: "Qu'est-ce que j'ai à l'agenda aujourd'hui ?" },
      { role: 'assistant', content: answer, toolCalls: [] },
      { role: 'user', content: 'Et demain ?' },
    ]);
  });

  it.each([
    ['twake-mail__search_emails', 'fr', 'Je regarde vos mails.'],
    ['twake-chat__get_unread', 'fr', 'Je regarde le chat.'],
    ['met-norway__get_weather', 'fr', 'Je regarde la météo.'],
    ['staan__search_web', 'fr', 'Je cherche sur le web.'],
    ['twake-dav__get_next_event', 'en', 'Let me check your calendar.'],
    ['twake-mail__get_email', 'en', 'Let me check your mail.'],
    ['twake-chat__get_mentions', 'en', 'Let me check the chat.'],
    ['met-norway__get_weather', 'en', 'Let me check the weather.'],
    ['staan__search_web', 'en', 'Let me search the web.'],
  ] as const)('names the source of %s, in a session in %s', async (tool, language, phrase) => {
    const beni = setUp({
      language,
      chatReplies: [callingTool(tool), { ok: true, text: 'Voilà.' }],
    });
    await beni.conversation.renderAcknowledgements();

    await askAQuestion(beni);

    expect(beni.played).toEqual([phrase, 'Voilà.']);
  });

  it("is said once a turn, for the first tool's source, however many tools the model calls", async () => {
    const beni = setUp({
      chatReplies: [
        {
          ok: true,
          text: '',
          toolCalls: [
            { id: 'call-1', name: 'twake-mail__list_mailboxes', arguments: '{}' },
            { id: 'call-2', name: 'twake-dav__get_next_event', arguments: '{}' },
          ],
        },
        callingTool('twake-chat__get_unread'),
        { ok: true, text: 'Rien de neuf.' },
      ],
    });
    await beni.conversation.renderAcknowledgements();

    await askAQuestion(beni);

    expect(beni.played).toEqual(['Je regarde vos mails.', 'Rien de neuf.']);
  });

  it('is said at the first call that the brain runs, never at one that it refuses', async () => {
    const beni = setUp({
      chatReplies: [
        callingTool('twake-dav__create_event', { title: 'Point' }),
        {
          ok: true,
          text: '',
          toolCalls: [{ id: 'call-2', name: 'twake-mail__get_email', arguments: '{"id":' }],
        },
        callingTool('twake-chat__get_mentions'),
        { ok: true, text: 'Personne ne vous a mentionné.' },
      ],
    });
    await beni.conversation.renderAcknowledgements();

    await askAQuestion(beni);

    expect(beni.played).toEqual(['Je regarde le chat.', 'Personne ne vous a mentionné.']);
  });

  it('is not said when the model answers without reading Twake', async () => {
    const beni = setUp({ chatReplies: [{ ok: true, text: 'Je suis Beni.' }] });
    await beni.conversation.renderAcknowledgements();

    await askAQuestion(beni);

    expect(beni.played).toEqual(['Je suis Beni.']);
    expect(linesOf(beni).map((event) => event.type)).toEqual(['heard', 'answer']);
    expect(timingsOf(beni)?.acknowledgementMs).toBeNull();
    expect(beni.logs.find((log) => log.event === 'turn')?.fields).toMatchObject({
      acknowledgementMs: null,
    });
  });

  it("is timed from the end of the question, apart from the answer's first audio", async () => {
    const beni = setUp({
      chatReplies: [
        callingTool('twake-dav__get_todays_schedule'),
        { ok: true, text: 'Votre agenda est libre.' },
      ],
      durations: { transcription: 300, thinking: 1000, tool: 200 },
    });
    await beni.conversation.renderAcknowledgements();

    await askAQuestion(beni);

    expect(timingsOf(beni)).toMatchObject({ acknowledgementMs: 1300, firstAudioMs: 2500 });
    expect(beni.logs.find((log) => log.event === 'turn')?.fields).toMatchObject({
      acknowledgementMs: 1300,
      firstAudioMs: 2500,
    });
  });

  it('holds an answer that comes while Beni says it until its end, and cuts nothing', async () => {
    const phrase = Promise.withResolvers<undefined>();
    const beni = setUp({
      chatReplies: [
        callingTool('twake-dav__get_todays_schedule'),
        { ok: true, text: 'Votre agenda est libre.' },
      ],
      playbacks: [{ gate: phrase.promise }],
    });
    await beni.conversation.renderAcknowledgements();
    await beni.conversation.pushToTalk();

    const turn = beni.conversation.pushToTalk();
    await settle();
    const answeredMeanwhile = beni.chatRequests.length === 2;
    const startsMeanwhile = beni.speaker.filter(isSpeakerStart).length;
    phrase.resolve(undefined);
    await turn;

    expect(answeredMeanwhile).toBe(true);
    expect(startsMeanwhile).toBe(1);
    expect(beni.played).toEqual(['Je regarde votre agenda.', 'Votre agenda est libre.']);
    expect(
      beni.speaker.filter((event) => typeof event === 'object' && 'stoppedAtMs' in event),
    ).toEqual([]);
  });

  it('is logged when it cannot play, with no problem shown, and the answer still comes', async () => {
    const beni = setUp({
      chatReplies: [
        callingTool('twake-dav__get_todays_schedule'),
        { ok: true, text: 'Votre agenda est libre.' },
      ],
      playbacks: [{ error: 'ffplay exited with code 1' }],
    });
    await beni.conversation.renderAcknowledgements();

    await askAQuestion(beni);

    expect(beni.played).toEqual(['Je regarde votre agenda.', 'Votre agenda est libre.']);
    expect(problemsOf(beni)).toEqual([]);
    expect(beni.logs).toContainEqual({
      level: 'warn',
      event: 'acknowledgement_failed',
      fields: { reason: 'ffplay exited with code 1' },
    });
    expect(timingsOf(beni)?.acknowledgementMs).toBeNull();
  });

  it('is logged when the speaker throws as it starts, which breaks its contract, and the answer still comes', async () => {
    const beni = setUp({
      chatReplies: [
        callingTool('twake-dav__get_todays_schedule'),
        { ok: true, text: 'Votre agenda est libre.' },
      ],
      playbacks: [{ startError: new Error('spawn ffplay EAGAIN') }],
    });
    await beni.conversation.renderAcknowledgements();

    await askAQuestion(beni);

    expect(beni.played).toEqual(['Votre agenda est libre.']);
    expect(problemsOf(beni)).toEqual([]);
    expect(beni.logs).toContainEqual({
      level: 'warn',
      event: 'acknowledgement_failed',
      fields: { reason: 'spawn ffplay EAGAIN' },
    });
  });

  it('ends the turn as a quit when the presenter quits while Beni says it', async () => {
    const beni = setUp({
      chatReplies: [
        callingTool('twake-dav__get_todays_schedule'),
        { ok: true, text: 'Votre agenda est libre.' },
      ],
      playbacks: [{ quitError: 'ffplay was stopped' }],
    });
    await beni.conversation.renderAcknowledgements();

    await askAQuestion(beni);

    expect(beni.played).toEqual(['Je regarde votre agenda.']);
    expect(problemsOf(beni)).toEqual([]);
    expect(timingsOf(beni)).toBeNull();
    expect(beni.logs).toContainEqual({
      level: 'info',
      event: 'turn_quit',
      fields: { during: 'thinking' },
    });
    expect(beni.logs.map((log) => log.event)).not.toContain('acknowledgement_failed');
  });

  it('is rendered at startup with the first voice that can, showing nothing, then said from memory', async () => {
    const beni = setUp({
      voices: [{ name: 'phonon', error: 'Phonon did not answer' }, { name: 'say' }],
      chatReplies: [
        callingTool('twake-dav__get_todays_schedule'),
        { ok: true, text: 'Votre agenda est libre.' },
      ],
    });

    await beni.conversation.renderAcknowledgements();
    const askedAtStartup = [...beni.voicesAsked];
    const shownAtStartup = [...beni.shown];
    await askAQuestion(beni);

    expect(askedAtStartup.toSorted()).toEqual([
      'phonon',
      'phonon',
      'phonon',
      'phonon',
      'phonon',
      'say',
      'say',
      'say',
      'say',
      'say',
    ]);
    expect(shownAtStartup).toEqual([]);
    expect(beni.logs).toContainEqual({
      level: 'info',
      event: 'acknowledgements_ready',
      fields: { calendar: 'say', mail: 'say', chat: 'say', weather: 'say', web: 'say' },
    });
    expect(beni.voicesAsked.slice(askedAtStartup.length)).toEqual(['phonon', 'say']);
    expect(beni.played).toEqual(['Je regarde votre agenda.', 'Votre agenda est libre.']);
  });

  it('is rendered at startup for the active sources only', async () => {
    const beni = setUp({ sources: ['calendar', 'chat'] });

    await beni.conversation.renderAcknowledgements();

    expect(beni.synthesized.map(({ text }) => text)).toEqual([
      'Je regarde votre agenda.',
      'Je regarde le chat.',
    ]);
    expect(beni.logs).toContainEqual({
      level: 'info',
      event: 'acknowledgements_ready',
      fields: { calendar: 'fake voice', chat: 'fake voice' },
    });
  });

  it('is not said when no voice could render it at startup, which the startup logs', async () => {
    const beni = setUp({
      voices: [{ name: 'phonon', unspeakable: ['Je regarde le chat.'] }],
      chatReplies: [callingTool('twake-chat__get_unread'), { ok: true, text: 'Rien de neuf.' }],
    });

    await beni.conversation.renderAcknowledgements();
    await askAQuestion(beni);

    expect(beni.logs).toContainEqual({
      level: 'info',
      event: 'acknowledgements_ready',
      fields: { calendar: 'phonon', mail: 'phonon', chat: null, weather: 'phonon', web: 'phonon' },
    });
    expect(beni.logs).toContainEqual({
      level: 'warn',
      event: 'acknowledgement_unrendered',
      fields: { source: 'chat', reasons: 'phonon: it cannot speak this text' },
    });
    expect(beni.played).toEqual(['Rien de neuf.']);
    expect(linesOf(beni).map((event) => event.type)).toEqual(['heard', 'answer']);
    expect(problemsOf(beni)).toEqual([]);
  });

  it("is said through the robot with an answer's steps and the audio rendered at startup, then the LEDs show Beni thinking again", async () => {
    const beni = setUp({
      output: 'robot',
      chatReplies: [
        callingTool('twake-dav__get_todays_schedule'),
        { ok: true, text: 'Votre agenda est libre.' },
      ],
    });
    await beni.conversation.renderAcknowledgements();
    const askedAtStartup = beni.voicesAsked.length;

    await askAQuestion(beni);

    expect(beni.timeline.slice(beni.timeline.indexOf('phase thinking'))).toEqual([
      'phase thinking',
      'releaseLeds',
      'say',
      'lightLeds amber',
      'phase speaking',
      'releaseLeds',
      'say',
      'phase idle',
      'turnLedsOff',
    ]);
    expect(beni.said).toEqual(['Je regarde votre agenda.', 'Votre agenda est libre.']);
    expect(beni.played).toEqual(['Je regarde votre agenda.', 'Votre agenda est libre.']);
    expect(beni.voicesAsked.slice(askedAtStartup)).toEqual(['fake voice']);
    expect(linesOf(beni).map((event) => event.type)).toEqual([
      'heard',
      'acknowledgement',
      'answer',
    ]);
    expect(timingsOf(beni)?.acknowledgementMs).toBe(0);
    expect(problemsOf(beni)).toEqual([]);
    expect(beni.logs).toContainEqual({
      level: 'info',
      event: 'acknowledgement',
      fields: { source: 'calendar' },
    });
  });

  it.each([
    {
      robot: { sayError: ROBOT_REFUSES_THE_INTERCOM },
      reason: `the robot did not speak: ${ROBOT_REFUSES_THE_INTERCOM}`,
      answerProblem: `the robot did not speak: ${ROBOT_REFUSES_THE_INTERCOM}`,
    },
    {
      robot: { rendersAudio: false },
      reason: "the robot spoke without Beni's voices",
      answerProblem: ROBOT_WITHOUT_BENI_VOICES,
    },
  ] as const)(
    "is logged when the robot cannot say it, showing only the answer's problem: $reason",
    async ({ robot, reason, answerProblem }) => {
      const beni = setUp({
        output: 'robot',
        robot,
        chatReplies: [
          callingTool('twake-dav__get_todays_schedule'),
          { ok: true, text: 'Votre agenda est libre.' },
        ],
      });
      await beni.conversation.renderAcknowledgements();

      await askAQuestion(beni);

      expect(beni.logs).toContainEqual({
        level: 'warn',
        event: 'acknowledgement_failed',
        fields: { reason },
      });
      expect(problemsOf(beni)).toEqual([
        { type: 'problem', stage: 'robot', message: answerProblem },
      ]);
      expect(timingsOf(beni)?.acknowledgementMs).toBeNull();
    },
  );

  it('hands the eyes back for good when the presenter quits while the robot says it', async () => {
    const beni = setUp({
      output: 'robot',
      robot: { quitWhileSaying: 'Je regarde votre agenda.' },
      chatReplies: [
        callingTool('twake-dav__get_todays_schedule'),
        { ok: true, text: 'Votre agenda est libre.' },
      ],
    });
    await beni.conversation.renderAcknowledgements();

    await askAQuestion(beni);

    expect(beni.timeline.slice(beni.timeline.indexOf('phase thinking'))).toEqual([
      'phase thinking',
      'releaseLeds',
      'say',
      'releaseLedsForGood',
    ]);
    expect(problemsOf(beni)).toEqual([]);
    expect(beni.logs).toContainEqual({
      level: 'info',
      event: 'turn_quit',
      fields: { during: 'thinking' },
    });
    expect(beni.logs.map((log) => log.event)).not.toContain('acknowledgement_failed');
  });
});

/** Lets each fake go on as far as it can, as they all settle without waiting for time. */
function settle(): Promise<void> {
  return new Promise((resolve) => {
    setImmediate(resolve);
  });
}

/**
 * Lets each fake go on until the condition holds, which takes a few turns of the event loop when a
 * fake waits for one of its own.
 */
async function settleUntil(condition: () => boolean): Promise<void> {
  for (let turns = 0; turns < 20 && !condition(); turns += 1) {
    await settle();
  }
  expect(condition(), 'what the test waited for happened').toBe(true);
}

function isSpeakerStart(event: SpeakerEvent): boolean {
  return typeof event === 'object' && 'startedAtMs' in event;
}

/** How much audio has been written to the speaker, or to the robot's speech, in ms. */
function audioWrittenTo(beni: Beni): number {
  return beni.speaker.reduce(
    (total, event) => total + (typeof event === 'object' && 'audioMs' in event ? event.audioMs : 0),
    0,
  );
}

describe('a chat model that fails', () => {
  it('has Beni apologize and shows why, and the question stays out of the session', async () => {
    const beni = setUp({
      questions: ['Qui es-tu ?', 'Et maintenant ?'],
      chatReplies: [
        { ok: false, error: 'the model did not answer within 8 s' },
        { ok: true, text: 'Je suis Beni.' },
      ],
    });

    await askAQuestion(beni);
    await askAQuestion(beni);

    expect(beni.played).toEqual([
      'Désolé, je ne peux pas vous répondre pour le moment.',
      'Je suis Beni.',
    ]);
    expect(problemsOf(beni)).toEqual([
      { type: 'problem', stage: 'thinking', message: 'the model did not answer within 8 s' },
    ]);
    expect(beni.chatRequests[1]).toEqual([
      { role: 'system', content: SYSTEM_MESSAGES.fr },
      { role: 'user', content: 'Et maintenant ?' },
    ]);
    expect(beni.shown.at(-1)).toEqual({ type: 'phase', phase: 'idle' });
  });

  it('has Beni apologize in English in an English session', async () => {
    const beni = setUp({
      language: 'en',
      chatReplies: [{ ok: false, error: '401 Authentication Error' }],
    });

    await askAQuestion(beni);

    expect(beni.played).toEqual(["Sorry, I can't answer right now."]);
  });

  it('counts an answer without words as a failure', async () => {
    const beni = setUp({ chatReplies: [{ ok: true, text: ' … ' }] });

    await askAQuestion(beni);

    expect(beni.played).toEqual(['Désolé, je ne peux pas vous répondre pour le moment.']);
    expect(problemsOf(beni)).toEqual([
      { type: 'problem', stage: 'thinking', message: 'the model answered without words' },
    ]);
  });

  it('has Beni apologize when the brain throws, and the next question gets an answer', async () => {
    const beni = setUp({
      chatReplies: [new Error('socket hang up'), { ok: true, text: 'Je suis Beni.' }],
    });

    await askAQuestion(beni);
    await askAQuestion(beni);

    expect(beni.played).toEqual([
      'Désolé, je ne peux pas vous répondre pour le moment.',
      'Je suis Beni.',
    ]);
    expect(problemsOf(beni)).toEqual([
      { type: 'problem', stage: 'thinking', message: 'socket hang up' },
    ]);
  });
});

describe('a question Beni did not understand', () => {
  it.each(['', '   ', '...'])('says so in French when the transcript is %j', async (text) => {
    const beni = setUp({
      transcription: { ok: true, text, silentInference: null, memoryBroughtBack: null },
    });

    await askAQuestion(beni);

    expect(beni.chatRequests).toEqual([]);
    expect(beni.synthesized).toEqual([
      { text: "Désolé, je n'ai pas compris. Pouvez-vous répéter ?", language: 'fr' },
    ]);
    expect(beni.played).toEqual(["Désolé, je n'ai pas compris. Pouvez-vous répéter ?"]);
  });

  it('says so in English in an English session', async () => {
    const beni = setUp({
      language: 'en',
      transcription: { ok: true, text: '', silentInference: null, memoryBroughtBack: null },
    });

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
      durations: { stop: 40, transcription: 420, thinking: 650, synthesis: 310, playback: 1800 },
    });

    await beni.conversation.pushToTalk();
    beni.clock.advance(2500);
    await beni.conversation.pushToTalk();

    expect(beni.shown).toContainEqual({
      type: 'timings',
      timings: {
        recordingMs: 2500,
        transcriptionMs: 420,
        thinkingMs: 650,
        modelCalls: [{ durationMs: 650 }],
        tools: [],
        synthesis: [{ voice: 'fake voice', durationMs: 310, outcome: 'spoke' }],
        acknowledgementMs: null,
        firstAudioMs: 1420,
      },
    });
  });

  it('rounds them to whole milliseconds', async () => {
    const beni = setUp({
      durations: { stop: 40.2, transcription: 420.4, thinking: 650.4, synthesis: 310.3 },
    });

    await beni.conversation.pushToTalk();
    beni.clock.advance(2500.6);
    await beni.conversation.pushToTalk();

    expect(beni.shown).toContainEqual({
      type: 'timings',
      timings: {
        recordingMs: 2501,
        transcriptionMs: 420,
        thinkingMs: 650,
        modelCalls: [{ durationMs: 650 }],
        tools: [],
        synthesis: [{ voice: 'fake voice', durationMs: 310, outcome: 'spoke' }],
        acknowledgementMs: null,
        firstAudioMs: 1421,
      },
    });
  });

  it('time a failed answer too, and no thinking when Beni did not understand', async () => {
    const failed = setUp({
      chatReplies: [{ ok: false, error: 'HTTP 503' }],
      durations: { thinking: 8000 },
    });
    const notUnderstood = setUp({
      transcription: { ok: true, text: '', silentInference: null, memoryBroughtBack: null },
    });

    await askAQuestion(failed);
    await askAQuestion(notUnderstood);

    expect(timingsOf(failed)?.thinkingMs).toBe(8000);
    expect(timingsOf(notUnderstood)?.thinkingMs).toBeNull();
  });

  it('time each tool call, show the refused ones, and keep the calls of a failed answer', async () => {
    const answered = setUp({
      chatReplies: [
        callingTool('twake-dav__get_todays_schedule'),
        callingTool('twake-dav__create_event'),
        { ok: true, text: 'Rien de prévu.' },
      ],
      durations: { tool: 250 },
    });
    const failed = setUp({
      chatReplies: [callingTool('twake-dav__get_next_event')],
      toolResults: { 'twake-dav__get_next_event': { ok: false, error: 'HTTP 503' } },
      durations: { tool: 5000 },
    });

    await askAQuestion(answered);
    await askAQuestion(failed);

    expect(timingsOf(answered)?.tools).toEqual([
      { tool: 'twake-dav__get_todays_schedule', durationMs: 250, outcome: 'succeeded' },
      { tool: 'twake-dav__create_event', durationMs: 0, outcome: 'refused' },
    ]);
    expect(timingsOf(failed)?.tools).toEqual([
      { tool: 'twake-dav__get_next_event', durationMs: 5000, outcome: 'failed' },
    ]);
  });

  it('time each call to the model, in order, besides the thinking, which includes the tools', async () => {
    const beni = setUp({
      chatReplies: [
        { ...callingTool('twake-dav__get_todays_schedule'), durationMs: 620 },
        { ok: true, text: 'Rien de prévu.', durationMs: 1100 },
      ],
      durations: { tool: 300 },
    });

    await askAQuestion(beni);

    expect(timingsOf(beni)).toMatchObject({
      thinkingMs: 2020,
      modelCalls: [{ durationMs: 620 }, { durationMs: 1100 }],
    });
  });

  it('count a call to the model that fails, with its time until it failed', async () => {
    const beni = setUp({
      chatReplies: [
        { ...callingTool('twake-dav__get_todays_schedule'), durationMs: 620 },
        { ok: false, error: 'the model did not answer within 8 s', durationMs: 8000 },
      ],
    });

    await askAQuestion(beni);

    expect(timingsOf(beni)?.modelCalls).toEqual([{ durationMs: 620 }, { durationMs: 8000 }]);
  });

  it('time no call to the model when Beni did not understand the question', async () => {
    const beni = setUp({
      transcription: { ok: true, text: '', silentInference: null, memoryBroughtBack: null },
    });

    await askAQuestion(beni);

    expect(beni.chatRequests).toEqual([]);
    expect(timingsOf(beni)?.modelCalls).toEqual([]);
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
      timings: {
        recordingMs: 0,
        transcriptionMs: 420,
        thinkingMs: 0,
        modelCalls: [{ durationMs: 0 }],
        tools: [],
        synthesis: [{ voice: 'fake voice', durationMs: 310, outcome: 'spoke' }],
        acknowledgementMs: null,
        firstAudioMs: null,
      },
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
      timings: {
        recordingMs: 0,
        transcriptionMs: 420,
        thinkingMs: 0,
        modelCalls: [{ durationMs: 0 }],
        tools: [],
        synthesis: [{ voice: 'fake voice', durationMs: 310, outcome: 'spoke' }],
        acknowledgementMs: null,
        firstAudioMs: 730,
      },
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

describe('quitting during an answer', () => {
  const QUIT_TURN = { level: 'info', event: 'turn_quit', fields: { during: 'speaking' } };

  it.each(['mac', 'robot'] as const)(
    'ends the turn as a quit before Beni speaks, asking no other voice and showing no problem, on the %s',
    async (output) => {
      const beni = setUp({
        output,
        voices: [
          {
            name: 'gradium',
            steps: [{ atMs: 100, quitError: 'Gradium did not answer: This operation was aborted' }],
          },
          { name: 'say' },
        ],
      });

      await askAQuestion(beni);

      expect(beni.voicesAsked).toEqual(['gradium']);
      expect(problemsOf(beni)).toEqual([]);
      expect(timingsOf(beni)).toBeNull();
      expect(beni.logs).toContainEqual(QUIT_TURN);
      expect(beni.logs.map((log) => log.event)).not.toContain('turn');
    },
  );

  it('ends the turn as a quit once Beni has begun to speak, without calling it a cut', async () => {
    const beni = setUp({
      voices: [
        {
          name: 'gradium',
          steps: [
            { atMs: 100, audioMs: 300 },
            {
              atMs: 600,
              quitError: 'Gradium stopped sending audio: This operation was aborted',
            },
          ],
        },
        { name: 'say' },
      ],
    });

    await askAQuestion(beni);

    expect(beni.voicesAsked).toEqual(['gradium']);
    expect(beni.speaker).toEqual([
      { startedAtMs: 0 },
      { audioMs: 300, atMs: 100 },
      { stoppedAtMs: 600 },
    ]);
    expect(problemsOf(beni)).toEqual([]);
    expect(beni.logs.map((log) => log.event)).not.toContain('voice_cut');
    expect(beni.logs).toContainEqual(QUIT_TURN);
  });

  it("cancels the language model's request under way, and ends the turn as a quit", async () => {
    const beni = setUp({ chatReplies: ['held'] });
    await beni.conversation.pushToTalk();
    const answering = beni.conversation.pushToTalk();
    await settle();

    await beni.conversation.shutdown();
    await answering;

    expect(beni.cancelled).toEqual(['chat model']);
    expect(problemsOf(beni)).toEqual([]);
    expect(beni.logs).toContainEqual({
      level: 'info',
      event: 'turn_quit',
      fields: { during: 'thinking' },
    });
  });

  it('shows nothing of a transcription that the quit aborted, and lets the exit wait for the turn', async () => {
    const transcribing = Promise.withResolvers<undefined>();
    const beni = setUp({
      transcriptionGate: transcribing.promise,
      transcription: { ok: false, error: 'This operation was aborted' },
    });
    await beni.conversation.pushToTalk();
    const answering = beni.conversation.pushToTalk();

    await beni.conversation.shutdown();
    let ended = false;
    const turnEnd = beni.conversation.waitUntilTheTurnEnds().then(() => {
      ended = true;
    });
    await Promise.resolve();
    const endedBeforeTheTranscription = ended;
    transcribing.resolve(undefined);
    await turnEnd;
    await answering;

    expect(endedBeforeTheTranscription).toBe(false);
    expect(beni.voicesAsked).toEqual([]);
    expect(beni.shown.filter((event) => event.type !== 'phase')).toEqual([]);
    expect(beni.logs).toContainEqual({
      level: 'info',
      event: 'turn_quit',
      fields: { during: 'transcribing' },
    });
  });
});

describe('stopping a turn with the talk key', () => {
  it('silences Beni at once as it speaks, cancels the voice, and says that the turn stopped', async () => {
    const beni = setUp({
      transcription: {
        ok: true,
        text: 'Raconte-moi une histoire.',
        silentInference: null,
        memoryBroughtBack: null,
      },
      chatReplies: [{ ok: true, text: 'Il était une fois un robot.' }],
      voices: [
        {
          name: 'gradium',
          steps: [
            { atMs: 100, audioMs: 300 },
            { atMs: 600, pressesTalkKey: true },
            { atMs: 700, audioMs: 300 },
          ],
        },
        { name: 'say' },
      ],
    });

    await askAQuestion(beni);

    expect(beni.speaker).toEqual([
      { startedAtMs: 0 },
      { audioMs: 300, atMs: 100 },
      { stoppedAtMs: 600 },
    ]);
    expect(beni.cancelled).toEqual(['gradium']);
    expect(beni.voicesAsked).toEqual(['gradium']);
    expect(linesOf(beni)).toEqual([
      { type: 'heard', text: 'Raconte-moi une histoire.' },
      { type: 'answer', text: 'Il était une fois un robot.' },
      { type: 'stopped' },
    ]);
    expect(timingsOf(beni)).toBeNull();
    expect(phasesOf(beni).slice(-2)).toEqual(['speaking', 'idle']);
    expect(beni.logs).toContainEqual({
      level: 'info',
      event: 'turn_stopped',
      fields: { during: 'speaking' },
    });
    expect(beni.logs.map((log) => log.event)).not.toContain('voice_cut');
    expect(beni.logs.map((log) => log.event)).not.toContain('turn');
  });

  it('silences the end of the answer, which the voice has given whole', async () => {
    const playing = Promise.withResolvers<undefined>();
    const beni = setUp({ playbacks: [{ gate: playing.promise }] });

    await askThenStop(beni);

    expect(beni.speaker.at(-1)).toEqual({ stoppedAtMs: 0 });
    expect(problemsOf(beni)).toEqual([]);
    expect(linesOf(beni).at(-1)).toEqual({ type: 'stopped' });
    expect(phasesOf(beni).at(-1)).toBe('idle');
  });

  it('keeps the answer in the history once Beni has begun to say it, and only then', async () => {
    const phrase = Promise.withResolvers<undefined>();
    const story = Promise.withResolvers<undefined>();
    const beni = setUp({
      questions: ["Qu'est-ce que j'ai à l'agenda ?", 'Raconte-moi une histoire.', 'Et ensuite ?'],
      chatReplies: [
        callingTool('twake-dav__get_todays_schedule'),
        { ok: true, text: 'Votre agenda est libre.' },
        { ok: true, text: 'Il était une fois un robot.' },
        { ok: true, text: 'Il parla.' },
      ],
      playbacks: [{ gate: phrase.promise }, { gate: story.promise }],
    });
    await beni.conversation.renderAcknowledgements();

    // Stopped while Beni says the phrase, once the brain has answered, then while it says the
    // story.
    await askThenStop(beni);
    await askThenStop(beni);
    await askAQuestion(beni);

    expect(beni.chatRequests.at(-1)).toEqual([
      { role: 'system', content: SYSTEM_MESSAGES.fr },
      { role: 'user', content: 'Raconte-moi une histoire.' },
      { role: 'assistant', content: 'Il était une fois un robot.', toolCalls: [] },
      { role: 'user', content: 'Et ensuite ?' },
    ]);
  });

  it("cancels the language model's request while Beni thinks, and says nothing", async () => {
    const beni = setUp({ chatReplies: ['held'] });

    await askThenStop(beni);

    expect(beni.cancelled).toEqual(['chat model']);
    expect(beni.voicesAsked).toEqual([]);
    expect(problemsOf(beni)).toEqual([]);
    expect(linesOf(beni).map((event) => event.type)).toEqual(['heard', 'stopped']);
    expect(phasesOf(beni).slice(-2)).toEqual(['thinking', 'idle']);
    expect(beni.logs).toContainEqual({
      level: 'info',
      event: 'turn_stopped',
      fields: { during: 'thinking' },
    });
  });

  it('ends the turn at once during a tool call, which runs to its end unheeded, and sends no other', async () => {
    const tool = Promise.withResolvers<undefined>();
    const beni = setUp({
      chatReplies: [
        {
          ok: true,
          text: '',
          toolCalls: [
            { id: 'call-1', name: 'twake-dav__get_todays_schedule', arguments: '{}' },
            { id: 'call-2', name: 'twake-mail__list_mailboxes', arguments: '{}' },
          ],
        },
        { ok: true, text: 'Votre agenda est libre.' },
      ],
      toolGate: tool.promise,
    });

    await askThenStop(beni);
    const endedBeforeTheTool = phasesOf(beni).at(-1) === 'idle';
    tool.resolve(undefined);
    await settle();

    expect(endedBeforeTheTool).toBe(true);
    expect(beni.toolsDone).toEqual(['get_todays_schedule']);
    expect(beni.toolCalls.map(({ tool: name }) => name)).toEqual(['get_todays_schedule']);
    expect(beni.chatRequests).toHaveLength(1);
    expect(beni.voicesAsked).toEqual([]);
    expect(linesOf(beni).map((event) => event.type)).toEqual(['heard', 'stopped']);
  });

  it('ends the turn at once during the transcription, whose result goes unheeded', async () => {
    const transcription = Promise.withResolvers<undefined>();
    const beni = setUp({ transcriptionGate: transcription.promise });

    await askThenStop(beni);
    const endedBeforeTheTranscription = phasesOf(beni).at(-1) === 'idle';
    transcription.resolve(undefined);
    await settle();

    expect(endedBeforeTheTranscription).toBe(true);
    expect(beni.chatRequests).toEqual([]);
    expect(linesOf(beni)).toEqual([{ type: 'stopped' }]);
    expect(beni.logs).toContainEqual({
      level: 'info',
      event: 'turn_stopped',
      fields: { during: 'transcribing' },
    });
  });

  it('silences the phrase that Beni says while it reads Twake, and the answer never comes', async () => {
    const phrase = Promise.withResolvers<undefined>();
    const beni = setUp({
      chatReplies: [
        callingTool('twake-dav__get_todays_schedule'),
        { ok: true, text: 'Votre agenda est libre.' },
      ],
      playbacks: [{ gate: phrase.promise }],
    });
    await beni.conversation.renderAcknowledgements();

    await askThenStop(beni);

    expect(beni.played).toEqual(['Je regarde votre agenda.']);
    expect(beni.speaker.at(-1)).toEqual({ stoppedAtMs: 0 });
    expect(linesOf(beni).map((event) => event.type)).toEqual([
      'heard',
      'acknowledgement',
      'stopped',
    ]);
    expect(beni.logs.map((log) => log.event)).not.toContain('acknowledgement_failed');
    expect(beni.logs).toContainEqual({
      level: 'info',
      event: 'turn_stopped',
      fields: { during: 'thinking' },
    });
  });

  it("cancels the robot's speech, then turns its LEDs off, without waiting for the body's answer", async () => {
    const beni = setUp({
      output: 'robot',
      questions: ['Raconte-moi une histoire.', 'Et ensuite ?'],
      chatReplies: [
        { ok: true, text: 'Il était une fois un robot.' },
        { ok: true, text: 'Il parla.' },
      ],
      robot: { stopWhileSaying: 'Il était une fois un robot.' },
    });

    await askAQuestion(beni);
    const stoppedTurn = speakingTimelineOf(beni);
    await askAQuestion(beni);

    expect(stoppedTurn).toEqual([
      'phase speaking',
      'releaseLeds',
      'say',
      'cancelSpeech',
      'speech cancelled',
      'phase idle',
      'turnLedsOff',
    ]);
    expect(problemsOf(beni)).toEqual([]);
    expect(linesOf(beni).map((event) => event.type)).toEqual([
      'heard',
      'answer',
      'stopped',
      'heard',
      'answer',
    ]);
    expect(beni.logs).toContainEqual({
      level: 'info',
      event: 'turn_stopped',
      fields: { during: 'speaking' },
    });
    // The next press listened, and the brain read the stopped answer back.
    expect(beni.said).toEqual(['Il était une fois un robot.', 'Il parla.']);
    expect(beni.chatRequests.at(-1)).toEqual([
      { role: 'system', content: SYSTEM_MESSAGES.fr },
      { role: 'user', content: 'Raconte-moi une histoire.' },
      { role: 'assistant', content: 'Il était une fois un robot.', toolCalls: [] },
      { role: 'user', content: 'Et ensuite ?' },
    ]);
  });

  it("cancels the robot's phrase, and leaves its LEDs off rather than amber", async () => {
    const beni = setUp({
      output: 'robot',
      chatReplies: [
        callingTool('twake-dav__get_todays_schedule'),
        { ok: true, text: 'Votre agenda est libre.' },
      ],
      robot: { stopWhileSaying: 'Je regarde votre agenda.' },
    });
    await beni.conversation.renderAcknowledgements();

    await askAQuestion(beni);

    expect(beni.timeline.slice(beni.timeline.indexOf('phase thinking'))).toEqual([
      'phase thinking',
      'releaseLeds',
      'say',
      'cancelSpeech',
      'speech cancelled',
      'phase idle',
      'turnLedsOff',
    ]);
    expect(beni.said).toEqual(['Je regarde votre agenda.']);
    expect(beni.logs.map((log) => log.event)).not.toContain('acknowledgement_failed');
    expect(problemsOf(beni)).toEqual([]);
    expect(linesOf(beni).at(-1)).toEqual({ type: 'stopped' });
    expect(beni.logs).toContainEqual({
      level: 'info',
      event: 'turn_stopped',
      fields: { during: 'thinking' },
    });
  });

  it('asks the robot to cancel nothing while Beni only thinks, and turns its LEDs off', async () => {
    const beni = setUp({ output: 'robot', chatReplies: ['held'] });

    await askThenStop(beni);

    expect(beni.timeline.slice(beni.timeline.indexOf('phase thinking'))).toEqual([
      'phase thinking',
      'phase idle',
      'turnLedsOff',
    ]);
    expect(problemsOf(beni)).toEqual([]);
    expect(linesOf(beni).at(-1)).toEqual({ type: 'stopped' });
    expect(beni.logs).toContainEqual({
      level: 'info',
      event: 'turn_stopped',
      fields: { during: 'thinking' },
    });
  });

  it('asks the robot to cancel nothing during the transcription, and turns its LEDs off', async () => {
    const transcription = Promise.withResolvers<undefined>();
    const beni = setUp({ output: 'robot', transcriptionGate: transcription.promise });

    await askThenStop(beni);
    transcription.resolve(undefined);
    await settle();

    expect(beni.timeline.slice(beni.timeline.indexOf('phase transcribing'))).toEqual([
      'phase transcribing',
      'lightLeds amber',
      'phase idle',
      'turnLedsOff',
    ]);
    expect(problemsOf(beni)).toEqual([]);
    expect(linesOf(beni)).toEqual([{ type: 'stopped' }]);
    expect(beni.logs).toContainEqual({
      level: 'info',
      event: 'turn_stopped',
      fields: { during: 'transcribing' },
    });
  });

  it('listens at the next press of the talk key', async () => {
    const beni = setUp({
      voices: [
        {
          name: 'gradium',
          steps: [
            { atMs: 100, audioMs: 300 },
            { atMs: 600, pressesTalkKey: true },
          ],
        },
      ],
    });
    await askAQuestion(beni);

    await beni.conversation.pushToTalk();

    expect(beni.microphone).toEqual(['start', 'stop', 'start']);
    expect(phasesOf(beni).slice(-2)).toEqual(['opening', 'listening']);
  });
});

describe('keeping the voices warm', () => {
  it('is asked of each voice that has something to warm, as soon as the microphone is open', async () => {
    const beni = setUp({
      voices: [
        { name: 'phonon', keepWarm: { ok: true } },
        { name: 'gradium' },
        { name: 'local voice', keepWarm: { ok: true } },
      ],
    });

    await beni.conversation.pushToTalk();

    expect(beni.voiceKeepWarmRequests).toEqual([
      { voice: 'phonon', microphone: ['start'] },
      { voice: 'local voice', microphone: ['start'] },
    ]);
  });

  it('is not asked for when the microphone cannot start', async () => {
    const beni = setUp({
      microphoneError: 'the microphone sent no audio',
      voices: [{ name: 'phonon', keepWarm: { ok: true } }],
    });

    await beni.conversation.pushToTalk();

    expect(beni.voiceKeepWarmRequests).toEqual([]);
  });

  it('delays nothing when a voice does not answer', async () => {
    const beni = setUp({
      voices: [{ name: 'phonon', keepWarm: 'no answer' }],
      durations: { transcription: 420, synthesis: 310 },
    });

    await askAQuestion(beni);

    expect(beni.played).toEqual(['Bonjour Beni']);
    expect(beni.shown).toContainEqual({
      type: 'timings',
      timings: {
        recordingMs: 0,
        transcriptionMs: 420,
        thinkingMs: 0,
        modelCalls: [{ durationMs: 0 }],
        tools: [],
        synthesis: [{ voice: 'phonon', durationMs: 310, outcome: 'spoke' }],
        acknowledgementMs: null,
        firstAudioMs: 730,
      },
    });
  });

  it("is logged with the voice's name when it fails, and the turn goes on", async () => {
    const beni = setUp({
      voices: [
        { name: 'phonon', keepWarm: { ok: false, error: 'Phonon refused the request: HTTP 503' } },
      ],
    });

    await askAQuestion(beni);

    expect(beni.logs).toContainEqual({
      level: 'warn',
      event: 'voice_keep_warm_failed',
      fields: { voice: 'phonon', message: 'Phonon refused the request: HTTP 503' },
    });
    expect(beni.played).toEqual(['Bonjour Beni']);
  });
});

describe("keeping Twake Chat's mentions warm", () => {
  const KEEP_WARM_CALL = {
    server: 'twake-chat',
    tool: 'get_mentions',
    args: {},
    timeoutMs: 15_000,
  };

  it('is asked of Twake Chat each time the microphone opens, with 15 s to answer', async () => {
    const beni = setUp();

    await askAQuestion(beni);
    await beni.conversation.pushToTalk();

    expect(beni.brainKeepWarmRequests).toEqual([
      { ...KEEP_WARM_CALL, microphone: ['start'] },
      { ...KEEP_WARM_CALL, microphone: ['start', 'stop', 'start'] },
    ]);
    expect(beni.toolCalls).toEqual([]);
  });

  it('is not asked for when the microphone cannot start', async () => {
    const beni = setUp({ microphoneError: 'the microphone sent no audio' });

    await beni.conversation.pushToTalk();

    expect(beni.brainKeepWarmRequests).toEqual([]);
  });

  it('is not asked of Twake Chat once its server no longer says that get_mentions only reads', async () => {
    const beni = setUp({
      chatTools: CHAT_CATALOGUE.map((tool) =>
        tool.name === 'get_mentions' ? { ...tool, readOnly: false } : tool,
      ),
    });

    await beni.conversation.pushToTalk();

    expect(beni.brainKeepWarmRequests).toEqual([]);
  });

  it('is not asked of Twake Chat when the chat is not an active source', async () => {
    const beni = setUp({ sources: ['calendar', 'mail'] });

    await beni.conversation.keepTheBrainWarm();
    await askAQuestion(beni);

    expect(beni.brainKeepWarmRequests).toEqual([]);
    expect(beni.logs.map(({ event }) => event)).not.toContain('brain_keep_warm_failed');
  });

  it('delays nothing when Twake Chat does not answer', async () => {
    const beni = setUp({
      brainKeepWarm: 'no answer',
      durations: { transcription: 420, synthesis: 310 },
    });

    await askAQuestion(beni);

    expect(beni.played).toEqual(['Bonjour Beni']);
    expect(beni.shown).toContainEqual({
      type: 'timings',
      timings: {
        recordingMs: 0,
        transcriptionMs: 420,
        thinkingMs: 0,
        modelCalls: [{ durationMs: 0 }],
        tools: [],
        synthesis: [{ voice: 'fake voice', durationMs: 310, outcome: 'spoke' }],
        acknowledgementMs: null,
        firstAudioMs: 730,
      },
    });
  });

  it('is asked for at startup too, where a failure is only logged', async () => {
    const beni = setUp({ brainKeepWarm: { ok: false, error: 'it did not answer within 15 s' } });

    await beni.conversation.keepTheBrainWarm();

    expect(beni.brainKeepWarmRequests).toEqual([{ ...KEEP_WARM_CALL, microphone: [] }]);
    expect(beni.logs).toEqual([
      {
        level: 'warn',
        event: 'brain_keep_warm_failed',
        fields: { message: 'twake-chat get_mentions: it did not answer within 15 s' },
      },
    ]);
  });

  it('does not stop the startup when the brain throws, as no brain should', async () => {
    const beni = setUp({ brainKeepWarm: new Error('the server went away') });

    await beni.conversation.keepTheBrainWarm();

    expect(beni.logs).toEqual([
      {
        level: 'warn',
        event: 'brain_keep_warm_failed',
        fields: { message: 'the server went away' },
      },
    ]);
  });

  it('is no failure when the quit cuts it', async () => {
    const keepWarm = Promise.withResolvers<ToolResult>();
    const beni = setUp({ brainKeepWarm: keepWarm.promise });

    await beni.conversation.pushToTalk();
    await beni.conversation.shutdown();
    keepWarm.resolve({ ok: false, error: 'Connection closed' });
    await settle();

    expect(beni.brainKeepWarmRequests).toHaveLength(1);
    expect(beni.logs.filter(({ event }) => event === 'brain_keep_warm_failed')).toEqual([]);
  });

  it('is logged when it fails, and the turn goes on', async () => {
    const beni = setUp({ brainKeepWarm: { ok: false, error: 'it did not answer within 15 s' } });

    await askAQuestion(beni);

    expect(beni.logs).toContainEqual({
      level: 'warn',
      event: 'brain_keep_warm_failed',
      fields: { message: 'twake-chat get_mentions: it did not answer within 15 s' },
    });
    expect(beni.played).toEqual(['Bonjour Beni']);
  });
});

describe('the robot output target', () => {
  it('speaks through the robot, with LEDs for each phase', async () => {
    const beni = setUp({
      output: 'robot',
      transcription: {
        ok: true,
        text: 'Quelle heure est-il ?',
        silentInference: null,
        memoryBroughtBack: null,
      },
    });

    await askAQuestion(beni);

    expect(beni.timeline).toEqual([
      'phase opening',
      'phase listening',
      'lightLeds blue',
      'phase transcribing',
      'lightLeds amber',
      'phase thinking',
      'phase speaking',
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

  it('reports in the terminal that a robot that refused the intercom did not speak', async () => {
    const beni = setUp({ output: 'robot', robot: { sayError: ROBOT_REFUSES_THE_INTERCOM } });

    await askAQuestion(beni);

    expect(beni.played).toEqual([]);
    expect(problemsOf(beni)).toEqual([
      {
        type: 'problem',
        stage: 'robot',
        message: `the robot did not speak: ${ROBOT_REFUSES_THE_INTERCOM}`,
      },
    ]);
    expect(beni.timeline.slice(-3)).toEqual(['say', 'phase idle', 'turnLedsOff']);
  });

  it("reports a robot that speaks without Beni's voices", async () => {
    const beni = setUp({ output: 'robot', robot: { rendersAudio: false } });

    await askAQuestion(beni);

    expect(problemsOf(beni)).toEqual([
      { type: 'problem', stage: 'robot', message: ROBOT_WITHOUT_BENI_VOICES },
    ]);
  });

  it("reports only that the robot spoke without Beni's voices, when its body also answers that the speech was cut", async () => {
    // nebi's body cannot say so: it renders the audio first, and only playing it can be cut.
    const beni = setUp({
      output: 'robot',
      transcription: {
        ok: true,
        text: 'Quelle heure est-il ?',
        silentInference: null,
        memoryBroughtBack: null,
      },
      robot: { rendersAudio: false, cutsTheSpeechOf: 'Quelle heure est-il ?' },
    });

    await askAQuestion(beni);

    expect(problemsOf(beni)).toEqual([
      { type: 'problem', stage: 'robot', message: ROBOT_WITHOUT_BENI_VOICES },
    ]);
  });

  it("reports in the terminal a speech cut on the robot before its end, and keeps the time of its first audio, which is when the audio was handed to the robot's body", async () => {
    const beni = setUp({
      output: 'robot',
      transcription: {
        ok: true,
        text: 'Quelle heure est-il ?',
        silentInference: null,
        memoryBroughtBack: null,
      },
      durations: { stop: 40, transcription: 420, thinking: 650, synthesis: 310, playback: 1800 },
      robot: { cutsTheSpeechOf: 'Quelle heure est-il ?' },
    });

    await beni.conversation.pushToTalk();
    beni.clock.advance(2500);
    await beni.conversation.pushToTalk();

    expect(problemsOf(beni)).toEqual([
      { type: 'problem', stage: 'robot', message: SPEECH_CUT_ON_THE_ROBOT },
    ]);
    expect(beni.logs).toContainEqual({
      level: 'warn',
      event: 'problem',
      fields: { stage: 'robot', message: SPEECH_CUT_ON_THE_ROBOT },
    });
    // The first audio is counted as the body gets the audio, not as the robot plays it.
    expect(timingsOf(beni)).toMatchObject({
      synthesis: [{ voice: 'fake voice', durationMs: 310, outcome: 'spoke' }],
      firstAudioMs: 1420,
    });
    expect(logsOf(beni, 'turn').at(0)?.fields).toMatchObject({
      voice: 'fake voice',
      firstAudioMs: 1420,
    });
    expect(beni.timeline.slice(-3)).toEqual(['say', 'phase idle', 'turnLedsOff']);
  });

  it('times the synthesis the body renders, and the first audio from the end of the question', async () => {
    const beni = setUp({
      output: 'robot',
      durations: { stop: 40, transcription: 420, thinking: 650, synthesis: 310, playback: 1800 },
    });

    await beni.conversation.pushToTalk();
    beni.clock.advance(2500);
    await beni.conversation.pushToTalk();

    expect(beni.shown).toContainEqual({
      type: 'timings',
      timings: {
        recordingMs: 2500,
        transcriptionMs: 420,
        thinkingMs: 650,
        modelCalls: [{ durationMs: 650 }],
        tools: [],
        synthesis: [{ voice: 'fake voice', durationMs: 310, outcome: 'spoke' }],
        acknowledgementMs: null,
        firstAudioMs: 1420,
      },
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

  it('transcribes without waiting for the LEDs, then gives the robot the turn in order', async () => {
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
      'phase thinking',
      'phase speaking',
      'lightLeds amber',
      'releaseLeds',
      'say',
      'phase idle',
      'turnLedsOff',
    ]);
  });

  it('hands the eyes back to the robot for good on exit, the last thing that Beni asks of them', async () => {
    const beni = setUp({ output: 'robot' });

    await beni.conversation.pushToTalk();
    await beni.conversation.shutdown();

    expect(beni.timeline.slice(-2)).toEqual(['lightLeds blue', 'releaseLedsForGood']);
    expect(beni.microphone).toEqual(['start', 'discard']);
  });

  it('hands the eyes back for good even when it never started, as when the startup refuses', async () => {
    const beni = setUp({ output: 'robot' });

    await beni.conversation.shutdown();

    expect(beni.timeline).toEqual(['releaseLedsForGood']);
  });

  it('logs the hand-back that fails on exit, and still ends', async () => {
    const beni = setUp({ output: 'robot', robot: { ledError: 'HTTP 503' } });

    await beni.conversation.shutdown();

    expect(beni.logs).toContainEqual({
      level: 'warn',
      event: 'leds_failed',
      fields: { leds: 'released', message: 'HTTP 503' },
    });
  });

  it('asks nothing of the Mac output on exit, which has no eyes', async () => {
    const beni = setUp({ output: 'mac' });

    await beni.conversation.shutdown();

    expect(beni.timeline).toEqual([]);
  });
});

/**
 * The steps of a voice that sends so many pieces of 0.3 s of audio, one every 2 s from 0.1 s after
 * the request, as a stuck server that still streams.
 */
function makeSlowSteps(pieces: number): FakeStep[] {
  return Array.from({ length: pieces }, (_, index) => ({
    atMs: 100 + index * 2_000,
    audioMs: 300,
  }));
}

/** Why a voice before the last of the chain is cut, once the robot's first 10 s are over. */
const SHARE_TAKEN = 'took more than the 10 s that the robot gives the voices before the last';

describe("the robot's voices, within their 14 s budget", () => {
  it('cut a first voice that takes more than its share, skip the next, and leave the last one the time to speak', async () => {
    const beni = setUp({
      output: 'robot',
      voices: [
        { name: 'phonon', steps: makeSlowSteps(7) },
        { name: 'gradium' },
        { name: 'say', durationMs: 1_500 },
      ],
    });

    await askAQuestion(beni);

    expect(beni.voicesAsked).toEqual(['phonon', 'say']);
    expect(beni.cancelled).toEqual(['phonon']);
    expect(beni.played).toEqual(['Bonjour Beni']);
    expect(timingsOf(beni)?.synthesis).toEqual([
      { voice: 'phonon', durationMs: 10_100, outcome: 'failed' },
      { voice: 'say', durationMs: 1_500, outcome: 'spoke' },
    ]);
    expect(problemsOf(beni)).toEqual([
      { type: 'problem', stage: 'synthesis', message: `phonon: ${SHARE_TAKEN}` },
    ]);
    expect(beni.logs).toContainEqual({
      level: 'warn',
      event: 'voice_skipped',
      fields: { voice: 'gradium' },
    });
  });

  it('cut a voice before the last at the end of the first 10 s, however late it was asked', async () => {
    const beni = setUp({
      output: 'robot',
      voices: [
        { name: 'phonon', durationMs: 3_000, error: 'Phonon did not answer' },
        { name: 'gradium', steps: makeSlowSteps(5) },
        { name: 'say', durationMs: 1_500 },
      ],
    });

    await askAQuestion(beni);

    expect(beni.cancelled).toEqual(['gradium']);
    expect(timingsOf(beni)?.synthesis).toEqual([
      { voice: 'phonon', durationMs: 3_000, outcome: 'failed' },
      { voice: 'gradium', durationMs: 8_100, outcome: 'failed' },
      { voice: 'say', durationMs: 1_500, outcome: 'spoke' },
    ]);
    expect(problemsOf(beni)).toEqual([
      { type: 'problem', stage: 'synthesis', message: 'phonon: Phonon did not answer' },
      { type: 'problem', stage: 'synthesis', message: `gradium: ${SHARE_TAKEN}` },
    ]);
  });

  it("hand the body the last voice's audio within 14 s, even after the voice before overran its share", async () => {
    const beni = setUp({
      output: 'robot',
      voices: [
        {
          name: 'gradium',
          steps: [1_900, 3_900, 5_900, 7_900, 9_900, 11_900].map((atMs) => ({
            atMs,
            audioMs: 300,
          })),
        },
        { name: 'say', durationMs: 2_000 },
      ],
    });

    await askAQuestion(beni);

    expect(beni.played).toEqual(['Bonjour Beni']);
    expect(timingsOf(beni)?.firstAudioMs).toBe(13_900);
  });

  it('give a chain of one voice the whole budget', async () => {
    const beni = setUp({
      output: 'robot',
      voices: [{ name: 'phonon', steps: makeSlowSteps(7) }],
    });

    await askAQuestion(beni);

    expect(beni.cancelled).toEqual([]);
    expect(problemsOf(beni)).toEqual([]);
    expect(timingsOf(beni)?.synthesis).toEqual([
      { voice: 'phonon', durationMs: 12_100, outcome: 'spoke' },
    ]);
  });

  it('cut the last voice too at the end of the budget, as Beni gives up', async () => {
    const beni = setUp({
      output: 'robot',
      voices: [{ name: 'phonon', steps: makeSlowSteps(9) }],
    });

    await askAQuestion(beni);

    expect(beni.cancelled).toEqual(['phonon']);
    expect(beni.played).toEqual([]);
    expect(timingsOf(beni)?.synthesis).toEqual([
      { voice: 'phonon', durationMs: 14_100, outcome: 'failed' },
    ]);
    expect(problemsOf(beni).map((event) => event.type === 'problem' && event.message)).toContain(
      "phonon: took more than the robot's 14 s",
    );
  });
});

/** What the terminal says when the robot's speaker could not take Beni's voice. */
const ROBOT_SPEAKER_HELD_ELSEWHERE = 'Another cockpit tab is talking';

describe("the robot output target, with a speaker of its own: Beni's voice as it renders", () => {
  it('speaks through the robot as the voice renders, with LEDs for each phase, and has the body say nothing', async () => {
    const beni = setUp({
      output: 'robot',
      robot: { speaker: {} },
      transcription: {
        ok: true,
        text: 'Quelle heure est-il ?',
        silentInference: null,
        memoryBroughtBack: null,
      },
    });

    await askAQuestion(beni);

    expect(beni.timeline).toEqual([
      'phase opening',
      'phase listening',
      'lightLeds blue',
      'phase transcribing',
      'lightLeds amber',
      'phase thinking',
      'phase speaking',
      'releaseLeds',
      'speech',
      'phase idle',
      'turnLedsOff',
    ]);
    expect(beni.said).toEqual([]);
    expect(beni.synthesized).toEqual([{ text: 'Quelle heure est-il ?', language: 'fr' }]);
    expect(beni.played).toEqual(['Quelle heure est-il ?']);
    expect(beni.speaker).toEqual([{ startedAtMs: 0 }, { audioMs: 105, atMs: 0 }, 'finished']);
    expect(problemsOf(beni)).toEqual([]);
  });

  it("hands the voice's audio to the speaker in pieces as it comes, then says that it is whole", async () => {
    const beni = setUp({
      output: 'robot',
      robot: { speaker: {} },
      voices: [{ name: 'gradium', pieces: 3 }],
    });

    await askAQuestion(beni);

    expect(beni.speaker).toEqual([{ startedAtMs: 0 }, { audioMs: 60, atMs: 0 }, 'finished']);
    expect(beni.played).toEqual(['Bonjour Beni']);
  });

  it('starts the speech with the request, before the voice gives any audio, so that the robot is asked for nothing yet', async () => {
    const beni = setUp({
      output: 'robot',
      robot: { speaker: {} },
      voices: [{ name: 'gradium', steps: [{ atMs: 100, audioMs: 300 }] }],
    });

    await askAQuestion(beni);

    expect(beni.speaker).toEqual([{ startedAtMs: 0 }, { audioMs: 300, atMs: 100 }, 'finished']);
  });

  it('sends audio once 0.25 s of it has come, and the rest as it comes', async () => {
    const beni = setUp({
      output: 'robot',
      robot: { speaker: {} },
      voices: [
        {
          name: 'gradium',
          steps: [
            { atMs: 100, audioMs: 100 },
            { atMs: 200, audioMs: 100 },
            { atMs: 300, audioMs: 100 },
            { atMs: 400, audioMs: 900 },
          ],
        },
      ],
    });

    await askAQuestion(beni);

    expect(beni.speaker).toEqual([
      { startedAtMs: 0 },
      { audioMs: 300, atMs: 300 },
      { audioMs: 900, atMs: 400 },
      'finished',
    ]);
    expect(timingsOf(beni)?.synthesis).toEqual([
      { voice: 'gradium', durationMs: 400, outcome: 'spoke' },
    ]);
    expect(timingsOf(beni)?.firstAudioMs).toBe(300);
  });

  it('sends an audio shorter than 0.25 s once the voice is done', async () => {
    const beni = setUp({
      output: 'robot',
      robot: { speaker: {} },
      voices: [
        {
          name: 'gradium',
          steps: [
            { atMs: 100, audioMs: 100 },
            { atMs: 200, audioMs: 100 },
          ],
        },
      ],
    });

    await askAQuestion(beni);

    expect(beni.speaker).toEqual([{ startedAtMs: 0 }, { audioMs: 200, atMs: 200 }, 'finished']);
    expect(timingsOf(beni)?.firstAudioMs).toBe(200);
  });

  it('counts the first audio to the first frame that goes to the robot, which is once it has taken its speaker', async () => {
    const beni = setUp({
      output: 'robot',
      robot: { speaker: { takeMs: 40 } },
      durations: { stop: 40, transcription: 420, thinking: 650, synthesis: 310, playback: 1800 },
    });

    await beni.conversation.pushToTalk();
    beni.clock.advance(2500);
    await beni.conversation.pushToTalk();

    // The first piece is written 1,420 ms after the end of the question, the first frame 40 ms later.
    expect(timingsOf(beni)).toEqual({
      recordingMs: 2500,
      transcriptionMs: 420,
      thinkingMs: 650,
      modelCalls: [{ durationMs: 650 }],
      tools: [],
      synthesis: [{ voice: 'fake voice', durationMs: 310, outcome: 'spoke' }],
      acknowledgementMs: null,
      firstAudioMs: 1460,
    });
    expect(logsOf(beni, 'turn').at(0)?.fields).toMatchObject({ firstAudioMs: 1460 });
  });

  it('stops the speech unheard when a voice fails before 0.25 s, and starts one for the next voice', async () => {
    const beni = setUp({
      output: 'robot',
      robot: { speaker: {} },
      voices: [
        {
          name: 'gradium',
          steps: [
            { atMs: 100, audioMs: 100 },
            { atMs: 2_100, error: 'Gradium sent nothing for 2 s' },
          ],
        },
        { name: 'say', durationMs: 300 },
      ],
    });

    await askAQuestion(beni);

    expect(beni.voicesAsked).toEqual(['gradium', 'say']);
    expect(beni.played).toEqual(['Bonjour Beni']);
    expect(beni.speaker).toEqual([
      { startedAtMs: 0 },
      { stoppedAtMs: 2_100 },
      { startedAtMs: 2_100 },
      { audioMs: 60, atMs: 2_400 },
      'finished',
    ]);
    expect(problemsOf(beni)).toEqual([
      { type: 'problem', stage: 'synthesis', message: 'gradium: Gradium sent nothing for 2 s' },
    ]);
    expect(timingsOf(beni)?.synthesis).toEqual([
      { voice: 'gradium', durationMs: 2_100, outcome: 'failed' },
      { voice: 'say', durationMs: 300, outcome: 'spoke' },
    ]);
  });

  it('has the next voice speak when a voice fails after its first piece went, but before the robot took its first frame', async () => {
    const beni = setUp({
      output: 'robot',
      robot: { speaker: { takeMs: 50 } },
      voices: [
        {
          name: 'gradium',
          steps: [
            { atMs: 100, audioMs: 300 },
            { atMs: 120, error: 'Gradium sent nothing for 2 s' },
          ],
        },
        { name: 'say', durationMs: 300 },
      ],
    });

    await askAQuestion(beni);

    expect(beni.voicesAsked).toEqual(['gradium', 'say']);
    expect(beni.played).toEqual(['Bonjour Beni']);
    expect(beni.speaker).toEqual([
      { startedAtMs: 0 },
      { audioMs: 300, atMs: 100 },
      { stoppedAtMs: 120 },
      { startedAtMs: 120 },
      { audioMs: 60, atMs: 420 },
      'finished',
    ]);
    expect(problemsOf(beni)).toEqual([
      { type: 'problem', stage: 'synthesis', message: 'gradium: Gradium sent nothing for 2 s' },
    ]);
    expect(timingsOf(beni)?.synthesis).toEqual([
      { voice: 'gradium', durationMs: 120, outcome: 'failed' },
      { voice: 'say', durationMs: 300, outcome: 'spoke' },
    ]);
  });

  it("cuts Beni's voice when it fails once the first frame has gone, and asks no other voice", async () => {
    const beni = setUp({
      output: 'robot',
      robot: { speaker: {} },
      voices: [
        {
          name: 'gradium',
          steps: [
            { atMs: 100, audioMs: 300 },
            { atMs: 2_100, error: 'Gradium sent nothing for 2 s' },
          ],
        },
        { name: 'say' },
      ],
    });

    await askAQuestion(beni);

    expect(beni.voicesAsked).toEqual(['gradium']);
    expect(beni.speaker).toEqual([
      { startedAtMs: 0 },
      { audioMs: 300, atMs: 100 },
      { stoppedAtMs: 2_100 },
    ]);
    expect(beni.shown).toContainEqual({ type: 'answer', text: 'Bonjour Beni' });
    expect(problemsOf(beni)).toEqual([
      {
        type: 'problem',
        stage: 'synthesis',
        message: "Beni's voice was cut, as gradium failed: Gradium sent nothing for 2 s",
      },
    ]);
    expect(timingsOf(beni)?.synthesis).toEqual([
      { voice: 'gradium', durationMs: 2_100, outcome: 'cut' },
    ]);
    expect(timingsOf(beni)?.firstAudioMs).toBe(100);
    expect(beni.logs).toContainEqual({
      level: 'warn',
      event: 'voice_cut',
      fields: {
        voice: 'gradium',
        synthesisMs: 2_100,
        cutAfterMs: 2_000,
        reason: 'Gradium sent nothing for 2 s',
      },
    });
  });

  it('counts the cut voice to the first frame as well, which it cut after', async () => {
    const beni = setUp({
      output: 'robot',
      robot: { speaker: { takeMs: 50 } },
      voices: [
        {
          name: 'gradium',
          steps: [
            { atMs: 100, audioMs: 300 },
            { atMs: 2_100, error: 'Gradium sent nothing for 2 s' },
          ],
        },
      ],
    });

    await askAQuestion(beni);

    expect(timingsOf(beni)?.firstAudioMs).toBe(150);
    expect(beni.logs).toContainEqual({
      level: 'warn',
      event: 'voice_cut',
      fields: {
        voice: 'gradium',
        synthesisMs: 2_100,
        cutAfterMs: 1_950,
        reason: 'Gradium sent nothing for 2 s',
      },
    });
  });

  it('leaves the answer in the terminal when every voice fails, and shows why', async () => {
    const beni = setUp({
      output: 'robot',
      robot: { speaker: {} },
      voices: [
        { name: 'gradium', error: 'Gradium refused the request: HTTP 401', durationMs: 120 },
        { name: 'say', error: 'say is not available', durationMs: 30 },
      ],
    });

    await askAQuestion(beni);

    expect(beni.played).toEqual([]);
    expect(beni.shown).toContainEqual({ type: 'answer', text: 'Bonjour Beni' });
    expect(problemsOf(beni)).toEqual([
      {
        type: 'problem',
        stage: 'synthesis',
        message: 'gradium: Gradium refused the request: HTTP 401',
      },
      { type: 'problem', stage: 'synthesis', message: 'say: say is not available' },
    ]);
    expect(timingsOf(beni)?.firstAudioMs).toBeNull();
    expect(phasesOf(beni).at(-1)).toBe('idle');
  });

  it('says why the robot did not speak when it refuses its speaker, and asks no other voice', async () => {
    const beni = setUp({
      output: 'robot',
      robot: { speaker: {} },
      playbacks: [{ error: ROBOT_SPEAKER_HELD_ELSEWHERE }],
      voices: [{ name: 'gradium' }, { name: 'say' }],
    });

    await askAQuestion(beni);

    expect(beni.voicesAsked).toEqual(['gradium']);
    expect(beni.played).toEqual(['Bonjour Beni']);
    expect(problemsOf(beni)).toEqual([
      {
        type: 'problem',
        stage: 'robot',
        message: `the robot did not speak: ${ROBOT_SPEAKER_HELD_ELSEWHERE}`,
      },
    ]);
    expect(timingsOf(beni)?.synthesis).toEqual([
      { voice: 'gradium', durationMs: 0, outcome: 'spoke' },
    ]);
    expect(timingsOf(beni)?.firstAudioMs).toBeNull();
    expect(beni.timeline.slice(-3)).toEqual(['speech', 'phase idle', 'turnLedsOff']);
  });

  it('reports in the terminal a speech cut on the robot before its end, and keeps the time of its first frame', async () => {
    const beni = setUp({
      output: 'robot',
      robot: { speaker: { takeMs: 40, cutsTheSpeechOf: 'Quelle heure est-il ?' } },
      transcription: {
        ok: true,
        text: 'Quelle heure est-il ?',
        silentInference: null,
        memoryBroughtBack: null,
      },
      durations: { stop: 40, transcription: 420, thinking: 650, synthesis: 310, playback: 1800 },
    });

    await beni.conversation.pushToTalk();
    beni.clock.advance(2500);
    await beni.conversation.pushToTalk();

    expect(problemsOf(beni)).toEqual([
      { type: 'problem', stage: 'robot', message: SPEECH_CUT_ON_THE_ROBOT },
    ]);
    expect(beni.logs).toContainEqual({
      level: 'warn',
      event: 'problem',
      fields: { stage: 'robot', message: SPEECH_CUT_ON_THE_ROBOT },
    });
    expect(timingsOf(beni)).toMatchObject({
      synthesis: [{ voice: 'fake voice', durationMs: 310, outcome: 'spoke' }],
      firstAudioMs: 1460,
    });
    expect(beni.timeline.slice(-3)).toEqual(['speech', 'phase idle', 'turnLedsOff']);
  });

  it("goes on when the LEDs fail, and says Beni's voice anyway", async () => {
    const beni = setUp({
      output: 'robot',
      robot: { speaker: {}, ledError: 'HTTP 400' },
    });

    await askAQuestion(beni);

    expect(beni.played).toEqual(['Bonjour Beni']);
    expect(beni.logs).toContainEqual({
      level: 'warn',
      event: 'leds_failed',
      fields: { leds: 'blue', message: 'HTTP 400' },
    });
  });

  it('gives the robot the turn in order: the LED changes in flight go before the first of the voice, which is asked meanwhile', async () => {
    let openLeds = (): void => undefined;
    const leds = new Promise<void>((resolve) => {
      openLeds = resolve;
    });
    const beni = setUp({ output: 'robot', robot: { speaker: {}, ledsGate: () => leds } });

    await beni.conversation.pushToTalk();
    const answering = beni.conversation.pushToTalk();
    await new Promise(setImmediate);
    const whileTheLedsHang = {
      transcribed: beni.transcribed.length,
      voicesAsked: [...beni.voicesAsked],
      audioWritten: audioWrittenTo(beni),
    };
    openLeds();
    await answering;

    expect(whileTheLedsHang).toEqual({
      transcribed: 1,
      voicesAsked: ['fake voice'],
      audioWritten: 0,
    });
    expect(beni.played).toEqual(['Bonjour Beni']);
    expect(beni.timeline).toEqual([
      'phase opening',
      'phase listening',
      'lightLeds blue',
      'phase transcribing',
      'phase thinking',
      'phase speaking',
      'lightLeds amber',
      'releaseLeds',
      'speech',
      'phase idle',
      'turnLedsOff',
    ]);
  });

  it('asks the voice as soon as the answer is known, and keeps its first sound from the robot until the LEDs are released', async () => {
    const release = Promise.withResolvers<undefined>();
    const beni = setUp({
      output: 'robot',
      robot: {
        speaker: {},
        ledsGate: (command) => (command === 'releaseLeds' ? release.promise : Promise.resolve()),
      },
    });

    await beni.conversation.pushToTalk();
    const answering = beni.conversation.pushToTalk();
    await settle();
    const whileTheReleaseHangs = {
      voicesAsked: [...beni.voicesAsked],
      audioWritten: audioWrittenTo(beni),
      timeline: beni.timeline.slice(beni.timeline.indexOf('phase speaking')),
    };
    release.resolve(undefined);
    await answering;

    expect(whileTheReleaseHangs).toEqual({
      voicesAsked: ['fake voice'],
      audioWritten: 0,
      timeline: ['phase speaking', 'releaseLeds'],
    });
    expect(audioWrittenTo(beni)).toBeGreaterThan(0);
    expect(beni.played).toEqual(['Bonjour Beni']);
    expect(problemsOf(beni)).toEqual([]);
  });

  it('writes the pieces that came while the LEDs were released to the speech once they are, all of them, and the speech is said to its end', async () => {
    const release = Promise.withResolvers<undefined>();
    const beni = setUp({
      output: 'robot',
      robot: {
        speaker: { takeMs: 40 },
        ledsGate: (command) => (command === 'releaseLeds' ? release.promise : Promise.resolve()),
      },
      voices: [
        {
          name: 'gradium',
          steps: [
            { atMs: 100, audioMs: 300 },
            { atMs: 200, audioMs: 300 },
            { atMs: 300, audioMs: 300 },
          ],
        },
      ],
    });

    await beni.conversation.pushToTalk();
    const answering = beni.conversation.pushToTalk();
    await settle();
    const writtenWhileTheReleaseHangs = audioWrittenTo(beni);
    release.resolve(undefined);
    await answering;

    expect(writtenWhileTheReleaseHangs).toBe(0);
    // The voice rendered its three pieces by 300 ms, and the speech got them together as the LEDs
    // were released, in the order they came.
    expect(beni.speaker).toEqual([{ startedAtMs: 0 }, { audioMs: 900, atMs: 300 }, 'finished']);
    expect(timingsOf(beni)).toMatchObject({
      synthesis: [{ voice: 'gradium', outcome: 'spoke' }],
    });
    expect(problemsOf(beni)).toEqual([]);
  });
});

describe("the robot's voices with a speaker of its own: no budget and no limit on the whole", () => {
  it('lets a voice take longer than the 14 s that the body is given, as the robot says what has come', async () => {
    const beni = setUp({
      output: 'robot',
      robot: { speaker: {} },
      voices: [{ name: 'phonon', steps: makeSlowSteps(9) }],
    });

    await askAQuestion(beni);

    expect(beni.cancelled).toEqual([]);
    expect(problemsOf(beni)).toEqual([]);
    expect(timingsOf(beni)?.synthesis).toEqual([
      { voice: 'phonon', durationMs: 16_100, outcome: 'spoke' },
    ]);
    expect(timingsOf(beni)?.firstAudioMs).toBe(100);
  });

  it('asks only the first voice, whatever its share would have been, as no time is shared', async () => {
    const beni = setUp({
      output: 'robot',
      robot: { speaker: {} },
      voices: [
        { name: 'phonon', steps: makeSlowSteps(7) },
        { name: 'gradium' },
        { name: 'say', durationMs: 1_500 },
      ],
    });

    await askAQuestion(beni);

    expect(beni.voicesAsked).toEqual(['phonon']);
    expect(beni.cancelled).toEqual([]);
    expect(problemsOf(beni)).toEqual([]);
  });
});

describe("the robot's speaker: stopping the turn", () => {
  it('stops the speech as the voice renders, which cancels the voice, and turns the LEDs off once the robot is quiet', async () => {
    const quiet = Promise.withResolvers<undefined>();
    const beni = setUp({
      output: 'robot',
      robot: { speaker: { stopGate: quiet.promise } },
      transcription: {
        ok: true,
        text: 'Raconte-moi une histoire.',
        silentInference: null,
        memoryBroughtBack: null,
      },
      chatReplies: [{ ok: true, text: 'Il était une fois un robot.' }],
      voices: [
        {
          name: 'gradium',
          steps: [
            { atMs: 100, audioMs: 300 },
            { atMs: 600, pressesTalkKey: true },
            { atMs: 700, audioMs: 300 },
          ],
        },
        { name: 'say' },
      ],
    });

    await beni.conversation.pushToTalk();
    const answering = beni.conversation.pushToTalk();
    await settle();
    const whileTheRobotIsNotQuiet = speakingTimelineOf(beni);
    quiet.resolve(undefined);
    await answering;

    expect(whileTheRobotIsNotQuiet).toEqual(['phase speaking', 'releaseLeds', 'speech']);
    expect(speakingTimelineOf(beni)).toEqual([
      'phase speaking',
      'releaseLeds',
      'speech',
      'speech stopped',
      'phase idle',
      'turnLedsOff',
    ]);
    expect(beni.speaker).toEqual([
      { startedAtMs: 0 },
      { audioMs: 300, atMs: 100 },
      { stoppedAtMs: 600 },
    ]);
    expect(beni.cancelled).toEqual(['gradium']);
    expect(beni.voicesAsked).toEqual(['gradium']);
    expect(linesOf(beni)).toEqual([
      { type: 'heard', text: 'Raconte-moi une histoire.' },
      { type: 'answer', text: 'Il était une fois un robot.' },
      { type: 'stopped' },
    ]);
    expect(timingsOf(beni)).toBeNull();
    expect(problemsOf(beni)).toEqual([]);
    expect(logsOf(beni, 'turn_stopped')).toEqual([turnStoppedDuring('speaking')]);
    expect(logsOf(beni, 'voice_cut')).toEqual([]);
    expect(beni.timeline).not.toContain('cancelSpeech');
  });

  it('stops what the robot still says of an answer that the voice has given whole', async () => {
    const playing = Promise.withResolvers<undefined>();
    const beni = setUp({
      output: 'robot',
      robot: { speaker: {} },
      playbacks: [{ gate: playing.promise }],
    });

    await askThenStop(beni);

    expect(beni.speaker.at(-1)).toEqual({ stoppedAtMs: 0 });
    expect(speakingTimelineOf(beni)).toEqual([
      'phase speaking',
      'releaseLeds',
      'speech',
      'phase idle',
      'turnLedsOff',
    ]);
    expect(problemsOf(beni)).toEqual([]);
    expect(linesOf(beni).at(-1)).toEqual({ type: 'stopped' });
    expect(timingsOf(beni)).toBeNull();
    expect(beni.timeline).not.toContain('cancelSpeech');
  });

  it('sends the speech no audio when the presenter stops the turn while the LED changes are still in flight, though the voice was asked', async () => {
    let openLeds = (): void => undefined;
    const leds = new Promise<void>((resolve) => {
      openLeds = resolve;
    });
    const beni = setUp({ output: 'robot', robot: { speaker: {}, ledsGate: () => leds } });

    await beni.conversation.pushToTalk();
    const answering = beni.conversation.pushToTalk();
    await settle();
    await beni.conversation.pushToTalk();
    openLeds();
    await answering;

    expect(beni.voicesAsked).toEqual(['fake voice']);
    expect(audioWrittenTo(beni)).toBe(0);
    expect(beni.speaker.at(-1)).toEqual({ stoppedAtMs: 0 });
    expect(beni.speaker).not.toContain('finished');
    expect(beni.played).toEqual([]);
    expect(problemsOf(beni)).toEqual([]);
    expect(linesOf(beni).at(-1)).toEqual({ type: 'stopped' });
  });

  it('ends the turn as a quit once the robot has begun to speak, without calling it a cut', async () => {
    const beni = setUp({
      output: 'robot',
      robot: { speaker: {} },
      voices: [
        {
          name: 'gradium',
          steps: [
            { atMs: 100, audioMs: 300 },
            { atMs: 600, quitError: 'Gradium stopped sending audio: This operation was aborted' },
          ],
        },
        { name: 'say' },
      ],
    });

    await askAQuestion(beni);

    expect(beni.voicesAsked).toEqual(['gradium']);
    expect(beni.speaker).toEqual([
      { startedAtMs: 0 },
      { audioMs: 300, atMs: 100 },
      { stoppedAtMs: 600 },
    ]);
    expect(problemsOf(beni)).toEqual([]);
    expect(logsOf(beni, 'voice_cut')).toEqual([]);
    expect(logsOf(beni, 'turn_quit')).toEqual([
      { level: 'info', event: 'turn_quit', fields: { during: 'speaking' } },
    ]);
  });
});

describe("the robot's speaker: what Beni says while it reads Twake", () => {
  it('is written whole to the speaker, whose first frame times it, then the LEDs show Beni thinking again, and the answer goes through the speaker too', async () => {
    const beni = setUp({
      output: 'robot',
      robot: { speaker: { takeMs: 40 } },
      chatReplies: [
        callingTool('twake-dav__get_todays_schedule'),
        { ok: true, text: 'Votre agenda est libre.' },
      ],
    });
    await beni.conversation.renderAcknowledgements();
    const askedAtStartup = beni.voicesAsked.length;

    await askAQuestion(beni);

    expect(beni.timeline.slice(beni.timeline.indexOf('phase thinking'))).toEqual([
      'phase thinking',
      'releaseLeds',
      'speech',
      'lightLeds amber',
      'phase speaking',
      'releaseLeds',
      'speech',
      'phase idle',
      'turnLedsOff',
    ]);
    expect(beni.said).toEqual([]);
    expect(beni.played).toEqual(['Je regarde votre agenda.', 'Votre agenda est libre.']);
    expect(beni.speaker.filter(isSpeakerStart)).toHaveLength(2);
    expect(beni.voicesAsked.slice(askedAtStartup)).toEqual(['fake voice']);
    expect(linesOf(beni).map((event) => event.type)).toEqual([
      'heard',
      'acknowledgement',
      'answer',
    ]);
    expect(timingsOf(beni)?.acknowledgementMs).toBe(40);
    expect(problemsOf(beni)).toEqual([]);
    expect(beni.logs).toContainEqual({
      level: 'info',
      event: 'acknowledgement',
      fields: { source: 'calendar' },
    });
  });

  it("is logged when the robot's speaker refuses it, and the answer still comes, through the speaker", async () => {
    const beni = setUp({
      output: 'robot',
      robot: { speaker: {} },
      playbacks: [{ error: ROBOT_SPEAKER_HELD_ELSEWHERE }],
      chatReplies: [
        callingTool('twake-dav__get_todays_schedule'),
        { ok: true, text: 'Votre agenda est libre.' },
      ],
    });
    await beni.conversation.renderAcknowledgements();

    await askAQuestion(beni);

    expect(beni.logs).toContainEqual({
      level: 'warn',
      event: 'acknowledgement_failed',
      fields: { reason: `the robot did not speak: ${ROBOT_SPEAKER_HELD_ELSEWHERE}` },
    });
    expect(timingsOf(beni)?.acknowledgementMs).toBeNull();
    expect(problemsOf(beni)).toEqual([]);
    expect(beni.played.at(-1)).toBe('Votre agenda est libre.');
    // The phrase is shown as it is said, whether the robot could say it or not.
    expect(linesOf(beni).map((event) => event.type)).toEqual([
      'heard',
      'acknowledgement',
      'answer',
    ]);
  });

  it('stops the phrase when the presenter stops the turn, and leaves the LEDs off rather than amber, as the answer never comes', async () => {
    const phrase = Promise.withResolvers<undefined>();
    const beni = setUp({
      output: 'robot',
      robot: { speaker: {} },
      chatReplies: [
        callingTool('twake-dav__get_todays_schedule'),
        { ok: true, text: 'Votre agenda est libre.' },
      ],
      playbacks: [{ gate: phrase.promise }],
    });
    await beni.conversation.renderAcknowledgements();

    await askThenStop(beni);

    expect(beni.timeline.slice(beni.timeline.indexOf('phase thinking'))).toEqual([
      'phase thinking',
      'releaseLeds',
      'speech',
      'phase idle',
      'turnLedsOff',
    ]);
    expect(beni.speaker.at(-1)).toEqual({ stoppedAtMs: 0 });
    expect(beni.played).toEqual(['Je regarde votre agenda.']);
    expect(linesOf(beni).map((event) => event.type)).toEqual([
      'heard',
      'acknowledgement',
      'stopped',
    ]);
    expect(logsOf(beni, 'acknowledgement_failed')).toEqual([]);
    expect(logsOf(beni, 'turn_stopped')).toEqual([turnStoppedDuring('thinking')]);
    expect(problemsOf(beni)).toEqual([]);
  });

  it('hands the eyes back for good when the presenter quits while the robot says it', async () => {
    const beni = setUp({
      output: 'robot',
      robot: { speaker: {} },
      chatReplies: [
        callingTool('twake-dav__get_todays_schedule'),
        { ok: true, text: 'Votre agenda est libre.' },
      ],
      playbacks: [{ quitError: 'ffplay was stopped' }],
    });
    await beni.conversation.renderAcknowledgements();

    await askAQuestion(beni);

    expect(beni.timeline.slice(beni.timeline.indexOf('phase thinking'))).toEqual([
      'phase thinking',
      'releaseLeds',
      'speech',
      'releaseLedsForGood',
    ]);
    expect(problemsOf(beni)).toEqual([]);
    expect(logsOf(beni, 'turn_quit')).toEqual([
      { level: 'info', event: 'turn_quit', fields: { during: 'thinking' } },
    ]);
    expect(logsOf(beni, 'acknowledgement_failed')).toEqual([]);
  });
});

describe("the robot's speaker: Beni's own voice saying its name", () => {
  /** An answer that names Beni, as the persona lets Beni do when it says who it is. */
  const NAMING_ANSWER = 'Je suis Beni, votre assistant vocal.';

  it.each([
    { microphone: "Mac's", listensThroughTheRobot: false, answer: NAMING_ANSWER },
    {
      microphone: "robot's, which covers every answer",
      listensThroughTheRobot: true,
      answer: 'Il était une fois un robot.',
    },
  ])(
    'does not stop the speech for the wake phrase that the $microphone microphone hears as the robot says it, from its first piece to its end',
    async ({ listensThroughTheRobot, answer }) => {
      const playing = Promise.withResolvers<undefined>();
      const beni = setUp({
        output: 'robot',
        robot: { speaker: {} },
        listensThroughTheRobot,
        wakeWord: {},
        chatReplies: [{ ok: true, text: answer }],
        playbacks: [{ gate: playing.promise }],
      });
      await wakeBeniAndAsk(beni);

      beni.hear(PHRASE_END);
      await settle();
      const whileSaying = phasesOf(beni).at(-1);
      playing.resolve(undefined);
      await beni.conversation.waitUntilTheTurnEnds();

      expect(whileSaying).toBe('speaking');
      expect(beni.wakeDetected.frames).toEqual([3000, PHRASE_END_SAMPLE]);
      expect(
        beni.speaker.filter((event) => typeof event === 'object' && 'stoppedAtMs' in event),
      ).toEqual([]);
      expect(logsOf(beni, 'turn_stopped')).toEqual([]);
      expect(linesOf(beni).map((event) => event.type)).toEqual(['heard', 'answer']);
      expect(timingsOf(beni)).not.toBeNull();
    },
  );

  it("stops the speech for the wake phrase that the Mac's microphone hears as the robot says an answer that does not name Beni", async () => {
    const playing = Promise.withResolvers<undefined>();
    const beni = setUp({
      output: 'robot',
      robot: { speaker: {} },
      wakeWord: {},
      chatReplies: [{ ok: true, text: 'Il est midi.' }],
      playbacks: [{ gate: playing.promise }],
    });
    await wakeBeniAndAsk(beni);

    beni.hear(PHRASE_END);
    await settle();
    await beni.conversation.waitUntilTheTurnEnds();

    expect(beni.speaker.at(-1)).toEqual({ stoppedAtMs: 0 });
    expect(logsOf(beni, 'turn_stopped')).toEqual([turnStoppedDuring('speaking')]);
    expect(problemsOf(beni)).toEqual([]);
  });

  it("hears the microphone again a second after the end of the speech, which is the own-name guard's margin", async () => {
    const beni = setUp({
      output: 'robot',
      robot: { speaker: {} },
      wakeWord: {},
      chatReplies: [{ ok: true, text: NAMING_ANSWER }],
      durations: { playback: 2000 },
    });
    await wakeBeniAndAsk(beni);
    await beni.conversation.waitUntilTheTurnEnds();

    beni.hear(PHRASE_END);
    await settle();
    const rightAfter = phasesOf(beni).at(-1);
    beni.clock.advance(NAME_MARGIN_MS - 1);
    beni.hear(PHRASE_END);
    await settle();
    const justBeforeTheNameMargin = phasesOf(beni).at(-1);
    beni.clock.advance(1);
    beni.hear(PHRASE_END);
    await settle();

    expect([rightAfter, justBeforeTheNameMargin]).toEqual(['waiting', 'waiting']);
    expect(phasesOf(beni).at(-1)).toBe('listening');
    expect(beni.wakeDetected.frames).toEqual([3000, PHRASE_END_SAMPLE, PHRASE_END_SAMPLE]);
  });
});

describe("the robot's speaker: follow-ups", () => {
  it('opens the window 300 ms after the end of the speech, as the speaker reckons it, with the LEDs blue', async () => {
    const beni = setUp({
      ...ROBOT_LISTENING_FOR_FOLLOW_UPS,
      robot: { speaker: {} },
      questions: ['Quelle heure est-il ?'],
      durations: { playback: 1500 },
    });
    await wakeBeniAndAsk(beni);
    await settleUntilAnswered(beni, 1);

    beni.clock.advance(299);
    await settle();
    const justBeforeTheEnd = phasesOf(beni).at(-1);
    beni.clock.advance(1);
    await settle();

    expect(justBeforeTheEnd).toBe('speaking');
    expect(phasesOf(beni).at(-1)).toBe('following-up');
    expect(speakingTimelineOf(beni)).toEqual([
      'phase speaking',
      'releaseLeds',
      'speech',
      'phase following-up',
      'lightLeds blue',
    ]);
    expect(logsOf(beni, 'follow_up_opened')).toHaveLength(1);
    expect(problemsOf(beni)).toEqual([]);
  });

  it('has the question hear from its first frame a voice that begins as the 300 ms end', async () => {
    const beni = setUp({
      ...ROBOT_LISTENING_FOR_FOLLOW_UPS,
      robot: { speaker: {} },
      listensThroughTheRobot: true,
      questions: ['Quelle heure est-il ?', 'Et demain ?'],
    });
    await wakeBeniAndAsk(beni);
    await settleUntilAnswered(beni, 1);

    beni.clock.advance(300);
    await settle();
    beni.hear(...speechFrames(2), ...END_OF_QUESTION);
    await settle();
    await settleUntilAnswered(beni, 2);

    expect(beni.transcribed.map(({ wav }) => framesOfTheWav(wav)).at(-1)).toEqual([
      ...speechFrameSamples(2),
      ...END_OF_QUESTION_SAMPLES,
    ]);
    expect(windowEndsOf(beni)).toEqual([{ how: 'question', windowMs: 0 }]);
    expect(beni.played).toEqual(['Quelle heure est-il ?', 'Et demain ?']);
  });

  it.each([
    [
      "the robot's speaker refuses to take the voice",
      { playbacks: [{ error: ROBOT_SPEAKER_HELD_ELSEWHERE }] },
    ],
    [
      'the speech is cut on the robot before its end, as a newer speech or a cancel does',
      { robot: { speaker: { cutsTheSpeechOf: 'Quelle heure est-il ?' } } },
    ],
    [
      'the voice fails once the first frame has gone, which cuts it',
      {
        voices: [
          {
            name: 'gradium',
            steps: [
              { atMs: 100, audioMs: 300 },
              { atMs: 2_100, error: 'Gradium sent nothing for 2 s' },
            ],
          },
        ],
      },
    ],
  ] as const)(
    'opens none when %s, as the robot did not say the answer to its end',
    async (_description, script) => {
      const beni = setUp({
        ...ROBOT_LISTENING_FOR_FOLLOW_UPS,
        robot: { speaker: {} },
        questions: ['Quelle heure est-il ?'],
        ...script,
      });

      await wakeBeniAndAsk(beni);
      await beni.conversation.waitUntilTheTurnEnds();
      await settle();

      expect(logsOf(beni, 'turn')).toHaveLength(1);
      expect(problemsOf(beni)).not.toEqual([]);
      expect(phasesOf(beni).at(-1)).toBe('waiting');
      expect(beni.timeline.slice(-2)).toEqual(['phase waiting', 'lightLeds soft-white']);
      expect(logsOf(beni, 'follow_up_opened')).toEqual([]);
      expect(beni.clock.callsToCome).toBe(0);
    },
  );
});

describe("the robot's speaker: the listening cue", () => {
  /** The stops that the robot's speaker was asked for, whatever speech they came for. */
  function stopsOf(beni: Beni): SpeakerEvent[] {
    return beni.speaker.filter((event) => typeof event === 'object' && 'stoppedAtMs' in event);
  }

  it('is written whole to the speaker, with its LEDs blue from the wake-up through the cue: nothing is released', async () => {
    const beni = setUp({
      output: 'robot',
      robot: { speaker: {} },
      wakeWord: {},
      listeningCue: true,
    });

    await beginTheCue(beni);

    expect(beni.timeline).toEqual([
      'phase opening',
      'phase waiting',
      'lightLeds soft-white',
      'phase listening',
      'lightLeds blue',
      'phase cueing',
      'speech',
    ]);
    expect(beni.said).toEqual([]);
    expect(beni.played).toEqual([LISTENING_CUES.fr]);
    expect(logsOf(beni, 'listening_cue')).toEqual([
      { level: 'info', event: 'listening_cue', fields: { outcome: 'said' } },
    ]);
    expect(problemsOf(beni)).toEqual([]);
  });

  it("opens the window 100 ms after the end of the speech, as the speaker reckons it, when the Mac's microphone hears the robot", async () => {
    const beni = setUp({
      output: 'robot',
      robot: { speaker: {} },
      wakeWord: {},
      listeningCue: true,
      questions: ['Quelle heure est-il ?'],
      durations: { playback: 1500 },
    });
    await beginTheCue(beni);

    beni.hear(makeFrame(12));
    beni.clock.advance(CUE_ECHO_WAIT_MS - 1);
    beni.hear(makeFrame(13));
    await settle();
    const justBeforeTheEnd = { phase: phasesOf(beni).at(-1), questions: beni.detected.questions };
    beni.clock.advance(1);
    beni.hear(makeFrame(21), ...END_OF_QUESTION);
    await settle();
    await beni.conversation.waitUntilTheTurnEnds();

    expect(justBeforeTheEnd).toEqual({ phase: 'cueing', questions: 1 });
    expect(beni.transcribed.map(({ wav }) => framesOfTheWav(wav))).toEqual([
      [21, ...END_OF_QUESTION_SAMPLES],
    ]);
    expect(beni.played).toEqual([LISTENING_CUES.fr, 'Quelle heure est-il ?']);
  });

  it('is cut by Enter as the robot says it: the speech stops at once, the LEDs stay blue, and the question begins at once', async () => {
    const saying = Promise.withResolvers<undefined>();
    const beni = setUp({
      output: 'robot',
      robot: { speaker: {} },
      wakeWord: {},
      listeningCue: true,
      questions: ['Quelle heure est-il ?'],
      playbacks: [{ gate: saying.promise }],
    });
    await beginTheCue(beni);

    await beni.conversation.pushToTalk();
    await settle();
    const afterEnter = { phase: phasesOf(beni).at(-1), stops: stopsOf(beni) };
    beni.hear(makeFrame(21), ...END_OF_QUESTION);
    await settle();
    await beni.conversation.waitUntilTheTurnEnds();
    await settle();

    expect(afterEnter).toEqual({ phase: 'listening', stops: [{ stoppedAtMs: 0 }] });
    expect(
      beni.timeline.slice(
        beni.timeline.indexOf('phase cueing'),
        beni.timeline.indexOf('phase transcribing'),
      ),
    ).toEqual(['phase cueing', 'speech', 'phase listening', 'lightLeds blue']);
    expect(beni.transcribed.map(({ wav }) => framesOfTheWav(wav))).toEqual([
      [21, ...END_OF_QUESTION_SAMPLES],
    ]);
    expect(beni.timeline).not.toContain('cancelSpeech');
    expect(logsOf(beni, 'listening_cue')).toEqual([]);
    expect(problemsOf(beni)).toEqual([]);
  });

  it.each([
    [
      "the robot's speaker refuses it",
      { playbacks: [{ error: ROBOT_SPEAKER_HELD_ELSEWHERE }] },
      ROBOT_SPEAKER_HELD_ELSEWHERE,
    ],
    [
      'the speech is cut on the robot before its end',
      { robot: { speaker: { cutsTheSpeechOf: LISTENING_CUES.fr } } },
      "the robot's voice was cut before its end",
    ],
  ] as const)(
    'is logged as failed, with why, when %s, with the LEDs still blue',
    async (_description, script, reason) => {
      const beni = setUp({
        output: 'robot',
        robot: { speaker: {} },
        wakeWord: {},
        listeningCue: true,
        ...script,
      });

      await beginTheCue(beni);

      expect(logsOf(beni, 'listening_cue')).toEqual([
        { level: 'warn', event: 'listening_cue', fields: { outcome: 'failed', reason } },
      ]);
      expect(beni.timeline.slice(-3)).toEqual(['lightLeds blue', 'phase cueing', 'speech']);
      expect(problemsOf(beni)).toEqual([]);
    },
  );

  it("covers the robot's own microphone as it says the cue, as it does for any utterance: the wake phrase that comes then, with hands-free listening muted and turned back on, wakes nobody, nor one that comes within a second of the end", async () => {
    const saying = Promise.withResolvers<undefined>();
    const beni = setUp({
      output: 'robot',
      robot: { speaker: {} },
      listensThroughTheRobot: true,
      wakeWord: {},
      listeningCue: true,
      playbacks: [{ gate: saying.promise }],
    });
    await beginTheCue(beni);
    await beni.conversation.muteOrUnmute();
    await beni.conversation.muteOrUnmute();

    beni.hear(PHRASE_END);
    await settle();
    const whileTheRobotSaysIt = phasesOf(beni).at(-1);
    saying.resolve(undefined);
    await settle();
    beni.clock.advance(NAME_MARGIN_MS - 1);
    beni.hear(PHRASE_END);
    await settle();
    const justBeforeTheNameMargin = phasesOf(beni).at(-1);
    beni.clock.advance(1);
    beni.hear(PHRASE_END);
    await settle();

    expect([whileTheRobotSaysIt, justBeforeTheNameMargin]).toEqual(['waiting', 'waiting']);
    expect(phasesOf(beni).at(-1)).toBe('listening');
  });
});

describe('phases', () => {
  it('go from idle through listening, transcribing, thinking and speaking, back to idle', async () => {
    const beni = setUp();

    await askAQuestion(beni);

    expect(phasesOf(beni)).toEqual([
      'opening',
      'listening',
      'transcribing',
      'thinking',
      'speaking',
      'idle',
    ]);
  });

  it('skip thinking when Beni did not understand', async () => {
    const beni = setUp({
      transcription: { ok: true, text: '', silentInference: null, memoryBroughtBack: null },
    });

    await askAQuestion(beni);

    expect(phasesOf(beni)).toEqual(['opening', 'listening', 'transcribing', 'speaking', 'idle']);
  });
});

function phasesOf(beni: Beni): string[] {
  return beni.shown.flatMap((event) => (event.type === 'phase' ? [event.phase] : []));
}

describe('the voice chain', () => {
  it('speaks with its first voice, and asks no other', async () => {
    const beni = setUp({
      voices: [
        { name: 'gradium', durationMs: 2300 },
        { name: 'say', durationMs: 300 },
      ],
    });

    await askAQuestion(beni);

    expect(beni.voicesAsked).toEqual(['gradium']);
    expect(beni.played).toEqual(['Bonjour Beni']);
    expect(problemsOf(beni)).toEqual([]);
    expect(timingsOf(beni)?.synthesis).toEqual([
      { voice: 'gradium', durationMs: 2300, outcome: 'spoke' },
    ]);
  });

  it('has the next voice say the same answer when one fails, and shows why', async () => {
    const beni = setUp({
      voices: [
        { name: 'gradium', error: 'Gradium did not answer within 10 s', durationMs: 10_000 },
        { name: 'say', durationMs: 300 },
      ],
    });

    await askAQuestion(beni);

    expect(beni.voicesAsked).toEqual(['gradium', 'say']);
    expect(beni.synthesized).toEqual([
      { text: 'Bonjour Beni', language: 'fr' },
      { text: 'Bonjour Beni', language: 'fr' },
    ]);
    expect(beni.played).toEqual(['Bonjour Beni']);
    expect(problemsOf(beni)).toEqual([
      {
        type: 'problem',
        stage: 'synthesis',
        message: 'gradium: Gradium did not answer within 10 s',
      },
    ]);
    expect(timingsOf(beni)).toEqual({
      recordingMs: 0,
      transcriptionMs: 0,
      thinkingMs: 0,
      modelCalls: [{ durationMs: 0 }],
      tools: [],
      synthesis: [
        { voice: 'gradium', durationMs: 10_000, outcome: 'failed' },
        { voice: 'say', durationMs: 300, outcome: 'spoke' },
      ],
      acknowledgementMs: null,
      firstAudioMs: 10_300,
    });
  });

  it.each(['mac', 'robot'] as const)(
    'plays the whole answer on the %s when its voice gives the audio in pieces',
    async (output) => {
      const beni = setUp({ output, voices: [{ name: 'gradium', pieces: 3 }] });

      await askAQuestion(beni);

      expect(beni.played).toEqual(['Bonjour Beni']);
    },
  );

  it("hands the voice's audio to the Mac's speaker, then says that it is whole", async () => {
    const beni = setUp({ voices: [{ name: 'gradium', pieces: 3 }] });

    await askAQuestion(beni);

    expect(beni.speaker).toEqual([{ startedAtMs: 0 }, { audioMs: 60, atMs: 0 }, 'finished']);
  });

  it('starts the speaker with the request, before the voice gives any audio', async () => {
    const beni = setUp({ voices: [{ name: 'gradium', steps: [{ atMs: 100, audioMs: 300 }] }] });

    await askAQuestion(beni);

    expect(beni.speaker).toEqual([{ startedAtMs: 0 }, { audioMs: 300, atMs: 100 }, 'finished']);
  });

  it('starts playing once 0.25 s of audio has come, and plays the rest as it comes', async () => {
    const beni = setUp({
      voices: [
        {
          name: 'gradium',
          steps: [
            { atMs: 100, audioMs: 100 },
            { atMs: 200, audioMs: 100 },
            { atMs: 300, audioMs: 100 },
            { atMs: 400, audioMs: 900 },
          ],
        },
      ],
    });

    await askAQuestion(beni);

    expect(beni.speaker).toEqual([
      { startedAtMs: 0 },
      { audioMs: 300, atMs: 300 },
      { audioMs: 900, atMs: 400 },
      'finished',
    ]);
    expect(timingsOf(beni)?.synthesis).toEqual([
      { voice: 'gradium', durationMs: 400, outcome: 'spoke' },
    ]);
    expect(timingsOf(beni)?.firstAudioMs).toBe(300);
  });

  it('plays an audio shorter than 0.25 s once the voice is done', async () => {
    const beni = setUp({
      voices: [
        {
          name: 'gradium',
          steps: [
            { atMs: 100, audioMs: 100 },
            { atMs: 200, audioMs: 100 },
          ],
        },
      ],
    });

    await askAQuestion(beni);

    expect(beni.speaker).toEqual([{ startedAtMs: 0 }, { audioMs: 200, atMs: 200 }, 'finished']);
    expect(timingsOf(beni)?.firstAudioMs).toBe(200);
  });

  it('stops the speaker unheard when a voice fails before 0.25 s, and starts one for the next', async () => {
    const beni = setUp({
      voices: [
        {
          name: 'gradium',
          steps: [
            { atMs: 100, audioMs: 100 },
            { atMs: 2_100, error: 'Gradium sent nothing for 2 s' },
          ],
        },
        { name: 'say', durationMs: 300 },
      ],
    });

    await askAQuestion(beni);

    expect(beni.voicesAsked).toEqual(['gradium', 'say']);
    expect(beni.played).toEqual(['Bonjour Beni']);
    expect(beni.speaker).toEqual([
      { startedAtMs: 0 },
      { stoppedAtMs: 2_100 },
      { startedAtMs: 2_100 },
      { audioMs: 60, atMs: 2_400 },
      'finished',
    ]);
    expect(problemsOf(beni)).toEqual([
      { type: 'problem', stage: 'synthesis', message: 'gradium: Gradium sent nothing for 2 s' },
    ]);
    expect(timingsOf(beni)?.synthesis).toEqual([
      { voice: 'gradium', durationMs: 2_100, outcome: 'failed' },
      { voice: 'say', durationMs: 300, outcome: 'spoke' },
    ]);
  });

  it.each(['mac', 'robot'] as const)(
    'has the next voice speak on the %s when one ends without any samples',
    async (output) => {
      const beni = setUp({
        output,
        voices: [{ name: 'gradium', steps: [{ atMs: 100, audioMs: 0 }] }, { name: 'say' }],
      });

      await askAQuestion(beni);

      expect(beni.played).toEqual(['Bonjour Beni']);
      expect(problemsOf(beni)).toEqual([
        { type: 'problem', stage: 'synthesis', message: 'gradium: gave no audio' },
      ]);
    },
  );

  it("cuts Beni's voice when it fails once it has begun to play, and asks no other", async () => {
    const beni = setUp({
      voices: [
        {
          name: 'gradium',
          steps: [
            { atMs: 100, audioMs: 300 },
            { atMs: 2_100, error: 'Gradium sent nothing for 2 s' },
          ],
        },
        { name: 'say' },
      ],
    });

    await askAQuestion(beni);

    expect(beni.voicesAsked).toEqual(['gradium']);
    expect(beni.speaker).toEqual([
      { startedAtMs: 0 },
      { audioMs: 300, atMs: 100 },
      { stoppedAtMs: 2_100 },
    ]);
    expect(beni.shown).toContainEqual({ type: 'answer', text: 'Bonjour Beni' });
    expect(problemsOf(beni)).toEqual([
      {
        type: 'problem',
        stage: 'synthesis',
        message: "Beni's voice was cut, as gradium failed: Gradium sent nothing for 2 s",
      },
    ]);
    expect(timingsOf(beni)?.synthesis).toEqual([
      { voice: 'gradium', durationMs: 2_100, outcome: 'cut' },
    ]);
    expect(timingsOf(beni)?.firstAudioMs).toBe(100);
    expect(beni.logs).toContainEqual({
      level: 'warn',
      event: 'voice_cut',
      fields: {
        voice: 'gradium',
        synthesisMs: 2_100,
        cutAfterMs: 2_000,
        reason: 'Gradium sent nothing for 2 s',
      },
    });
  });

  it("gives the robot's body say's audio when Gradium fails after its first samples", async () => {
    const beni = setUp({
      output: 'robot',
      voices: [
        {
          name: 'gradium',
          steps: [
            { atMs: 100, audioMs: 300 },
            { atMs: 2_100, error: 'Gradium sent nothing for 2 s' },
          ],
        },
        { name: 'say', durationMs: 300 },
      ],
    });

    await askAQuestion(beni);

    expect(beni.played).toEqual(['Bonjour Beni']);
    expect(timingsOf(beni)?.synthesis).toEqual([
      { voice: 'gradium', durationMs: 2_100, outcome: 'failed' },
      { voice: 'say', durationMs: 300, outcome: 'spoke' },
    ]);
  });

  it('counts a voice that throws as one that failed', async () => {
    const beni = setUp({
      voices: [{ name: 'gradium', error: new Error('socket hang up') }, { name: 'say' }],
    });

    await askAQuestion(beni);

    expect(beni.played).toEqual(['Bonjour Beni']);
    expect(problemsOf(beni)).toEqual([
      { type: 'problem', stage: 'synthesis', message: 'gradium: socket hang up' },
    ]);
  });

  it('leaves the answer in the terminal when every voice fails, and shows why', async () => {
    const beni = setUp({
      voices: [
        { name: 'gradium', error: 'Gradium refused the request: HTTP 401', durationMs: 120 },
        { name: 'say', error: 'say is not available', durationMs: 30 },
      ],
    });

    await askAQuestion(beni);

    expect(beni.played).toEqual([]);
    expect(beni.shown).toContainEqual({ type: 'answer', text: 'Bonjour Beni' });
    expect(problemsOf(beni)).toEqual([
      {
        type: 'problem',
        stage: 'synthesis',
        message: 'gradium: Gradium refused the request: HTTP 401',
      },
      { type: 'problem', stage: 'synthesis', message: 'say: say is not available' },
    ]);
    expect(timingsOf(beni)).toEqual({
      recordingMs: 0,
      transcriptionMs: 0,
      thinkingMs: 0,
      modelCalls: [{ durationMs: 0 }],
      tools: [],
      synthesis: [
        { voice: 'gradium', durationMs: 120, outcome: 'failed' },
        { voice: 'say', durationMs: 30, outcome: 'failed' },
      ],
      acknowledgementMs: null,
      firstAudioMs: null,
    });
    expect(phasesOf(beni).at(-1)).toBe('idle');
  });

  it("gives the robot's body the audio of the next voice when one fails", async () => {
    const beni = setUp({
      output: 'robot',
      voices: [
        { name: 'gradium', error: 'Gradium refused the request: HTTP 503', durationMs: 200 },
        { name: 'say', durationMs: 300 },
      ],
    });

    await askAQuestion(beni);

    expect(beni.said).toEqual(['Bonjour Beni']);
    expect(beni.played).toEqual(['Bonjour Beni']);
    expect(timingsOf(beni)?.synthesis).toEqual([
      { voice: 'gradium', durationMs: 200, outcome: 'failed' },
      { voice: 'say', durationMs: 300, outcome: 'spoke' },
    ]);
  });
});

/**
 * A voice that says its text for 0.6 s and goes on in silence for 1.2 s, as a voice does that pads
 * what it says: its audio ends 1.2 s after its last sound.
 */
const VOICE_WITH_A_SILENT_END: FakeVoice = {
  name: 'phonon',
  steps: [
    { atMs: 0, audioMs: 600, loudMs: 600 },
    { atMs: 0, audioMs: 1_200 },
  ],
};

/**
 * A voice that says a short word, for 0.2 s, and ends its audio with 1.2 s of silence, as a server
 * that streams gives it, in pieces of 80 ms: the word fills the first two and half of the third.
 */
const A_SHORT_WORD_AND_A_SILENT_END: FakeVoice = {
  name: 'phonon',
  steps: [
    { atMs: 0, audioMs: 80, loudMs: 80 },
    { atMs: 80, audioMs: 80, loudMs: 80 },
    { atMs: 160, audioMs: 80, loudMs: 40 },
    ...Array.from({ length: 14 }, (_, index) => ({ atMs: 240 + 80 * index, audioMs: 80 })),
    { atMs: 1_360, audioMs: 40 },
  ],
};

/**
 * How many milliseconds of audio each speech got, in order: each playback of the Mac's speaker, or
 * each text that the robot's body was asked to say.
 */
function audioMsOf(beni: Beni, output: 'mac' | 'robot'): number[] {
  if (output === 'robot') {
    return beni.saidAudioMs;
  }
  const playbacks: number[] = [];
  for (const event of beni.speaker) {
    if (typeof event === 'object' && 'startedAtMs' in event) {
      playbacks.push(0);
    } else if (typeof event === 'object' && 'audioMs' in event) {
      playbacks.push((playbacks.pop() ?? 0) + event.audioMs);
    }
  }
  return playbacks;
}

describe('the silence that ends what Beni says', () => {
  it.each(['mac', 'robot'] as const)(
    'is cut to 50 ms from the listening cue, said on the %s',
    async (output) => {
      const beni = setUp({
        output,
        wakeWord: {},
        listeningCue: true,
        voices: [VOICE_WITH_A_SILENT_END],
      });

      await beginTheCue(beni);

      // 0.6 s of the voice, and 50 ms of the 1.2 s of silence that follow it.
      expect(audioMsOf(beni, output)).toEqual([650]);
    },
  );

  it.each(['mac', 'robot'] as const)(
    'is cut to 50 ms from a phrase that Beni says as it reads Twake, and from the answer that follows it, on the %s',
    async (output) => {
      const beni = setUp({
        output,
        voices: [VOICE_WITH_A_SILENT_END],
        chatReplies: [
          callingTool('twake-dav__get_todays_schedule'),
          { ok: true, text: 'Vous avez le point équipe à dix heures.' },
        ],
      });
      await beni.conversation.renderAcknowledgements();

      await askAQuestion(beni);

      expect(audioMsOf(beni, output)).toEqual([650, 650]);
    },
  );

  it.each(['mac', 'robot'] as const)(
    'is cut to 50 ms from what Beni says when it did not understand, on the %s',
    async (output) => {
      const beni = setUp({
        output,
        voices: [VOICE_WITH_A_SILENT_END],
        transcription: { ok: true, text: '', silentInference: null, memoryBroughtBack: null },
      });

      await askAQuestion(beni);

      expect(beni.synthesized).toEqual([
        { text: "Désolé, je n'ai pas compris. Pouvez-vous répéter ?", language: 'fr' },
      ]);
      expect(audioMsOf(beni, output)).toEqual([650]);
    },
  );

  it.each(['mac', 'robot'] as const)(
    'is cut to 50 ms from the apology of Beni when the model fails, on the %s',
    async (output) => {
      const beni = setUp({
        output,
        voices: [VOICE_WITH_A_SILENT_END],
        chatReplies: [{ ok: false, error: 'the model did not answer within 8 s' }],
      });

      await askAQuestion(beni);

      expect(beni.synthesized).toEqual([
        { text: 'Désolé, je ne peux pas vous répondre pour le moment.', language: 'fr' },
      ]);
      expect(audioMsOf(beni, output)).toEqual([650]);
    },
  );

  it.each(['mac', 'robot'] as const)(
    'leaves the voice of a fake that has no sound as it is, on the %s',
    async (output) => {
      const beni = setUp({
        output,
        voices: [
          {
            name: 'phonon',
            steps: [
              { atMs: 0, audioMs: 600 },
              { atMs: 0, audioMs: 1_200 },
            ],
          },
        ],
      });

      await askAQuestion(beni);

      expect(audioMsOf(beni, output)).toEqual([1_800]);
    },
  );

  it('has the Mac start the speaker as it did when the voice streams, 0.25 s of audio after the request, and cuts what ends the audio', async () => {
    const beni = setUp({
      voices: [
        {
          name: 'gradium',
          steps: [
            { atMs: 100, audioMs: 100, loudMs: 100 },
            { atMs: 200, audioMs: 100, loudMs: 100 },
            { atMs: 300, audioMs: 100, loudMs: 100 },
            { atMs: 400, audioMs: 900 },
          ],
        },
      ],
    });

    await askAQuestion(beni);

    expect(beni.speaker).toEqual([
      { startedAtMs: 0 },
      { audioMs: 300, atMs: 300 },
      { audioMs: 50, atMs: 400 },
      'finished',
    ]);
    expect(timingsOf(beni)?.firstAudioMs).toBe(300);
  });

  it('has the Mac start the speaker once the voice has given 0.25 s of audio, the silence that waits for a sound included, as it did', async () => {
    const beni = setUp({ voices: [A_SHORT_WORD_AND_A_SILENT_END] });

    await askAQuestion(beni);

    expect(beni.speaker).toEqual([
      { startedAtMs: 0 },
      // The 4th piece comes 0.24 s after the request, and brings what the voice has given to 0.32 s,
      // of which 0.2 s are the word and the rest waits for a sound, which does not come.
      { audioMs: 200, atMs: 240 },
      // Of the 1.2 s that end the audio, 50 ms go on once the voice is done.
      { audioMs: 50, atMs: 1_360 },
      'finished',
    ]);
    expect(timingsOf(beni)?.firstAudioMs).toBe(240);
  });

  it('has the Mac start the speaker once the voice has given 0.25 s of audio, though a pause after a short word waits for a sound, and sends the pause on whole with that sound', async () => {
    const beni = setUp({
      voices: [
        {
          name: 'phonon',
          steps: [
            { atMs: 0, audioMs: 80, loudMs: 80 },
            { atMs: 80, audioMs: 80, loudMs: 80 },
            { atMs: 160, audioMs: 80, loudMs: 40 },
            { atMs: 240, audioMs: 80 },
            { atMs: 320, audioMs: 80 },
            { atMs: 400, audioMs: 80, loudMs: 80 },
          ],
        },
      ],
    });

    await askAQuestion(beni);

    expect(beni.speaker).toEqual([
      { startedAtMs: 0 },
      { audioMs: 200, atMs: 240 },
      // The pause of 0.2 s goes on whole with the sound that follows it.
      { audioMs: 280, atMs: 400 },
      'finished',
    ]);
    expect(timingsOf(beni)?.firstAudioMs).toBe(240);
  });

  it('holds the silence of a streamed answer until the voice goes on, which sends it on whole', async () => {
    const beni = setUp({
      voices: [
        {
          name: 'gradium',
          steps: [
            { atMs: 100, audioMs: 300, loudMs: 300 },
            { atMs: 200, audioMs: 400 },
            { atMs: 300, audioMs: 200, loudMs: 200 },
            { atMs: 400, audioMs: 1_200 },
          ],
        },
      ],
    });

    await askAQuestion(beni);

    expect(beni.speaker).toEqual([
      { startedAtMs: 0 },
      // The first 0.3 s of the voice go on as soon as they come, as they did.
      { audioMs: 300, atMs: 100 },
      // The pause of 0.4 s goes on with the voice that follows it, which is hers.
      { audioMs: 600, atMs: 300 },
      // Of the 1.2 s that end the audio, 50 ms go on once the voice is done.
      { audioMs: 50, atMs: 400 },
      'finished',
    ]);
    expect(timingsOf(beni)?.firstAudioMs).toBe(100);
  });

  it('gives the Mac what the voice said before it failed, whole, and cuts its voice as it did', async () => {
    const beni = setUp({
      voices: [
        {
          name: 'gradium',
          steps: [
            { atMs: 100, audioMs: 300, loudMs: 300 },
            { atMs: 200, audioMs: 400 },
            { atMs: 2_100, error: 'Gradium sent nothing for 2 s' },
          ],
        },
        { name: 'say' },
      ],
    });

    await askAQuestion(beni);

    expect(beni.voicesAsked).toEqual(['gradium']);
    expect(beni.speaker).toEqual([
      { startedAtMs: 0 },
      { audioMs: 300, atMs: 100 },
      { audioMs: 400, atMs: 2_100 },
      { stoppedAtMs: 2_100 },
    ]);
    expect(timingsOf(beni)?.synthesis).toEqual([
      { voice: 'gradium', durationMs: 2_100, outcome: 'cut' },
    ]);
  });
});

describe('the log of how a question ended', () => {
  /** The question_ended lines that were logged. */
  function endsOf(beni: Beni): LogRecord[] {
    return beni.logs.filter(({ event }) => event === 'question_ended');
  }

  it('says that it ended in silence, and how long Beni listened', async () => {
    const beni = setUp();

    await beni.conversation.pushToTalk();
    beni.hear(SPEECH);
    await settle();
    beni.clock.advance(3000);
    beni.hear(...END_OF_QUESTION);
    await settle();

    expect(endsOf(beni)).toEqual([
      { level: 'info', event: 'question_ended', fields: { how: 'silence', listeningMs: 3000 } },
    ]);
  });

  it('says that it ended at the time limit', async () => {
    const beni = setUp();

    await beni.conversation.pushToTalk();
    beni.clock.advance(30_000);
    beni.hear(...Array.from({ length: 938 }, () => SPEECH));
    await settle();

    expect(endsOf(beni)).toEqual([
      {
        level: 'info',
        event: 'question_ended',
        fields: { how: 'time-limit', listeningMs: 30_000 },
      },
    ]);
  });

  it('says that nobody spoke, though no turn follows', async () => {
    const beni = setUp();

    await beni.conversation.pushToTalk();
    beni.clock.advance(5000);
    beni.hear(...silence(157));
    await settle();

    expect(endsOf(beni)).toEqual([
      { level: 'info', event: 'question_ended', fields: { how: 'no-speech', listeningMs: 5000 } },
    ]);
  });

  it('says that the presenter pressed Enter', async () => {
    const beni = setUp();

    await beni.conversation.pushToTalk();
    beni.hear(SPEECH);
    beni.clock.advance(1500);
    await beni.conversation.pushToTalk();

    expect(endsOf(beni)).toEqual([
      { level: 'info', event: 'question_ended', fields: { how: 'enter', listeningMs: 1500 } },
    ]);
  });

  it('comes once per question, before its turn, and carries neither audio nor text', async () => {
    const beni = setUp({ questions: ['Quel temps fait-il à Paris ?'] });

    await beni.conversation.pushToTalk();
    beni.hear(SPEECH, ...END_OF_QUESTION);
    await settle();
    await beni.conversation.waitUntilTheTurnEnds();

    const events = beni.logs.map(({ event }) => event);
    expect(events.filter((event) => event === 'question_ended')).toHaveLength(1);
    expect(events.indexOf('question_ended')).toBeLessThan(events.indexOf('turn'));
    expect(JSON.stringify(endsOf(beni))).not.toContain('Paris');
  });
});

describe('logs', () => {
  it('carry the phases, durations and outcome of a turn, never what was said', async () => {
    const beni = setUp({
      transcription: {
        ok: true,
        text: 'Quel temps fait-il à Paris ?',
        silentInference: null,
        memoryBroughtBack: null,
      },
      chatReplies: [{ ok: true, text: 'Il pleut sur Lyon.' }],
      durations: { transcription: 420, thinking: 650, synthesis: 310 },
    });

    await askAQuestion(beni);

    expect(beni.logs).toContainEqual({
      level: 'info',
      event: 'phase',
      fields: { phase: 'thinking' },
    });
    expect(beni.logs).toContainEqual({
      level: 'info',
      event: 'turn',
      fields: {
        outcome: 'answered',
        recordingMs: 0,
        transcriptionMs: 420,
        thinkingMs: 650,
        modelMs: '650',
        tools: null,
        toolsMs: null,
        voice: 'fake voice',
        synthesisMs: 310,
        acknowledgementMs: null,
        firstAudioMs: 1380,
        // "Il pleut sur Lyon." is said as it is.
        answerCharacters: 18,
        answerSentences: 1,
        leftOutCharacters: null,
        leftOutSentences: null,
      },
    });
    expect(JSON.stringify(beni.logs)).not.toContain('Paris');
    expect(JSON.stringify(beni.logs)).not.toContain('Lyon');
  });

  it('count what Beni left out of a first sentence that it cut short', async () => {
    // 248 characters in two sentences, of which Beni says 156: the first 155, closed by a period.
    const beni = setUp({
      chatReplies: [
        {
          ok: true,
          text:
            'Votre prochaine réunion commence à quatorze heures, dans la salle Jupiter, avec ' +
            'Claire, Paul, Sophie et Thomas, qui présenteront le budget de l’an prochain, le ' +
            'calendrier des embauches et les résultats du trimestre. Pensez à relire le compte rendu.',
        },
      ],
    });

    await askAQuestion(beni);

    expect(beni.logs.find((log) => log.event === 'turn')?.fields).toMatchObject({
      answerCharacters: 156,
      answerSentences: 1,
      leftOutCharacters: 92,
      leftOutSentences: 1,
    });
  });

  it('name the tools called, the refused ones too, and their time, never what they read', async () => {
    const beni = setUp({
      chatReplies: [
        callingTool('twake-dav__get_todays_schedule'),
        callingTool('twake-dav__create_event', { title: 'Déjeuner Martin' }),
        callingTool('twake-dav__get_events_in_range', { when: 'tomorrow' }),
        { ok: true, text: 'Vous êtes libre.' },
      ],
      toolResults: {
        'twake-dav__get_todays_schedule': { ok: true, content: '10:00 Rendez-vous chez Dupont' },
      },
      durations: { tool: 300 },
    });

    await askAQuestion(beni);

    expect(beni.logs.find((log) => log.event === 'turn')?.fields).toMatchObject({
      tools:
        'twake-dav__get_todays_schedule, twake-dav__create_event refused, ' +
        'twake-dav__get_events_in_range',
      toolsMs: 600,
    });
    expect(JSON.stringify(beni.logs)).not.toMatch(/Dupont|Martin|tomorrow/);
  });

  it('give the time of each call to the model, in order, as one string', async () => {
    const beni = setUp({
      chatReplies: [
        { ...callingTool('twake-dav__get_todays_schedule'), durationMs: 620 },
        { ok: true, text: 'Rien de prévu.', durationMs: 1100 },
      ],
    });

    await askAQuestion(beni);

    expect(beni.logs.find((log) => log.event === 'turn')?.fields).toMatchObject({
      modelMs: '620, 1100',
    });
  });

  it('carry no time of the model when Beni did not understand the question, as it made no call', async () => {
    const beni = setUp({
      transcription: { ok: true, text: '', silentInference: null, memoryBroughtBack: null },
    });

    await askAQuestion(beni);

    expect(beni.logs.find((log) => log.event === 'turn')?.fields).toMatchObject({
      outcome: 'not-understood',
      modelMs: null,
    });
  });

  it('count a call to the model that failed, with its time until it failed', async () => {
    const beni = setUp({
      chatReplies: [
        { ...callingTool('twake-dav__get_todays_schedule'), durationMs: 620 },
        { ok: false, error: 'the model did not answer within 8 s', durationMs: 8000 },
      ],
    });

    await askAQuestion(beni);

    expect(beni.logs.find((log) => log.event === 'turn')?.fields).toMatchObject({
      outcome: 'apologized',
      modelMs: '620, 8000',
    });
  });

  it.each([
    {
      script: { transcription: { ok: false, error: 'HTTP 503' } },
      stage: 'transcription',
      outcome: 'not-understood',
      // "Désolé, je n'ai pas compris. Pouvez-vous répéter ?"
      said: { answerCharacters: 50, answerSentences: 2 },
    },
    {
      script: { chatReplies: [{ ok: false, error: 'HTTP 503' }] },
      stage: 'thinking',
      outcome: 'apologized',
      // "Désolé, je ne peux pas vous répondre pour le moment."
      said: { answerCharacters: 52, answerSentences: 1 },
    },
  ] as const)(
    'carry the $stage problem and the $outcome turn, with the length of its message',
    async ({ script, stage, outcome, said }) => {
      const beni = setUp(script);

      await askAQuestion(beni);

      expect(beni.logs).toContainEqual({
        level: 'warn',
        event: 'problem',
        fields: { stage, message: 'HTTP 503' },
      });
      expect(beni.logs.find((record) => record.event === 'turn')?.fields).toMatchObject({
        outcome,
        ...said,
        leftOutCharacters: null,
        leftOutSentences: null,
      });
    },
  );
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

/**
 * The last frame of the phrase "Hé Beni", where the scripted wake word detector hears it end, and a
 * frame of the phrase before it. The voice detector hears both as speech, should it be given them.
 */
const PHRASE = makeFrame(3000);
const PHRASE_END = makeFrame(PHRASE_END_SAMPLE);

/** Starts Beni, which waits for the wake word, and has the phrase heard, so that it then listens. */
async function wakeBeni(beni: Beni): Promise<void> {
  await beni.conversation.start();
  beni.hear(PHRASE, PHRASE_END);
  await settle();
}

/**
 * Wakes Beni and has the presenter ask a question, which ends in silence, then lets each fake go
 * on as far as it can: the turn is under way, and held wherever the script holds it. The question
 * is a frame of speech unless the test says otherwise.
 */
async function wakeBeniAndAsk(beni: Beni, speech: readonly AudioFrame[] = [SPEECH]): Promise<void> {
  await wakeBeni(beni);
  beni.hear(...speech, ...END_OF_QUESTION);
  await settle();
}

/** The first sample of each frame in the audio of a WAV made of frames from makeFrame. */
function framesOfTheWav(wav: Uint8Array): number[] {
  const { samples } = readWav(wav);
  return Array.from(
    { length: samples.length / FRAME_SAMPLES },
    (_, frame) => samples[frame * FRAME_SAMPLES] ?? Number.NaN,
  );
}

/** The logs of the given event. */
function logsOf(beni: Beni, event: string): LogRecord[] {
  return beni.logs.filter((record) => record.event === event);
}

/** The log that tells the presenter stopped the turn while Beni was in the phase. */
function turnStoppedDuring(phase: Phase): LogRecord {
  return { level: 'info', event: 'turn_stopped', fields: { during: phase } };
}

describe('hands-free listening: waiting for the wake word', () => {
  it('opens the microphone once, and waits for the wake word, as the session begins', async () => {
    const beni = setUp({ wakeWord: {} });

    await beni.conversation.start();

    expect(beni.microphone).toEqual(['start']);
    expect(phasesOf(beni)).toEqual(['opening', 'waiting']);
    expect(beni.transcribed).toEqual([]);
    expect(problemsOf(beni)).toEqual([]);
  });

  it('is idle at the start, with no microphone, when Beni has no wake word detector', async () => {
    const beni = setUp();

    await beni.conversation.start();

    expect(beni.shown).toEqual([{ type: 'phase', phase: 'idle' }]);
    expect(beni.microphone).toEqual([]);
    expect(beni.logs).toEqual([]);
  });

  it('gives the frames to the wake word detector alone, one at a time, in order, the first included', async () => {
    const beni = setUp({ wakeWord: {}, framesAtStart: [makeFrame(1)] });

    await beni.conversation.start();
    beni.hear(makeFrame(2), makeFrame(3), makeFrame(4));
    await settle();

    expect(beni.wakeDetected.frames).toEqual([1, 2, 3, 4]);
    expect(beni.wakeDetected.mostAtOnce).toBe(1);
    expect(beni.detected).toEqual({ questions: 0, frames: [], mostAtOnce: 0 });
  });

  it('waits for as long as nobody says the phrase: no question to give up, no turn', async () => {
    const beni = setUp({ wakeWord: {} });

    await beni.conversation.start();
    for (let round = 0; round < 40; round += 1) {
      beni.hear(...END_OF_QUESTION, SPEECH, SPEECH);
      await settle();
    }

    expect(phasesOf(beni)).toEqual(['opening', 'waiting']);
    expect(beni.microphone).toEqual(['start']);
    expect(beni.detected.questions).toBe(0);
    expect(beni.transcribed).toEqual([]);
  });

  it('ignores the talk key while the microphone opens', async () => {
    const opening = Promise.withResolvers<undefined>();
    const beni = setUp({ wakeWord: {}, microphoneGate: opening.promise });

    const starting = beni.conversation.start();
    await beni.conversation.pushToTalk();
    opening.resolve(undefined);
    await starting;

    expect(beni.microphone).toEqual(['start']);
    expect(phasesOf(beni)).toEqual(['opening', 'waiting']);
  });
});

describe('hands-free listening: the wake word', () => {
  it('has Beni listen to the question in the microphone that is open, as the phrase ends', async () => {
    const beni = setUp({ wakeWord: {} });

    await wakeBeni(beni);

    expect(beni.microphone).toEqual(['start']);
    expect(phasesOf(beni)).toEqual(['opening', 'waiting', 'listening']);
    expect(beni.detected.questions).toBe(1);
  });

  it('starts the question where the phrase ends: the phrase, and what came before, are not heard again', async () => {
    const beni = setUp({ wakeWord: {}, questions: ["Qu'est-ce que j'ai à l'agenda ?"] });

    await beni.conversation.start();
    beni.hear(makeFrame(11), makeFrame(12), PHRASE, PHRASE_END);
    await settle();
    beni.hear(makeFrame(21), makeFrame(22), ...END_OF_QUESTION);
    await settle();
    await beni.conversation.waitUntilTheTurnEnds();

    expect(beni.detected.frames).toEqual([21, 22, ...END_OF_QUESTION_SAMPLES]);
    expect(beni.transcribed.map(({ wav }) => framesOfTheWav(wav))).toEqual([
      [21, 22, ...END_OF_QUESTION_SAMPLES],
    ]);
    expect(beni.played).toEqual(["Qu'est-ce que j'ai à l'agenda ?"]);
  });

  it('ends the question as for the talk key: after 0.8 s of silence, and then answers it', async () => {
    const beni = setUp({ wakeWord: {}, questions: ['Quel temps fait-il ?'] });

    await wakeBeni(beni);
    beni.hear(SPEECH, ...silence(24));
    await settle();
    const beforeTheLastFrame = phasesOf(beni).at(-1);
    beni.hear(SILENCE);
    await settle();
    await beni.conversation.waitUntilTheTurnEnds();

    expect(beforeTheLastFrame).toBe('listening');
    expect(phasesOf(beni)).toEqual([
      'opening',
      'waiting',
      'listening',
      'transcribing',
      'thinking',
      'speaking',
      'waiting',
    ]);
    expect(beni.played).toEqual(['Quel temps fait-il ?']);
    expect(beni.wakeDetected.frames).toEqual([3000, PHRASE_END_SAMPLE]);
  });

  it('keeps the frames that came after the phrase in the same breath, whatever the detector took to judge it', async () => {
    const verdicts = Promise.withResolvers<undefined>();
    const beni = setUp({
      wakeWord: { firstVerdictsGate: verdicts.promise },
      questions: ['Quelle heure est-il ?'],
    });

    await beni.conversation.start();
    beni.hear(PHRASE, PHRASE_END, SPEECH, SPEECH, ...END_OF_QUESTION);
    verdicts.resolve(undefined);
    await settle();
    await beni.conversation.waitUntilTheTurnEnds();

    expect(beni.transcribed.map(({ wav }) => framesOfTheWav(wav))).toEqual([
      [1000, 1000, ...END_OF_QUESTION_SAMPLES],
    ]);
    expect(beni.played).toEqual(['Quelle heure est-il ?']);
  });

  it('gives a question up after 5 s without speech, and waits for the wake word again, in the same microphone', async () => {
    const beni = setUp({ wakeWord: {} });

    await wakeBeni(beni);
    beni.hear(...silence(157));
    await settle();
    beni.hear(PHRASE_END);
    await settle();

    expect(phasesOf(beni)).toEqual(['opening', 'waiting', 'listening', 'waiting', 'listening']);
    expect(beni.microphone).toEqual(['start']);
    expect(beni.transcribed).toEqual([]);
    expect(logsOf(beni, 'question_ended')).toEqual([
      { level: 'info', event: 'question_ended', fields: { how: 'no-speech', listeningMs: 0 } },
    ]);
  });

  it('answers question after question, each after the phrase, in the one microphone', async () => {
    const beni = setUp({
      wakeWord: {},
      questions: ['Première question.', 'Deuxième question.'],
    });

    await wakeBeni(beni);
    beni.hear(makeFrame(31), ...END_OF_QUESTION);
    await settle();
    await beni.conversation.waitUntilTheTurnEnds();
    beni.hear(PHRASE_END);
    await settle();
    beni.hear(makeFrame(32), ...END_OF_QUESTION);
    await settle();
    await beni.conversation.waitUntilTheTurnEnds();

    expect(beni.played).toEqual(['Première question.', 'Deuxième question.']);
    expect(beni.transcribed.map(({ wav }) => framesOfTheWav(wav)[0])).toEqual([31, 32]);
    expect(beni.microphone).toEqual(['start']);
    // A detection for each wait, and for each turn, in which the wake word stops Beni.
    expect(beni.wakeDetected.waits).toBe(5);
  });

  it('gives the frames that come during the turn to the wake word detector alone, and the turn goes on when nothing wakes it', async () => {
    const transcription = Promise.withResolvers<undefined>();
    const beni = setUp({ wakeWord: {}, transcriptionGate: transcription.promise });

    await wakeBeniAndAsk(beni);
    beni.hear(makeFrame(21), SPEECH);
    await settle();
    transcription.resolve(undefined);
    await beni.conversation.waitUntilTheTurnEnds();

    expect(beni.wakeDetected.frames).toEqual([3000, PHRASE_END_SAMPLE, 21, 1000]);
    expect(beni.detected.frames).toEqual([1000, ...END_OF_QUESTION_SAMPLES]);
    expect(beni.transcribed.map(({ wav }) => framesOfTheWav(wav))).toEqual([
      [1000, ...END_OF_QUESTION_SAMPLES],
    ]);
    expect(beni.wakeDetected.mostAtOnce).toBe(1);
    expect(phasesOf(beni)).toEqual([
      'opening',
      'waiting',
      'listening',
      'transcribing',
      'thinking',
      'speaking',
      'waiting',
    ]);
  });

  it('hears the phrase handed out as the microphone starts, before it has finished opening', async () => {
    const opening = Promise.withResolvers<undefined>();
    const beni = setUp({
      wakeWord: {},
      framesAtStart: [PHRASE_END],
      microphoneGate: opening.promise,
      questions: ['Bonjour.'],
    });

    const starting = beni.conversation.start();
    await settle();
    opening.resolve(undefined);
    await starting;
    beni.hear(SPEECH, ...END_OF_QUESTION);
    await settle();
    await beni.conversation.waitUntilTheTurnEnds();

    expect(phasesOf(beni)).toEqual([
      'opening',
      'listening',
      'transcribing',
      'thinking',
      'speaking',
      'waiting',
    ]);
    expect(beni.microphone).toEqual(['start']);
    expect(beni.played).toEqual(['Bonjour.']);
  });

  it('logs that it woke, which is all it logs of the phrase: no audio, no frame, no text', async () => {
    const beni = setUp({
      wakeWord: {},
      transcription: {
        ok: true,
        text: 'Quel temps fait-il à Paris ?',
        silentInference: null,
        memoryBroughtBack: null,
      },
    });

    await wakeBeniAndAsk(beni);
    await beni.conversation.waitUntilTheTurnEnds();

    expect(logsOf(beni, 'wake_word')).toEqual([{ level: 'info', event: 'wake_word', fields: {} }]);
    expect(JSON.stringify(beni.logs)).not.toContain('Paris');
    expect([...new Set(beni.logs.map(({ event }) => event))].sort()).toEqual([
      'phase',
      'question_ended',
      'turn',
      'wake_word',
    ]);
  });
});

describe('hands-free listening: the talk key', () => {
  it('starts listening while Beni waits, in the microphone that is open, with none of the frames heard before it', async () => {
    const beni = setUp({ wakeWord: {}, questions: ['Bonjour.'] });

    await beni.conversation.start();
    beni.hear(makeFrame(11));
    await settle();
    await beni.conversation.pushToTalk();
    beni.hear(makeFrame(12));
    await beni.conversation.pushToTalk();

    expect(phasesOf(beni)).toEqual([
      'opening',
      'waiting',
      'listening',
      'transcribing',
      'thinking',
      'speaking',
      'waiting',
    ]);
    expect(beni.microphone).toEqual(['start']);
    expect(beni.transcribed.map(({ wav }) => framesOfTheWav(wav))).toEqual([[12]]);
    expect(logsOf(beni, 'question_ended')).toEqual([
      { level: 'info', event: 'question_ended', fields: { how: 'enter', listeningMs: 0 } },
    ]);
    expect(logsOf(beni, 'wake_word')).toEqual([]);
  });

  it('is not undone by a verdict that the wake word detector was still to give', async () => {
    const verdicts = Promise.withResolvers<undefined>();
    const beni = setUp({ wakeWord: { firstVerdictsGate: verdicts.promise } });

    await beni.conversation.start();
    beni.hear(PHRASE_END);
    await beni.conversation.pushToTalk();
    verdicts.resolve(undefined);
    await settle();

    expect(phasesOf(beni)).toEqual(['opening', 'waiting', 'listening']);
    expect(logsOf(beni, 'wake_word')).toEqual([]);
    expect(beni.detected.questions).toBe(1);
  });

  it('stops the turn, and Beni waits for the wake word again', async () => {
    const transcription = Promise.withResolvers<undefined>();
    const beni = setUp({ wakeWord: {}, transcriptionGate: transcription.promise });

    await wakeBeniAndAsk(beni);
    await beni.conversation.pushToTalk();
    transcription.resolve(undefined);
    await beni.conversation.waitUntilTheTurnEnds();

    expect(beni.shown).toContainEqual({ type: 'stopped' });
    expect(phasesOf(beni)).toEqual(['opening', 'waiting', 'listening', 'transcribing', 'waiting']);
    expect(beni.microphone).toEqual(['start']);
    expect(beni.played).toEqual([]);
  });
});

describe('interrupting Beni with the wake word', () => {
  it('silences Beni as it speaks, as the talk key does, and then listens', async () => {
    const playing = Promise.withResolvers<undefined>();
    const beni = setUp({
      wakeWord: {},
      questions: ['Raconte-moi une histoire.'],
      chatReplies: [{ ok: true, text: 'Il était une fois un robot.' }],
      playbacks: [{ gate: playing.promise }],
    });
    await wakeBeniAndAsk(beni);

    beni.hear(PHRASE_END);
    await settle();

    expect(beni.speaker.at(-1)).toEqual({ stoppedAtMs: 0 });
    expect(phasesOf(beni)).toEqual([
      'opening',
      'waiting',
      'listening',
      'transcribing',
      'thinking',
      'speaking',
      'listening',
    ]);
    expect(linesOf(beni)).toEqual([
      { type: 'heard', text: 'Raconte-moi une histoire.' },
      { type: 'answer', text: 'Il était une fois un robot.' },
      { type: 'stopped' },
    ]);
    expect(timingsOf(beni)).toBeNull();
    expect(problemsOf(beni)).toEqual([]);
    expect(logsOf(beni, 'turn_stopped')).toEqual([turnStoppedDuring('speaking')]);
    expect(logsOf(beni, 'wake_word')).toHaveLength(2);
    expect(beni.microphone).toEqual(['start']);
  });

  it('makes the next question of the frames that came after the phrase, and keeps the answer that it stopped in the history', async () => {
    const playing = Promise.withResolvers<undefined>();
    const beni = setUp({
      wakeWord: {},
      questions: ['Raconte-moi une histoire.', 'Et ensuite ?'],
      chatReplies: [
        { ok: true, text: 'Il était une fois un robot.' },
        { ok: true, text: 'Il parla.' },
      ],
      playbacks: [{ gate: playing.promise }],
    });
    await wakeBeniAndAsk(beni);

    // The phrase, and the next question in the same breath.
    beni.hear(makeFrame(11), PHRASE, PHRASE_END, makeFrame(51), ...END_OF_QUESTION);
    await settle();
    await beni.conversation.waitUntilTheTurnEnds();

    expect(beni.transcribed.map(({ wav }) => framesOfTheWav(wav))).toEqual([
      [1000, ...END_OF_QUESTION_SAMPLES],
      [51, ...END_OF_QUESTION_SAMPLES],
    ]);
    expect(beni.played).toEqual(['Il était une fois un robot.', 'Il parla.']);
    expect(beni.chatRequests.at(-1)).toEqual([
      { role: 'system', content: SYSTEM_MESSAGES.fr },
      { role: 'user', content: 'Raconte-moi une histoire.' },
      { role: 'assistant', content: 'Il était une fois un robot.', toolCalls: [] },
      { role: 'user', content: 'Et ensuite ?' },
    ]);
  });

  it('stops the acknowledgement that Beni says while it reads Twake, and the answer never comes', async () => {
    const acknowledging = Promise.withResolvers<undefined>();
    const beni = setUp({
      wakeWord: {},
      chatReplies: [
        callingTool('twake-dav__get_todays_schedule'),
        { ok: true, text: 'Votre agenda est libre.' },
      ],
      playbacks: [{ gate: acknowledging.promise }],
    });
    await beni.conversation.renderAcknowledgements();
    await wakeBeniAndAsk(beni);

    beni.hear(PHRASE_END);
    await settle();

    expect(beni.played).toEqual(['Je regarde votre agenda.']);
    expect(beni.speaker.at(-1)).toEqual({ stoppedAtMs: 0 });
    expect(linesOf(beni).map((event) => event.type)).toEqual([
      'heard',
      'acknowledgement',
      'stopped',
    ]);
    expect(phasesOf(beni).slice(-2)).toEqual(['thinking', 'listening']);
    expect(logsOf(beni, 'turn_stopped')).toEqual([turnStoppedDuring('thinking')]);
    expect(logsOf(beni, 'acknowledgement_failed')).toEqual([]);
  });

  it("cancels the language model's request while Beni thinks, and says nothing", async () => {
    const beni = setUp({ wakeWord: {}, chatReplies: ['held'] });
    await wakeBeniAndAsk(beni);

    beni.hear(PHRASE_END);
    await settle();

    expect(beni.cancelled).toEqual(['chat model']);
    expect(beni.voicesAsked).toEqual([]);
    expect(problemsOf(beni)).toEqual([]);
    expect(linesOf(beni).map((event) => event.type)).toEqual(['heard', 'stopped']);
    expect(phasesOf(beni).slice(-2)).toEqual(['thinking', 'listening']);
    expect(logsOf(beni, 'turn_stopped')).toEqual([turnStoppedDuring('thinking')]);
  });

  it('ends the turn at once during the transcription, whose result goes unheeded', async () => {
    const transcription = Promise.withResolvers<undefined>();
    const beni = setUp({ wakeWord: {}, transcriptionGate: transcription.promise });
    await wakeBeniAndAsk(beni);

    beni.hear(PHRASE_END);
    await settle();
    const endedBeforeTheTranscription = phasesOf(beni).at(-1) === 'listening';
    transcription.resolve(undefined);
    await settle();

    expect(endedBeforeTheTranscription).toBe(true);
    expect(beni.chatRequests).toEqual([]);
    expect(linesOf(beni)).toEqual([{ type: 'stopped' }]);
    expect(logsOf(beni, 'turn_stopped')).toEqual([turnStoppedDuring('transcribing')]);
  });

  it('stops a turn whose question was asked with the talk key, in the microphone that is open', async () => {
    const playing = Promise.withResolvers<undefined>();
    const beni = setUp({
      wakeWord: {},
      questions: ['Raconte-moi une histoire.'],
      playbacks: [{ gate: playing.promise }],
    });
    await beni.conversation.start();
    await beni.conversation.pushToTalk();
    beni.hear(SPEECH);

    const answering = beni.conversation.pushToTalk();
    await settle();
    beni.hear(PHRASE_END);
    await answering;

    expect(phasesOf(beni)).toEqual([
      'opening',
      'waiting',
      'listening',
      'transcribing',
      'thinking',
      'speaking',
      'listening',
    ]);
    expect(beni.speaker.at(-1)).toEqual({ stoppedAtMs: 0 });
    expect(logsOf(beni, 'wake_word')).toHaveLength(1);
  });

  it('waits for the wake word again, in the same microphone, once the question that followed is answered', async () => {
    const playing = Promise.withResolvers<undefined>();
    const beni = setUp({
      wakeWord: {},
      questions: ['Raconte-moi une histoire.', 'Et ensuite ?'],
      playbacks: [{ gate: playing.promise }],
    });
    await wakeBeniAndAsk(beni);
    beni.hear(PHRASE_END, makeFrame(61), ...END_OF_QUESTION);
    await settle();
    await beni.conversation.waitUntilTheTurnEnds();
    beni.hear(PHRASE_END);
    await settle();

    expect(phasesOf(beni).slice(-6)).toEqual([
      'listening',
      'transcribing',
      'thinking',
      'speaking',
      'waiting',
      'listening',
    ]);
    expect(beni.microphone).toEqual(['start']);
    expect(beni.wakeDetected.waits).toBe(4);
  });

  it('is left to the talk key once hands-free listening is muted: the wake word detector is not asked during a turn', async () => {
    const playing = Promise.withResolvers<undefined>();
    const beni = setUp({ wakeWord: {}, playbacks: [{ gate: playing.promise }] });
    await beni.conversation.start();
    await beni.conversation.muteOrUnmute();

    await askThenStop(beni);

    expect(beni.wakeDetected).toEqual({ waits: 1, frames: [], mostAtOnce: 0 });
    expect(linesOf(beni).at(-1)).toEqual({ type: 'stopped' });
    expect(phasesOf(beni).at(-1)).toBe('idle');
  });

  it('is left to the talk key as soon as M mutes hands-free listening during a turn', async () => {
    const playing = Promise.withResolvers<undefined>();
    const beni = setUp({ wakeWord: {}, playbacks: [{ gate: playing.promise }] });
    await wakeBeniAndAsk(beni);

    await beni.conversation.muteOrUnmute();
    await beni.conversation.pushToTalk();
    await settle();

    expect(beni.microphone).toEqual(['start', 'discard']);
    expect(beni.wakeDetected.frames).toEqual([3000, PHRASE_END_SAMPLE]);
    expect(logsOf(beni, 'wake_word')).toHaveLength(1);
    expect(logsOf(beni, 'turn_stopped')).toEqual([turnStoppedDuring('speaking')]);
    expect(phasesOf(beni).at(-1)).toBe('idle');
  });

  it('is back as soon as M turns hands-free listening on again during a turn: the microphone opens, and the wake word stops the rest of the turn', async () => {
    const playing = Promise.withResolvers<undefined>();
    const beni = setUp({
      wakeWord: {},
      questions: ['Raconte-moi une histoire.'],
      playbacks: [{ gate: playing.promise }],
    });
    await wakeBeniAndAsk(beni);
    await beni.conversation.muteOrUnmute();
    await beni.conversation.muteOrUnmute();

    beni.hear(PHRASE_END);
    await settle();

    expect(beni.microphone).toEqual(['start', 'discard', 'start']);
    expect(beni.speaker.at(-1)).toEqual({ stoppedAtMs: 0 });
    expect(phasesOf(beni).slice(-2)).toEqual(['speaking', 'listening']);
    expect(logsOf(beni, 'turn_stopped')).toEqual([turnStoppedDuring('speaking')]);
    expect(logsOf(beni, 'wake_word')).toHaveLength(2);
  });

  it('is back too in a turn whose question was asked with the talk key, while hands-free listening was muted', async () => {
    const playing = Promise.withResolvers<undefined>();
    const beni = setUp({
      wakeWord: {},
      questions: ['Raconte-moi une histoire.'],
      playbacks: [{ gate: playing.promise }],
    });
    await beni.conversation.start();
    await beni.conversation.muteOrUnmute();
    await beni.conversation.pushToTalk();
    beni.hear(SPEECH);
    const answering = beni.conversation.pushToTalk();
    await settle();

    await beni.conversation.muteOrUnmute();
    beni.hear(PHRASE_END);
    await answering;

    expect(beni.microphone).toEqual(['start', 'discard', 'start', 'stop', 'start']);
    expect(phasesOf(beni).slice(-2)).toEqual(['speaking', 'listening']);
    expect(logsOf(beni, 'turn_stopped')).toEqual([turnStoppedDuring('speaking')]);
  });

  it('waits for the wake word in the microphone that M opened during the turn, once the turn ends', async () => {
    const playing = Promise.withResolvers<undefined>();
    const beni = setUp({
      wakeWord: {},
      questions: ['Bonjour.'],
      playbacks: [{ gate: playing.promise }],
    });
    await wakeBeniAndAsk(beni);
    await beni.conversation.muteOrUnmute();
    await beni.conversation.muteOrUnmute();

    playing.resolve(undefined);
    await beni.conversation.waitUntilTheTurnEnds();
    beni.hear(PHRASE_END);
    await settle();

    expect(beni.microphone).toEqual(['start', 'discard', 'start']);
    expect(phasesOf(beni).slice(-3)).toEqual(['speaking', 'waiting', 'listening']);
  });

  it('lets go of the microphone that opens during a turn when M mutes again before it is open', async () => {
    const opening = Promise.withResolvers<undefined>();
    const playing = Promise.withResolvers<undefined>();
    const beni = setUp({
      wakeWord: {},
      questions: ['Bonjour.'],
      playbacks: [{ gate: playing.promise }],
      microphoneStarts: [{}, { gate: opening.promise }],
    });
    await wakeBeniAndAsk(beni);
    await beni.conversation.muteOrUnmute();
    const unmuting = beni.conversation.muteOrUnmute();
    await beni.conversation.muteOrUnmute();

    opening.resolve(undefined);
    await unmuting;
    playing.resolve(undefined);
    await beni.conversation.waitUntilTheTurnEnds();

    expect(beni.microphone).toEqual(['start', 'discard', 'start', 'discard']);
    expect(phasesOf(beni).slice(-2)).toEqual(['speaking', 'idle']);
  });

  it('lets go of the microphone that opens too late, when the turn ends first and has opened another', async () => {
    const opening = Promise.withResolvers<undefined>();
    const playing = Promise.withResolvers<undefined>();
    const beni = setUp({
      wakeWord: {},
      questions: ['Bonjour.'],
      playbacks: [{ gate: playing.promise }],
      microphoneStarts: [{}, { gate: opening.promise }],
    });
    await wakeBeniAndAsk(beni);
    await beni.conversation.muteOrUnmute();
    const unmuting = beni.conversation.muteOrUnmute();
    playing.resolve(undefined);
    await beni.conversation.waitUntilTheTurnEnds();

    opening.resolve(undefined);
    await unmuting;

    expect(beni.microphone).toEqual(['start', 'discard', 'start', 'start', 'discard']);
    expect(phasesOf(beni).slice(-4)).toEqual(['speaking', 'idle', 'opening', 'waiting']);
  });

  it('shows why, and mutes hands-free listening again, when the microphone cannot open during a turn, which goes on', async () => {
    const transcription = Promise.withResolvers<undefined>();
    const beni = setUp({
      wakeWord: {},
      transcriptionGate: transcription.promise,
      questions: ['Bonjour.'],
      microphoneStarts: [{}, { error: 'the microphone sent no audio' }],
    });
    await wakeBeniAndAsk(beni);
    await beni.conversation.muteOrUnmute();

    await beni.conversation.muteOrUnmute();
    const duringTheTurn = problemsOf(beni);
    transcription.resolve(undefined);
    await beni.conversation.waitUntilTheTurnEnds();

    expect(duringTheTurn).toEqual([
      { type: 'problem', stage: 'recording', message: 'the microphone sent no audio' },
    ]);
    expect(problemsOf(beni)).toEqual(duringTheTurn);
    expect(beni.shown.filter((event) => event.type === 'hands-free')).toEqual([
      { type: 'hands-free', muted: true },
      { type: 'hands-free', muted: false },
      { type: 'hands-free', muted: true },
    ]);
    expect(beni.played).toEqual(['Bonjour.']);
    expect(phasesOf(beni).at(-1)).toBe('idle');
  });

  it('shows why, and mutes hands-free listening, when the detector cannot tell during a turn, which goes on', async () => {
    const transcription = Promise.withResolvers<undefined>();
    const beni = setUp({
      wakeWord: { failure: 'the model could not run', failsAtFrame: 3 },
      transcriptionGate: transcription.promise,
      questions: ['Bonjour.'],
    });
    await wakeBeniAndAsk(beni);

    beni.hear(makeFrame(1), makeFrame(2), makeFrame(3), makeFrame(4));
    await settle();
    transcription.resolve(undefined);
    await beni.conversation.waitUntilTheTurnEnds();

    expect(problemsOf(beni)).toEqual([
      { type: 'problem', stage: 'wake word detection', message: 'the model could not run' },
    ]);
    expect(beni.shown).toContainEqual({ type: 'hands-free', muted: true });
    expect(beni.wakeDetected.frames).toEqual([3000, PHRASE_END_SAMPLE, 1, 2, 3]);
    expect(beni.played).toEqual(['Bonjour.']);
    expect(phasesOf(beni).at(-1)).toBe('idle');
  });

  it("cancels the robot's speech through its body, and then listens, with its LEDs blue", async () => {
    const beni = setUp({
      output: 'robot',
      wakeWord: {},
      questions: ['Raconte-moi une histoire.'],
      chatReplies: [{ ok: true, text: 'Il était une fois un robot.' }],
      robot: { hearsTheWakePhraseWhileSaying: 'Il était une fois un robot.' },
    });
    await wakeBeniAndAsk(beni);
    await beni.conversation.waitUntilTheTurnEnds();
    await settle();

    expect(speakingTimelineOf(beni)).toEqual([
      'phase speaking',
      'releaseLeds',
      'say',
      'cancelSpeech',
      'speech cancelled',
      'phase listening',
      'lightLeds blue',
    ]);
    expect(problemsOf(beni)).toEqual([]);
    expect(linesOf(beni).at(-1)).toEqual({ type: 'stopped' });
    expect(logsOf(beni, 'turn_stopped')).toEqual([turnStoppedDuring('speaking')]);
  });

  it("cancels the robot's acknowledgement while it reads Twake, and the answer never comes", async () => {
    const beni = setUp({
      output: 'robot',
      wakeWord: {},
      chatReplies: [
        callingTool('twake-dav__get_todays_schedule'),
        { ok: true, text: 'Votre agenda est libre.' },
      ],
      robot: { hearsTheWakePhraseWhileSaying: 'Je regarde votre agenda.' },
    });
    await beni.conversation.renderAcknowledgements();
    await wakeBeniAndAsk(beni);
    await beni.conversation.waitUntilTheTurnEnds();
    await settle();

    expect(beni.timeline.slice(beni.timeline.indexOf('phase thinking'))).toEqual([
      'phase thinking',
      'releaseLeds',
      'say',
      'cancelSpeech',
      'speech cancelled',
      'phase listening',
      'lightLeds blue',
    ]);
    expect(beni.said).toEqual(['Je regarde votre agenda.']);
    expect(problemsOf(beni)).toEqual([]);
    expect(logsOf(beni, 'acknowledgement_failed')).toEqual([]);
    expect(logsOf(beni, 'turn_stopped')).toEqual([turnStoppedDuring('thinking')]);
  });

  it("keeps what the presenter says while the body cancels the robot's speech, for the next question", async () => {
    const cancelling = Promise.withResolvers<undefined>();
    const beni = setUp({
      output: 'robot',
      wakeWord: {},
      questions: ['Raconte-moi une histoire.', 'Et ensuite ?'],
      chatReplies: [
        { ok: true, text: 'Il était une fois un robot.' },
        { ok: true, text: 'Il parla.' },
      ],
      robot: {
        hearsTheWakePhraseWhileSaying: 'Il était une fois un robot.',
        cancelGate: cancelling.promise,
      },
    });
    await wakeBeni(beni);
    beni.hear(SPEECH, ...END_OF_QUESTION);
    await settleUntil(() => beni.timeline.includes('cancelSpeech'));

    beni.hear(makeFrame(81), ...END_OF_QUESTION);
    await settle();
    const whileTheBodyCancels = phasesOf(beni).at(-1);
    cancelling.resolve(undefined);
    await beni.conversation.waitUntilTheTurnEnds();
    await settle();
    await beni.conversation.waitUntilTheTurnEnds();

    expect(whileTheBodyCancels).toBe('speaking');
    expect(beni.transcribed.map(({ wav }) => framesOfTheWav(wav))).toEqual([
      [1000, ...END_OF_QUESTION_SAMPLES],
      [81, ...END_OF_QUESTION_SAMPLES],
    ]);
    expect(beni.said).toEqual(['Il était une fois un robot.', 'Il parla.']);
  });
});

describe("Beni's own voice saying its name", () => {
  /** An answer that names Beni, as the persona lets Beni do when it says who it is. */
  const NAMING_ANSWER = 'Je suis Beni, votre assistant vocal.';

  it('does not stop Beni as it speaks: the wake word detector does not hear the microphone then', async () => {
    const playing = Promise.withResolvers<undefined>();
    const beni = setUp({
      wakeWord: {},
      questions: ['Qui es-tu ?'],
      chatReplies: [{ ok: true, text: NAMING_ANSWER }],
      playbacks: [{ gate: playing.promise }],
    });
    await wakeBeniAndAsk(beni);

    beni.hear(PHRASE_END);
    await settle();
    const whileSaying = phasesOf(beni).at(-1);
    playing.resolve(undefined);
    await beni.conversation.waitUntilTheTurnEnds();

    expect(whileSaying).toBe('speaking');
    expect(beni.wakeDetected.frames).toEqual([3000, PHRASE_END_SAMPLE]);
    expect(linesOf(beni).map((event) => event.type)).toEqual(['heard', 'answer']);
    expect(timingsOf(beni)).not.toBeNull();
    expect(logsOf(beni, 'turn_stopped')).toEqual([]);
    expect(logsOf(beni, 'wake_word')).toHaveLength(1);
    expect(phasesOf(beni).at(-1)).toBe('waiting');
  });

  it.each(['Je suis BENI.', 'Je suis Béni.', 'Je suis beni, un assistant vocal.'])(
    'does not hear the microphone while it says "%s" either',
    async (text) => {
      const playing = Promise.withResolvers<undefined>();
      const beni = setUp({
        wakeWord: {},
        chatReplies: [{ ok: true, text }],
        playbacks: [{ gate: playing.promise }],
      });
      await wakeBeniAndAsk(beni);

      beni.hear(PHRASE_END);
      await settle();
      playing.resolve(undefined);
      await beni.conversation.waitUntilTheTurnEnds();

      expect(beni.wakeDetected.frames).toEqual([3000, PHRASE_END_SAMPLE]);
      expect(logsOf(beni, 'turn_stopped')).toEqual([]);
    },
  );

  it('is still stopped by the talk key', async () => {
    const playing = Promise.withResolvers<undefined>();
    const beni = setUp({
      wakeWord: {},
      chatReplies: [{ ok: true, text: NAMING_ANSWER }],
      playbacks: [{ gate: playing.promise }],
    });
    await wakeBeniAndAsk(beni);

    await beni.conversation.pushToTalk();
    await beni.conversation.waitUntilTheTurnEnds();

    expect(beni.speaker.at(-1)).toEqual({ stoppedAtMs: 0 });
    expect(linesOf(beni).at(-1)).toEqual({ type: 'stopped' });
    expect(phasesOf(beni).at(-1)).toBe('waiting');
  });

  it("hears the microphone again a second after the answer, which is the own-name guard's margin", async () => {
    const beni = setUp({
      wakeWord: {},
      chatReplies: [{ ok: true, text: NAMING_ANSWER }],
      durations: { playback: 2000 },
    });
    await wakeBeniAndAsk(beni);
    await beni.conversation.waitUntilTheTurnEnds();

    beni.hear(PHRASE_END);
    await settle();
    const rightAfter = phasesOf(beni).at(-1);
    beni.clock.advance(NAME_MARGIN_MS - 1);
    beni.hear(PHRASE_END);
    await settle();
    const justBeforeTheNameMargin = phasesOf(beni).at(-1);
    beni.clock.advance(1);
    beni.hear(PHRASE_END);
    await settle();

    expect([rightAfter, justBeforeTheNameMargin]).toEqual(['waiting', 'waiting']);
    expect(phasesOf(beni).at(-1)).toBe('listening');
    expect(beni.wakeDetected.frames).toEqual([3000, PHRASE_END_SAMPLE, PHRASE_END_SAMPLE]);
  });

  it("does not keep the question that the talk key asks within the own-name guard's margin from being heard", async () => {
    const beni = setUp({
      wakeWord: {},
      questions: ['Qui es-tu ?', 'Et le temps ?'],
      chatReplies: [{ ok: true, text: NAMING_ANSWER }],
    });
    await wakeBeniAndAsk(beni);
    await beni.conversation.waitUntilTheTurnEnds();

    await beni.conversation.pushToTalk();
    beni.hear(makeFrame(41), ...END_OF_QUESTION);
    await settle();
    await beni.conversation.waitUntilTheTurnEnds();

    expect(beni.transcribed.map(({ wav }) => framesOfTheWav(wav))).toEqual([
      [1000, ...END_OF_QUESTION_SAMPLES],
      [41, ...END_OF_QUESTION_SAMPLES],
    ]);
    expect(beni.played).toEqual([NAMING_ANSWER, 'Et le temps ?']);
  });

  it("does not wait for the own-name guard's margin after an answer that does not name Beni", async () => {
    const beni = setUp({ wakeWord: {}, chatReplies: [{ ok: true, text: 'Il est midi.' }] });
    await wakeBeniAndAsk(beni);
    await beni.conversation.waitUntilTheTurnEnds();

    beni.hear(PHRASE_END);
    await settle();

    expect(phasesOf(beni).at(-1)).toBe('listening');
  });

  it("does not cancel the robot's speech while the robot says Beni's name", async () => {
    const beni = setUp({
      output: 'robot',
      wakeWord: {},
      chatReplies: [{ ok: true, text: NAMING_ANSWER }],
      robot: { hearsTheWakePhraseWhileSaying: NAMING_ANSWER },
    });
    await wakeBeniAndAsk(beni);
    await beni.conversation.waitUntilTheTurnEnds();
    await settle();

    expect(beni.timeline).not.toContain('cancelSpeech');
    expect(beni.wakeDetected.frames).toEqual([3000, PHRASE_END_SAMPLE]);
    expect(timingsOf(beni)).not.toBeNull();
    expect(phasesOf(beni).at(-1)).toBe('waiting');
  });

  it("hears the microphone again a second after the robot has said its name, which is the own-name guard's margin", async () => {
    const beni = setUp({
      output: 'robot',
      wakeWord: {},
      chatReplies: [{ ok: true, text: NAMING_ANSWER }],
    });
    await wakeBeniAndAsk(beni);
    await beni.conversation.waitUntilTheTurnEnds();

    beni.clock.advance(NAME_MARGIN_MS - 1);
    beni.hear(PHRASE_END);
    await settle();
    const justBeforeTheNameMargin = phasesOf(beni).at(-1);
    beni.clock.advance(1);
    beni.hear(PHRASE_END);
    await settle();

    expect(justBeforeTheNameMargin).toBe('waiting');
    expect(phasesOf(beni).at(-1)).toBe('listening');
  });

  it("does not cancel the robot's speech for a wake phrase that the robot's own microphone hears, whatever Beni says, as it hears Beni's voice too", async () => {
    const beni = setUp({
      output: 'robot',
      listensThroughTheRobot: true,
      wakeWord: {},
      chatReplies: [{ ok: true, text: 'Il était une fois un robot.' }],
      robot: { hearsTheWakePhraseWhileSaying: 'Il était une fois un robot.' },
    });
    await wakeBeniAndAsk(beni);
    await beni.conversation.waitUntilTheTurnEnds();
    await settle();

    expect(beni.timeline).not.toContain('cancelSpeech');
    expect(phasesOf(beni).at(-1)).toBe('waiting');
  });

  it("hears the robot's own microphone again a second after the robot has spoken, which is the own-name guard's margin", async () => {
    const beni = setUp({
      output: 'robot',
      listensThroughTheRobot: true,
      wakeWord: {},
      chatReplies: [{ ok: true, text: 'Il était une fois un robot.' }],
    });
    await wakeBeniAndAsk(beni);
    await beni.conversation.waitUntilTheTurnEnds();

    beni.clock.advance(NAME_MARGIN_MS - 1);
    beni.hear(PHRASE_END);
    await settle();
    const justBeforeTheNameMargin = phasesOf(beni).at(-1);
    beni.clock.advance(1);
    beni.hear(PHRASE_END);
    await settle();

    expect(justBeforeTheNameMargin).toBe('waiting');
    expect(phasesOf(beni).at(-1)).toBe('listening');
  });

  it("begins to cover the microphone when the body is handed the audio, not when it is asked to speak: the wake phrase before then stops the robot's speech", async () => {
    const beni = setUp({
      output: 'robot',
      wakeWord: {},
      chatReplies: [{ ok: true, text: NAMING_ANSWER }],
      robot: { hearsTheWakePhraseBeforeTheAudio: NAMING_ANSWER },
    });
    await wakeBeniAndAsk(beni);
    await beni.conversation.waitUntilTheTurnEnds();
    await settle();

    expect(beni.timeline).toContain('cancelSpeech');
    expect(beni.wakeDetected.frames).toEqual([3000, PHRASE_END_SAMPLE, PHRASE_END_SAMPLE]);
    expect(logsOf(beni, 'turn_stopped')).toEqual([turnStoppedDuring('speaking')]);
  });
});

describe('muting hands-free listening', () => {
  it('closes the microphone and leaves Beni idle, with a notice, when M is pressed while it waits', async () => {
    const beni = setUp({ wakeWord: {} });
    await beni.conversation.start();

    await beni.conversation.muteOrUnmute();

    expect(beni.microphone).toEqual(['start', 'discard']);
    expect(beni.shown.slice(-2)).toEqual([
      { type: 'hands-free', muted: true },
      { type: 'phase', phase: 'idle' },
    ]);
    expect(logsOf(beni, 'hands_free')).toEqual([
      { level: 'info', event: 'hands_free', fields: { state: 'muted' } },
    ]);
  });

  it('drops the question that Beni listens to, unheard', async () => {
    const beni = setUp({ wakeWord: {} });
    await wakeBeni(beni);
    beni.hear(SPEECH, SPEECH);
    await settle();

    await beni.conversation.muteOrUnmute();
    await settle();

    expect(beni.microphone).toEqual(['start', 'discard']);
    expect(beni.transcribed).toEqual([]);
    expect(phasesOf(beni)).toEqual(['opening', 'waiting', 'listening', 'idle']);
    expect(logsOf(beni, 'question_ended')).toEqual([
      { level: 'info', event: 'question_ended', fields: { how: 'muted', listeningMs: 0 } },
    ]);
  });

  it('closes the microphone at once during a turn, which goes on, and then leaves Beni idle', async () => {
    const transcription = Promise.withResolvers<undefined>();
    const beni = setUp({
      wakeWord: {},
      transcriptionGate: transcription.promise,
      questions: ['Bonjour.'],
    });
    await wakeBeniAndAsk(beni);

    await beni.conversation.muteOrUnmute();
    const duringTheTurn = { microphone: [...beni.microphone], phase: phasesOf(beni).at(-1) };
    transcription.resolve(undefined);
    await beni.conversation.waitUntilTheTurnEnds();

    expect(duringTheTurn).toEqual({ microphone: ['start', 'discard'], phase: 'transcribing' });
    expect(beni.shown).toContainEqual({ type: 'hands-free', muted: true });
    expect(beni.played).toEqual(['Bonjour.']);
    expect(phasesOf(beni).at(-1)).toBe('idle');
    expect(beni.microphone).toEqual(['start', 'discard']);
  });

  it('is taken into account as the microphone opens: it is closed once it has', async () => {
    const opening = Promise.withResolvers<undefined>();
    const beni = setUp({ wakeWord: {}, microphoneGate: opening.promise });

    const starting = beni.conversation.start();
    await beni.conversation.muteOrUnmute();
    opening.resolve(undefined);
    await starting;

    expect(beni.microphone).toEqual(['start', 'discard']);
    expect(phasesOf(beni)).toEqual(['opening', 'idle']);
    expect(beni.shown.filter((event) => event.type === 'hands-free')).toEqual([
      { type: 'hands-free', muted: true },
    ]);
  });

  it('leaves the talk key its own microphone for each question', async () => {
    const beni = setUp({ wakeWord: {}, questions: ['Bonjour.'] });
    await beni.conversation.start();
    await beni.conversation.muteOrUnmute();

    await askAQuestion(beni);

    expect(beni.microphone).toEqual(['start', 'discard', 'start', 'stop']);
    expect(phasesOf(beni)).toEqual([
      'opening',
      'waiting',
      'idle',
      'opening',
      'listening',
      'transcribing',
      'thinking',
      'speaking',
      'idle',
    ]);
    expect(beni.played).toEqual(['Bonjour.']);
    expect(beni.wakeDetected.frames).toEqual([]);
  });

  it('does nothing without a wake word detector, as there is no hands-free listening to mute', async () => {
    const beni = setUp();
    await beni.conversation.start();

    await beni.conversation.muteOrUnmute();

    expect(beni.shown).toEqual([{ type: 'phase', phase: 'idle' }]);
    expect(beni.microphone).toEqual([]);
    expect(beni.logs).toEqual([]);
  });
});

describe('turning hands-free listening back on', () => {
  it('opens the microphone again and waits for the wake word, which then wakes Beni', async () => {
    const beni = setUp({ wakeWord: {} });
    await beni.conversation.start();
    await beni.conversation.muteOrUnmute();

    await beni.conversation.muteOrUnmute();
    beni.hear(PHRASE_END);
    await settle();

    expect(beni.shown.slice(3, 7)).toEqual([
      { type: 'phase', phase: 'idle' },
      { type: 'hands-free', muted: false },
      { type: 'phase', phase: 'opening' },
      { type: 'phase', phase: 'waiting' },
    ]);
    expect(beni.microphone).toEqual(['start', 'discard', 'start']);
    expect(phasesOf(beni).at(-1)).toBe('listening');
    expect(logsOf(beni, 'hands_free').map(({ fields }) => fields)).toEqual([
      { state: 'muted' },
      { state: 'on' },
    ]);
  });

  it('waits until a question asked with the talk key is answered', async () => {
    const beni = setUp({ wakeWord: {}, questions: ['Bonjour.'] });
    await beni.conversation.start();
    await beni.conversation.muteOrUnmute();
    await beni.conversation.pushToTalk();

    await beni.conversation.muteOrUnmute();
    const whileListening = [...beni.microphone];
    await beni.conversation.pushToTalk();

    expect(whileListening).toEqual(['start', 'discard', 'start']);
    expect(beni.microphone).toEqual(['start', 'discard', 'start', 'stop', 'start']);
    expect(phasesOf(beni).slice(-4)).toEqual(['speaking', 'idle', 'opening', 'waiting']);
  });

  it('wakes Beni all the same when it was muted and turned back on as the microphone opened', async () => {
    const opening = Promise.withResolvers<undefined>();
    const beni = setUp({ wakeWord: {}, microphoneGate: opening.promise });

    const starting = beni.conversation.start();
    await beni.conversation.muteOrUnmute();
    await beni.conversation.muteOrUnmute();
    opening.resolve(undefined);
    await starting;
    beni.hear(PHRASE_END);
    await settle();

    expect(beni.microphone).toEqual(['start']);
    expect(phasesOf(beni)).toEqual(['opening', 'waiting', 'listening']);
  });
});

describe('the LEDs that Beni asks the robot for in hands-free listening', () => {
  it('are a soft white while Beni waits, blue while it listens, amber while it thinks, off once muted', async () => {
    const beni = setUp({ output: 'robot', wakeWord: {}, questions: ['Quelle heure est-il ?'] });

    await wakeBeniAndAsk(beni);
    await beni.conversation.waitUntilTheTurnEnds();
    await beni.conversation.muteOrUnmute();
    await settle();

    expect(beni.timeline).toEqual([
      'phase opening',
      'phase waiting',
      'lightLeds soft-white',
      'phase listening',
      'lightLeds blue',
      'phase transcribing',
      'lightLeds amber',
      'phase thinking',
      'phase speaking',
      'releaseLeds',
      'say',
      'phase waiting',
      'lightLeds soft-white',
      'phase idle',
      'turnLedsOff',
    ]);
  });

  it('go back to the robot for good with the last of the session', async () => {
    const beni = setUp({ output: 'robot', wakeWord: {} });
    await beni.conversation.start();

    await beni.conversation.shutdown();

    expect(beni.timeline.slice(-2)).toEqual(['lightLeds soft-white', 'releaseLedsForGood']);
    expect(beni.microphone).toEqual(['start', 'discard']);
  });

  it('go back to the robot for good with the last of the session even when hands-free listening is muted', async () => {
    const beni = setUp({ output: 'robot', wakeWord: {} });
    await beni.conversation.start();
    await beni.conversation.muteOrUnmute();
    await settle();

    await beni.conversation.shutdown();

    expect(beni.timeline.slice(-3)).toEqual(['phase idle', 'turnLedsOff', 'releaseLedsForGood']);
  });
});

describe('a wake word detector that cannot tell', () => {
  it('shows why, mutes hands-free listening and leaves Beni idle, and asks the detector no more', async () => {
    const beni = setUp({ wakeWord: { failure: 'the model could not run', failsAtFrame: 2 } });
    await beni.conversation.start();

    beni.hear(makeFrame(1), makeFrame(2), makeFrame(3), makeFrame(4));
    await settle();

    expect(beni.shown.slice(-3)).toEqual([
      { type: 'problem', stage: 'wake word detection', message: 'the model could not run' },
      { type: 'hands-free', muted: true },
      { type: 'phase', phase: 'idle' },
    ]);
    expect(beni.wakeDetected.frames).toEqual([1, 2]);
    expect(beni.microphone).toEqual(['start', 'discard']);
  });

  it('counts a detector that throws as one that cannot tell', async () => {
    const beni = setUp({ wakeWord: { failure: new Error('the model crashed') } });
    await beni.conversation.start();

    beni.hear(makeFrame(1));
    await settle();

    expect(beni.shown).toContainEqual({
      type: 'problem',
      stage: 'wake word detection',
      message: 'the model crashed',
    });
    expect(phasesOf(beni).at(-1)).toBe('idle');
  });

  it('leaves the talk key working, and M a way to try again', async () => {
    const beni = setUp({
      wakeWord: { failure: 'the model could not run' },
      questions: ['Bonjour.'],
    });
    await beni.conversation.start();
    beni.hear(makeFrame(1));
    await settle();

    await askAQuestion(beni);
    await beni.conversation.muteOrUnmute();

    expect(beni.played).toEqual(['Bonjour.']);
    expect(beni.microphone).toEqual(['start', 'discard', 'start', 'stop', 'start']);
    expect(beni.wakeDetected.waits).toBe(2);
    expect(phasesOf(beni).at(-1)).toBe('waiting');
  });

  it('still mutes hands-free listening when showing the problem throws, as no display should', async () => {
    const beni = setUp({
      wakeWord: { failure: 'the model could not run' },
      displayFailure: new Error('the terminal is gone'),
    });
    await beni.conversation.start();

    beni.hear(makeFrame(1));
    await settle();

    expect(phasesOf(beni).at(-1)).toBe('idle');
    expect(beni.microphone).toEqual(['start', 'discard']);
    expect(logsOf(beni, 'wake_listening_failed')).toEqual([
      {
        level: 'error',
        event: 'wake_listening_failed',
        fields: { message: 'the terminal is gone' },
      },
    ]);
  });
});

describe('a microphone that cannot stay open', () => {
  it('shows why, mutes hands-free listening and leaves Beni idle, when it cannot start', async () => {
    const beni = setUp({ wakeWord: {}, microphoneError: 'the microphone sent no audio' });

    await beni.conversation.start();

    expect(beni.shown).toEqual([
      { type: 'phase', phase: 'opening' },
      { type: 'problem', stage: 'recording', message: 'the microphone sent no audio' },
      { type: 'hands-free', muted: true },
      { type: 'phase', phase: 'idle' },
    ]);
    expect(beni.microphone).toEqual(['start']);
  });

  it('shows why, mutes hands-free listening and leaves Beni idle, when it stops by itself while Beni waits', async () => {
    const beni = setUp({ wakeWord: {} });
    await beni.conversation.start();

    beni.loseTheMicrophone('the capture stopped: ffmpeg exited');
    await settle();

    expect(beni.shown.slice(-3)).toEqual([
      { type: 'problem', stage: 'recording', message: 'the capture stopped: ffmpeg exited' },
      { type: 'hands-free', muted: true },
      { type: 'phase', phase: 'idle' },
    ]);
    expect(beni.microphone).toEqual(['start', 'discard']);
  });

  it('drops the question that was asked in it, when it stops by itself', async () => {
    const beni = setUp({ wakeWord: {} });
    await wakeBeni(beni);
    beni.hear(SPEECH);
    await settle();

    beni.loseTheMicrophone('the capture stopped: ffmpeg exited');
    await settle();

    expect(beni.transcribed).toEqual([]);
    expect(phasesOf(beni)).toEqual(['opening', 'waiting', 'listening', 'idle']);
    expect(logsOf(beni, 'question_ended')).toEqual([
      { level: 'info', event: 'question_ended', fields: { how: 'failed', listeningMs: 0 } },
    ]);
  });

  it('lets the turn that it stops under go on, and leaves Beni idle at its end', async () => {
    const transcription = Promise.withResolvers<undefined>();
    const beni = setUp({
      wakeWord: {},
      transcriptionGate: transcription.promise,
      questions: ['Bonjour.'],
    });
    await wakeBeniAndAsk(beni);

    beni.loseTheMicrophone('the capture stopped: ffmpeg exited');
    transcription.resolve(undefined);
    await beni.conversation.waitUntilTheTurnEnds();

    expect(beni.played).toEqual(['Bonjour.']);
    expect(phasesOf(beni).at(-1)).toBe('idle');
    expect(problemsOf(beni)).toEqual([
      { type: 'problem', stage: 'recording', message: 'the capture stopped: ffmpeg exited' },
    ]);
  });

  it('is logged, and not thrown to the recorder, when showing why throws, as no display should', async () => {
    const beni = setUp({ wakeWord: {}, displayFailure: new Error('the terminal is gone') });
    await beni.conversation.start();

    beni.loseTheMicrophone('the capture stopped: ffmpeg exited');
    await settle();

    expect(phasesOf(beni).at(-1)).toBe('idle');
    expect(logsOf(beni, 'capture_loss_failed')).toEqual([
      {
        level: 'error',
        event: 'capture_loss_failed',
        fields: { message: 'the terminal is gone' },
      },
    ]);
  });
});

describe('shutting down in hands-free listening', () => {
  it('lets go of the microphone that stays open, once', async () => {
    const beni = setUp({ wakeWord: {} });
    await beni.conversation.start();

    await beni.conversation.shutdown();

    expect(beni.microphone).toEqual(['start', 'discard']);
  });

  it('drops the question that was being asked in it, unheard', async () => {
    const beni = setUp({ wakeWord: {} });
    await wakeBeni(beni);
    beni.hear(SPEECH);

    await beni.conversation.shutdown();
    await settle();

    expect(beni.microphone).toEqual(['start', 'discard']);
    expect(beni.transcribed).toEqual([]);
  });

  it('lets go of the microphone as soon as it has opened, when it was still opening', async () => {
    const opening = Promise.withResolvers<undefined>();
    const beni = setUp({ wakeWord: {}, microphoneGate: opening.promise });

    const starting = beni.conversation.start();
    await beni.conversation.shutdown();
    opening.resolve(undefined);
    await starting;

    expect(beni.microphone).toEqual(['start', 'discard']);
    expect(phasesOf(beni)).toEqual(['opening']);
  });
});

/**
 * The frames of silence that end a window with no speech: 4.7 s, which are 147 frames of 32 ms,
 * whole ones, as every limit is.
 */
const WINDOW_FRAMES = 147;

/** Lets each fake go on until Beni has said the answers of the given number of turns. */
function settleUntilAnswered(beni: Beni, turns: number): Promise<void> {
  return settleUntil(() => logsOf(beni, 'turn').length === turns);
}

/** Lets the margin that follows Beni's voice go by, 300 ms, so that Beni listens for a follow-up. */
async function passTheMargin(beni: Beni): Promise<void> {
  beni.clock.advance(300);
  await settle();
}

/**
 * Wakes Beni, has a question answered in the open microphone, and lets the margin go by: Beni
 * listens for a follow-up. The default question names Beni, which its answer says back, so the
 * tests that care give their own. The question is a frame of speech unless the test says otherwise.
 */
async function openAWindow(beni: Beni, speech: readonly AudioFrame[] = [SPEECH]): Promise<void> {
  await wakeBeniAndAsk(beni, speech);
  await settleUntilAnswered(beni, 1);
  await passTheMargin(beni);
}

/**
 * The presenter says a follow-up, with no wake phrase, in the window that is open, and Beni has
 * said its answer, the one of the given number of turns, to its end.
 */
async function askAFollowUp(beni: Beni, turns: number): Promise<void> {
  beni.hear(SPEECH, ...END_OF_QUESTION);
  await settle();
  await settleUntilAnswered(beni, turns);
}

/**
 * How each window ended, and how long it had been open when it did, whatever it followed: what a
 * window follows, an answer or the listening cue, is the business of the tests of its log.
 */
function windowEndsOf(beni: Beni): LogFields[] {
  return logsOf(beni, 'follow_up_ended').map(({ fields }) => ({
    how: fields.how ?? null,
    windowMs: fields.windowMs ?? null,
  }));
}

/** The timeline from the moment the first window opens. */
function windowTimelineOf(beni: Beni): string[] {
  return beni.timeline.slice(beni.timeline.indexOf('phase following-up'));
}

describe('follow-ups: the margin after an answer', () => {
  it('keeps Beni in its speaking phase for 300 ms after the end of its voice, then listens for a follow-up', async () => {
    const beni = setUp({
      wakeWord: {},
      followUps: true,
      questions: ['Quelle heure est-il ?'],
      durations: { playback: 2000 },
    });
    await wakeBeniAndAsk(beni);
    await settleUntilAnswered(beni, 1);

    const rightAfterTheVoice = phasesOf(beni).at(-1);
    beni.clock.advance(299);
    await settle();
    const justBeforeTheEnd = phasesOf(beni).at(-1);
    beni.clock.advance(1);
    await settle();

    expect([rightAfterTheVoice, justBeforeTheEnd]).toEqual(['speaking', 'speaking']);
    expect(phasesOf(beni)).toEqual([
      'opening',
      'waiting',
      'listening',
      'transcribing',
      'thinking',
      'speaking',
      'following-up',
    ]);
  });

  it('shows the timings and logs the turn before the margin, as the answer is over', async () => {
    const beni = setUp({ wakeWord: {}, followUps: true, questions: ['Quelle heure est-il ?'] });

    await wakeBeniAndAsk(beni);
    await settleUntilAnswered(beni, 1);

    expect(timingsOf(beni)).not.toBeNull();
    expect(logsOf(beni, 'turn')).toHaveLength(1);
    expect(logsOf(beni, 'follow_up_opened')).toEqual([]);
    expect(phasesOf(beni).at(-1)).toBe('speaking');
  });

  it('is stopped as usual by the wake phrase said in the margin: Beni listens at once, and no window opens', async () => {
    const beni = setUp({
      wakeWord: {},
      followUps: true,
      questions: ['Quelle heure est-il ?', 'Et demain ?'],
    });
    await wakeBeniAndAsk(beni);
    await settleUntilAnswered(beni, 1);

    beni.hear(PHRASE, PHRASE_END, makeFrame(31));
    await settle();

    expect(logsOf(beni, 'wake_word')).toHaveLength(2);
    expect(logsOf(beni, 'turn_stopped')).toEqual([turnStoppedDuring('speaking')]);
    expect(linesOf(beni).at(-1)).toEqual({ type: 'stopped' });
    expect(phasesOf(beni).at(-1)).toBe('listening');
    expect(logsOf(beni, 'follow_up_opened')).toEqual([]);
    // The next question is made of the frames after the phrase, as after any wake-up.
    expect(beni.detected.frames.slice(-1)).toEqual([31]);
  });

  it('opens no window once the turn that the wake phrase stopped in the margin has begun the next question', async () => {
    const beni = setUp({
      wakeWord: {},
      followUps: true,
      questions: ['Quelle heure est-il ?', 'Et demain ?'],
    });
    await wakeBeniAndAsk(beni);
    await settleUntilAnswered(beni, 1);
    beni.hear(PHRASE_END);
    await settle();

    await passTheMargin(beni);

    expect(phasesOf(beni).at(-1)).toBe('listening');
    expect(logsOf(beni, 'follow_up_opened')).toEqual([]);
  });

  it('gives the frames of the margin to the wake word detector alone, which has heard the turn through', async () => {
    const beni = setUp({ wakeWord: {}, followUps: true, questions: ['Quelle heure est-il ?'] });
    await wakeBeniAndAsk(beni);
    await settleUntilAnswered(beni, 1);
    const heardByTheVoiceDetector = [...beni.detected.frames];

    beni.hear(makeFrame(21), makeFrame(22));
    await settle();

    expect(beni.wakeDetected.frames.slice(-2)).toEqual([21, 22]);
    expect(beni.detected.frames).toEqual(heardByTheVoiceDetector);
  });

  it('has Enter in the margin begin a question at once, in the open microphone, as it does while Beni waits: nothing is stopped and no window opens', async () => {
    const beni = setUp({
      wakeWord: {},
      followUps: true,
      questions: ['Quelle heure est-il ?', 'Et demain ?'],
    });
    await wakeBeniAndAsk(beni);
    await settleUntilAnswered(beni, 1);
    // What the margin hears goes to the wake word detector alone, and is not in the question.
    beni.hear(makeFrame(21));
    await settle();

    await beni.conversation.pushToTalk();
    const afterEnter = phasesOf(beni).at(-1);
    beni.hear(makeFrame(41), ...END_OF_QUESTION);
    await settle();
    await settleUntilAnswered(beni, 2);
    await passTheMargin(beni);

    expect(afterEnter).toBe('listening');
    expect(phasesOf(beni)).toEqual([
      'opening',
      'waiting',
      'listening',
      'transcribing',
      'thinking',
      'speaking',
      'listening',
      'transcribing',
      'thinking',
      'speaking',
      'following-up',
    ]);
    expect(beni.shown).not.toContainEqual({ type: 'stopped' });
    expect(logsOf(beni, 'turn_stopped')).toEqual([]);
    expect(logsOf(beni, 'wake_word')).toHaveLength(1);
    expect(beni.transcribed.map(({ wav }) => framesOfTheWav(wav)).at(-1)).toEqual([
      41,
      ...END_OF_QUESTION_SAMPLES,
    ]);
    expect(beni.wakeDetected.frames).toEqual([3000, PHRASE_END_SAMPLE, 21]);
    expect(beni.played).toEqual(['Quelle heure est-il ?', 'Et demain ?']);
    // Only the answer to the question that Enter began has a window.
    expect(logsOf(beni, 'follow_up_opened')).toHaveLength(1);
    expect(logsOf(beni, 'follow_up_ended')).toEqual([]);
    expect(beni.microphone).toEqual(['start']);
  });

  it('is still stopped by Enter while Beni says its answer: the margin only follows its end', async () => {
    const playing = Promise.withResolvers<undefined>();
    const beni = setUp({
      wakeWord: {},
      followUps: true,
      questions: ['Quelle heure est-il ?'],
      playbacks: [{ gate: playing.promise }],
    });
    await wakeBeniAndAsk(beni);

    await beni.conversation.pushToTalk();
    await beni.conversation.waitUntilTheTurnEnds();

    expect(logsOf(beni, 'turn_stopped')).toEqual([turnStoppedDuring('speaking')]);
    expect(linesOf(beni).at(-1)).toEqual({ type: 'stopped' });
    expect(phasesOf(beni).at(-1)).toBe('waiting');
    expect(logsOf(beni, 'follow_up_opened')).toEqual([]);
    expect(beni.clock.callsToCome).toBe(0);
  });

  it('stops the turn as before when hands-free listening was muted in the margin, as no open microphone is left to begin a question in', async () => {
    const beni = setUp({ wakeWord: {}, followUps: true, questions: ['Quelle heure est-il ?'] });
    await wakeBeniAndAsk(beni);
    await settleUntilAnswered(beni, 1);
    await beni.conversation.muteOrUnmute();

    await beni.conversation.pushToTalk();
    await beni.conversation.waitUntilTheTurnEnds();

    expect(logsOf(beni, 'turn_stopped')).toEqual([turnStoppedDuring('speaking')]);
    expect(phasesOf(beni).at(-1)).toBe('idle');
    expect(beni.microphone).toEqual(['start', 'discard']);
    expect(beni.clock.callsToCome).toBe(0);
  });

  it('ends at once, with the turn as a quit, when the presenter quits in the margin', async () => {
    const beni = setUp({ wakeWord: {}, followUps: true, questions: ['Quelle heure est-il ?'] });
    await wakeBeniAndAsk(beni);
    await settleUntilAnswered(beni, 1);

    await beni.conversation.shutdown();
    await beni.conversation.waitUntilTheTurnEnds();

    expect(logsOf(beni, 'turn_quit')).toEqual([
      { level: 'info', event: 'turn_quit', fields: { during: 'speaking' } },
    ]);
    expect(logsOf(beni, 'follow_up_opened')).toEqual([]);
    expect(beni.clock.callsToCome).toBe(0);
    expect(beni.microphone).toEqual(['start', 'discard']);
  });

  it('hears nothing of its own voice when the answer names Beni: the wake word detector gets no frame in the margin, and the window opens as the margin ends, before the covering of its name does', async () => {
    const beni = setUp({
      wakeWord: {},
      followUps: true,
      questions: ['Qui es-tu ?'],
      chatReplies: [{ ok: true, text: 'Je suis Beni, votre assistant vocal.' }],
    });
    await wakeBeniAndAsk(beni);
    await settleUntilAnswered(beni, 1);

    beni.hear(PHRASE_END);
    await settle();
    const duringTheMargin = phasesOf(beni).at(-1);
    await passTheMargin(beni);

    expect(duringTheMargin).toBe('speaking');
    expect(logsOf(beni, 'turn_stopped')).toEqual([]);
    expect(beni.wakeDetected.frames).toEqual([3000, PHRASE_END_SAMPLE]);
    expect(phasesOf(beni).at(-1)).toBe('following-up');
  });

  it('keeps the own-name guard at a second though the margin is 300 ms: with hands-free listening muted and turned back on in the window, the wake phrase is heard only once that second is up', async () => {
    const beni = setUp({
      wakeWord: {},
      followUps: true,
      questions: ['Qui es-tu ?'],
      chatReplies: [{ ok: true, text: 'Je suis Beni, votre assistant vocal.' }],
    });
    await wakeBeniAndAsk(beni);
    await settleUntilAnswered(beni, 1);
    await passTheMargin(beni);
    await beni.conversation.muteOrUnmute();
    await beni.conversation.muteOrUnmute();

    // The margin took 300 ms: with these 699, the phrase is heard 999 ms after the end of the voice.
    beni.clock.advance(699);
    beni.hear(PHRASE_END);
    await settle();
    const justBeforeTheSecondIsUp = phasesOf(beni).at(-1);
    beni.clock.advance(1);
    beni.hear(PHRASE_END);
    await settle();

    expect(justBeforeTheSecondIsUp).toBe('waiting');
    expect(phasesOf(beni).at(-1)).toBe('listening');
    expect(beni.wakeDetected.frames).toEqual([3000, PHRASE_END_SAMPLE, PHRASE_END_SAMPLE]);
  });

  it('is not waited for when follow-ups are off: Beni waits for the wake word as the answer ends', async () => {
    const beni = setUp({ wakeWord: {}, followUps: false, questions: ['Quelle heure est-il ?'] });

    await wakeBeniAndAsk(beni);
    await beni.conversation.waitUntilTheTurnEnds();

    expect(phasesOf(beni).at(-1)).toBe('waiting');
    expect(logsOf(beni, 'follow_up_opened')).toEqual([]);
    expect(beni.clock.callsToCome).toBe(0);
  });

  it('is not waited for without a wake word detector, where Beni is idle once the answer ends', async () => {
    const beni = setUp({ followUps: true, questions: ['Quelle heure est-il ?'] });

    await askAQuestion(beni);

    expect(phasesOf(beni)).toEqual([
      'opening',
      'listening',
      'transcribing',
      'thinking',
      'speaking',
      'idle',
    ]);
    expect(logsOf(beni, 'follow_up_opened')).toEqual([]);
  });
});

/**
 * What Beni speaks and listens through, for the tests that hold through each output: the Mac's
 * speaker and microphone, and the robot's voice and microphone, which the robot output listens
 * through by default.
 */
const FOLLOW_UP_OUTPUTS = [
  { output: 'mac', listensThroughTheRobot: false },
  { output: 'robot', listensThroughTheRobot: true },
] as const;

describe('follow-ups: the margin of 300 ms, through each output', () => {
  it.each(FOLLOW_UP_OUTPUTS)(
    'on the $output, has the question hear from its first frame a voice that begins as the 300 ms end',
    async (setup) => {
      const beni = setUp({
        ...setup,
        wakeWord: {},
        followUps: true,
        questions: ['Quelle heure est-il ?', 'Et demain ?'],
      });
      await wakeBeniAndAsk(beni);
      await settleUntilAnswered(beni, 1);

      beni.clock.advance(299);
      await settle();
      const justBeforeTheEnd = phasesOf(beni).at(-1);
      beni.clock.advance(1);
      await settle();
      beni.hear(...speechFrames(2), ...END_OF_QUESTION);
      await settle();
      await settleUntilAnswered(beni, 2);

      expect(justBeforeTheEnd).toBe('speaking');
      expect(beni.transcribed.map(({ wav }) => framesOfTheWav(wav)).at(-1)).toEqual([
        ...speechFrameSamples(2),
        ...END_OF_QUESTION_SAMPLES,
      ]);
      expect(windowEndsOf(beni)).toEqual([{ how: 'question', windowMs: 0 }]);
      expect(beni.played).toEqual(['Quelle heure est-il ?', 'Et demain ?']);
    },
  );

  it.each(FOLLOW_UP_OUTPUTS)(
    'on the $output, has no question hear a voice inside the 300 ms: the window that follows holds none of it',
    async (setup) => {
      const beni = setUp({
        ...setup,
        wakeWord: {},
        followUps: true,
        questions: ['Quelle heure est-il ?', 'Et demain ?'],
      });
      await wakeBeniAndAsk(beni);
      await settleUntilAnswered(beni, 1);
      const heardByTheVoiceDetector = [...beni.detected.frames];

      beni.hear(makeFrame(51));
      beni.clock.advance(299);
      beni.hear(makeFrame(52));
      await settle();
      const duringTheMargin = {
        phase: phasesOf(beni).at(-1),
        heard: [...beni.detected.frames],
        questions: beni.detected.questions,
      };
      beni.clock.advance(1);
      await settle();
      beni.hear(makeFrame(53), ...END_OF_QUESTION);
      await settle();
      await settleUntilAnswered(beni, 2);

      expect(duringTheMargin).toEqual({
        phase: 'speaking',
        heard: heardByTheVoiceDetector,
        questions: 1,
      });
      expect(beni.transcribed.map(({ wav }) => framesOfTheWav(wav))).toEqual([
        [1000, ...END_OF_QUESTION_SAMPLES],
        [53, ...END_OF_QUESTION_SAMPLES],
      ]);
    },
  );

  it.each(FOLLOW_UP_OUTPUTS)(
    "on the $output, does not take Beni's own voice for a follow-up when the microphone hears it through the 300 ms: the window opens on silence, and nobody speaks in it",
    async (setup) => {
      const beni = setUp({
        ...setup,
        wakeWord: {},
        followUps: true,
        questions: ['Quelle heure est-il ?', 'Et demain ?'],
      });
      await wakeBeniAndAsk(beni);
      await settleUntilAnswered(beni, 1);
      const heardByTheVoiceDetector = [...beni.detected.frames];

      // The last 288 ms of what Beni said, which the microphone gets back as the answer ends.
      beni.hear(...speechFrames(9));
      await settle();
      const duringTheMargin = {
        phase: phasesOf(beni).at(-1),
        heard: [...beni.detected.frames],
      };
      beni.clock.advance(300);
      await settle();
      const asTheMarginEnds = phasesOf(beni).at(-1);
      beni.hear(...silence(WINDOW_FRAMES - 1));
      await settle();
      beni.clock.advance(4700);
      beni.hear(SILENCE);
      await settle();

      expect(duringTheMargin).toEqual({ phase: 'speaking', heard: heardByTheVoiceDetector });
      expect(asTheMarginEnds).toBe('following-up');
      expect(phasesOf(beni).at(-1)).toBe('waiting');
      expect(windowEndsOf(beni)).toEqual([{ how: 'no-speech', windowMs: 4700 }]);
      expect(beni.transcribed).toHaveLength(1);
      expect(beni.played).toEqual(['Quelle heure est-il ?']);
      expect(logsOf(beni, 'question_ended')).toHaveLength(1);
    },
  );

  it.each(FOLLOW_UP_OUTPUTS)(
    "on the $output, gives up the window at the 147th frame of silence, 5.004 s after the end of Beni's voice, and not before 4.972 s: the margin of 300 ms, then a frame every 32 ms",
    async (setup) => {
      const beni = setUp({
        ...setup,
        wakeWord: {},
        followUps: true,
        questions: ['Quelle heure est-il ?'],
      });
      await wakeBeniAndAsk(beni);
      await settleUntilAnswered(beni, 1);

      beni.clock.advance(300);
      await settle();
      // The frames come as a microphone hands them out, 32 ms apart: the 146th is 4.972 s after
      // the end of the voice, the 147th 5.004 s after it.
      for (let frame = 1; frame < WINDOW_FRAMES; frame += 1) {
        beni.clock.advance(FRAME_MS);
        beni.hear(SILENCE);
      }
      await settle();
      const justBeforeTheEnd = phasesOf(beni).at(-1);
      beni.clock.advance(FRAME_MS);
      beni.hear(SILENCE);
      await settle();

      expect(justBeforeTheEnd).toBe('following-up');
      expect(phasesOf(beni).at(-1)).toBe('waiting');
      expect(windowEndsOf(beni)).toEqual([{ how: 'no-speech', windowMs: 4704 }]);
    },
  );
});

describe('follow-ups: the window', () => {
  it('opens as the margin ends, with its own phase, and the log tells that it follows an answer', async () => {
    const beni = setUp({ wakeWord: {}, followUps: true, questions: ['Quelle heure est-il ?'] });

    await openAWindow(beni);

    expect(beni.shown.at(-1)).toEqual({ type: 'phase', phase: 'following-up' });
    expect(logsOf(beni, 'follow_up_opened')).toEqual([
      { level: 'info', event: 'follow_up_opened', fields: { after: 'answer' } },
    ]);
    expect(beni.microphone).toEqual(['start']);
    expect(problemsOf(beni)).toEqual([]);
  });

  it('tells in the log, as it ends, that it followed an answer', async () => {
    const beni = setUp({
      wakeWord: {},
      followUps: true,
      questions: ['Quelle heure est-il ?', 'Et demain ?'],
    });
    await openAWindow(beni);
    beni.clock.advance(300);
    await askAFollowUp(beni, 2);
    await passTheMargin(beni);
    beni.clock.advance(4700);
    beni.hear(...silence(WINDOW_FRAMES));
    await settle();

    expect(logsOf(beni, 'follow_up_opened').map(({ fields }) => fields)).toEqual([
      { after: 'answer' },
      { after: 'answer' },
    ]);
    expect(logsOf(beni, 'follow_up_ended').map(({ fields }) => fields)).toEqual([
      { after: 'answer', how: 'question', windowMs: 300 },
      { after: 'answer', how: 'no-speech', windowMs: 4700 },
    ]);
  });

  it('gives the microphone frames to a question of its own, and none to the wake word detector', async () => {
    const beni = setUp({ wakeWord: {}, followUps: true, questions: ['Quelle heure est-il ?'] });
    await openAWindow(beni);
    const heardByTheWakeWordDetector = [...beni.wakeDetected.frames];

    beni.hear(...silence(3));
    await settle();

    // The wake-up's question, and the window's own.
    expect(beni.detected.questions).toBe(2);
    expect(beni.detected.frames.slice(-3)).toEqual([0, 0, 0]);
    expect(beni.wakeDetected.frames).toEqual(heardByTheWakeWordDetector);
  });

  it('turns into a question at the first speech: Beni listens, and keeps what the answer needs warm only then', async () => {
    const beni = setUp({
      wakeWord: {},
      followUps: true,
      questions: ['Quelle heure est-il ?'],
      voices: [{ name: 'fake voice', keepWarm: { ok: true } }],
    });
    await openAWindow(beni);
    const warmCounts = (): number[] => [
      beni.keepWarmRequests.length,
      beni.voiceKeepWarmRequests.length,
      beni.brainKeepWarmRequests.length,
    ];
    const warmBefore = warmCounts();

    beni.hear(...silence(3));
    await settle();
    const warmInTheWindow = warmCounts();
    const phaseInTheWindow = phasesOf(beni).at(-1);
    beni.hear(SPEECH);
    await settle();

    expect(phaseInTheWindow).toBe('following-up');
    expect(warmInTheWindow).toEqual(warmBefore);
    expect(warmCounts().map((count, index) => count - (warmBefore[index] ?? 0))).toEqual([1, 1, 1]);
    expect(phasesOf(beni).slice(-2)).toEqual(['following-up', 'listening']);
  });

  it('answers a follow-up said in the window, with no wake word, in the light of the history', async () => {
    const beni = setUp({
      wakeWord: {},
      followUps: true,
      questions: ['Quel temps fait-il à Paris ?', 'Et demain ?'],
      chatReplies: [
        { ok: true, text: 'Il fait beau.' },
        { ok: true, text: 'Il pleuvra.' },
      ],
    });
    await openAWindow(beni);

    beni.hear(...silence(2));
    await askAFollowUp(beni, 2);

    expect(beni.chatRequests.map(dialogueOf)).toEqual([
      ['Quel temps fait-il à Paris ?'],
      ['Quel temps fait-il à Paris ?', 'Il fait beau.', 'Et demain ?'],
    ]);
    expect(beni.played).toEqual(['Il fait beau.', 'Il pleuvra.']);
    expect(logsOf(beni, 'wake_word')).toHaveLength(1);
    // The question's audio runs from the start of the window.
    expect(beni.transcribed.map(({ wav }) => framesOfTheWav(wav)).at(-1)).toEqual([
      0,
      0,
      1000,
      ...END_OF_QUESTION_SAMPLES,
    ]);
    expect(problemsOf(beni)).toEqual([]);
  });

  it('takes the wake phrase said in the window for the start of the question, not for a wake-up', async () => {
    const beni = setUp({
      wakeWord: {},
      followUps: true,
      questions: ['Quelle heure est-il ?', 'Hé Beni, et demain ?'],
    });
    await openAWindow(beni);

    beni.hear(PHRASE, PHRASE_END, SPEECH, ...END_OF_QUESTION);
    await settle();
    await settleUntilAnswered(beni, 2);

    expect(logsOf(beni, 'wake_word')).toHaveLength(1);
    expect(beni.transcribed.map(({ wav }) => framesOfTheWav(wav)).at(-1)).toEqual([
      3000,
      PHRASE_END_SAMPLE,
      1000,
      ...END_OF_QUESTION_SAMPLES,
    ]);
    // The wake-up's wait, then one for each of the two turns, in which the phrase stops Beni.
    expect(beni.wakeDetected.waits).toBe(3);
  });

  it('opens a new window after the answer to a follow-up', async () => {
    const beni = setUp({
      wakeWord: {},
      followUps: true,
      questions: ['Quelle heure est-il ?', 'Et demain ?', 'Et après-demain ?'],
    });
    await openAWindow(beni);
    await askAFollowUp(beni, 2);
    const whileTheAnswerEnds = phasesOf(beni).at(-1);

    await passTheMargin(beni);
    await askAFollowUp(beni, 3);
    await passTheMargin(beni);

    expect(whileTheAnswerEnds).toBe('speaking');
    expect(phasesOf(beni).at(-1)).toBe('following-up');
    expect(logsOf(beni, 'follow_up_opened')).toHaveLength(3);
    expect(logsOf(beni, 'wake_word')).toHaveLength(1);
    expect(beni.played).toEqual(['Quelle heure est-il ?', 'Et demain ?', 'Et après-demain ?']);
  });

  it('is given up when nobody speaks for 4.7 s: the question is dropped unheard, and Beni waits for the wake word', async () => {
    const beni = setUp({ wakeWord: {}, followUps: true, questions: ['Quelle heure est-il ?'] });
    await openAWindow(beni);

    beni.hear(...silence(WINDOW_FRAMES - 1));
    await settle();
    const justBeforeTheEnd = phasesOf(beni).at(-1);
    beni.clock.advance(4700);
    beni.hear(SILENCE);
    await settle();

    expect(justBeforeTheEnd).toBe('following-up');
    expect(phasesOf(beni).at(-1)).toBe('waiting');
    expect(beni.transcribed).toHaveLength(1);
    expect(beni.microphone).toEqual(['start']);
    expect(windowEndsOf(beni)).toEqual([{ how: 'no-speech', windowMs: 4700 }]);
    // No question had begun, so none ended: only the first one's end is logged.
    expect(logsOf(beni, 'question_ended')).toHaveLength(1);
    expect(problemsOf(beni)).toEqual([]);
  });

  it('wakes Beni with the wake phrase once the window is given up', async () => {
    const beni = setUp({ wakeWord: {}, followUps: true, questions: ['Quelle heure est-il ?'] });
    await openAWindow(beni);
    beni.hear(...silence(WINDOW_FRAMES));
    await settle();

    beni.hear(PHRASE, PHRASE_END);
    await settle();

    expect(phasesOf(beni).slice(-2)).toEqual(['waiting', 'listening']);
    expect(logsOf(beni, 'wake_word')).toHaveLength(2);
    expect(beni.wakeDetected.waits).toBe(3);
  });

  it('lasts 4.7 s whatever the wait for speech of a question is set to', async () => {
    const beni = setUp({
      wakeWord: {},
      followUps: true,
      questions: ['Quelle heure est-il ?'],
      question: { silenceMs: 800, noSpeechMs: 1000, limitMs: 30_000 },
    });
    await openAWindow(beni);

    beni.hear(...silence(WINDOW_FRAMES - 1));
    await settle();
    const justBeforeTheEnd = phasesOf(beni).at(-1);
    beni.hear(SILENCE);
    await settle();

    expect(justBeforeTheEnd).toBe('following-up');
    expect(phasesOf(beni).at(-1)).toBe('waiting');
  });

  it('sends Beni back to waiting in silence when the follow-up has no words', async () => {
    const beni = setUp({
      wakeWord: {},
      followUps: true,
      questions: ['Quelle heure est-il ?', ''],
    });
    await openAWindow(beni);
    const linesBefore = linesOf(beni);

    beni.clock.advance(900);
    beni.hear(SPEECH, ...END_OF_QUESTION);
    await settle();
    await settleUntil(() => phasesOf(beni).at(-1) === 'waiting');

    expect(phasesOf(beni).slice(-4)).toEqual([
      'following-up',
      'listening',
      'transcribing',
      'waiting',
    ]);
    expect(linesOf(beni)).toEqual(linesBefore);
    expect(beni.shown.filter((event) => event.type === 'timings')).toHaveLength(1);
    expect(beni.chatRequests).toHaveLength(1);
    expect(beni.played).toEqual(['Quelle heure est-il ?']);
    expect(logsOf(beni, 'turn')).toHaveLength(1);
    expect(windowEndsOf(beni)).toEqual([{ how: 'no-words', windowMs: 900 }]);
    expect(problemsOf(beni)).toEqual([]);
  });

  it('leaves a follow-up with no words out of the history', async () => {
    const beni = setUp({
      wakeWord: {},
      followUps: true,
      questions: ['Quelle heure est-il ?', '', 'Et demain ?'],
    });
    await openAWindow(beni);
    beni.hear(SPEECH, ...END_OF_QUESTION);
    await settle();
    await settleUntil(() => phasesOf(beni).at(-1) === 'waiting');

    await beni.conversation.pushToTalk();
    beni.hear(SPEECH, ...END_OF_QUESTION);
    await settle();
    await settleUntilAnswered(beni, 2);

    expect(beni.chatRequests.map(dialogueOf)).toEqual([
      ['Quelle heure est-il ?'],
      ['Quelle heure est-il ?', 'Quelle heure est-il ?', 'Et demain ?'],
    ]);
  });

  it('shows why and sends Beni back to waiting in silence when the follow-up cannot be transcribed, which the log tells from no words', async () => {
    const beni = setUp({
      wakeWord: {},
      followUps: true,
      transcription: { ok: false, error: 'the transcription service is unreachable' },
    });
    // The first question cannot be transcribed either, so Beni says that it did not understand.
    await openAWindow(beni);
    const linesBefore = linesOf(beni);

    beni.clock.advance(900);
    beni.hear(SPEECH, ...END_OF_QUESTION);
    await settle();
    await settleUntil(() => phasesOf(beni).at(-1) === 'waiting');

    expect(phasesOf(beni).slice(-4)).toEqual([
      'following-up',
      'listening',
      'transcribing',
      'waiting',
    ]);
    expect(linesOf(beni)).toEqual([
      ...linesBefore,
      {
        type: 'problem',
        stage: 'transcription',
        message: 'the transcription service is unreachable',
      },
    ]);
    expect(beni.shown.filter((event) => event.type === 'timings')).toHaveLength(1);
    expect(beni.played).toHaveLength(1);
    expect(logsOf(beni, 'turn')).toHaveLength(1);
    expect(windowEndsOf(beni)).toEqual([{ how: 'unheard', windowMs: 900 }]);
  });

  it('logs how long the window was open before the first speech turned it into a question', async () => {
    const beni = setUp({
      wakeWord: {},
      followUps: true,
      questions: ['Quelle heure est-il ?', 'Et demain ?'],
    });
    await openAWindow(beni);

    beni.clock.advance(1500);
    await askAFollowUp(beni, 2);

    expect(windowEndsOf(beni)).toEqual([{ how: 'question', windowMs: 1500 }]);
    expect(logsOf(beni, 'question_ended').map(({ fields }) => fields)).toEqual([
      { how: 'silence', listeningMs: 0 },
      { how: 'silence', listeningMs: 0 },
    ]);
  });

  it('is not given up once someone speaks: the question goes on, and ends after 0.8 s of silence', async () => {
    const beni = setUp({
      wakeWord: {},
      followUps: true,
      questions: ['Quelle heure est-il ?', 'Et demain ?'],
    });
    await openAWindow(beni);

    beni.hear(...silence(WINDOW_FRAMES - 1), SPEECH, ...silence(WINDOW_FRAMES));
    await settle();
    await settleUntilAnswered(beni, 2);

    expect(beni.played).toEqual(['Quelle heure est-il ?', 'Et demain ?']);
    expect(windowEndsOf(beni)).toEqual([{ how: 'question', windowMs: 0 }]);
  });

  it('is cut at the time limit of a question, counted from the opening of the window, when the speech goes on, and answered as it is', async () => {
    const beni = setUp({
      wakeWord: {},
      followUps: true,
      questions: ['Quelle heure est-il ?', 'Un très long récit.'],
    });
    await openAWindow(beni);

    // 100 frames of silence, which the window allows, then speech that nothing ends. The limit of
    // 30 s is 938 frames, which these count, and the 938th is the 838th of speech.
    beni.hear(...silence(100), ...Array.from({ length: 837 }, () => SPEECH));
    await settle();
    const justBeforeTheLimit = phasesOf(beni).at(-1);
    beni.hear(SPEECH);
    await settle();
    await settleUntilAnswered(beni, 2);

    expect(justBeforeTheLimit).toBe('listening');
    expect(beni.transcribed.map(({ wav }) => readWav(wav).samples.length).at(-1)).toBe(
      938 * FRAME_SAMPLES,
    );
    expect(logsOf(beni, 'question_ended').at(-1)?.fields.how).toBe('time-limit');
    expect(beni.played).toEqual(['Quelle heure est-il ?', 'Un très long récit.']);
    expect(windowEndsOf(beni)).toEqual([{ how: 'question', windowMs: 0 }]);
  });

  it('is cut by the clock 2 s after the limit of a question when the audio of the window stops coming, and answered as it is', async () => {
    const beni = setUp({
      wakeWord: {},
      followUps: true,
      questions: ['Quelle heure est-il ?', 'Et demain ?'],
    });
    await openAWindow(beni);
    beni.hear(...silence(3));
    await settle();

    beni.clock.advance(31_999);
    await settle();
    const justBeforeTheBackstop = phasesOf(beni).at(-1);
    beni.clock.advance(1);
    await settle();
    await settleUntilAnswered(beni, 2);

    expect(justBeforeTheBackstop).toBe('following-up');
    // Nobody was heard to speak, so the window goes on to transcribing as it is, without listening.
    expect(phasesOf(beni).slice(-4)).toEqual([
      'following-up',
      'transcribing',
      'thinking',
      'speaking',
    ]);
    expect(beni.transcribed.map(({ wav }) => framesOfTheWav(wav)).at(-1)).toEqual([0, 0, 0]);
    expect(logsOf(beni, 'question_ended').at(-1)?.fields).toEqual({
      how: 'time-limit',
      listeningMs: 32_000,
    });
    expect(beni.played).toEqual(['Quelle heure est-il ?', 'Et demain ?']);
    expect(windowEndsOf(beni)).toEqual([{ how: 'question', windowMs: 32_000 }]);
    expect(logsOf(beni, 'turn_failed')).toEqual([]);
  });
});

describe('follow-ups: the keys', () => {
  it('has Enter before any speech begin a question at once, in the open microphone, without the frames of the window', async () => {
    const beni = setUp({
      wakeWord: {},
      followUps: true,
      questions: ['Quelle heure est-il ?', 'Et demain ?'],
    });
    await openAWindow(beni);
    beni.clock.advance(300);
    beni.hear(...silence(3));

    await beni.conversation.pushToTalk();
    const afterEnter = phasesOf(beni).at(-1);
    beni.hear(makeFrame(41), ...END_OF_QUESTION);
    await settle();
    await settleUntilAnswered(beni, 2);

    expect(afterEnter).toBe('listening');
    expect(beni.microphone).toEqual(['start']);
    expect(beni.transcribed.map(({ wav }) => framesOfTheWav(wav)).at(-1)).toEqual([
      41,
      ...END_OF_QUESTION_SAMPLES,
    ]);
    expect(windowEndsOf(beni)).toEqual([{ how: 'enter', windowMs: 300 }]);
    expect(logsOf(beni, 'wake_word')).toHaveLength(1);
  });

  it('has Enter once someone has spoken end the question, which is answered', async () => {
    const beni = setUp({
      wakeWord: {},
      followUps: true,
      questions: ['Quelle heure est-il ?', 'Et demain ?'],
    });
    await openAWindow(beni);
    beni.hear(SPEECH);
    await settle();
    const beforeEnter = phasesOf(beni).at(-1);

    const answering = beni.conversation.pushToTalk();
    await settleUntilAnswered(beni, 2);
    await passTheMargin(beni);
    await answering;

    expect(beforeEnter).toBe('listening');
    expect(beni.transcribed.map(({ wav }) => framesOfTheWav(wav)).at(-1)).toEqual([1000]);
    expect(logsOf(beni, 'question_ended').at(-1)?.fields.how).toBe('enter');
    expect(windowEndsOf(beni)).toEqual([{ how: 'question', windowMs: 0 }]);
  });

  it('has M close the window: hands-free listening is muted, the microphone closes and Beni is idle', async () => {
    const beni = setUp({ wakeWord: {}, followUps: true, questions: ['Quelle heure est-il ?'] });
    await openAWindow(beni);
    beni.clock.advance(700);
    beni.hear(...silence(2));

    await beni.conversation.muteOrUnmute();

    expect(beni.microphone).toEqual(['start', 'discard']);
    expect(phasesOf(beni).at(-1)).toBe('idle');
    expect(beni.shown.slice(-2)).toEqual([
      { type: 'hands-free', muted: true },
      { type: 'phase', phase: 'idle' },
    ]);
    expect(windowEndsOf(beni)).toEqual([{ how: 'muted', windowMs: 700 }]);
    // No question had begun, so none ended: only the first one's end is logged.
    expect(logsOf(beni, 'question_ended')).toHaveLength(1);
    expect(beni.transcribed).toHaveLength(1);
  });

  it('has M drop the question that the window turned into, unheard', async () => {
    const beni = setUp({ wakeWord: {}, followUps: true, questions: ['Quelle heure est-il ?'] });
    await openAWindow(beni);
    beni.hear(SPEECH);
    await settle();

    await beni.conversation.muteOrUnmute();
    await settle();

    expect(beni.microphone).toEqual(['start', 'discard']);
    expect(beni.transcribed).toHaveLength(1);
    expect(phasesOf(beni).slice(-3)).toEqual(['following-up', 'listening', 'idle']);
    expect(logsOf(beni, 'question_ended').at(-1)?.fields).toEqual({ how: 'muted', listeningMs: 0 });
    expect(windowEndsOf(beni)).toEqual([{ how: 'muted', windowMs: 0 }]);
  });

  it('has M turn hands-free listening back on, which has Beni wait for the wake word', async () => {
    const beni = setUp({ wakeWord: {}, followUps: true, questions: ['Quelle heure est-il ?'] });
    await openAWindow(beni);
    await beni.conversation.muteOrUnmute();

    await beni.conversation.muteOrUnmute();
    beni.hear(PHRASE_END);
    await settle();

    expect(phasesOf(beni).slice(-4)).toEqual(['idle', 'opening', 'waiting', 'listening']);
  });

  it('is closed by a quit, which logs no end of the window', async () => {
    const beni = setUp({ wakeWord: {}, followUps: true, questions: ['Quelle heure est-il ?'] });
    await openAWindow(beni);
    beni.hear(...silence(2));

    await beni.conversation.shutdown();
    await settle();

    expect(beni.microphone).toEqual(['start', 'discard']);
    expect(windowEndsOf(beni)).toEqual([]);
    expect(beni.clock.callsToCome).toBe(0);
  });

  it('opens no window when M has muted hands-free listening in the margin', async () => {
    const beni = setUp({ wakeWord: {}, followUps: true, questions: ['Quelle heure est-il ?'] });
    await wakeBeniAndAsk(beni);
    await settleUntilAnswered(beni, 1);

    await beni.conversation.muteOrUnmute();
    await passTheMargin(beni);
    await beni.conversation.waitUntilTheTurnEnds();

    expect(phasesOf(beni).at(-1)).toBe('idle');
    expect(beni.microphone).toEqual(['start', 'discard']);
    expect(logsOf(beni, 'follow_up_opened')).toEqual([]);
  });
});

describe('a voice detector that cannot tell in the window', () => {
  it('shows why, and gives the window up: Beni waits for the wake word, as a question that nobody can end is no window', async () => {
    const beni = setUp({
      wakeWord: {},
      followUps: true,
      questions: ['Quelle heure est-il ?'],
      voiceDetection: { failure: 'the model could not run', failsAtFrame: 30 },
    });
    await openAWindow(beni);

    beni.hear(...silence(30));
    await settle();

    expect(problemsOf(beni)).toEqual([
      { type: 'problem', stage: 'voice detection', message: 'the model could not run' },
    ]);
    expect(phasesOf(beni).at(-1)).toBe('waiting');
    expect(windowEndsOf(beni)).toEqual([{ how: 'detector-failed', windowMs: 0 }]);
    expect(beni.microphone).toEqual(['start']);
    expect(beni.transcribed).toHaveLength(1);
  });

  it('gives the window up all the same when showing why throws, which is logged as a failure of the listening', async () => {
    const beni = setUp({
      wakeWord: {},
      followUps: true,
      questions: ['Quelle heure est-il ?'],
      voiceDetection: { failure: 'the model could not run', failsAtFrame: 30 },
      displayFailure: new Error('the terminal is gone'),
    });
    await openAWindow(beni);

    beni.hear(...silence(30));
    await settle();

    expect(phasesOf(beni).at(-1)).toBe('waiting');
    expect(windowEndsOf(beni)).toEqual([{ how: 'detector-failed', windowMs: 0 }]);
    expect(beni.logs).toContainEqual({
      level: 'error',
      event: 'question_listening_failed',
      fields: { message: 'the terminal is gone' },
    });
    expect(beni.microphone).toEqual(['start']);
  });

  it('is told apart from a lost microphone, which stops hands-free listening and logs the window as failed', async () => {
    const beni = setUp({ wakeWord: {}, followUps: true, questions: ['Quelle heure est-il ?'] });
    await openAWindow(beni);

    beni.loseTheMicrophone('the capture stopped: ffmpeg exited');
    await settle();

    expect(windowEndsOf(beni)).toEqual([{ how: 'failed', windowMs: 0 }]);
  });
});

describe('follow-ups: where there is no window', () => {
  it('opens none after a turn that Enter stopped as Beni said its answer', async () => {
    const playing = Promise.withResolvers<undefined>();
    const beni = setUp({
      wakeWord: {},
      followUps: true,
      questions: ['Quelle heure est-il ?'],
      playbacks: [{ gate: playing.promise }],
    });
    await wakeBeniAndAsk(beni);

    await beni.conversation.pushToTalk();
    await beni.conversation.waitUntilTheTurnEnds();

    expect(logsOf(beni, 'turn_stopped')).toEqual([turnStoppedDuring('speaking')]);
    expect(phasesOf(beni).at(-1)).toBe('waiting');
    expect(logsOf(beni, 'follow_up_opened')).toEqual([]);
    expect(beni.clock.callsToCome).toBe(0);
  });

  it('opens none after a turn that the wake phrase stopped, but after the answer to the question that follows', async () => {
    const playing = Promise.withResolvers<undefined>();
    const beni = setUp({
      wakeWord: {},
      followUps: true,
      questions: ['Quelle heure est-il ?', 'Et demain ?'],
      playbacks: [{ gate: playing.promise }],
    });
    await wakeBeniAndAsk(beni);

    beni.hear(PHRASE_END, SPEECH, ...END_OF_QUESTION);
    await settle();
    await settleUntilAnswered(beni, 1);
    const beforeTheMargin = logsOf(beni, 'follow_up_opened').length;
    await passTheMargin(beni);

    expect(logsOf(beni, 'turn_stopped')).toEqual([turnStoppedDuring('speaking')]);
    expect(beforeTheMargin).toBe(0);
    expect(phasesOf(beni).at(-1)).toBe('following-up');
    expect(logsOf(beni, 'follow_up_opened')).toHaveLength(1);
  });

  it('opens none after a question asked in a microphone of its own, even when M turned hands-free listening back on during the turn', async () => {
    const transcription = Promise.withResolvers<undefined>();
    const beni = setUp({
      wakeWord: {},
      followUps: true,
      transcriptionGate: transcription.promise,
      questions: ['Quelle heure est-il ?'],
    });
    await beni.conversation.start();
    await beni.conversation.muteOrUnmute();
    await beni.conversation.pushToTalk();
    const answering = beni.conversation.pushToTalk();
    await settle();
    await beni.conversation.muteOrUnmute();

    transcription.resolve(undefined);
    await answering;

    expect(beni.played).toEqual(['Quelle heure est-il ?']);
    expect(phasesOf(beni).at(-1)).toBe('waiting');
    expect(logsOf(beni, 'follow_up_opened')).toEqual([]);
    expect(beni.clock.callsToCome).toBe(0);
  });

  it('opens none when M muted hands-free listening during the turn', async () => {
    const transcription = Promise.withResolvers<undefined>();
    const beni = setUp({
      wakeWord: {},
      followUps: true,
      transcriptionGate: transcription.promise,
      questions: ['Quelle heure est-il ?'],
    });
    await wakeBeniAndAsk(beni);

    await beni.conversation.muteOrUnmute();
    transcription.resolve(undefined);
    await beni.conversation.waitUntilTheTurnEnds();

    expect(beni.played).toEqual(['Quelle heure est-il ?']);
    expect(phasesOf(beni).at(-1)).toBe('idle');
    expect(logsOf(beni, 'follow_up_opened')).toEqual([]);
    expect(beni.clock.callsToCome).toBe(0);
  });

  it('opens none when the microphone that stays open was lost during the turn', async () => {
    const transcription = Promise.withResolvers<undefined>();
    const beni = setUp({
      wakeWord: {},
      followUps: true,
      transcriptionGate: transcription.promise,
      questions: ['Quelle heure est-il ?'],
    });
    await wakeBeniAndAsk(beni);

    beni.loseTheMicrophone('the capture stopped: ffmpeg exited');
    transcription.resolve(undefined);
    await beni.conversation.waitUntilTheTurnEnds();

    expect(beni.played).toEqual(['Quelle heure est-il ?']);
    expect(phasesOf(beni).at(-1)).toBe('idle');
    expect(logsOf(beni, 'follow_up_opened')).toEqual([]);
    expect(beni.clock.callsToCome).toBe(0);
  });

  it('opens none when the microphone that stays open is lost in the margin', async () => {
    const beni = setUp({ wakeWord: {}, followUps: true, questions: ['Quelle heure est-il ?'] });
    await wakeBeniAndAsk(beni);
    await settleUntilAnswered(beni, 1);

    beni.loseTheMicrophone('the capture stopped: ffmpeg exited');
    await passTheMargin(beni);
    await beni.conversation.waitUntilTheTurnEnds();

    expect(phasesOf(beni).at(-1)).toBe('idle');
    expect(logsOf(beni, 'follow_up_opened')).toEqual([]);
    expect(beni.clock.callsToCome).toBe(0);
  });

  it.each([
    ['no voice speaks', { voices: [{ name: 'gradium', error: 'Gradium is down' }] }],
    [
      'a voice is cut as it speaks',
      {
        voices: [
          {
            name: 'gradium',
            steps: [
              { atMs: 100, audioMs: 300 },
              { atMs: 2_100, error: 'Gradium sent nothing for 2 s' },
            ],
          },
        ],
      },
    ],
    ['the speaker cannot play', { playbackError: 'ffplay was killed' }],
  ] as const)(
    'opens none when %s, so that the answer was not said to its end',
    async (_description, script) => {
      const beni = setUp({
        wakeWord: {},
        followUps: true,
        questions: ['Quelle heure est-il ?'],
        ...script,
      });

      await wakeBeniAndAsk(beni);
      await beni.conversation.waitUntilTheTurnEnds();

      expect(logsOf(beni, 'turn')).toHaveLength(1);
      expect(phasesOf(beni).at(-1)).toBe('waiting');
      expect(logsOf(beni, 'follow_up_opened')).toEqual([]);
    },
  );

  it.each([
    ['a question that Beni did not understand', { questions: [''] }],
    ['an apology for a model that failed', { chatReplies: [{ ok: false, error: 'HTTP 503' }] }],
  ] as const)(
    'opens one after %s, once Beni has said it to its end',
    async (_description, script) => {
      const beni = setUp({ wakeWord: {}, followUps: true, ...script });

      await openAWindow(beni);

      expect(phasesOf(beni).at(-1)).toBe('following-up');
      expect(logsOf(beni, 'follow_up_opened')).toHaveLength(1);
    },
  );
});

/** The settings of the tests that follow: Beni listens hands-free, on the robot, for follow-ups. */
const ROBOT_LISTENING_FOR_FOLLOW_UPS: Script = { output: 'robot', wakeWord: {}, followUps: true };

describe('follow-ups through the robot', () => {
  it('asks the body for blue for the window, and for the soft white once the window is given up', async () => {
    const beni = setUp({
      ...ROBOT_LISTENING_FOR_FOLLOW_UPS,
      questions: ['Quelle heure est-il ?'],
    });
    await wakeBeniAndAsk(beni);
    await settleUntilAnswered(beni, 1);
    await passTheMargin(beni);

    beni.hear(...silence(WINDOW_FRAMES));
    await settle();

    expect(speakingTimelineOf(beni)).toEqual([
      'phase speaking',
      'releaseLeds',
      'say',
      'phase following-up',
      'lightLeds blue',
      'phase waiting',
      'lightLeds soft-white',
    ]);
  });

  it('answers a follow-up through the robot without the wake word, and opens a new window', async () => {
    const beni = setUp({
      ...ROBOT_LISTENING_FOR_FOLLOW_UPS,
      questions: ['Quelle heure est-il ?', 'Et demain ?'],
    });
    await openAWindow(beni);

    await askAFollowUp(beni, 2);
    await passTheMargin(beni);

    expect(beni.said).toEqual(['Quelle heure est-il ?', 'Et demain ?']);
    expect(phasesOf(beni).at(-1)).toBe('following-up');
    expect(logsOf(beni, 'wake_word')).toHaveLength(1);
  });

  it("counts the margin from the body's answer to the request to speak, not from the start of a speech that outlasts it", async () => {
    const beni = setUp({
      ...ROBOT_LISTENING_FOR_FOLLOW_UPS,
      questions: ['Quelle heure est-il ?'],
      durations: { playback: 900 },
    });
    await wakeBeniAndAsk(beni);
    await settleUntilAnswered(beni, 1);

    beni.clock.advance(299);
    await settle();
    const justBeforeTheEnd = phasesOf(beni).at(-1);
    beni.clock.advance(1);
    await settle();

    expect(justBeforeTheEnd).toBe('speaking');
    expect(phasesOf(beni).at(-1)).toBe('following-up');
  });

  it('leaves the LEDs to the robot from the speech through the margin: none is lit until the window opens', async () => {
    const beni = setUp({
      ...ROBOT_LISTENING_FOR_FOLLOW_UPS,
      questions: ['Quelle heure est-il ?'],
    });
    await wakeBeniAndAsk(beni);
    await settleUntilAnswered(beni, 1);

    beni.clock.advance(299);
    await settle();
    const duringTheMargin = speakingTimelineOf(beni);
    beni.clock.advance(1);
    await settle();

    expect(duringTheMargin).toEqual(['phase speaking', 'releaseLeds', 'say']);
    expect(speakingTimelineOf(beni).slice(duringTheMargin.length)).toEqual([
      'phase following-up',
      'lightLeds blue',
    ]);
  });

  it("lights the robot's LEDs blue as the first speech turns the window into a question, then amber, and releases them as it speaks the answer", async () => {
    const beni = setUp({
      ...ROBOT_LISTENING_FOR_FOLLOW_UPS,
      questions: ['Quelle heure est-il ?', 'Et demain ?'],
    });
    await openAWindow(beni);

    await askAFollowUp(beni, 2);
    await passTheMargin(beni);

    expect(windowTimelineOf(beni)).toEqual([
      'phase following-up',
      'lightLeds blue',
      'phase listening',
      'lightLeds blue',
      'phase transcribing',
      'lightLeds amber',
      'phase thinking',
      'phase speaking',
      'releaseLeds',
      'say',
      'phase following-up',
      'lightLeds blue',
    ]);
    expect(problemsOf(beni)).toEqual([]);
  });

  it('asks the body for the soft white as Beni goes back to waiting in silence, when the follow-up has no words', async () => {
    const beni = setUp({
      ...ROBOT_LISTENING_FOR_FOLLOW_UPS,
      questions: ['Quelle heure est-il ?', ''],
    });
    await openAWindow(beni);

    beni.hear(SPEECH, ...END_OF_QUESTION);
    await settle();
    await settleUntil(() => phasesOf(beni).at(-1) === 'waiting');
    await settle();

    expect(windowTimelineOf(beni)).toEqual([
      'phase following-up',
      'lightLeds blue',
      'phase listening',
      'lightLeds blue',
      'phase transcribing',
      'lightLeds amber',
      'phase waiting',
      'lightLeds soft-white',
    ]);
  });

  it("keeps the robot's LEDs blue when Enter starts a question in the window", async () => {
    const beni = setUp(ROBOT_LISTENING_FOR_FOLLOW_UPS);
    await openAWindow(beni);

    await beni.conversation.pushToTalk();
    await settle();

    expect(windowTimelineOf(beni)).toEqual([
      'phase following-up',
      'lightLeds blue',
      'phase listening',
      'lightLeds blue',
    ]);
  });

  it("turns the robot's LEDs off when M mutes hands-free listening in the window", async () => {
    const beni = setUp(ROBOT_LISTENING_FOR_FOLLOW_UPS);
    await openAWindow(beni);

    await beni.conversation.muteOrUnmute();
    await settle();

    expect(windowTimelineOf(beni)).toEqual([
      'phase following-up',
      'lightLeds blue',
      'phase idle',
      'turnLedsOff',
    ]);
  });

  it('opens the window all the same when the robot refuses the LED changes, which are only logged', async () => {
    const beni = setUp({ ...ROBOT_LISTENING_FOR_FOLLOW_UPS, robot: { ledError: 'HTTP 500' } });

    await openAWindow(beni);
    await settle();

    expect(phasesOf(beni).at(-1)).toBe('following-up');
    expect(logsOf(beni, 'follow_up_opened')).toHaveLength(1);
    expect(logsOf(beni, 'leds_failed').at(-1)).toEqual({
      level: 'warn',
      event: 'leds_failed',
      fields: { leds: 'blue', message: 'HTTP 500' },
    });
    expect(problemsOf(beni)).toEqual([]);
  });

  it('opens none after a turn that Enter stopped as the robot said its answer: the body cancels the speech, and Beni asks it for the soft white at once', async () => {
    const beni = setUp({
      ...ROBOT_LISTENING_FOR_FOLLOW_UPS,
      questions: ['Quelle heure est-il ?'],
      robot: { stopWhileSaying: 'Quelle heure est-il ?' },
    });
    await wakeBeniAndAsk(beni);
    await beni.conversation.waitUntilTheTurnEnds();
    await passTheMargin(beni);

    expect(speakingTimelineOf(beni)).toEqual([
      'phase speaking',
      'releaseLeds',
      'say',
      'cancelSpeech',
      'speech cancelled',
      'phase waiting',
      'lightLeds soft-white',
    ]);
    expect(logsOf(beni, 'turn_stopped')).toEqual([turnStoppedDuring('speaking')]);
    expect(logsOf(beni, 'follow_up_opened')).toEqual([]);
    expect(beni.clock.callsToCome).toBe(0);
  });

  it("shows no problem when the body answers the speech that Enter cancelled that it did not complete, as nebi's does: the stop is the presenter's doing, and its answer goes unheeded", async () => {
    const beni = setUp({
      ...ROBOT_LISTENING_FOR_FOLLOW_UPS,
      questions: ['Quelle heure est-il ?'],
      robot: { stopWhileSaying: 'Quelle heure est-il ?', answersTheCancelledSpeech: true },
    });
    await wakeBeniAndAsk(beni);
    await beni.conversation.waitUntilTheTurnEnds();
    await settleUntil(() => beni.timeline.includes('say answered'));
    await passTheMargin(beni);

    expect(speakingTimelineOf(beni)).toEqual([
      'phase speaking',
      'releaseLeds',
      'say',
      'cancelSpeech',
      'speech cancelled',
      'phase waiting',
      'lightLeds soft-white',
      'say answered',
    ]);
    expect(problemsOf(beni)).toEqual([]);
    expect(beni.shown.filter((event) => event.type === 'stopped')).toHaveLength(1);
    expect(logsOf(beni, 'turn_stopped')).toEqual([turnStoppedDuring('speaking')]);
    expect(logsOf(beni, 'follow_up_opened')).toEqual([]);
    expect(beni.clock.callsToCome).toBe(0);
  });

  it('opens none after a turn that the wake phrase stopped as the robot said its answer, but after the answer to the question that follows', async () => {
    const beni = setUp({
      ...ROBOT_LISTENING_FOR_FOLLOW_UPS,
      questions: ['Quelle heure est-il ?', 'Et demain ?'],
      robot: { hearsTheWakePhraseWhileSaying: 'Quelle heure est-il ?' },
    });
    await wakeBeniAndAsk(beni);
    await beni.conversation.waitUntilTheTurnEnds();
    await passTheMargin(beni);
    const windowsAfterTheStop = logsOf(beni, 'follow_up_opened').length;

    beni.hear(SPEECH, ...END_OF_QUESTION);
    await settle();
    await settleUntilAnswered(beni, 1);
    await passTheMargin(beni);

    expect(windowsAfterTheStop).toBe(0);
    expect(logsOf(beni, 'turn_stopped')).toEqual([turnStoppedDuring('speaking')]);
    expect(beni.said).toEqual(['Quelle heure est-il ?', 'Et demain ?']);
    expect(phasesOf(beni)).toEqual([
      'opening',
      'waiting',
      'listening',
      'transcribing',
      'thinking',
      'speaking',
      'listening',
      'transcribing',
      'thinking',
      'speaking',
      'following-up',
    ]);
    expect(logsOf(beni, 'follow_up_opened')).toHaveLength(1);
  });

  it('opens none when the wake phrase stops the turn in the margin, where the body has answered the request to speak: nothing is cancelled, and the LEDs turn blue as Beni listens', async () => {
    const beni = setUp({
      ...ROBOT_LISTENING_FOR_FOLLOW_UPS,
      questions: ['Quelle heure est-il ?'],
    });
    await wakeBeniAndAsk(beni);
    await settleUntilAnswered(beni, 1);

    beni.hear(PHRASE_END);
    await settle();
    await passTheMargin(beni);

    expect(speakingTimelineOf(beni)).toEqual([
      'phase speaking',
      'releaseLeds',
      'say',
      'phase listening',
      'lightLeds blue',
    ]);
    expect(logsOf(beni, 'turn_stopped')).toEqual([turnStoppedDuring('speaking')]);
    expect(logsOf(beni, 'follow_up_opened')).toEqual([]);
    expect(phasesOf(beni).at(-1)).toBe('listening');
  });

  it('begins a question when Enter is pressed in the margin, where the body has answered the request to speak: nothing is cancelled, no window opens for that answer, and the LEDs turn blue as Beni listens', async () => {
    const beni = setUp({
      ...ROBOT_LISTENING_FOR_FOLLOW_UPS,
      questions: ['Quelle heure est-il ?', 'Et demain ?'],
    });
    await wakeBeniAndAsk(beni);
    await settleUntilAnswered(beni, 1);

    await beni.conversation.pushToTalk();
    await settle();
    const afterEnter = speakingTimelineOf(beni);
    beni.hear(SPEECH, ...END_OF_QUESTION);
    await settle();
    await settleUntilAnswered(beni, 2);
    await passTheMargin(beni);

    expect(afterEnter).toEqual([
      'phase speaking',
      'releaseLeds',
      'say',
      'phase listening',
      'lightLeds blue',
    ]);
    expect(beni.shown).not.toContainEqual({ type: 'stopped' });
    expect(logsOf(beni, 'turn_stopped')).toEqual([]);
    expect(beni.said).toEqual(['Quelle heure est-il ?', 'Et demain ?']);
    // Only the answer to the question that Enter began has a window.
    expect(logsOf(beni, 'follow_up_opened')).toHaveLength(1);
    expect(logsOf(beni, 'follow_up_ended')).toEqual([]);
    expect(speakingTimelineOf(beni)).toEqual([
      ...afterEnter,
      'phase transcribing',
      'lightLeds amber',
      'phase thinking',
      'phase speaking',
      'releaseLeds',
      'say',
      'phase following-up',
      'lightLeds blue',
    ]);
    expect(beni.microphone).toEqual(['start']);
    expect(problemsOf(beni)).toEqual([]);
  });

  it.each([
    [
      'the robot refuses to speak, as when it refuses the intercom',
      { robot: { sayError: ROBOT_REFUSES_THE_INTERCOM } },
    ],
    ["the robot speaks without Beni's voices", { robot: { rendersAudio: false } }],
    [
      'no voice of the chain can render the audio',
      { voices: [{ name: 'gradium', error: 'Gradium is down' }] },
    ],
    [
      'the speech is cut on the robot before its end, as a newer speech or a cancel does',
      { robot: { cutsTheSpeechOf: 'Quelle heure est-il ?' } },
    ],
  ] as const)(
    'opens none when %s, as the robot did not say the answer to its end',
    async (_description, script) => {
      const beni = setUp({
        ...ROBOT_LISTENING_FOR_FOLLOW_UPS,
        questions: ['Quelle heure est-il ?'],
        ...script,
      });

      await wakeBeniAndAsk(beni);
      await beni.conversation.waitUntilTheTurnEnds();
      await settle();

      expect(logsOf(beni, 'turn')).toHaveLength(1);
      expect(problemsOf(beni)).not.toEqual([]);
      expect(phasesOf(beni).at(-1)).toBe('waiting');
      expect(beni.timeline.slice(-2)).toEqual(['phase waiting', 'lightLeds soft-white']);
      expect(logsOf(beni, 'follow_up_opened')).toEqual([]);
      expect(beni.clock.callsToCome).toBe(0);
    },
  );

  it('shows the problem and opens no window when the speech is cut on the robot, asks the body for the soft white at once as Beni waits for "Hé Beni", and keeps the time of the first audio', async () => {
    const beni = setUp({
      ...ROBOT_LISTENING_FOR_FOLLOW_UPS,
      questions: ['Quelle heure est-il ?'],
      durations: { synthesis: 310, playback: 1800 },
      robot: { cutsTheSpeechOf: 'Quelle heure est-il ?' },
    });

    await wakeBeniAndAsk(beni);
    await settleUntilAnswered(beni, 1);
    // No margin runs, so the time that it lasts opens nothing.
    await passTheMargin(beni);

    expect(problemsOf(beni)).toEqual([
      { type: 'problem', stage: 'robot', message: SPEECH_CUT_ON_THE_ROBOT },
    ]);
    expect(speakingTimelineOf(beni)).toEqual([
      'phase speaking',
      'releaseLeds',
      'say',
      'phase waiting',
      'lightLeds soft-white',
    ]);
    expect(timingsOf(beni)).toMatchObject({ firstAudioMs: 310 });
    expect(logsOf(beni, 'follow_up_opened')).toEqual([]);
    expect(beni.clock.callsToCome).toBe(0);
  });

  it('waits for "Hé Beni" after a speech cut on the robot, and listens to what follows the phrase', async () => {
    const beni = setUp({
      ...ROBOT_LISTENING_FOR_FOLLOW_UPS,
      questions: ['Quelle heure est-il ?', 'Et demain ?'],
      robot: { cutsTheSpeechOf: 'Quelle heure est-il ?' },
    });
    await wakeBeniAndAsk(beni);
    await settleUntilAnswered(beni, 1);

    beni.hear(PHRASE, PHRASE_END);
    await settle();
    const afterThePhrase = phasesOf(beni).at(-1);
    beni.hear(SPEECH, ...END_OF_QUESTION);
    await settle();
    await settleUntilAnswered(beni, 2);
    await passTheMargin(beni);

    expect(afterThePhrase).toBe('listening');
    // The phrase woke Beni, as it does at rest, and stopped no turn, for none was under way.
    expect(logsOf(beni, 'turn_stopped')).toEqual([]);
    expect(beni.shown).not.toContainEqual({ type: 'stopped' });
    expect(beni.said).toEqual(['Quelle heure est-il ?', 'Et demain ?']);
    // The answer to the second question was said to its end, so it opens a window.
    expect(logsOf(beni, 'follow_up_opened')).toHaveLength(1);
    expect(logsOf(beni, 'wake_word')).toHaveLength(2);
  });

  it('opens a window after an answer that the robot said to its end, though the phrase that Beni said as it read Twake was cut', async () => {
    const beni = setUp({
      ...ROBOT_LISTENING_FOR_FOLLOW_UPS,
      questions: ["Qu'est-ce que j'ai à l'agenda ?"],
      chatReplies: [
        callingTool('twake-dav__get_todays_schedule'),
        { ok: true, text: 'Votre agenda est libre.' },
      ],
      robot: { cutsTheSpeechOf: 'Je regarde votre agenda.' },
    });
    await beni.conversation.renderAcknowledgements();

    await wakeBeniAndAsk(beni);
    await settleUntilAnswered(beni, 1);
    await passTheMargin(beni);

    expect(beni.said).toEqual(['Je regarde votre agenda.', 'Votre agenda est libre.']);
    // The phrase only fills the wait, and the answer decides whether a window opens.
    expect(problemsOf(beni)).toEqual([]);
    expect(logsOf(beni, 'acknowledgement_failed')).toEqual([]);
    expect(phasesOf(beni).at(-1)).toBe('following-up');
    expect(logsOf(beni, 'follow_up_opened')).toHaveLength(1);
  });
});

/** What Beni says after "Hé Beni" when nobody goes on speaking, in each session language. */
const LISTENING_CUES = {
  fr: "Je t'écoute.",
  en: "I'm listening.",
} as const satisfies Record<SessionLanguage, string>;

describe('the listening cue: rendered at startup', () => {
  it.each(['fr', 'en'] as const)(
    'is the phrase of a %s session, rendered with the voice chain along with the phrases of the sources',
    async (language) => {
      const beni = setUp({ language, wakeWord: {}, listeningCue: true });

      await beni.conversation.renderAcknowledgements();

      expect(beni.synthesized).toContainEqual({ text: LISTENING_CUES[language], language });
      expect(beni.synthesized).toHaveLength(SOURCE_NAMES.length + 1);
      expect(beni.shown).toEqual([]);
    },
  );

  it('is rendered with the first voice of the chain that can', async () => {
    const beni = setUp({
      sources: [],
      wakeWord: {},
      listeningCue: true,
      voices: [{ name: 'phonon', unspeakable: [LISTENING_CUES.fr] }, { name: 'say' }],
    });

    await beni.conversation.renderAcknowledgements();

    expect(beni.voicesAsked).toEqual(['phonon', 'say']);
  });

  it('is not rendered when the setting is off', async () => {
    const beni = setUp({ wakeWord: {}, listeningCue: false });

    await beni.conversation.renderAcknowledgements();

    expect(beni.synthesized.map(({ text }) => text)).not.toContain(LISTENING_CUES.fr);
    expect(beni.synthesized).toHaveLength(SOURCE_NAMES.length);
  });
});

/**
 * The frames after the wake-up at the end of which Beni says its cue, when the voice detector has
 * heard no speech in the last 6 of them: 0.6 s, which is 18.75 frames of 32 ms, so 19 whole ones,
 * as every limit is rounded up to whole frames. The verdicts on the first 13 are ignored.
 */
const FRAMES_BEFORE_THE_CUE = 19;

/**
 * The frames after the wake-up whose verdicts do not count in the 0.6 s that decide on the cue: the
 * first 0.4 s, which are 12.5 frames of 32 ms, so 13 whole ones. The end of "Hé Beni" may still
 * sound in them. The 6 frames that are left, 0.2 s, are the ones that count.
 */
const FRAMES_THAT_DO_NOT_COUNT = 13;

/**
 * How long after the end of the cue the window opens, when the microphone hears the cue: what it
 * gets over the cue and in these 100 ms goes to no question and to no wake word.
 */
const CUE_ECHO_WAIT_MS = 100;

/**
 * Has Beni say its cue: it renders the cue at startup, wakes on "Hé Beni", and 0.6 s of silence
 * follow the phrase, so that nobody has spoken in the time that Beni waits for speech.
 */
async function beginTheCue(beni: Beni): Promise<void> {
  await beni.conversation.renderAcknowledgements();
  await wakeBeni(beni);
  beni.hear(...silence(FRAMES_BEFORE_THE_CUE));
  await settle();
}

/**
 * As many frames of speech as asked, each with a sample value of its own, from 101 on, so that
 * what a question holds tells which frames it kept.
 */
function speechFrames(count: number): AudioFrame[] {
  return Array.from({ length: count }, (_, index) => makeFrame(101 + index));
}

/** The first sample of the given number of frames of speechFrames, as a question's WAV reads back. */
function speechFrameSamples(count: number): number[] {
  return speechFrames(count).map((frame) => frame[0] ?? Number.NaN);
}

/**
 * A question said in one breath with "Hé Beni": speech that goes on past the 13 frames that do not
 * count, so that the first frame after them hears it.
 */
const ONE_BREATH = Array.from({ length: FRAMES_THAT_DO_NOT_COUNT + 1 }, () => SPEECH);

/** The first sample of each frame of ONE_BREATH, as a question's WAV reads back. */
const ONE_BREATH_SAMPLES = ONE_BREATH.map((frame) => frame[0] ?? Number.NaN);

describe('the listening cue: after "Hé Beni"', () => {
  it("is said on the Mac's speaker once 0.6 s of silence follows the phrase, from the audio rendered at startup", async () => {
    const beni = setUp({ wakeWord: {}, listeningCue: true });
    await beni.conversation.renderAcknowledgements();
    const askedAtStartup = beni.voicesAsked.length;

    await wakeBeni(beni);
    beni.hear(...silence(FRAMES_BEFORE_THE_CUE - 1));
    await settle();
    const justBeforeTheCue = [...beni.played];
    beni.hear(SILENCE);
    await settle();

    expect(justBeforeTheCue).toEqual([]);
    expect(beni.played).toEqual([LISTENING_CUES.fr]);
    expect(beni.voicesAsked).toHaveLength(askedAtStartup);
    expect(problemsOf(beni)).toEqual([]);
  });

  it('is said in English in an English session', async () => {
    const beni = setUp({ language: 'en', wakeWord: {}, listeningCue: true });

    await beginTheCue(beni);

    expect(beni.played).toEqual([LISTENING_CUES.en]);
  });

  it('is logged as said, once it has been said to its end, with nothing of the question', async () => {
    const playing = Promise.withResolvers<undefined>();
    const beni = setUp({
      wakeWord: {},
      listeningCue: true,
      playbacks: [{ gate: playing.promise }],
    });

    await beginTheCue(beni);
    const whileItIsSaid = logsOf(beni, 'listening_cue');
    playing.resolve(undefined);
    await settle();

    expect(whileItIsSaid).toEqual([]);
    expect(logsOf(beni, 'listening_cue')).toEqual([
      { level: 'info', event: 'listening_cue', fields: { outcome: 'said' } },
    ]);
  });

  it("hears no frame while it says the cue, nor in the 100 ms after its end, which the Mac's microphone may still hear: a window opens then, whose first speech begins the question", async () => {
    const saying = Promise.withResolvers<undefined>();
    const beni = setUp({
      wakeWord: {},
      listeningCue: true,
      questions: ['Quelle heure est-il ?'],
      playbacks: [{ gate: saying.promise }],
    });
    await beginTheCue(beni);
    const heardUntilTheCue = [...beni.detected.frames];

    // What the presenter says over the cue goes to no question, whose recording is not begun.
    beni.hear(makeFrame(11), SPEECH);
    await settle();
    const heardOverTheCue = [...beni.detected.frames];
    saying.resolve(undefined);
    await settle();
    // Nor does what comes in the 100 ms that follow the end of the cue.
    beni.hear(makeFrame(12));
    beni.clock.advance(CUE_ECHO_WAIT_MS - 1);
    beni.hear(makeFrame(13));
    await settle();
    const inTheWait = { heard: [...beni.detected.frames], phase: phasesOf(beni).at(-1) };
    beni.clock.advance(1);
    await settle();
    const onceTheWaitIsOver = {
      heard: [...beni.detected.frames],
      phase: phasesOf(beni).at(-1),
      wakeWaits: beni.wakeDetected.waits,
    };
    beni.hear(makeFrame(21), ...END_OF_QUESTION);
    await settle();
    await beni.conversation.waitUntilTheTurnEnds();

    expect(heardUntilTheCue).toEqual(silence(FRAMES_BEFORE_THE_CUE).map(() => 0));
    expect(heardOverTheCue).toEqual(heardUntilTheCue);
    expect(inTheWait).toEqual({ heard: heardUntilTheCue, phase: 'cueing' });
    // The window is a listening of its own, which has heard nothing yet.
    expect(onceTheWaitIsOver).toMatchObject({ heard: heardUntilTheCue, phase: 'following-up' });
    expect(beni.transcribed.map(({ wav }) => framesOfTheWav(wav))).toEqual([
      [21, ...END_OF_QUESTION_SAMPLES],
    ]);
    expect(beni.detected.frames).toEqual([...heardUntilTheCue, 21, ...END_OF_QUESTION_SAMPLES]);
    // Nothing listened for the wake word over the cue, in the 100 ms, or in the window.
    expect(onceTheWaitIsOver.wakeWaits).toBe(1);
    expect(beni.wakeDetected.frames).toEqual([3000, PHRASE_END_SAMPLE]);
    expect(beni.played).toEqual([LISTENING_CUES.fr, 'Quelle heure est-il ?']);
    expect(beni.microphone).toEqual(['start']);
    // The cue has a phase of its own, then the window, which the first speech makes a question.
    expect(phasesOf(beni)).toEqual([
      'opening',
      'waiting',
      'listening',
      'cueing',
      'following-up',
      'listening',
      'transcribing',
      'thinking',
      'speaking',
      'waiting',
    ]);
    expect(beni.clock.callsToCome).toBe(0);
  });

  it('leaves the question that follows it a question of the open microphone: its answer opens the window of a follow-up', async () => {
    const beni = setUp({
      wakeWord: {},
      listeningCue: true,
      followUps: true,
      questions: ['Quelle heure est-il ?'],
    });
    await beginTheCue(beni);
    beni.clock.advance(CUE_ECHO_WAIT_MS);

    beni.hear(SPEECH, ...END_OF_QUESTION);
    await settle();
    await settleUntilAnswered(beni, 1);
    await passTheMargin(beni);

    expect(phasesOf(beni)).toEqual([
      'opening',
      'waiting',
      'listening',
      'cueing',
      'following-up',
      'listening',
      'transcribing',
      'thinking',
      'speaking',
      'following-up',
    ]);
    expect(logsOf(beni, 'follow_up_opened')).toHaveLength(2);
    expect(beni.microphone).toEqual(['start']);
  });
});

/**
 * Where Beni says its cue and which microphone it listens through: the Mac's speaker and microphone,
 * the robot's voice with the Mac's microphone, which hears the cue, and the robot's voice and
 * microphone, which does not.
 */
const SETUPS = [
  { output: 'mac', microphone: 'mac' },
  { output: 'robot', microphone: 'mac' },
  { output: 'robot', microphone: 'robot' },
] as const;

/** The setups whose microphone hears the cue: the Mac's, whichever says it. */
const SETUPS_WITH_AN_ECHO = SETUPS.filter(({ microphone }) => microphone === 'mac');

/** A Beni with the wake word and the cue, set up as the setup says, which the script goes on to adjust. */
function setUpWith(setup: (typeof SETUPS)[number], script: Script = {}): Beni {
  return setUp({
    output: setup.output,
    listensThroughTheRobot: setup.microphone === 'robot',
    wakeWord: {},
    listeningCue: true,
    ...script,
  });
}

/** What holds the saying of the cue, on the setup's output, until the promise settles. */
function holdTheCue(setup: (typeof SETUPS)[number], saying: Promise<unknown>): Script {
  return setup.output === 'robot'
    ? { robot: { sayGate: saying } }
    : { playbacks: [{ gate: saying }] };
}

describe("the listening cue: the window that follows it, with the Mac's microphone, which hears the cue", () => {
  it.each(SETUPS_WITH_AN_ECHO)(
    'on the $output, keeps the frames of the window from its opening: the first speech makes the question, the silence before the first word included',
    async (setup) => {
      const beni = setUpWith(setup, { questions: ['Quelle heure est-il ?'] });
      await beginTheCue(beni);
      beni.clock.advance(CUE_ECHO_WAIT_MS);

      beni.hear(...silence(40), SPEECH, ...END_OF_QUESTION);
      await settle();
      await beni.conversation.waitUntilTheTurnEnds();

      expect(beni.transcribed.map(({ wav }) => framesOfTheWav(wav))).toEqual([
        [...silence(40).map(() => 0), 1000, ...END_OF_QUESTION_SAMPLES],
      ]);
      expect(logsOf(beni, 'question_ended')).toEqual([
        { level: 'info', event: 'question_ended', fields: { how: 'silence', listeningMs: 0 } },
      ]);
      expect(windowEndsOf(beni)).toEqual([{ how: 'question', windowMs: 0 }]);
    },
  );

  it.each(SETUPS_WITH_AN_ECHO)(
    'on the $output, hears by nothing a voice over the cue, or in the 100 ms after it: no question, no wake-up',
    async (setup) => {
      const saying = Promise.withResolvers<undefined>();
      const beni = setUpWith(setup, {
        questions: ['Quelle heure est-il ?'],
        ...holdTheCue(setup, saying.promise),
      });
      await beginTheCue(beni);

      // The wake phrase itself, said over the cue, wakes nobody, as nothing listens for it.
      beni.hear(...speechFrames(5), PHRASE, PHRASE_END, ...speechFrames(3));
      await settle();
      saying.resolve(undefined);
      await settle();
      beni.hear(...speechFrames(3), PHRASE_END);
      beni.clock.advance(CUE_ECHO_WAIT_MS - 1);
      await settle();
      const justBeforeTheWindow = {
        questions: beni.detected.questions,
        phase: phasesOf(beni).at(-1),
        wakeUps: logsOf(beni, 'wake_word').length,
      };
      beni.clock.advance(1);
      beni.hear(...silence(10));
      await settle();

      expect(justBeforeTheWindow).toEqual({ questions: 1, phase: 'cueing', wakeUps: 1 });
      // The window has heard its 10 frames of silence, and nothing of what came before.
      expect(beni.detected.frames.slice(FRAMES_BEFORE_THE_CUE)).toEqual(silence(10).map(() => 0));
      expect(beni.wakeDetected.frames).toEqual([3000, PHRASE_END_SAMPLE]);
      expect(logsOf(beni, 'wake_word')).toHaveLength(1);
      expect(phasesOf(beni).at(-1)).toBe('following-up');
      expect(beni.transcribed).toEqual([]);
    },
  );

  it.each(SETUPS_WITH_AN_ECHO)(
    'on the $output, counts the 5 s without voice from the opening of the window, not from the wake-up or the cue, and then waits for "Hé Beni" again',
    async (setup) => {
      const saying = Promise.withResolvers<undefined>();
      const beni = setUpWith(setup, holdTheCue(setup, saying.promise));
      await beginTheCue(beni);
      // The silence that the microphone hands out as the cue is said is no part of the 5 s.
      beni.hear(...silence(100));
      beni.clock.advance(1000);
      saying.resolve(undefined);
      await settle();
      beni.clock.advance(CUE_ECHO_WAIT_MS);

      beni.hear(...silence(156));
      await settle();
      const justBeforeTheEnd = { phase: phasesOf(beni).at(-1), ends: windowEndsOf(beni) };
      beni.clock.advance(5000);
      beni.hear(SILENCE);
      await settle();

      expect(justBeforeTheEnd).toEqual({ phase: 'following-up', ends: [] });
      expect(phasesOf(beni)).toEqual([
        'opening',
        'waiting',
        'listening',
        'cueing',
        'following-up',
        'waiting',
      ]);
      expect(windowEndsOf(beni)).toEqual([{ how: 'no-speech', windowMs: 5000 }]);
      // No question began, so none ended: the window says it all.
      expect(logsOf(beni, 'question_ended')).toEqual([]);
      expect(beni.transcribed).toEqual([]);
      expect(beni.microphone).toEqual(['start']);
      // Beni waits for "Hé Beni" in the open microphone, which hears it again.
      expect(beni.wakeDetected.waits).toBe(2);
    },
  );

  it.each(SETUPS_WITH_AN_ECHO)(
    'on the $output, leaves "Hé Beni" in the window to the question: nothing listens for the wake word there, and the phrase begins no other question',
    async (setup) => {
      const beni = setUpWith(setup, { questions: ['Hé Beni, quelle heure est-il ?'] });
      await beginTheCue(beni);
      beni.clock.advance(CUE_ECHO_WAIT_MS);

      beni.hear(PHRASE, PHRASE_END, SPEECH, ...END_OF_QUESTION);
      await settle();
      await beni.conversation.waitUntilTheTurnEnds();

      expect(logsOf(beni, 'wake_word')).toHaveLength(1);
      expect(beni.wakeDetected.frames).toEqual([3000, PHRASE_END_SAMPLE]);
      expect(beni.transcribed.map(({ wav }) => framesOfTheWav(wav))).toEqual([
        [3000, PHRASE_END_SAMPLE, 1000, ...END_OF_QUESTION_SAMPLES],
      ]);
      expect(logsOf(beni, 'turn_stopped')).toEqual([]);
    },
  );

  it.each(SETUPS_WITH_AN_ECHO)(
    'on the $output, does not end the question on the silence that comes before the presenter has spoken: it ends on the 5 s without voice only, as a window',
    async (setup) => {
      const beni = setUpWith(setup);
      await beginTheCue(beni);
      beni.clock.advance(CUE_ECHO_WAIT_MS);

      // More than the 0.8 s of silence that end a question, and no speech: nothing is answered.
      beni.hear(...silence(100));
      await settle();

      expect(phasesOf(beni).at(-1)).toBe('following-up');
      expect(beni.transcribed).toEqual([]);
      expect(logsOf(beni, 'question_ended')).toEqual([]);
    },
  );
});

/** The Mac says the cue, and its own microphone, which hears it, listens. */
const THE_MAC_AND_ITS_MICROPHONE = SETUPS[0];

/** The robot says the cue, and its own microphone, which does not hear it, listens. */
const THE_ROBOT_AND_ITS_MICROPHONE = SETUPS[2];

describe("the listening cue: the window that follows it, with the robot's microphone, which does not hear it", () => {
  it('opens as the cue ends, with no wait, and holds what the microphone hands out until then', async () => {
    const saying = Promise.withResolvers<undefined>();
    const beni = setUpWith(
      THE_ROBOT_AND_ITS_MICROPHONE,
      holdTheCue(THE_ROBOT_AND_ITS_MICROPHONE, saying.promise),
    );
    await beginTheCue(beni);

    beni.hear(...speechFrames(4));
    await settle();
    const whileItIsSaid = { phase: phasesOf(beni).at(-1), questions: beni.detected.questions };
    saying.resolve(undefined);
    await settle();

    expect(whileItIsSaid).toEqual({ phase: 'cueing', questions: 1 });
    expect(phasesOf(beni).at(-1)).toBe('following-up');
    expect(logsOf(beni, 'follow_up_opened')).toHaveLength(1);
    // The window's detector heard the frames held over the cue, which the first question did not.
    expect(beni.detected.questions).toBe(2);
    expect(beni.detected.frames.slice(FRAMES_BEFORE_THE_CUE)).toEqual([101, 102, 103, 104]);
  });

  it('makes a question, from its first word, of a voice that began over the cue and goes on past its end: the silence before the voice is in it', async () => {
    const saying = Promise.withResolvers<undefined>();
    const beni = setUpWith(THE_ROBOT_AND_ITS_MICROPHONE, {
      questions: ['Quelle heure est-il ?'],
      ...holdTheCue(THE_ROBOT_AND_ITS_MICROPHONE, saying.promise),
    });
    await beginTheCue(beni);

    beni.hear(...silence(5), ...speechFrames(4));
    await settle();
    saying.resolve(undefined);
    await settle();
    const onceTheCueIsOver = phasesOf(beni).at(-1);
    beni.hear(makeFrame(21), makeFrame(22), ...END_OF_QUESTION);
    await settle();
    await beni.conversation.waitUntilTheTurnEnds();

    // Nothing happened until the voice was heard past the cue's end, in the window.
    expect(onceTheCueIsOver).toBe('following-up');
    expect(beni.transcribed.map(({ wav }) => framesOfTheWav(wav))).toEqual([
      [...silence(5).map(() => 0), ...speechFrameSamples(4), 21, 22, ...END_OF_QUESTION_SAMPLES],
    ]);
    expect(logsOf(beni, 'question_ended')).toEqual([
      { level: 'info', event: 'question_ended', fields: { how: 'silence', listeningMs: 0 } },
    ]);
    expect(windowEndsOf(beni)).toEqual([{ how: 'question', windowMs: 0 }]);
    expect(beni.played).toEqual([LISTENING_CUES.fr, 'Quelle heure est-il ?']);
    expect(beni.wakeDetected.frames).toEqual([3000, PHRASE_END_SAMPLE]);
  });

  it('starts nothing with a voice that ended before the cue did, not even the wake phrase: no question, no wake-up', async () => {
    const saying = Promise.withResolvers<undefined>();
    const beni = setUpWith(THE_ROBOT_AND_ITS_MICROPHONE, {
      questions: ['Quelle heure est-il ?'],
      ...holdTheCue(THE_ROBOT_AND_ITS_MICROPHONE, saying.promise),
    });
    await beginTheCue(beni);

    beni.hear(PHRASE, PHRASE_END, ...speechFrames(3), ...silence(6));
    await settle();
    saying.resolve(undefined);
    await settle();
    beni.hear(...silence(10));
    await settle();

    expect(phasesOf(beni).at(-1)).toBe('following-up');
    expect(beni.transcribed).toEqual([]);
    expect(logsOf(beni, 'question_ended')).toEqual([]);
    expect(logsOf(beni, 'wake_word')).toHaveLength(1);
    expect(beni.wakeDetected).toEqual({
      waits: 1,
      frames: [3000, PHRASE_END_SAMPLE],
      mostAtOnce: 1,
    });
  });

  it('counts the 5 s without voice from the opening of the window, the frames that it holds left out, and then waits for "Hé Beni" again', async () => {
    const saying = Promise.withResolvers<undefined>();
    const beni = setUpWith(
      THE_ROBOT_AND_ITS_MICROPHONE,
      holdTheCue(THE_ROBOT_AND_ITS_MICROPHONE, saying.promise),
    );
    await beginTheCue(beni);
    // 20 silent frames as the cue is said, which are the window's before it opens.
    beni.hear(...silence(20));
    beni.clock.advance(640);
    saying.resolve(undefined);
    await settle();

    // 5 s are 157 frames of 32 ms, whole ones: one less leaves the window open.
    beni.hear(...silence(156));
    await settle();
    const justBeforeTheEnd = { phase: phasesOf(beni).at(-1), ends: windowEndsOf(beni) };
    beni.clock.advance(5000);
    beni.hear(SILENCE);
    await settle();

    expect(justBeforeTheEnd).toEqual({ phase: 'following-up', ends: [] });
    expect(phasesOf(beni)).toEqual([
      'opening',
      'waiting',
      'listening',
      'cueing',
      'following-up',
      'waiting',
    ]);
    expect(windowEndsOf(beni)).toEqual([{ how: 'no-speech', windowMs: 5000 }]);
    expect(logsOf(beni, 'question_ended')).toEqual([]);
    expect(beni.transcribed).toEqual([]);
    expect(beni.wakeDetected.waits).toBe(2);
  });

  it('keeps the frames that were handed out after the 0.6 s that decided on the cue, whose verdict was still to come as the cue began: a voice that began there is not cut', async () => {
    const saying = Promise.withResolvers<undefined>();
    const beni = setUpWith(THE_ROBOT_AND_ITS_MICROPHONE, {
      questions: ['Quelle heure est-il ?'],
      ...holdTheCue(THE_ROBOT_AND_ITS_MICROPHONE, saying.promise),
    });
    await beni.conversation.renderAcknowledgements();
    await wakeBeni(beni);

    // The frames come all at once, as they do when the detector lags behind the microphone: the
    // verdict on the 19th, which has Beni say the cue, finds 3 more frames handed out.
    beni.hear(...silence(FRAMES_BEFORE_THE_CUE), ...speechFrames(3));
    await settle();
    saying.resolve(undefined);
    await settle();
    beni.hear(makeFrame(21), ...END_OF_QUESTION);
    await settle();
    await beni.conversation.waitUntilTheTurnEnds();

    expect(beni.transcribed.map(({ wav }) => framesOfTheWav(wav))).toEqual([
      [...speechFrameSamples(3), 21, ...END_OF_QUESTION_SAMPLES],
    ]);
  });

  it.each([
    ['the robot refuses to speak', { robot: { sayError: ROBOT_REFUSES_THE_INTERCOM } }],
    [
      'the speech is cut on the robot before its end',
      { robot: { cutsTheSpeechOf: LISTENING_CUES.fr } },
    ],
  ] as const)(
    'opens as the cue ends all the same when %s, and the cue is logged as failed',
    async (_description, script) => {
      const beni = setUpWith(THE_ROBOT_AND_ITS_MICROPHONE, script);

      await beginTheCue(beni);

      expect(phasesOf(beni).slice(-2)).toEqual(['cueing', 'following-up']);
      expect(logsOf(beni, 'listening_cue').map(({ fields }) => fields.outcome)).toEqual(['failed']);
    },
  );

  it('is cut by Enter as the robot says it: the question begins at once, with none of the frames that the microphone handed out over the cue', async () => {
    const saying = Promise.withResolvers<undefined>();
    const beni = setUpWith(THE_ROBOT_AND_ITS_MICROPHONE, {
      questions: ['Quelle heure est-il ?'],
      ...holdTheCue(THE_ROBOT_AND_ITS_MICROPHONE, saying.promise),
    });
    await beginTheCue(beni);
    beni.hear(...speechFrames(3));
    await settle();

    await beni.conversation.pushToTalk();
    saying.resolve(undefined);
    beni.hear(makeFrame(21), ...END_OF_QUESTION);
    await settle();
    await beni.conversation.waitUntilTheTurnEnds();

    expect(phasesOf(beni).slice(3, 6)).toEqual(['cueing', 'listening', 'transcribing']);
    expect(beni.transcribed.map(({ wav }) => framesOfTheWav(wav))).toEqual([
      [21, ...END_OF_QUESTION_SAMPLES],
    ]);
    expect(logsOf(beni, 'follow_up_opened')).toEqual([]);
  });

  describe('as the cue ends, what the voice detector remembers of a voice in progress', () => {
    // The scripted detector holds a voice for 2 frames after its last: a figure of this test's, to
    // stand for the real detector's memory, which keeps a frame what the one before it was until
    // its probability of speech is under 0.35, and which was not measured here.
    const REMEMBERS_A_VOICE_FOR_2_FRAMES = { holdsSpeechForFrames: 2 } as const;

    it.each([
      { silent: 0, what: 'is still going as the cue ends' },
      { silent: 1, what: 'ended 1 frame before the cue did, which the detector still remembers' },
    ])(
      'carries a voice that $what across the cue’s end: the first frame that counts, a silent one, is still speech, and the question holds the voice from its first word',
      async ({ silent }) => {
        const saying = Promise.withResolvers<undefined>();
        const beni = setUpWith(THE_ROBOT_AND_ITS_MICROPHONE, {
          questions: ['Quelle heure est-il ?'],
          voiceDetection: REMEMBERS_A_VOICE_FOR_2_FRAMES,
          ...holdTheCue(THE_ROBOT_AND_ITS_MICROPHONE, saying.promise),
        });
        await beginTheCue(beni);

        beni.hear(...silence(2), ...speechFrames(3), ...silence(silent));
        await settle();
        saying.resolve(undefined);
        await settle();
        const beforeTheFirstFrameThatCounts = phasesOf(beni).at(-1);
        beni.hear(SILENCE);
        await settle();
        const afterIt = phasesOf(beni).at(-1);
        beni.hear(...silence(30));
        await settle();
        await beni.conversation.waitUntilTheTurnEnds();

        expect([beforeTheFirstFrameThatCounts, afterIt]).toEqual(['following-up', 'listening']);
        const [question] = beni.transcribed.map(({ wav }) => framesOfTheWav(wav));
        expect(question?.slice(0, 5 + silent)).toEqual([
          0,
          0,
          ...speechFrameSamples(3),
          ...silence(silent).map(() => 0),
        ]);
      },
    );

    it.each([
      {
        silent: 2,
        what: 'ended 2 frames before the cue did, which is more than the detector remembers',
      },
      { silent: 6, what: 'ended 6 frames before the cue did' },
    ])(
      'does not carry a voice that $what: the first frame that counts, a silent one, is silence, and nothing starts',
      async ({ silent }) => {
        const saying = Promise.withResolvers<undefined>();
        const beni = setUpWith(THE_ROBOT_AND_ITS_MICROPHONE, {
          voiceDetection: REMEMBERS_A_VOICE_FOR_2_FRAMES,
          ...holdTheCue(THE_ROBOT_AND_ITS_MICROPHONE, saying.promise),
        });
        await beginTheCue(beni);

        beni.hear(...silence(2), ...speechFrames(3), ...silence(silent));
        await settle();
        saying.resolve(undefined);
        await settle();
        beni.hear(...silence(30));
        await settle();

        expect(phasesOf(beni).at(-1)).toBe('following-up');
        expect(beni.transcribed).toEqual([]);
        expect(logsOf(beni, 'question_ended')).toEqual([]);
      },
    );

    it("knows nothing, with the Mac's microphone, of what came before the window, which opens with a detection of its own and nothing held: a voice that went on to the end of the 100 ms starts nothing", async () => {
      const saying = Promise.withResolvers<undefined>();
      const beni = setUpWith(THE_MAC_AND_ITS_MICROPHONE, {
        voiceDetection: REMEMBERS_A_VOICE_FOR_2_FRAMES,
        ...holdTheCue(THE_MAC_AND_ITS_MICROPHONE, saying.promise),
      });
      await beginTheCue(beni);

      beni.hear(...speechFrames(3));
      saying.resolve(undefined);
      await settle();
      beni.hear(...speechFrames(2));
      beni.clock.advance(CUE_ECHO_WAIT_MS);
      await settle();
      beni.hear(...silence(30));
      await settle();

      expect(phasesOf(beni).at(-1)).toBe('following-up');
      expect(beni.transcribed).toEqual([]);
    });
  });
});

/** Where Beni says its cue: on the Mac's speaker, or through the robot's body. */
const OUTPUTS = ['mac', 'robot'] as const;

/**
 * A Beni with the wake word and, unless the script says otherwise, the cue, which speaks on the
 * output, and listens through the robot's microphone when that is the robot, as it does by default.
 */
function setUpOnTheOutput(output: (typeof OUTPUTS)[number], script: Script = {}): Beni {
  return setUp({
    output,
    listensThroughTheRobot: output === 'robot',
    wakeWord: {},
    listeningCue: true,
    ...script,
  });
}

describe('the listening cue: the end of "Hé Beni", which the first 0.4 s after the wake-up leave out', () => {
  /** What the voice detector hears in the first frames after the wake-up, and nowhere else. */
  const ONLY_IN_THE_FIRST_FRAMES = [
    { silent: 0, speech: 1, what: 'a frame of speech, 32 ms' },
    { silent: 0, speech: 4, what: '4 frames, 128 ms, as much as the session of 2026-12-21 heard' },
    { silent: 0, speech: 12, what: '12 frames, 384 ms, as much as the cues skipped on 2026-12-20' },
    { silent: 0, speech: 13, what: '13 frames, 416 ms, every frame that does not count' },
    { silent: 12, speech: 1, what: 'a frame, the last that does not count, after 12 of silence' },
  ] as const;

  it.each(
    OUTPUTS.flatMap((output) => ONLY_IN_THE_FIRST_FRAMES.map((heard) => ({ output, ...heard }))),
  )(
    'on the $output, has Beni say the cue 0.6 s after the wake-up when speech is only $what',
    async ({ output, silent, speech }) => {
      const beni = setUpOnTheOutput(output);
      await beni.conversation.renderAcknowledgements();
      await wakeBeni(beni);

      // The frames up to the 18th, and nothing yet: the wait for speech is 19 frames long.
      beni.hear(...silence(silent), ...speechFrames(speech), ...silence(18 - silent - speech));
      await settle();
      const justBeforeTheCue = { played: [...beni.played], phase: phasesOf(beni).at(-1) };
      beni.hear(SILENCE);
      await settle();

      expect(justBeforeTheCue).toEqual({ played: [], phase: 'listening' });
      expect(beni.played).toEqual([LISTENING_CUES.fr]);
      // Said to its end at once. The Mac's microphone, which hears it, has the window wait 100 ms;
      // the robot's, which does not, has it open as the cue ends.
      expect(phasesOf(beni).at(-1)).toBe(output === 'robot' ? 'following-up' : 'cueing');
      expect(logsOf(beni, 'listening_cue').map(({ fields }) => fields)).toEqual([
        { outcome: 'said' },
      ]);
      expect(problemsOf(beni)).toEqual([]);
    },
  );

  it.each(OUTPUTS)(
    'on the %s, says no cue when speech goes on past them: the first frame after them tells that the cue was skipped, and the question keeps every frame since the wake-up',
    async (output) => {
      const beni = setUpOnTheOutput(output, { questions: ['Quelle heure est-il ?'] });
      await beni.conversation.renderAcknowledgements();
      await wakeBeni(beni);

      beni.hear(...speechFrames(13));
      await settle();
      const whileTheFramesDoNotCount = logsOf(beni, 'listening_cue');
      beni.hear(makeFrame(114), ...END_OF_QUESTION);
      await settle();
      await beni.conversation.waitUntilTheTurnEnds();

      expect(whileTheFramesDoNotCount).toEqual([]);
      expect(beni.played).toEqual(['Quelle heure est-il ?']);
      expect(beni.transcribed.map(({ wav }) => framesOfTheWav(wav))).toEqual([
        [...speechFrameSamples(14), ...END_OF_QUESTION_SAMPLES],
      ]);
      expect(logsOf(beni, 'listening_cue')).toEqual([
        { level: 'info', event: 'listening_cue', fields: { outcome: 'skipped' } },
      ]);
      expect(beni.clock.callsToCome).toBe(0);
    },
  );

  it.each(
    OUTPUTS.flatMap((output) => [
      { output, silent: 13, which: 'the first frame after the 0.4 s, 416 ms after the wake-up' },
      { output, silent: 18, which: 'the last frame of the 0.6 s, 608 ms after it' },
    ]),
  )(
    'on the $output, says no cue when a frame of speech comes in the 0.2 s that count, $which: the shortest speech that skips it',
    async ({ output, silent }) => {
      const beni = setUpOnTheOutput(output, { questions: ['Quelle heure est-il ?'] });
      await beni.conversation.renderAcknowledgements();
      await wakeBeni(beni);

      beni.hear(...silence(silent));
      await settle();
      const beforeTheFrame = { played: [...beni.played], cues: logsOf(beni, 'listening_cue') };
      beni.hear(SPEECH, ...END_OF_QUESTION);
      await settle();
      await beni.conversation.waitUntilTheTurnEnds();

      expect(beforeTheFrame).toEqual({ played: [], cues: [] });
      expect(beni.played).toEqual(['Quelle heure est-il ?']);
      expect(beni.transcribed.map(({ wav }) => framesOfTheWav(wav))).toEqual([
        [...silence(silent).map(() => 0), 1000, ...END_OF_QUESTION_SAMPLES],
      ]);
      expect(logsOf(beni, 'listening_cue')).toEqual([
        { level: 'info', event: 'listening_cue', fields: { outcome: 'skipped' } },
      ]);
      expect(beni.clock.callsToCome).toBe(0);
    },
  );

  it.each(OUTPUTS)(
    'on the %s, says no cue when the question begins in the 0.2 s that count after the end of the phrase has sounded and gone quiet: the end of the phrase is in the question',
    async (output) => {
      const beni = setUpOnTheOutput(output, { questions: ['Quelle heure est-il ?'] });
      await beni.conversation.renderAcknowledgements();
      await wakeBeni(beni);

      beni.hear(...speechFrames(4), ...silence(10), makeFrame(1000), ...END_OF_QUESTION);
      await settle();
      await beni.conversation.waitUntilTheTurnEnds();

      expect(beni.played).toEqual(['Quelle heure est-il ?']);
      expect(beni.transcribed.map(({ wav }) => framesOfTheWav(wav))).toEqual([
        [...speechFrameSamples(4), ...silence(10).map(() => 0), 1000, ...END_OF_QUESTION_SAMPLES],
      ]);
      expect(logsOf(beni, 'listening_cue').map(({ fields }) => fields)).toEqual([
        { outcome: 'skipped' },
      ]);
    },
  );
});

describe('the listening cue: through the robot', () => {
  it("is said by the robot's body, with its LEDs blue from the wake-up through the cue: nothing is released", async () => {
    const beni = setUp({ output: 'robot', wakeWord: {}, listeningCue: true });

    await beginTheCue(beni);

    expect(beni.timeline).toEqual([
      'phase opening',
      'phase waiting',
      'lightLeds soft-white',
      'phase listening',
      'lightLeds blue',
      'phase cueing',
      'say',
    ]);
    expect(beni.said).toEqual([LISTENING_CUES.fr]);
    expect(beni.played).toEqual([LISTENING_CUES.fr]);
    expect(logsOf(beni, 'listening_cue')).toEqual([
      { level: 'info', event: 'listening_cue', fields: { outcome: 'said' } },
    ]);
    expect(problemsOf(beni)).toEqual([]);
  });

  it("keeps the LEDs blue through the cue, the window and the question, which lights them blue again as the window opens and as the first speech makes it a question, then amber and released as an answer's own steps have them", async () => {
    const beni = setUp({ output: 'robot', wakeWord: {}, listeningCue: true });
    await beginTheCue(beni);

    beni.clock.advance(CUE_ECHO_WAIT_MS);
    beni.hear(SPEECH, ...END_OF_QUESTION);
    await settle();
    await beni.conversation.waitUntilTheTurnEnds();
    await settle();

    expect(beni.timeline).toEqual([
      'phase opening',
      'phase waiting',
      'lightLeds soft-white',
      'phase listening',
      'lightLeds blue',
      'phase cueing',
      'say',
      'phase following-up',
      'lightLeds blue',
      'phase listening',
      'lightLeds blue',
      'phase transcribing',
      'lightLeds amber',
      'phase thinking',
      'phase speaking',
      'releaseLeds',
      'say',
      'phase waiting',
      'lightLeds soft-white',
    ]);
    expect(beni.said).toEqual([LISTENING_CUES.fr, 'Bonjour Beni']);
  });

  it("opens the window 100 ms after the end of the robot's speech, as the body tells it, not after its start, when the Mac's microphone hears the robot", async () => {
    const beni = setUp({
      output: 'robot',
      wakeWord: {},
      listeningCue: true,
      questions: ['Quelle heure est-il ?'],
      durations: { playback: 1500 },
    });
    await beginTheCue(beni);

    // The body has answered: the speech lasted 1.5 s of the clock. The 100 ms follow its end.
    beni.hear(makeFrame(12));
    beni.clock.advance(CUE_ECHO_WAIT_MS - 1);
    beni.hear(makeFrame(13));
    await settle();
    const justBeforeTheEnd = { phase: phasesOf(beni).at(-1), questions: beni.detected.questions };
    beni.clock.advance(1);
    beni.hear(makeFrame(21), ...END_OF_QUESTION);
    await settle();
    await beni.conversation.waitUntilTheTurnEnds();

    expect(justBeforeTheEnd).toEqual({ phase: 'cueing', questions: 1 });
    expect(beni.transcribed.map(({ wav }) => framesOfTheWav(wav))).toEqual([
      [21, ...END_OF_QUESTION_SAMPLES],
    ]);
    expect(beni.said).toEqual([LISTENING_CUES.fr, 'Quelle heure est-il ?']);
  });
});

describe('the listening cue: after "Hé Beni" stopped an answer', () => {
  it("is said on the Mac's speaker once 0.6 s of silence follows the phrase, and the question goes on after it", async () => {
    const playing = Promise.withResolvers<undefined>();
    const beni = setUp({
      wakeWord: {},
      listeningCue: true,
      questions: ['Raconte-moi une histoire.', 'Et ensuite ?'],
      chatReplies: [
        { ok: true, text: 'Il était une fois un robot.' },
        { ok: true, text: 'Il parla.' },
      ],
      playbacks: [{ gate: playing.promise }],
    });
    await beni.conversation.renderAcknowledgements();
    await wakeBeniAndAsk(beni, ONE_BREATH);

    beni.hear(PHRASE_END);
    await settle();
    const rightAfterThePhrase = [...beni.played];
    beni.hear(...silence(FRAMES_BEFORE_THE_CUE - 1));
    await settle();
    const justBeforeTheCue = [...beni.played];
    beni.hear(SILENCE);
    await settle();
    beni.clock.advance(CUE_ECHO_WAIT_MS);
    beni.hear(SPEECH, ...END_OF_QUESTION);
    await settle();
    await beni.conversation.waitUntilTheTurnEnds();

    expect(rightAfterThePhrase).toEqual(['Il était une fois un robot.']);
    expect(justBeforeTheCue).toEqual(['Il était une fois un robot.']);
    expect(beni.played).toEqual(['Il était une fois un robot.', LISTENING_CUES.fr, 'Il parla.']);
    expect(logsOf(beni, 'turn_stopped')).toEqual([turnStoppedDuring('speaking')]);
    expect(logsOf(beni, 'listening_cue').map(({ fields }) => fields)).toEqual([
      { outcome: 'skipped' },
      { outcome: 'said' },
    ]);
    expect(beni.transcribed.map(({ wav }) => framesOfTheWav(wav)).at(-1)).toEqual([
      1000,
      ...END_OF_QUESTION_SAMPLES,
    ]);
    expect(problemsOf(beni)).toEqual([]);
  });

  it('counts the silence that came while the turn ended in the 0.6 s: the cue is said as the turn has ended', async () => {
    const playing = Promise.withResolvers<undefined>();
    const beni = setUp({
      wakeWord: {},
      listeningCue: true,
      questions: ['Raconte-moi une histoire.'],
      playbacks: [{ gate: playing.promise }],
    });
    await beni.conversation.renderAcknowledgements();
    await wakeBeniAndAsk(beni, ONE_BREATH);

    // The phrase and 0.6 s of silence come as one, before the turn that the phrase stopped has ended.
    beni.hear(PHRASE_END, ...silence(FRAMES_BEFORE_THE_CUE));
    await settle();

    expect(beni.played).toEqual(['Raconte-moi une histoire.', LISTENING_CUES.fr]);
    expect(logsOf(beni, 'listening_cue').map(({ fields }) => fields)).toEqual([
      { outcome: 'skipped' },
      { outcome: 'said' },
    ]);
  });

  it('is not said when the question follows the phrase in the same breath: it keeps the frames that came after the phrase', async () => {
    const playing = Promise.withResolvers<undefined>();
    const beni = setUp({
      wakeWord: {},
      listeningCue: true,
      questions: ['Raconte-moi une histoire.', 'Et ensuite ?'],
      playbacks: [{ gate: playing.promise }],
    });
    await beni.conversation.renderAcknowledgements();
    await wakeBeniAndAsk(beni, ONE_BREATH);

    beni.hear(makeFrame(11), PHRASE, PHRASE_END, ...speechFrames(14), ...END_OF_QUESTION);
    await settle();
    await beni.conversation.waitUntilTheTurnEnds();

    expect(beni.played).toEqual(['Raconte-moi une histoire.', 'Et ensuite ?']);
    expect(beni.transcribed.map(({ wav }) => framesOfTheWav(wav)).at(-1)).toEqual([
      ...speechFrameSamples(14),
      ...END_OF_QUESTION_SAMPLES,
    ]);
    expect(logsOf(beni, 'listening_cue').map(({ fields }) => fields)).toEqual([
      { outcome: 'skipped' },
      { outcome: 'skipped' },
    ]);
  });

  it('has Beni say the cue 0.6 s after the phrase when speech is only in the first 0.4 s, those that came while the turn ended included', async () => {
    const playing = Promise.withResolvers<undefined>();
    const beni = setUp({
      wakeWord: {},
      listeningCue: true,
      questions: ['Raconte-moi une histoire.'],
      playbacks: [{ gate: playing.promise }],
    });
    await beni.conversation.renderAcknowledgements();
    await wakeBeniAndAsk(beni, ONE_BREATH);

    // The phrase, 4 frames of its end and the silence up to the 18th frame come as one, before the
    // turn that the phrase stopped has ended.
    beni.hear(PHRASE_END, ...speechFrames(4), ...silence(14));
    await settle();
    const justBeforeTheCue = [...beni.played];
    beni.hear(SILENCE);
    await settle();

    expect(justBeforeTheCue).toEqual(['Raconte-moi une histoire.']);
    expect(beni.played).toEqual(['Raconte-moi une histoire.', LISTENING_CUES.fr]);
    expect(logsOf(beni, 'listening_cue').map(({ fields }) => fields)).toEqual([
      { outcome: 'skipped' },
      { outcome: 'said' },
    ]);
    expect(logsOf(beni, 'turn_stopped')).toEqual([turnStoppedDuring('speaking')]);
  });

  it('is not said when speech goes on past the first 0.4 s, whether it came while the turn ended or after: the question keeps every frame since the phrase', async () => {
    const playing = Promise.withResolvers<undefined>();
    const beni = setUp({
      wakeWord: {},
      listeningCue: true,
      questions: ['Raconte-moi une histoire.', 'Et ensuite ?'],
      playbacks: [{ gate: playing.promise }],
    });
    await beni.conversation.renderAcknowledgements();
    await wakeBeniAndAsk(beni, ONE_BREATH);

    beni.hear(PHRASE_END, ...speechFrames(5));
    await settle();
    beni.hear(...speechFrames(14).slice(5), ...END_OF_QUESTION);
    await settle();
    await beni.conversation.waitUntilTheTurnEnds();

    expect(beni.played).toEqual(['Raconte-moi une histoire.', 'Et ensuite ?']);
    expect(beni.transcribed.map(({ wav }) => framesOfTheWav(wav)).at(-1)).toEqual([
      ...speechFrameSamples(14),
      ...END_OF_QUESTION_SAMPLES,
    ]);
    expect(logsOf(beni, 'listening_cue').map(({ fields }) => fields)).toEqual([
      { outcome: 'skipped' },
      { outcome: 'skipped' },
    ]);
  });

  it("is said through the robot once the body has cancelled the robot's speech, with the LEDs blue", async () => {
    const beni = setUp({
      output: 'robot',
      wakeWord: {},
      listeningCue: true,
      questions: ['Raconte-moi une histoire.'],
      chatReplies: [{ ok: true, text: 'Il était une fois un robot.' }],
      robot: { hearsTheWakePhraseWhileSaying: 'Il était une fois un robot.' },
    });
    await beni.conversation.renderAcknowledgements();
    await wakeBeniAndAsk(beni, ONE_BREATH);
    await beni.conversation.waitUntilTheTurnEnds();
    await settle();

    beni.hear(...silence(FRAMES_BEFORE_THE_CUE));
    await settle();

    expect(speakingTimelineOf(beni)).toEqual([
      'phase speaking',
      'releaseLeds',
      'say',
      'cancelSpeech',
      'speech cancelled',
      'phase listening',
      'lightLeds blue',
      'phase cueing',
      'say',
    ]);
    expect(beni.said).toEqual(['Il était une fois un robot.', LISTENING_CUES.fr]);
    expect(problemsOf(beni)).toEqual([]);
  });
});

describe('the listening cue: where there is none', () => {
  /** Silence that would have Beni say the cue after "Hé Beni", and then some. */
  const LONG_SILENCE = silence(2 * FRAMES_BEFORE_THE_CUE);

  it('is not said when Enter begins the question while Beni waits', async () => {
    const beni = setUp({ wakeWord: {}, listeningCue: true });
    await beni.conversation.renderAcknowledgements();
    await beni.conversation.start();

    await beni.conversation.pushToTalk();
    beni.hear(...LONG_SILENCE);
    await settle();

    expect(beni.played).toEqual([]);
    expect(phasesOf(beni).at(-1)).toBe('listening');
    expect(logsOf(beni, 'listening_cue')).toEqual([]);
  });

  it('counts the verdicts on the first 0.4 s of the question that Enter begins while Beni waits: no phrase is there to be taken for speech', async () => {
    const beni = setUp({ wakeWord: {}, listeningCue: true, questions: ['Quelle heure est-il ?'] });
    await beni.conversation.renderAcknowledgements();
    await beni.conversation.start();

    await beni.conversation.pushToTalk();
    beni.hear(SPEECH, ...END_OF_QUESTION);
    await settle();
    await beni.conversation.waitUntilTheTurnEnds();

    expect(beni.played).toEqual(['Quelle heure est-il ?']);
    expect(beni.transcribed.map(({ wav }) => framesOfTheWav(wav))).toEqual([
      [1000, ...END_OF_QUESTION_SAMPLES],
    ]);
    expect(logsOf(beni, 'listening_cue')).toEqual([]);
  });

  it('is not said when Enter begins the question in the margin that follows an answer', async () => {
    const beni = setUp({ wakeWord: {}, listeningCue: true, followUps: true });
    await beni.conversation.renderAcknowledgements();
    await wakeBeniAndAsk(beni, ONE_BREATH);
    await settleUntilAnswered(beni, 1);
    const saidSoFar = [...beni.played];

    await beni.conversation.pushToTalk();
    beni.hear(...LONG_SILENCE);
    await settle();

    expect(beni.played).toEqual(saidSoFar);
    expect(phasesOf(beni).at(-1)).toBe('listening');
    expect(logsOf(beni, 'listening_cue').map(({ fields }) => fields)).toEqual([
      { outcome: 'skipped' },
    ]);
  });

  it('counts the verdicts on the first 0.4 s of the question that Enter begins in the margin that follows an answer', async () => {
    const beni = setUp({
      wakeWord: {},
      listeningCue: true,
      followUps: true,
      questions: ['Quelle heure est-il ?', 'Et demain ?'],
    });
    await beni.conversation.renderAcknowledgements();
    await wakeBeniAndAsk(beni, ONE_BREATH);
    await settleUntilAnswered(beni, 1);

    await beni.conversation.pushToTalk();
    beni.hear(SPEECH, ...END_OF_QUESTION);
    await settle();
    await settleUntilAnswered(beni, 2);

    expect(beni.played).toEqual(['Quelle heure est-il ?', 'Et demain ?']);
    expect(beni.transcribed.map(({ wav }) => framesOfTheWav(wav)).at(-1)).toEqual([
      1000,
      ...END_OF_QUESTION_SAMPLES,
    ]);
    expect(logsOf(beni, 'listening_cue').map(({ fields }) => fields)).toEqual([
      { outcome: 'skipped' },
    ]);
  });

  it('is not said in the window of a follow-up, where nobody has spoken, nor when Enter begins the question there', async () => {
    const beni = setUp({ wakeWord: {}, listeningCue: true, followUps: true });
    await beni.conversation.renderAcknowledgements();
    await openAWindow(beni, ONE_BREATH);
    const saidSoFar = [...beni.played];

    beni.hear(...LONG_SILENCE);
    await settle();
    const inTheWindow = { played: [...beni.played], phase: phasesOf(beni).at(-1) };
    await beni.conversation.pushToTalk();
    beni.hear(...LONG_SILENCE);
    await settle();

    expect(inTheWindow).toEqual({ played: saidSoFar, phase: 'following-up' });
    expect(beni.played).toEqual(saidSoFar);
    expect(phasesOf(beni).at(-1)).toBe('listening');
    expect(logsOf(beni, 'listening_cue').map(({ fields }) => fields)).toEqual([
      { outcome: 'skipped' },
    ]);
  });

  it('turns the window of a follow-up into a question at its first frame of speech, as it did: the verdicts on its first 0.4 s count', async () => {
    const beni = setUp({
      wakeWord: {},
      listeningCue: true,
      followUps: true,
      questions: ['Quelle heure est-il ?', 'Et demain ?'],
    });
    await beni.conversation.renderAcknowledgements();
    await openAWindow(beni, ONE_BREATH);

    await askAFollowUp(beni, 2);

    expect(beni.played).toEqual(['Quelle heure est-il ?', 'Et demain ?']);
    expect(beni.transcribed.map(({ wav }) => framesOfTheWav(wav))).toEqual([
      [...ONE_BREATH_SAMPLES, ...END_OF_QUESTION_SAMPLES],
      [1000, ...END_OF_QUESTION_SAMPLES],
    ]);
    expect(windowEndsOf(beni)).toEqual([{ how: 'question', windowMs: 0 }]);
    // The follow-up has no phrase before it, and the wake-up's cue was skipped, as it was said.
    expect(logsOf(beni, 'listening_cue').map(({ fields }) => fields)).toEqual([
      { outcome: 'skipped' },
    ]);
  });

  it('is not said, nor logged, when the setting is off: the wake-up begins the question as it did, with its 5 s without speech counted from it', async () => {
    const beni = setUp({ wakeWord: {}, listeningCue: false });
    await beni.conversation.renderAcknowledgements();
    await wakeBeni(beni);

    beni.hear(...silence(156));
    await settle();
    const justBeforeTheEnd = phasesOf(beni).at(-1);
    beni.hear(SILENCE);
    await settle();

    expect(justBeforeTheEnd).toBe('listening');
    expect(phasesOf(beni).at(-1)).toBe('waiting');
    expect(beni.played).toEqual([]);
    expect(logsOf(beni, 'listening_cue')).toEqual([]);
  });

  it.each(OUTPUTS)(
    'on the %s, begins the question at once with the setting off: a frame of speech in the first 0.4 s after the wake-up counts, and the silence after it ends the question',
    async (output) => {
      const beni = setUpOnTheOutput(output, {
        listeningCue: false,
        questions: ['Quelle heure est-il ?'],
      });
      await beni.conversation.renderAcknowledgements();
      await wakeBeni(beni);

      beni.hear(SPEECH, ...END_OF_QUESTION);
      await settle();
      await beni.conversation.waitUntilTheTurnEnds();

      expect(beni.played).toEqual(['Quelle heure est-il ?']);
      expect(beni.transcribed.map(({ wav }) => framesOfTheWav(wav))).toEqual([
        [1000, ...END_OF_QUESTION_SAMPLES],
      ]);
      expect(logsOf(beni, 'listening_cue')).toEqual([]);
      expect(beni.clock.callsToCome).toBe(0);
    },
  );

  it('is not rendered without a wake word detector, as the phrase wakes nobody then', async () => {
    const beni = setUp({ listeningCue: true });

    await beni.conversation.renderAcknowledgements();

    expect(beni.synthesized.map(({ text }) => text)).not.toContain(LISTENING_CUES.fr);
    expect(beni.logs.map(({ event }) => event)).not.toContain('listening_cue_unrendered');
  });
});

describe('the listening cue: when no voice could render it at startup', () => {
  const CANNOT_RENDER_THE_CUE = {
    wakeWord: {},
    listeningCue: true,
    voices: [{ name: 'phonon', unspeakable: [LISTENING_CUES.fr] }],
  } as const satisfies Script;

  it('is logged by the startup, which shows nothing', async () => {
    const beni = setUp(CANNOT_RENDER_THE_CUE);

    await beni.conversation.renderAcknowledgements();

    expect(logsOf(beni, 'listening_cue_unrendered')).toEqual([
      {
        level: 'warn',
        event: 'listening_cue_unrendered',
        fields: { reasons: 'phonon: it cannot speak this text' },
      },
    ]);
    expect(beni.shown).toEqual([]);
  });

  it('is left unsaid: each wake-up goes straight to the question, and is logged as unavailable', async () => {
    const beni = setUp({ ...CANNOT_RENDER_THE_CUE, questions: ['Quelle heure est-il ?'] });
    await beni.conversation.renderAcknowledgements();
    await wakeBeni(beni);

    // Nothing is said, and no wait for speech is shortened: the silence is part of the question.
    beni.hear(...silence(2 * FRAMES_BEFORE_THE_CUE), SPEECH, ...END_OF_QUESTION);
    await settle();
    await beni.conversation.waitUntilTheTurnEnds();

    expect(beni.played).toEqual(['Quelle heure est-il ?']);
    expect(beni.transcribed.map(({ wav }) => framesOfTheWav(wav))).toEqual([
      [...silence(2 * FRAMES_BEFORE_THE_CUE).map(() => 0), 1000, ...END_OF_QUESTION_SAMPLES],
    ]);
    expect(logsOf(beni, 'listening_cue')).toEqual([
      { level: 'info', event: 'listening_cue', fields: { outcome: 'unavailable' } },
    ]);
    expect(problemsOf(beni)).toEqual([]);
  });

  it('counts the verdicts on the first 0.4 s after the wake-up, as no cue waits for them: a frame of speech begins the question', async () => {
    const beni = setUp({ ...CANNOT_RENDER_THE_CUE, questions: ['Quelle heure est-il ?'] });
    await beni.conversation.renderAcknowledgements();
    await wakeBeni(beni);

    beni.hear(SPEECH, ...END_OF_QUESTION);
    await settle();
    await beni.conversation.waitUntilTheTurnEnds();

    expect(beni.played).toEqual(['Quelle heure est-il ?']);
    expect(beni.transcribed.map(({ wav }) => framesOfTheWav(wav))).toEqual([
      [1000, ...END_OF_QUESTION_SAMPLES],
    ]);
    expect(logsOf(beni, 'listening_cue').map(({ fields }) => fields)).toEqual([
      { outcome: 'unavailable' },
    ]);
  });

  it('is unavailable after an interruption by "Hé Beni" as well', async () => {
    const playing = Promise.withResolvers<undefined>();
    const beni = setUp({
      ...CANNOT_RENDER_THE_CUE,
      questions: ['Raconte-moi une histoire.'],
      playbacks: [{ gate: playing.promise }],
    });
    await beni.conversation.renderAcknowledgements();
    await wakeBeniAndAsk(beni);

    beni.hear(PHRASE_END, ...silence(2 * FRAMES_BEFORE_THE_CUE));
    await settle();

    expect(logsOf(beni, 'listening_cue').map(({ fields }) => fields)).toEqual([
      { outcome: 'unavailable' },
      { outcome: 'unavailable' },
    ]);
    expect(beni.played).toEqual(['Raconte-moi une histoire.']);
    expect(logsOf(beni, 'turn_stopped')).toEqual([turnStoppedDuring('speaking')]);
    expect(phasesOf(beni).at(-1)).toBe('listening');
  });
});

describe('the listening cue: when it fails as it is said', () => {
  it('logs a failure of its own as an error, as nobody is there to be told of it, and the window follows the cue all the same', async () => {
    const beni = setUp({
      wakeWord: {},
      listeningCue: true,
      questions: ['Quelle heure est-il ?'],
      loggerFailure: { event: 'listening_cue', error: new Error('the log broke') },
    });

    await beginTheCue(beni);
    beni.clock.advance(CUE_ECHO_WAIT_MS);
    beni.hear(SPEECH, ...END_OF_QUESTION);
    await settle();
    await beni.conversation.waitUntilTheTurnEnds();

    expect(logsOf(beni, 'listening_cue_failed')).toEqual([
      { level: 'error', event: 'listening_cue_failed', fields: { message: 'the log broke' } },
    ]);
    expect(beni.played).toEqual([LISTENING_CUES.fr, 'Quelle heure est-il ?']);
  });

  it.each([
    [
      'the speaker cannot play it',
      { playbacks: [{ error: 'ffplay was killed' }] },
      'ffplay was killed',
    ],
    [
      'the speaker cannot start',
      { playbacks: [{ startError: new Error('no audio device') }] },
      'no audio device',
    ],
  ] as const)(
    'is logged as failed, with why, when %s, and the window opens 100 ms after it all the same, for the question to follow',
    async (_description, script, reason) => {
      const beni = setUp({
        wakeWord: {},
        listeningCue: true,
        questions: ['Quelle heure est-il ?'],
        ...script,
      });

      await beginTheCue(beni);
      const rightAfterTheFailure = phasesOf(beni).at(-1);
      beni.clock.advance(CUE_ECHO_WAIT_MS);
      beni.hear(SPEECH, ...END_OF_QUESTION);
      await settle();
      await beni.conversation.waitUntilTheTurnEnds();

      expect(rightAfterTheFailure).toBe('cueing');
      expect(phasesOf(beni).slice(3, 6)).toEqual(['cueing', 'following-up', 'listening']);
      expect(logsOf(beni, 'listening_cue')).toEqual([
        { level: 'warn', event: 'listening_cue', fields: { outcome: 'failed', reason } },
      ]);
      expect(beni.played.at(-1)).toBe('Quelle heure est-il ?');
      expect(beni.transcribed.map(({ wav }) => framesOfTheWav(wav))).toEqual([
        [1000, ...END_OF_QUESTION_SAMPLES],
      ]);
      expect(problemsOf(beni)).toEqual([]);
    },
  );

  it.each([
    [
      'the robot refuses to speak',
      { robot: { sayError: ROBOT_REFUSES_THE_INTERCOM } },
      ROBOT_REFUSES_THE_INTERCOM,
    ],
    [
      'the speech is cut on the robot before its end',
      { robot: { cutsTheSpeechOf: LISTENING_CUES.fr } },
      "the robot's voice was cut before its end",
    ],
  ] as const)(
    'is logged as failed, with why, when %s, with the LEDs still blue',
    async (_description, script, reason) => {
      const beni = setUp({ output: 'robot', wakeWord: {}, listeningCue: true, ...script });

      await beginTheCue(beni);

      expect(logsOf(beni, 'listening_cue')).toEqual([
        { level: 'warn', event: 'listening_cue', fields: { outcome: 'failed', reason } },
      ]);
      expect(beni.timeline.slice(-3)).toEqual(['lightLeds blue', 'phase cueing', 'say']);
      expect(problemsOf(beni)).toEqual([]);
    },
  );
});

describe("the listening cue: and Beni's own voice", () => {
  it("wakes nobody when the wake phrase is heard as the robot says the cue, through the robot's own microphone, which hears Beni's voice: the cue is said to its end", async () => {
    const beni = setUp({
      output: 'robot',
      listensThroughTheRobot: true,
      wakeWord: {},
      listeningCue: true,
      robot: { hearsTheWakePhraseWhileSaying: LISTENING_CUES.fr },
    });

    await beginTheCue(beni);
    await settle();

    expect(beni.timeline).not.toContain('cancelSpeech');
    expect(logsOf(beni, 'wake_word')).toHaveLength(1);
    expect(beni.wakeDetected).toEqual({
      waits: 1,
      frames: [3000, PHRASE_END_SAMPLE],
      mostAtOnce: 1,
    });
    expect(logsOf(beni, 'listening_cue').map(({ fields }) => fields)).toEqual([
      { outcome: 'said' },
    ]);
    // The phrase said over the cue ended before the cue did: it begins no question either. The
    // window is open, as the robot's microphone does not hear the cue, and waits for a voice.
    expect(phasesOf(beni).at(-1)).toBe('following-up');
    expect(beni.transcribed).toEqual([]);
  });

  it('wakes nobody either when the wake phrase is heard as the Mac says the cue, which names nobody: nothing listens for it, and the cue is said to its end', async () => {
    const saying = Promise.withResolvers<undefined>();
    const beni = setUp({ wakeWord: {}, listeningCue: true, playbacks: [{ gate: saying.promise }] });
    await beginTheCue(beni);

    beni.hear(PHRASE_END);
    await settle();
    const whileItIsSaid = { phase: phasesOf(beni).at(-1), speaker: [...beni.speaker] };
    saying.resolve(undefined);
    await settle();

    expect(whileItIsSaid.phase).toBe('cueing');
    expect(
      whileItIsSaid.speaker.some((event) => typeof event === 'object' && 'stoppedAtMs' in event),
    ).toBe(false);
    expect(beni.wakeDetected).toEqual({
      waits: 1,
      frames: [3000, PHRASE_END_SAMPLE],
      mostAtOnce: 1,
    });
    expect(logsOf(beni, 'wake_word')).toHaveLength(1);
  });

  it("covers the robot's own microphone as it says the cue, as it does for any utterance: the wake phrase that comes then, with hands-free listening muted and turned back on, wakes nobody, nor one that comes within a second of the end", async () => {
    const saying = Promise.withResolvers<undefined>();
    const beni = setUp({
      output: 'robot',
      listensThroughTheRobot: true,
      wakeWord: {},
      listeningCue: true,
      robot: { sayGate: saying.promise },
    });
    await beginTheCue(beni);
    await beni.conversation.muteOrUnmute();
    await beni.conversation.muteOrUnmute();

    beni.hear(PHRASE_END);
    await settle();
    const whileTheRobotSaysIt = phasesOf(beni).at(-1);
    saying.resolve(undefined);
    await settle();
    beni.clock.advance(NAME_MARGIN_MS - 1);
    beni.hear(PHRASE_END);
    await settle();
    const justBeforeTheNameMargin = phasesOf(beni).at(-1);
    beni.clock.advance(1);
    beni.hear(PHRASE_END);
    await settle();

    expect([whileTheRobotSaysIt, justBeforeTheNameMargin]).toEqual(['waiting', 'waiting']);
    expect(phasesOf(beni).at(-1)).toBe('listening');
  });
});

/**
 * Wakes Beni, has it say its cue, whose saying ends at once, and lets the wait for the cue's echo
 * go by, if the microphone has one: the window that follows the cue is open.
 */
async function openTheWindowAfterTheCue(beni: Beni, setup: (typeof SETUPS)[number]): Promise<void> {
  await beginTheCue(beni);
  if (setup.microphone === 'mac') {
    beni.clock.advance(CUE_ECHO_WAIT_MS);
    await settle();
  }
}

describe('the listening cue: when the presenter acts as it is said, in the 100 ms that follow it, or in its window', () => {
  function stopsOfTheSpeaker(beni: Beni): SpeakerEvent[] {
    return beni.speaker.filter((event) => typeof event === 'object' && 'stoppedAtMs' in event);
  }

  it('is not stopped by speech over it: it is said to its end, and the window follows', async () => {
    const saying = Promise.withResolvers<undefined>();
    const beni = setUp({
      wakeWord: {},
      listeningCue: true,
      questions: ['Quelle heure est-il ?'],
      playbacks: [{ gate: saying.promise }],
    });
    await beginTheCue(beni);

    beni.hear(SPEECH, SPEECH);
    await settle();
    const whileItIsSaid = { phase: phasesOf(beni).at(-1), stops: stopsOfTheSpeaker(beni) };
    saying.resolve(undefined);
    await settle();
    beni.clock.advance(CUE_ECHO_WAIT_MS);
    beni.hear(makeFrame(21), ...END_OF_QUESTION);
    await settle();
    await beni.conversation.waitUntilTheTurnEnds();

    expect(whileItIsSaid).toEqual({ phase: 'cueing', stops: [] });
    expect(beni.transcribed.map(({ wav }) => framesOfTheWav(wav))).toEqual([
      [21, ...END_OF_QUESTION_SAMPLES],
    ]);
    expect(beni.played).toEqual([LISTENING_CUES.fr, 'Quelle heure est-il ?']);
    expect(problemsOf(beni)).toEqual([]);
  });

  it('is cut by Enter as it is said: the speaker stops at once, and the question begins as it does after Enter, with none of the frames that came before it', async () => {
    const saying = Promise.withResolvers<undefined>();
    const beni = setUp({
      wakeWord: {},
      listeningCue: true,
      questions: ['Quelle heure est-il ?'],
      playbacks: [{ gate: saying.promise }],
    });
    await beginTheCue(beni);
    beni.hear(SPEECH);
    await settle();

    await beni.conversation.pushToTalk();
    await settle();
    const afterEnter = { phase: phasesOf(beni).at(-1), stops: stopsOfTheSpeaker(beni) };
    // The question has begun: there is no 100 ms to wait for, and no window to open.
    beni.hear(makeFrame(21), ...END_OF_QUESTION);
    await settle();
    await beni.conversation.waitUntilTheTurnEnds();

    expect(afterEnter).toEqual({ phase: 'listening', stops: [{ stoppedAtMs: 0 }] });
    expect(beni.transcribed.map(({ wav }) => framesOfTheWav(wav))).toEqual([
      [21, ...END_OF_QUESTION_SAMPLES],
    ]);
    expect(phasesOf(beni)).toEqual([
      'opening',
      'waiting',
      'listening',
      'cueing',
      'listening',
      'transcribing',
      'thinking',
      'speaking',
      'waiting',
    ]);
    // A cut cue is neither said nor failed, and no other cue follows the question that Enter began.
    expect(logsOf(beni, 'listening_cue')).toEqual([]);
    expect(problemsOf(beni)).toEqual([]);
    expect(beni.microphone).toEqual(['start']);
    expect(beni.clock.callsToCome).toBe(0);
  });

  it('is cut by Enter in the 100 ms that follow it, where nothing is left to stop: the question begins at once, with none of what came before', async () => {
    const beni = setUp({ wakeWord: {}, listeningCue: true, questions: ['Quelle heure est-il ?'] });
    await beginTheCue(beni);
    beni.hear(makeFrame(12));
    await settle();

    await beni.conversation.pushToTalk();
    const afterEnter = { phase: phasesOf(beni).at(-1), calls: beni.clock.callsToCome };
    beni.hear(makeFrame(21), ...END_OF_QUESTION);
    await settle();
    await beni.conversation.waitUntilTheTurnEnds();

    // The 100 ms are called off, and only the question's own time limit is left to come, until it ends.
    expect(afterEnter).toEqual({ phase: 'listening', calls: 1 });
    expect(stopsOfTheSpeaker(beni)).toEqual([]);
    expect(beni.transcribed.map(({ wav }) => framesOfTheWav(wav))).toEqual([
      [21, ...END_OF_QUESTION_SAMPLES],
    ]);
    // The cue was said to its end, which the log tells.
    expect(logsOf(beni, 'listening_cue').map(({ fields }) => fields)).toEqual([
      { outcome: 'said' },
    ]);
    expect(phasesOf(beni).slice(3, 6)).toEqual(['cueing', 'listening', 'transcribing']);
    expect(beni.played).toEqual([LISTENING_CUES.fr, 'Quelle heure est-il ?']);
    expect(beni.clock.callsToCome).toBe(0);
  });

  it.each(SETUPS)(
    'on the $output with the $microphone microphone, is cut by Enter in its window: the question begins at once, with none of the frames of the window, and the window is logged as ended by Enter',
    async (setup) => {
      const beni = setUpWith(setup, { questions: ['Quelle heure est-il ?'] });
      await openTheWindowAfterTheCue(beni, setup);
      beni.hear(...silence(10));
      await settle();
      const inTheWindow = phasesOf(beni).at(-1);

      await beni.conversation.pushToTalk();
      const afterEnter = phasesOf(beni).at(-1);
      beni.hear(makeFrame(21), ...END_OF_QUESTION);
      await settle();
      await beni.conversation.waitUntilTheTurnEnds();

      expect([inTheWindow, afterEnter]).toEqual(['following-up', 'listening']);
      expect(windowEndsOf(beni)).toEqual([{ how: 'enter', windowMs: 0 }]);
      expect(beni.transcribed.map(({ wav }) => framesOfTheWav(wav))).toEqual([
        [21, ...END_OF_QUESTION_SAMPLES],
      ]);
      expect(beni.microphone).toEqual(['start']);
      expect(beni.clock.callsToCome).toBe(0);
    },
  );

  it("is cut by Enter as the robot says it: the robot's speech is cancelled, the LEDs stay blue, and the question begins at once", async () => {
    const saying = Promise.withResolvers<undefined>();
    const beni = setUp({
      output: 'robot',
      wakeWord: {},
      listeningCue: true,
      questions: ['Quelle heure est-il ?'],
      robot: { sayGate: saying.promise },
    });
    await beginTheCue(beni);

    await beni.conversation.pushToTalk();
    await settle();
    // The body answers the speech that it cancelled once the robot has played what it held.
    saying.resolve(undefined);
    beni.hear(makeFrame(21), ...END_OF_QUESTION);
    await settle();
    await beni.conversation.waitUntilTheTurnEnds();
    await settle();

    expect(
      beni.timeline.slice(
        beni.timeline.indexOf('phase cueing'),
        beni.timeline.indexOf('phase transcribing'),
      ),
    ).toEqual([
      'phase cueing',
      'say',
      'cancelSpeech',
      'phase listening',
      'lightLeds blue',
      'speech cancelled',
    ]);
    expect(beni.transcribed.map(({ wav }) => framesOfTheWav(wav))).toEqual([
      [21, ...END_OF_QUESTION_SAMPLES],
    ]);
    expect(beni.said).toEqual([LISTENING_CUES.fr, 'Quelle heure est-il ?']);
    expect(logsOf(beni, 'listening_cue')).toEqual([]);
    expect(problemsOf(beni)).toEqual([]);
  });

  it("drops what the robot's microphone held over the cue when Enter cuts it: the question begins at once, with none of those frames, and no window opens", async () => {
    const saying = Promise.withResolvers<undefined>();
    const beni = setUpWith(THE_ROBOT_AND_ITS_MICROPHONE, {
      questions: ['Quelle heure est-il ?'],
      ...holdTheCue(THE_ROBOT_AND_ITS_MICROPHONE, saying.promise),
    });
    await beginTheCue(beni);
    // A voice over the cue, which the window would have kept, had the cue been said to its end.
    beni.hear(...speechFrames(4));
    await settle();

    await beni.conversation.pushToTalk();
    saying.resolve(undefined);
    await settle();
    const afterEnter = phasesOf(beni).at(-1);
    beni.hear(makeFrame(21), ...END_OF_QUESTION);
    await settle();
    await beni.conversation.waitUntilTheTurnEnds();

    expect(afterEnter).toBe('listening');
    expect(beni.transcribed.map(({ wav }) => framesOfTheWav(wav))).toEqual([
      [21, ...END_OF_QUESTION_SAMPLES],
    ]);
    expect(logsOf(beni, 'follow_up_opened')).toEqual([]);
    expect(logsOf(beni, 'listening_cue')).toEqual([]);
    expect(problemsOf(beni)).toEqual([]);
  });

  it.each(SETUPS)(
    'on the $output with the $microphone microphone, is dropped when M mutes hands-free listening as it is said: Beni is idle, and no window opens once it is over',
    async (setup) => {
      const saying = Promise.withResolvers<undefined>();
      const beni = setUpWith(setup, holdTheCue(setup, saying.promise));
      await beginTheCue(beni);

      await beni.conversation.muteOrUnmute();
      saying.resolve(undefined);
      await settle();
      beni.clock.advance(CUE_ECHO_WAIT_MS);
      await settle();

      expect(phasesOf(beni)).toEqual(['opening', 'waiting', 'listening', 'cueing', 'idle']);
      expect(beni.microphone).toEqual(['start', 'discard']);
      // Only the question that listened for speech after the phrase was ever started.
      expect(beni.detected.questions).toBe(1);
      expect(beni.transcribed).toEqual([]);
      expect(logsOf(beni, 'question_ended')).toEqual([]);
      expect(logsOf(beni, 'follow_up_opened')).toEqual([]);
      // The cue was said to its end all the same, which the log tells.
      expect(logsOf(beni, 'listening_cue').map(({ fields }) => fields)).toEqual([
        { outcome: 'said' },
      ]);
      expect(beni.clock.callsToCome).toBe(0);
    },
  );

  it('is dropped when M mutes hands-free listening in the 100 ms that follow it', async () => {
    const beni = setUp({ wakeWord: {}, listeningCue: true });
    await beginTheCue(beni);

    await beni.conversation.muteOrUnmute();
    beni.clock.advance(CUE_ECHO_WAIT_MS);
    await settle();

    expect(phasesOf(beni)).toEqual(['opening', 'waiting', 'listening', 'cueing', 'idle']);
    expect(beni.microphone).toEqual(['start', 'discard']);
    expect(logsOf(beni, 'follow_up_opened')).toEqual([]);
    expect(beni.clock.callsToCome).toBe(0);
  });

  it.each(SETUPS)(
    'on the $output with the $microphone microphone, is given up when M mutes hands-free listening in its window: Beni is idle, the window is logged as ended by the mute, and no question ended',
    async (setup) => {
      const beni = setUpWith(setup);
      await openTheWindowAfterTheCue(beni, setup);
      beni.hear(...silence(10));
      await settle();

      await beni.conversation.muteOrUnmute();
      beni.clock.advance(5000);
      await settle();

      expect(phasesOf(beni).slice(3)).toEqual(['cueing', 'following-up', 'idle']);
      expect(windowEndsOf(beni)).toEqual([{ how: 'muted', windowMs: 0 }]);
      expect(logsOf(beni, 'question_ended')).toEqual([]);
      expect(beni.microphone).toEqual(['start', 'discard']);
      expect(beni.transcribed).toEqual([]);
      expect(beni.clock.callsToCome).toBe(0);
    },
  );

  it.each(SETUPS)(
    'on the $output with the $microphone microphone, is dropped when the microphone is lost as it is said: the problem is shown, and no window opens after it',
    async (setup) => {
      const saying = Promise.withResolvers<undefined>();
      const beni = setUpWith(setup, holdTheCue(setup, saying.promise));
      await beginTheCue(beni);

      beni.loseTheMicrophone('the capture stopped: ffmpeg exited');
      saying.resolve(undefined);
      await settle();
      beni.clock.advance(CUE_ECHO_WAIT_MS);
      await settle();

      expect(problemsOf(beni)).toEqual([
        { type: 'problem', stage: 'recording', message: 'the capture stopped: ffmpeg exited' },
      ]);
      expect(phasesOf(beni).at(-1)).toBe('idle');
      expect(logsOf(beni, 'follow_up_opened')).toEqual([]);
      expect(beni.clock.callsToCome).toBe(0);
    },
  );

  it.each(SETUPS)(
    'on the $output with the $microphone microphone, is given up when the microphone is lost in its window: the problem is shown, and the window is logged as ended by the failure',
    async (setup) => {
      const beni = setUpWith(setup);
      await openTheWindowAfterTheCue(beni, setup);

      beni.loseTheMicrophone('the capture stopped: ffmpeg exited');
      await settle();

      expect(problemsOf(beni)).toEqual([
        { type: 'problem', stage: 'recording', message: 'the capture stopped: ffmpeg exited' },
      ]);
      expect(phasesOf(beni).at(-1)).toBe('idle');
      expect(windowEndsOf(beni)).toEqual([{ how: 'failed', windowMs: 0 }]);
      expect(logsOf(beni, 'question_ended')).toEqual([]);
      expect(beni.clock.callsToCome).toBe(0);
    },
  );

  it('ends as a quit when the presenter quits as it is said: nothing is logged of it, no problem is shown, and nothing is left to come', async () => {
    const beni = setUp({
      wakeWord: {},
      listeningCue: true,
      playbacks: [{ quitError: 'ffplay was stopped' }],
    });
    await beginTheCue(beni);
    await settle();

    expect(logsOf(beni, 'listening_cue')).toEqual([]);
    expect(problemsOf(beni)).toEqual([]);
    expect(beni.microphone).toEqual(['start', 'discard']);
    expect(beni.clock.callsToCome).toBe(0);
  });

  it('is dropped when the microphone is lost in the 100 ms that follow it: no window opens', async () => {
    const beni = setUp({ wakeWord: {}, listeningCue: true });
    await beginTheCue(beni);

    beni.loseTheMicrophone('the capture stopped: ffmpeg exited');
    beni.clock.advance(CUE_ECHO_WAIT_MS);
    await settle();

    expect(problemsOf(beni)).toEqual([
      { type: 'problem', stage: 'recording', message: 'the capture stopped: ffmpeg exited' },
    ]);
    expect(phasesOf(beni).at(-1)).toBe('idle');
    expect(beni.detected.questions).toBe(1);
    expect(logsOf(beni, 'follow_up_opened')).toEqual([]);
    expect(beni.clock.callsToCome).toBe(0);
  });

  it('is dropped when the presenter quits in the 100 ms that follow it: no window opens', async () => {
    const beni = setUp({ wakeWord: {}, listeningCue: true });
    await beginTheCue(beni);

    await beni.conversation.shutdown();
    beni.clock.advance(CUE_ECHO_WAIT_MS);

    expect(beni.clock.callsToCome).toBe(0);
    expect(beni.microphone).toEqual(['start', 'discard']);
    expect(beni.detected.questions).toBe(1);
    expect(logsOf(beni, 'follow_up_opened')).toEqual([]);
  });

  it.each(SETUPS)(
    'on the $output with the $microphone microphone, ends as a quit when the presenter quits in its window: the microphone is let go of, and nothing is left to come',
    async (setup) => {
      const beni = setUpWith(setup);
      await openTheWindowAfterTheCue(beni, setup);

      await beni.conversation.shutdown();
      beni.clock.advance(5000);
      await settle();

      expect(beni.microphone).toEqual(['start', 'discard']);
      expect(beni.transcribed).toEqual([]);
      expect(problemsOf(beni)).toEqual([]);
      expect(beni.clock.callsToCome).toBe(0);
    },
  );

  it("is dropped when M mutes hands-free listening as the robot says it: the LEDs go off, and no window opens once the robot's speech is over", async () => {
    const saying = Promise.withResolvers<undefined>();
    const beni = setUp({
      output: 'robot',
      wakeWord: {},
      listeningCue: true,
      robot: { sayGate: saying.promise },
    });
    await beginTheCue(beni);

    await beni.conversation.muteOrUnmute();
    saying.resolve(undefined);
    await settle();
    beni.clock.advance(CUE_ECHO_WAIT_MS);
    await settle();

    expect(beni.timeline.slice(-4)).toEqual(['phase cueing', 'say', 'phase idle', 'turnLedsOff']);
    expect(phasesOf(beni).at(-1)).toBe('idle');
    expect(beni.clock.callsToCome).toBe(0);
  });
});

describe('the listening cue: its window asks the presenter to speak, which a follow-up does not', () => {
  /** What Beni says when a question holds no word, in a French session. */
  const NOT_UNDERSTOOD = "Désolé, je n'ai pas compris. Pouvez-vous répéter ?";

  it.each(SETUPS)(
    'on the $output with the $microphone microphone, has Beni say that it did not understand when what its window heard holds no word, as it does for any question, and the answer opens a window of its own',
    async (setup) => {
      const beni = setUpWith(setup, { followUps: true, questions: [''] });
      await openTheWindowAfterTheCue(beni, setup);

      beni.clock.advance(300);
      beni.hear(SPEECH, ...END_OF_QUESTION);
      await settle();
      await settleUntilAnswered(beni, 1);
      await passTheMargin(beni);

      expect(beni.played).toEqual([LISTENING_CUES.fr, NOT_UNDERSTOOD]);
      expect(logsOf(beni, 'turn').map(({ fields }) => fields.outcome)).toEqual(['not-understood']);
      expect(windowEndsOf(beni)).toEqual([{ how: 'no-words', windowMs: 300 }]);
      expect(phasesOf(beni).slice(-4)).toEqual([
        'listening',
        'transcribing',
        'speaking',
        'following-up',
      ]);
      expect(logsOf(beni, 'follow_up_opened').map(({ fields }) => fields.after)).toEqual([
        'cue',
        'answer',
      ]);
      expect(problemsOf(beni)).toEqual([]);
    },
  );

  it.each(SETUPS)(
    'on the $output with the $microphone microphone, shows the problem and says that Beni did not understand when what its window heard cannot be transcribed, as for any question',
    async (setup) => {
      const beni = setUpWith(setup, {
        transcription: { ok: false, error: 'the transcription service is unreachable' },
      });
      await openTheWindowAfterTheCue(beni, setup);

      beni.hear(SPEECH, ...END_OF_QUESTION);
      await settle();
      await settleUntilAnswered(beni, 1);

      expect(problemsOf(beni)).toEqual([
        {
          type: 'problem',
          stage: 'transcription',
          message: 'the transcription service is unreachable',
        },
      ]);
      expect(beni.played).toEqual([LISTENING_CUES.fr, NOT_UNDERSTOOD]);
      expect(logsOf(beni, 'turn').map(({ fields }) => fields.outcome)).toEqual(['not-understood']);
      expect(windowEndsOf(beni)).toEqual([{ how: 'unheard', windowMs: 0 }]);
    },
  );

  it.each(SETUPS)(
    'on the $output with the $microphone microphone, leaves the follow-up that comes after its answer to go back to waiting in silence when it holds no word: nobody asked for it',
    async (setup) => {
      const beni = setUpWith(setup, { followUps: true, questions: ['Quelle heure est-il ?', ''] });
      await openTheWindowAfterTheCue(beni, setup);
      beni.hear(SPEECH, ...END_OF_QUESTION);
      await settle();
      await settleUntilAnswered(beni, 1);
      await passTheMargin(beni);
      const linesBefore = linesOf(beni);

      beni.hear(SPEECH, ...END_OF_QUESTION);
      await settle();
      await settleUntil(() => phasesOf(beni).at(-1) === 'waiting');

      expect(beni.played).toEqual([LISTENING_CUES.fr, 'Quelle heure est-il ?']);
      expect(linesOf(beni)).toEqual(linesBefore);
      expect(logsOf(beni, 'turn')).toHaveLength(1);
      expect(windowEndsOf(beni)).toEqual([
        { how: 'question', windowMs: 0 },
        { how: 'no-words', windowMs: 0 },
      ]);
    },
  );

  it.each(SETUPS)(
    'on the $output with the $microphone microphone, tells in its log that the window follows the cue, as it opens and as it ends, and that the follow-up after the answer follows an answer',
    async (setup) => {
      const beni = setUpWith(setup, { followUps: true, questions: ['Quelle heure est-il ?'] });
      await openTheWindowAfterTheCue(beni, setup);
      beni.clock.advance(200);
      beni.hear(SPEECH, ...END_OF_QUESTION);
      await settle();
      await settleUntilAnswered(beni, 1);
      await passTheMargin(beni);
      beni.clock.advance(4700);
      beni.hear(...silence(WINDOW_FRAMES));
      await settle();

      expect(logsOf(beni, 'follow_up_opened').map(({ fields }) => fields)).toEqual([
        { after: 'cue' },
        { after: 'answer' },
      ]);
      expect(logsOf(beni, 'follow_up_ended').map(({ fields }) => fields)).toEqual([
        { after: 'cue', how: 'question', windowMs: 200 },
        { after: 'answer', how: 'no-speech', windowMs: 4700 },
      ]);
    },
  );
});

describe('the listening cue: the question settings, which no longer govern the window that follows it', () => {
  it.each(SETUPS.flatMap((setup) => [1000, 30_000].map((noSpeechMs) => ({ setup, noSpeechMs }))))(
    'on the $setup.output with the $setup.microphone microphone, gives the window up after 5 s without a voice from its opening, whatever `question.noSpeechMs` is: $noSpeechMs ms here',
    async ({ setup, noSpeechMs }) => {
      const beni = setUpWith(setup, { question: { silenceMs: 800, noSpeechMs, limitMs: 30_000 } });
      await openTheWindowAfterTheCue(beni, setup);

      // 5 s are 157 frames of 32 ms, whole ones: one less leaves the window open.
      beni.hear(...silence(156));
      await settle();
      const justBeforeTheEnd = phasesOf(beni).at(-1);
      beni.hear(SILENCE);
      await settle();

      expect(justBeforeTheEnd).toBe('following-up');
      expect(phasesOf(beni).at(-1)).toBe('waiting');
      expect(windowEndsOf(beni)).toEqual([{ how: 'no-speech', windowMs: 0 }]);
    },
  );

  it.each(SETUPS)(
    'on the $output with the $microphone microphone, still has the question that Enter begins in the window give up as `question.noSpeechMs` says',
    async (setup) => {
      const beni = setUpWith(setup, {
        question: { silenceMs: 800, noSpeechMs: 1000, limitMs: 30_000 },
      });
      await openTheWindowAfterTheCue(beni, setup);
      await beni.conversation.pushToTalk();

      // 1 s is 32 frames of 32 ms, whole ones: one less leaves the question open.
      beni.hear(...silence(31));
      await settle();
      const justBeforeTheEnd = phasesOf(beni).at(-1);
      beni.hear(SILENCE);
      await settle();

      expect(justBeforeTheEnd).toBe('listening');
      expect(phasesOf(beni).at(-1)).toBe('waiting');
      expect(logsOf(beni, 'question_ended').map(({ fields }) => fields.how)).toEqual(['no-speech']);
    },
  );

  it("holds the window's wait to the question's limit, as the settings hold the wait for speech to it: at the smallest limit, a window that holds frames is given up, not cut and answered with nobody having spoken", async () => {
    const saying = Promise.withResolvers<undefined>();
    const beni = setUpWith(THE_ROBOT_AND_ITS_MICROPHONE, {
      question: { silenceMs: 800, noSpeechMs: 1000, limitMs: 5000 },
      ...holdTheCue(THE_ROBOT_AND_ITS_MICROPHONE, saying.promise),
    });
    await beginTheCue(beni);
    // 20 silent frames over the cue, which the window holds and which count in the 5 s limit.
    beni.hear(...silence(20));
    saying.resolve(undefined);
    await settle();

    // The limit is 157 frames: the window has heard 20 of them, and the next 136 leave it open.
    beni.hear(...silence(136));
    await settle();
    const justBeforeTheLimit = phasesOf(beni).at(-1);
    beni.clock.advance(4500);
    beni.hear(SILENCE);
    await settle();

    expect(justBeforeTheLimit).toBe('following-up');
    expect(phasesOf(beni).at(-1)).toBe('waiting');
    expect(windowEndsOf(beni)).toEqual([{ how: 'no-speech', windowMs: 4500 }]);
    expect(logsOf(beni, 'question_ended')).toEqual([]);
    expect(beni.transcribed).toEqual([]);
  });
});
