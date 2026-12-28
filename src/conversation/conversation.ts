import { type AudioFrame, encodeFramesAsWav, FRAME_MS } from '../audio/frames.ts';
import { joinBytes } from '../audio/join-bytes.ts';
import { computeWavAudioMs, isPlayableWav } from '../audio/wav.ts';
import { describeError, makeFailureLogger } from '../errors.ts';
import { hasWords } from '../text.ts';
import {
  type CueEnd,
  CueSaying,
  hasEchoOfTheCue,
  LISTENING_CUE_DELAY_FRAMES,
  LISTENING_CUE_DELAY_MS,
  LISTENING_CUE_IGNORED_MS,
  LISTENING_CUE_WINDOW_MS,
  logListeningCue,
  makeRobotCuePlayback,
} from './cue-saying.ts';
import { computeDurationMs, computeTotalMs } from './durations.ts';
import type { SessionLanguage } from './language.ts';
import { SPOKEN_MESSAGES } from './messages.ts';
import { OwnNameWindow } from './own-name.ts';
import type {
  Answer,
  BodyCommandResult,
  BodySayResult,
  Brain,
  Clock,
  Display,
  Exchange,
  FirstReadListener,
  LedState,
  Logger,
  ModelCall,
  OutputTarget,
  Phase,
  Playback,
  PlayingAudio,
  Recorder,
  RecorderStart,
  Recording,
  RecordingStop,
  RobotBody,
  RobotSpeaker,
  RobotSpeech,
  Speaker,
  Stage,
  Synthesis,
  SynthesisAttempt,
  TextLength,
  ToolUse,
  Transcriber,
  TurnEvent,
  TurnTimings,
  VoiceDetector,
  VoiceProvider,
  WakeWordDetector,
} from './ports.ts';
import {
  type QuestionEnd,
  QuestionListening,
  type QuestionSettings,
} from './question-listening.ts';
import { SOURCES, type SourceName } from './sources.ts';
import { askForSpeech, gatherSpeech, NO_AUDIO, renderPhrase, takeUntil } from './speech.ts';
import { computeTextLength } from './spoken-answer.ts';
import { WakeListening } from './wake-listening.ts';

export interface ConversationPorts {
  readonly clock: Clock;
  readonly recorder: Recorder;
  /** Tells speech from silence in the question, so that it ends when the presenter stops. */
  readonly voiceDetector: VoiceDetector;
  /**
   * Hears the wake word, which has Beni listen without a press of the talk key, and stops a turn
   * that goes on in the open microphone, as the talk key does. Without one, Beni only listens when
   * the talk key says so, is idle at rest, and only the talk key stops a turn.
   */
  readonly wakeWord?: WakeWordDetector;
  readonly transcriber: Transcriber;
  readonly brain: Brain;
  /** The voice provider chain, tried in order. */
  readonly voices: readonly VoiceProvider[];
  readonly output: OutputTarget;
  readonly display: Display;
  readonly logger: Logger;
}

export interface ConversationSettings {
  readonly language: SessionLanguage;
  /** How many of the session's last exchanges the brain gets with each question; 0 for none. */
  readonly historyExchanges: number;
  /** The sources that the brain reads, whose phrases Beni says as it starts to read them. */
  readonly sources: readonly SourceName[];
  /** How long a silence, a wait for speech and a question may last. */
  readonly question: QuestionSettings;
  /**
   * Whether Beni listens for a follow-up question, with no wake word, after an answer that it says
   * to its end to a question asked in the open microphone. Off, Beni waits for its wake word after
   * each answer.
   */
  readonly followUps: boolean;
  /**
   * Whether Beni says a cue after "Hé Beni" when nobody goes on speaking, before it listens to the
   * question. Off, the question begins at once, as it does after Enter.
   */
  readonly listeningCue: boolean;
  /**
   * Whether Beni listens through the robot's microphone, which heard Beni's own voice loud enough
   * to wake it in a long answer (ADR 0002): what it hears while Beni speaks, and for a second
   * after, then wakes nobody, whatever Beni says. Enter still stops Beni. It did not hear the short
   * listening cue in 11 tries of 12, which is why the window that follows the cue holds what it
   * hears while the cue is said, where the Mac's microphone, which hears it, drops that (see
   * hasEchoOfTheCue).
   */
  readonly listensThroughTheRobot: boolean;
}

const NEXT_PHASES: Readonly<Record<Phase, readonly Phase[]>> = {
  idle: ['opening'],
  // The microphone opens either for a question, or to wait for the wake word.
  opening: ['listening', 'waiting', 'idle'],
  waiting: ['listening', 'idle'],
  // A question that nobody speaks is given up, with no turn. One that "Hé Beni" began gives way to
  // the cue when nobody speaks in the time that follows the phrase.
  listening: ['transcribing', 'waiting', 'idle', 'cueing'],
  // The cue, and the 100 ms that follow it where the microphone hears it, give way to the window in
  // which the question is listened for, or to the question that the talk key begins at once.
  // Hands-free listening stopping drops them.
  cueing: ['listening', 'following-up', 'idle'],
  // A turn that the presenter stops goes back to rest from wherever it is, as does one that ends.
  // One that the wake word stops goes on to the next question, which the presenter is asking.
  transcribing: ['thinking', 'speaking', 'listening', 'waiting', 'idle'],
  thinking: ['speaking', 'listening', 'waiting', 'idle'],
  // An answer said to its end, and the margin that follows it, open a window for a follow-up, unless
  // the talk key, as the wake word does, begins a question in the margin.
  speaking: ['listening', 'following-up', 'waiting', 'idle'],
  // The first speech in the window makes it a question, and the talk key a question that begins at
  // once. A window in which nobody speaks, or whose voice detector cannot tell, is given up. A
  // window whose audio stops coming is cut at the question's time limit, as any question is.
  'following-up': ['listening', 'transcribing', 'waiting', 'idle'],
};

/**
 * How long the margin lasts after the end of Beni's voice, before the window opens: 300 ms, in
 * which the frames go to the wake word detector alone and no question hears them, as the end of
 * Beni's voice may still be reaching the microphone, and the window would take it for the start of
 * a question. A presenter who speaks within it loses what they said in it, which is why it is
 * short. It is no longer the own-name guard's second (NAME_MARGIN_MS), which keeps Beni's name from
 * waking the wake word detector, and which the window does not need, as it gives its frames to a
 * question. The window that follows the listening cue has no such margin, but a wait of its own,
 * where its microphone hears the cue (see LISTENING_CUE_ECHO_WAIT_MS).
 *
 * What was measured is the echo of the listening cue, next to the real robot on 2026-12-21 (the
 * comment of that day on #172, https://github.com/mmaudet/beni-voice/issues/172#issuecomment-7925536928).
 * Through the robot's microphone, the voice detector heard none in 11 tries of 12. Through the
 * Mac's, which heard the cue every time, in 15 tries of 15, the echo ended at least 1.18 s before
 * Beni took the cue as said, and the cue's audio ended with 1.14 to 1.18 s of silence after its
 * voice (it now keeps 50 ms, #196), so the echo was over by the time that the voice was. What is
 * assumed is that the echo of an answer ends like the cue's, with its voice. No answer's echo was
 * measured, and on 2026-12-19 the robot's microphone heard a long answer loud (ADR 0002), so the
 * margin is wider than the cue's 100 ms, a choice and not a measurement. #189 checks next to the
 * robot that after each answer that nobody follows up, the log ends the window with
 * `follow_up_ended`, `after` `answer` and `how` `no-speech`, never `question`, `no-words` or
 * `unheard`.
 */
const FOLLOW_UP_MARGIN_MS = 300;

/**
 * How long Beni waits for a follow-up question after an answer, from the end of its voice: the
 * margin, then the window.
 */
const FOLLOW_UP_TIME_MS = 5_000;

/**
 * How long nobody may speak in the window before Beni gives it up, once the margin is over: 4.7 s,
 * which the question's listening counts in whole frames of 32 ms, so 147 of them.
 */
const FOLLOW_UP_WINDOW_MS = FOLLOW_UP_TIME_MS - FOLLOW_UP_MARGIN_MS;

/** Why hands-free listening stopped: the presenter muted it, or a failure of what it needs did. */
type HandsFreeStop = 'muted' | 'failed';

/** Whether hands-free listening is on, and if not, why it stopped. */
type HandsFreeState = 'on' | HandsFreeStop;

/** What the wake word does when it is heard: it wakes Beni as it waits, or interrupts a turn. */
type WakeWordPurpose = 'wake-up' | 'interruption';

/**
 * Whether the question has ended and Beni is not at rest yet: the turn transcribes, thinks or
 * speaks, which the wake word stops when the microphone is open.
 */
function isAnswering(phase: Phase): boolean {
  return phase === 'transcribing' || phase === 'thinking' || phase === 'speaking';
}

interface Heard {
  readonly text: string;
  readonly transcriptionMs: number | null;
  /** Whether the question could not be transcribed, which a transcript with no words is not. */
  readonly failed: boolean;
}

/**
 * The microphone that a question is asked in: one that opened for the question alone, which the
 * question's end stops, or the open one, which stays open for the wake word and is not the
 * question's to stop.
 */
type QuestionMicrophone =
  { readonly kind: 'own'; readonly recording: Recording } | { readonly kind: 'open' };

const OPEN_MICROPHONE: QuestionMicrophone = { kind: 'open' };

/** What opened a window: the answer that Beni said, or its listening cue. */
type WindowAfter = 'answer' | 'cue';

/**
 * A window in which Beni listens for a question, with no wake word: for a follow-up after an
 * answer, or for the question that follows the listening cue. The first speech that the voice
 * detector hears in it makes it a question. The two differ in what a window that holds no word
 * does, and in what the logs say of it.
 */
interface FollowUpWindow {
  readonly after: WindowAfter;
  readonly openedAt: number;
  /** When the voice detector first heard speech in the window, or null while nobody has spoken. */
  speechAt: number | null;
}

/**
 * Whether the question is a window in which nobody has spoken yet, which has no question to end
 * and no speech to answer. A question that a key or the wake word began has no window.
 */
function isASilentWindow(followUp: FollowUpWindow | null): boolean {
  return followUp?.speechAt === null;
}

/**
 * How a question's listening begins, which decides what it does with the first speech that it
 * hears, and with the wait for speech that nobody breaks: a question that a key began is only
 * listened to; one that "Hé Beni" began, when Beni has its cue, waits for speech for the cue's
 * delay, the first frames of which may hold the end of the phrase and are not listened to for
 * speech, then says the cue; and a window, which follows an answer or the cue, turns into a
 * question at the first speech, and is given up when nobody speaks in it for its time. The window
 * after the cue may begin with frames that it holds, heard while the cue was said, whose verdicts do
 * not count, and which do not count in its time either.
 */
type ListeningStart =
  | { readonly kind: 'asked' }
  | { readonly kind: 'after-the-phrase'; readonly cue: CueSaying }
  | {
      readonly kind: 'window';
      readonly followUp: FollowUpWindow;
      /** How long nobody may speak in it, once the frames that it holds are heard. */
      readonly windowMs: number;
      /** How many frames it begins with, which are heard but not judged. */
      readonly heldFrames: number;
    };

const ASKED: ListeningStart = { kind: 'asked' };

/** What a question's listening does, as its start decides. */
interface ListeningTerms {
  readonly settings: QuestionSettings;
  /**
   * How long from the question's first frame the voice detector's verdicts do not count, 0 for
   * every verdict to count: the question still holds those frames, and they still time its waits.
   */
  readonly ignoredMs: number;
  /** Told of the first speech that the voice detector hears, when anything is to be told of it. */
  readonly onSpeech: (() => void) | null;
  /** Told that nobody spoke in the time that the settings give for it. */
  readonly onNoSpeech: () => void;
}

/**
 * What ended the margin that follows an answer: the time that it lasts, the presenter stopping the
 * turn or quitting, or the talk key, which begins a question at once.
 */
type MarginEnd = 'time-up' | 'cut-short' | 'talk-key';

/**
 * How a window ended: the presenter spoke and the question had words, or none, or could not be
 * transcribed; nobody spoke; the presenter pressed the talk key; the voice detector could not tell
 * while nobody had spoken, which gives the window up, and Beni waits for the wake word; or
 * hands-free listening stopped, as the presenter muted it or a failure of what it needs forced it
 * to, such as a lost microphone.
 */
type FollowUpEnd =
  'question' | 'no-words' | 'unheard' | 'no-speech' | 'enter' | 'detector-failed' | HandsFreeStop;

/**
 * The question being asked: the microphone that it is asked in, and the frames that the microphone
 * has handed out so far, which are the question's audio from the start of the question to its end.
 */
interface QuestionAudio {
  readonly microphone: QuestionMicrophone;
  readonly frames: AudioFrame[];
  /** Listens for the end of the question in the frames; closed once the question has ended. */
  readonly listening: QuestionListening;
  /** The window that the question began as, or null when a key or the wake word began it. */
  readonly followUp: FollowUpWindow | null;
}

/** Lets go of the microphone that opened for the question alone, if it has one. */
async function discardTheOwnMicrophone(questionAudio: QuestionAudio | null): Promise<void> {
  if (questionAudio?.microphone.kind === 'own') {
    await questionAudio.microphone.recording.discard();
  }
}

/** How a turn went, for the logs. */
type Outcome = 'answered' | 'apologized' | 'not-understood';

/**
 * What Beni will say, and how long the brain took to come up with it, with which calls to the
 * language model and which tools.
 */
interface Thought {
  readonly text: string;
  readonly outcome: Outcome;
  readonly thinkingMs: number | null;
  readonly modelCalls: readonly ModelCall[];
  readonly toolUses: readonly ToolUse[];
  /** How much of the model's answer Beni leaves out, or null when it says all of it. */
  readonly leftOut: TextLength | null;
}

/** The audio of the first voice of the chain that could speak the text, if any. */
interface Synthesized {
  readonly wav: Uint8Array | null;
  readonly attempts: readonly SynthesisAttempt[];
}

interface Spoken {
  readonly attempts: readonly SynthesisAttempt[];
  readonly firstAudioAt: number | null;
  /**
   * Whether Beni's voice was cut on the robot before its end, which the body's answer to the
   * request to speak tells, or the robot's speaker's. It is a field of its own, not an attempt cut
   * or a missing first audio: the voice gave all of its audio, so none of its attempts is cut, and
   * the first audio times when the audio was handed to the robot's body, as for any robot speech,
   * or its first frame sent to the robot, as the speaker tells, not when the robot played it,
   * which a cut can come before. Always false on the Mac, where the attempts tell if a voice was
   * cut.
   */
  readonly cutOnTheRobot: boolean;
}

/**
 * What Beni spoke, whose speech was not cut on the robot: only the body's answer to the request to
 * speak can tell that it was.
 */
function makeSpoken(attempts: readonly SynthesisAttempt[], firstAudioAt: number | null): Spoken {
  return { attempts, firstAudioAt, cutOnTheRobot: false };
}

const NOTHING_SPOKEN: Spoken = makeSpoken([], null);

/**
 * Whether Beni said its answer to its end: its voice played, and none was cut as it spoke, nor was
 * the robot's. A voice that failed before Beni spoke with it does not count, as the next one said
 * the answer.
 */
function isSaidToItsEnd({ attempts, firstAudioAt, cutOnTheRobot }: Spoken): boolean {
  return (
    firstAudioAt !== null && !cutOnTheRobot && attempts.every(({ outcome }) => outcome !== 'cut')
  );
}

/**
 * How much of a voice's audio comes before Beni plays it on the Mac, the silence that the cut holds
 * back until a sound follows it counted: the speaker may start with less to play. It absorbs the
 * start of Gradium's stream, which can run up to 0.1 s behind real time.
 */
const PLAYBACK_START_MS = 250;

/**
 * How long the voices have, together, to render what the robot says, when the robot has no speaker
 * of its own. Its body speaks only once the whole audio is rendered, so the presenter waits in
 * silence until then: past the budget, Beni gives up rather than keep them waiting. The 14 s are
 * those of the first robot output, kept to bound that wait as before. The robot's speaker says the
 * voice as it renders, as the Mac's does, so it has no budget, nor any limit on the whole (#150).
 */
const ROBOT_SPEECH_BUDGET_MS = 14_000;

/** What the terminal says when the robot's voice was cut before its end. */
const ROBOT_SPEECH_CUT =
  "the robot's voice was cut before its end, as a newer speech, a cancel or the end of " +
  "nebi-cockpit's intercom does";

/**
 * What the last voice of the chain keeps of that budget: about 2 s for say to render 200
 * characters, which took 1.1 to 2.0 s on the Mac, and the 2 s gap between two pieces that
 * beni-voice gives Phonon and Gradium, by which the voice before it may overrun its share, as the
 * time is checked as each piece comes.
 */
const LAST_VOICE_RESERVE_MS = 4_000;

/** Why a voice is cut once the part of the robot's budget that it may take is over. */
function describeOverrun(isLast: boolean): string {
  const budget = String(ROBOT_SPEECH_BUDGET_MS / 1000);
  const share = String((ROBOT_SPEECH_BUDGET_MS - LAST_VOICE_RESERVE_MS) / 1000);
  return isLast
    ? `took more than the robot's ${budget} s`
    : `took more than the ${share} s that the robot gives the voices before the last`;
}

/**
 * How a voice's audio ended: whole, and still playing; failed, before Beni spoke with it; or cut,
 * once Beni had begun to. Beni speaks with a voice from the moment its first samples go to the
 * Mac's speaker, or its first frame is sent to the robot.
 */
type StreamEnd =
  | { readonly kind: 'whole'; readonly firstAudioAt: number }
  | { readonly kind: 'failed'; readonly error: string }
  | { readonly kind: 'cut'; readonly error: string; readonly firstAudioAt: number };

/**
 * Where a voice's audio goes: the Mac's playing audio, or a speech of the robot's speaker, which
 * says it as it comes. Either is written the pieces and stopped alike, so the one `audio` stands
 * for it wherever that is all that is done with it; only its end is told apart, by the kind.
 */
type VoiceOutlet =
  | { readonly kind: 'mac'; readonly audio: PlayingAudio }
  | { readonly kind: 'robot'; readonly audio: RobotSpeech };

/**
 * The ways that Beni says something with the output of the session, one for each output: on the
 * Mac's speaker, through the robot's speaker, which says it as it comes, or through the robot's
 * body, which says it once the voices have rendered all of it. Which way it is, is decided in
 * chooseTheWay, and nowhere else.
 */
interface SayingWays<Said> {
  readonly onTheMac: (speaker: Speaker) => Promise<Said>;
  readonly throughTheRobotSpeaker: (body: RobotBody, speaker: RobotSpeaker) => Promise<Said>;
  readonly throughTheRobotBody: (body: RobotBody) => Promise<Said>;
}

/** Says it the way that the output has: the Mac's speaker, or the robot's, or else its body. */
function chooseTheWay<Said>(output: OutputTarget, ways: SayingWays<Said>): Promise<Said> {
  if (output.kind === 'mac') {
    return ways.onTheMac(output.speaker);
  }
  return output.speaker === undefined
    ? ways.throughTheRobotBody(output.body)
    : ways.throughTheRobotSpeaker(output.body, output.speaker);
}

/**
 * The robot's speech with its pieces held back until the robot is ready to speak, which is once the
 * LED changes that go first have gone through, so that the voice is asked meanwhile and its first
 * sound is not kept waiting for them, and yet none goes to the robot before. The pieces that come
 * before are kept and written, in order, once it is; if it never is, as the turn was cut short, they
 * are dropped, and the speech says why it was not said.
 */
function holdBackUntilReady(speech: RobotSpeech, ready: Promise<BodyCommandResult>): RobotSpeech {
  let state: 'waiting' | 'open' | 'shut' = 'waiting';
  const kept: Uint8Array[] = [];
  // Registered first, so that the pieces are written before anything that waits for it goes on.
  const whenReady = ready.then((readied) => {
    if (state === 'waiting') {
      state = readied.ok ? 'open' : 'shut';
      for (const piece of kept.splice(0)) {
        if (readied.ok) {
          speech.write(piece);
        }
      }
    }
    return readied;
  });
  return {
    write: (piece) => {
      if (state === 'open') {
        speech.write(piece);
      } else if (state === 'waiting') {
        kept.push(piece);
      }
    },
    finish: async () => {
      const readied = await whenReady;
      return readied.ok ? speech.finish() : { ok: false, error: readied.error };
    },
    stop: () => {
      state = 'shut';
      kept.length = 0;
      return speech.stop();
    },
    get firstFrameAt() {
      return speech.firstFrameAt;
    },
  };
}

/**
 * How the voice ended, as the outlet that it went to hears it. Beni speaks with a voice from the
 * moment its first sound goes: on the Mac, as the first samples are handed to the speaker, but
 * through the robot's speaker, as its first frame is sent, which comes after the first piece is
 * written, once the robot has handed over its speaker. A voice that fails in between has said
 * nothing, so the next voice speaks; one that fails after is cut, and its first audio is the
 * first frame.
 */
function endAsHeardOn(outlet: VoiceOutlet, end: StreamEnd): StreamEnd {
  if (outlet.kind === 'mac' || end.kind !== 'cut') {
    return end;
  }
  const { firstFrameAt } = outlet.audio;
  return firstFrameAt === null
    ? { kind: 'failed', error: end.error }
    : { kind: 'cut', error: end.error, firstAudioAt: firstFrameAt };
}

/** How a voice of the chain did on the Mac, or through the robot's speaker. */
interface VoicePlayed {
  readonly attempt: SynthesisAttempt;
  readonly firstAudioAt: number | null;
  /** Whether the robot's speaker said that its speech was cut before its end; absent on the Mac. */
  readonly cutOnTheRobot?: boolean;
}

/** Whether Beni spoke with the voice: all of its audio, or until it was cut. */
function isHeard(attempt: SynthesisAttempt): boolean {
  switch (attempt.outcome) {
    case 'spoke':
    case 'cut':
      return true;
    case 'failed':
      return false;
  }
}

/**
 * What Beni asks the robot's body to show on its LEDs in each phase: a soft white while Beni waits
 * for its wake word, blue while it listens, whether after its wake word or for a follow-up, amber
 * from the end of the question until Beni speaks, off at idle. The body lights each of them if the
 * robot sits and leaves the eyes to the robot if it stands, in every phase, so that Beni's voice
 * tells what the colors tell. While Beni speaks they are released to the robot's own animations;
 * null leaves them as they are, which is what the cue does: it is Beni listening, and the LEDs stay
 * blue through it.
 */
const LEDS_BY_PHASE: Readonly<Record<Phase, LedState | null>> = {
  idle: 'off',
  opening: null,
  waiting: 'soft-white',
  listening: 'blue',
  cueing: null,
  'following-up': 'blue',
  transcribing: 'amber',
  thinking: null,
  speaking: null,
};

/** An utterance the robot is saying; renderSpeech times the audio the body renders for it. */
interface RobotUtterance {
  /** What the robot is asked to say, which may name Beni. */
  readonly text: string;
  rendered: Spoken | null;
}

/** How the robot said a text, with what renderSpeech timed of the audio the body rendered. */
interface RobotSaying {
  readonly said: BodySayResult;
  readonly rendered: Spoken | null;
}

/** How the robot said a phrase that fills the wait, whichever way: the robot's speaker or its body. */
interface RobotAcknowledgement {
  readonly said: BodySayResult;
  /** When its audio began, or null if none did. */
  readonly startedAt: number | null;
  /** Why the phrase failed when none did, though the robot said it. */
  readonly withoutSound: string;
}

/** Why a turn's work ends once the presenter has quit or stopped the turn: nothing says it. */
const CUT_SHORT_REASON = 'the turn was cut short';

/** What a command to the robot's body comes to once the turn is cut short, whatever the command. */
const CUT_SHORT = { ok: false, error: CUT_SHORT_REASON } as const satisfies BodyCommandResult;

/** A result that tells whether its work went well, as the work of a turn cut short does not. */
interface OkResult {
  readonly ok: boolean;
}

/**
 * A turn of the conversation. Its cancellation aborts its requests to the model and the voices,
 * as a stop or a quit does.
 */
interface Turn {
  readonly cancellation: AbortController;
  /** Settles once the presenter stops the turn with the talk key. */
  readonly whenStopped: PromiseWithResolvers<undefined>;
  /** The phase the presenter stopped the turn in, or null while it goes on. */
  stoppedDuring: Phase | null;
  /**
   * What the Mac's speaker plays for the turn, or the speech of the robot's speaker, which a stop
   * silences at once.
   */
  playing: Silenceable | null;
  /**
   * The robot's speech that a stop cancelled, which the turn's end waits for, so that the robot
   * gets the LEDs off after it.
   */
  speechCancel: Promise<void> | null;
}

/** What a stop silences: the Mac's playing audio, or the robot's speech. */
type Silenceable = Pick<PlayingAudio, 'stop'>;

function makeTurn(): Turn {
  return {
    cancellation: new AbortController(),
    whenStopped: Promise.withResolvers<undefined>(),
    stoppedDuring: null,
    playing: null,
    speechCancel: null,
  };
}

/** Settles once the signal has aborted, which is at once when it has. */
function whenAborted(signal: AbortSignal): Promise<undefined> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve(undefined);
    } else {
      signal.addEventListener('abort', () => {
        resolve(undefined);
      });
    }
  });
}

/** Gives the result once the promise has settled. */
async function giveOnceSettled<T extends OkResult>(
  promise: Promise<undefined>,
  result: T,
): Promise<T> {
  await promise;
  return result;
}

/** When Beni began to say the phrase it says while the brain reads Twake, or why it could not. */
type Acknowledged =
  | { readonly ok: true; readonly startedAt: number }
  | { readonly ok: false; readonly error: string };

/**
 * The voice that rendered a phrase at startup, or why none could: each voice of the chain and what
 * it said, in one line.
 */
type Rendered =
  { readonly ok: true; readonly voice: string } | { readonly ok: false; readonly error: string };

export class Conversation {
  readonly #ports: ConversationPorts;
  readonly #settings: ConversationSettings;
  /** Hears the wake word, when Beni has a detector for it. */
  readonly #wakeWord: WakeWordDetector | null;
  #phase: Phase = 'idle';
  /**
   * Hands-free listening is on from the start, as long as Beni has a detector for the wake word,
   * until the presenter mutes it or the wake word detector or the microphone fails.
   */
  #handsFree: HandsFreeState = 'on';
  /**
   * The microphone that stays open while hands-free listening is on: Beni waits for the wake word
   * in it, listens to the question that follows in it, and lets it go on through the turn, in
   * which the wake word stops Beni.
   */
  #openMicrophone: Recording | null = null;
  /**
   * Hears the wake word in the frames of the open microphone while Beni waits for it, and while a
   * turn goes on in it, where the wake word stops the turn.
   */
  #wakeListening: WakeListening | null = null;
  /**
   * The frames that the open microphone has handed out since the wake word stopped the turn that
   * is ending, which are the next question's first, or null while no turn is stopped that way.
   */
  #nextQuestionFrames: AudioFrame[] | null = null;
  /**
   * When Beni's own voice may fill the microphone with what the wake word detector must not hear,
   * as it would take it for the wake phrase: its name, or, when Beni listens through the robot's
   * microphone, whatever it says.
   */
  readonly #ownName: OwnNameWindow;
  /** The question being asked, while the presenter speaks. */
  #questionAudio: QuestionAudio | null = null;
  /**
   * The listening cue that Beni is saying, or whose 100 ms go by where its microphone hears it, if
   * any.
   */
  #cue: CueSaying | null = null;
  /**
   * What the microphone hands out while Beni says the cue, kept for the window that follows it,
   * when the microphone does not hear the cue; null when it does, and its frames are dropped, and
   * while no cue is said.
   */
  #heardOverTheCue: AudioFrame[] | null = null;
  /** Whether the open microphone hears the listening cue, which the settings decide, once. */
  readonly #hasAnEchoOfTheCue: boolean;
  #listeningSince = 0;
  #closed = false;
  /** The phase the session was in when the presenter quit, or null before. */
  #quitDuring: Phase | null = null;
  /** The turn under way, or the last one: the exit lets it end as a quit. */
  #turnUnderWay: Promise<void> = Promise.resolve();
  /** The turn under way, or the last one; before the first, one that nothing asked for yet. */
  #turn: Turn = makeTurn();
  /**
   * Ends the margin that follows an answer said to its end, for as long as it lasts, and is null
   * otherwise. The clock ends it, or a stop or a quit, or the talk key, which begins a question.
   */
  #endTheMargin: ((how: MarginEnd) => void) | null = null;
  #robotUtterance: RobotUtterance | null = null;
  /** The robot's LED changes, in order. Only its speech and the exit wait for them. */
  #ledChanges: Promise<void> = Promise.resolve();
  /**
   * The session's last answered questions, in memory only, which the brain answers in the light
   * of. A new array each time, so that the one the brain was given never changes.
   */
  #history: readonly Exchange[] = [];
  /**
   * The audio of each phrase that the startup rendered, by its text: the phrases that Beni says as
   * the brain starts to read Twake, and its listening cue.
   */
  readonly #acknowledgementAudio = new Map<string, Uint8Array>();

  constructor(ports: ConversationPorts, settings: ConversationSettings) {
    this.#ports = ports;
    this.#settings = settings;
    this.#wakeWord = ports.wakeWord ?? null;
    this.#ownName = new OwnNameWindow({ coversEveryUtterance: settings.listensThroughTheRobot });
    this.#hasAnEchoOfTheCue = hasEchoOfTheCue(settings);
  }

  /**
   * Begins the session at rest, which the display shows: Beni waits for its wake word when it has
   * a detector for it, which opens the microphone, and is idle otherwise. Outcomes are shown on the
   * display, so there is nothing to return.
   */
  async start(): Promise<void> {
    if (this.#closed) {
      return;
    }
    if (this.#wakeWord === null) {
      this.#show({ type: 'phase', phase: 'idle' });
      return;
    }
    await this.#startWaiting(this.#wakeWord);
  }

  /**
   * The presenter pressed the talk key: start listening when idle, waiting for the wake word,
   * listening for a question in a window, which a follow-up or the listening cue opens, or in the
   * margin that follows an answer, cut the listening cue, or the 100 ms that follow it, which has
   * the question begin at once, end the question and answer it when listening, or stop the turn
   * once the question has ended and until its answer is said. Outcomes are shown on the display, so
   * there is nothing to return.
   */
  async pushToTalk(): Promise<void> {
    if (this.#closed) {
      return;
    }
    switch (this.#phase) {
      case 'idle':
        await this.#startListening();
        return;
      case 'waiting':
        this.#startListeningInTheOpenMicrophone();
        return;
      case 'following-up':
        this.#startListeningInPlaceOfTheWindow();
        return;
      case 'listening':
        this.#turnUnderWay = this.#answerTheQuestion('enter');
        await this.#turnUnderWay;
        return;
      case 'cueing':
        // Enter stops Beni at any time: the cue is silenced, and the question begins at once, with
        // none of what the cue's window would have held.
        this.#cue?.cut();
        return;
      case 'transcribing':
      case 'thinking':
        this.#stopTheTurn();
        return;
      case 'speaking':
        // The margin follows an answer that is said to its end, so there is nothing left to stop:
        // the talk key begins a question, if the open microphone is there to hear it.
        if (this.#endTheMargin !== null && this.#openMicrophone !== null) {
          this.#startListeningInPlaceOfTheMargin();
        } else {
          this.#stopTheTurn();
        }
        return;
      case 'opening':
        return;
    }
  }

  /**
   * The presenter pressed the mute key: hands-free listening is muted, which closes the microphone
   * and leaves Beni idle, or turned back on, which has Beni wait for the wake word again. Without a
   * detector for the wake word there is no hands-free listening, so the key does nothing. A turn
   * under way goes on either way. The wake word stops it only while the microphone is open: muting
   * closes the microphone, and turning hands-free listening back on opens it again, for the rest
   * of the turn. While a question is asked with the talk key, in a microphone of its own, Beni
   * waits for the wake word once the turn ends. The talk key keeps all its roles.
   */
  async muteOrUnmute(): Promise<void> {
    if (this.#closed || this.#wakeWord === null) {
      return;
    }
    if (this.#handsFree === 'on') {
      this.#ports.logger.info('hands_free', { state: 'muted' });
      await this.#stopHandsFree('muted');
      return;
    }
    this.#handsFree = 'on';
    this.#ports.logger.info('hands_free', { state: 'on' });
    this.#show({ type: 'hands-free', muted: false });
    if (this.#phase === 'idle') {
      await this.#startWaiting(this.#wakeWord);
    } else if (isAnswering(this.#phase)) {
      await this.#openTheMicrophoneForTheTurn(this.#wakeWord);
    }
  }

  /**
   * The presenter stops the turn, with the talk key or the wake word: Beni goes silent at once, and
   * the turn's requests are cancelled. The turn then ends at its next step, without waiting for
   * what it leaves behind.
   */
  #stopTheTurn(): void {
    const turn = this.#turn;
    if (turn.stoppedDuring !== null) {
      return;
    }
    turn.stoppedDuring = this.#phase;
    const { output } = this.#ports;
    if (turn.playing !== null) {
      const stopping = this.#stopPlaying(turn.playing);
      // The robot is quiet once its speech has stopped, and the turn's end waits for it, so that
      // the robot gets the LEDs off after it. The Mac's audio is silenced as the stop is asked.
      if (output.kind === 'robot') {
        turn.speechCancel = stopping;
      }
    }
    if (output.kind === 'robot' && this.#robotUtterance !== null) {
      turn.speechCancel = this.#cancelTheRobotSpeech(output.body);
    }
    turn.cancellation.abort();
    turn.whenStopped.resolve(undefined);
  }

  /**
   * The turn ends anyway, so a failure to cancel is only logged, and the turn's end, which waits
   * for it, never sees a rejection, even from a body that throws.
   */
  async #cancelTheRobotSpeech(body: RobotBody): Promise<void> {
    try {
      const cancelled = await body.cancelSpeech();
      if (!cancelled.ok) {
        this.#ports.logger.warn('speech_cancel_failed', { message: cancelled.error });
      }
    } catch (error: unknown) {
      this.#ports.logger.warn('speech_cancel_failed', { message: describeError(error) });
    }
  }

  /**
   * The work's result, or the given one as soon as the presenter stops the turn, or whatever else
   * the caller says stops the work: the work, such as a tool call already sent or a transcription,
   * then goes on unheeded.
   */
  #unlessStopped<T extends OkResult>(
    work: Promise<T>,
    resultIfStopped: T,
    whenStopped: Promise<undefined> = this.#turn.whenStopped.promise,
  ): Promise<T> {
    return Promise.race([work, giveOnceSettled(whenStopped, resultIfStopped)]);
  }

  /**
   * Stops the audio, or the robot's speech, that plays. The turn could do nothing with a failure to
   * stop, so it is only logged, and the promise that is returned, which settles once the audio has
   * stopped, never rejects.
   */
  #stopPlaying(playing: Silenceable): Promise<void> {
    return playing.stop().catch((error: unknown) => {
      this.#ports.logger.warn('speaker_stop_failed', { message: describeError(error) });
    });
  }

  /**
   * Stops listening, drops the question and hands the robot's eyes back to it for good, for a clean
   * exit: nobody follows the robot's posture once Beni is gone, and nebi-cockpit goes on holding
   * what it was given. The audio is simply gone. A turn under way then ends as a quit once its
   * requests are aborted: no other voice is asked, and nothing that fails is a problem.
   */
  async shutdown(): Promise<void> {
    this.#closed = true;
    this.#quitDuring = this.#phase;
    this.#turn.cancellation.abort();
    this.#dropTheCue();
    const openMicrophone = this.#takeTheOpenMicrophone();
    await Promise.all([
      discardTheOwnMicrophone(this.#takeTheQuestion()),
      openMicrophone?.discard(),
    ]);
    if (this.#ports.output.kind === 'robot') {
      this.#handTheEyesBackForGoodAndForget(this.#ports.output.body);
      await this.#ledChanges;
    }
  }

  /**
   * Settles once the turn under way, if any, has ended, as a quit after shutdown. A failure of
   * its own is logged where the turn was asked for.
   */
  waitUntilTheTurnEnds(): Promise<void> {
    return this.#turnUnderWay.catch(() => undefined);
  }

  /**
   * Renders the cue that Beni says after "Hé Beni", when the settings have it and Beni has a
   * detector for the phrase, then the phrases that Beni says as the brain starts to read a source,
   * for the sources that the brain reads and no others, in the session language, one after the
   * other, so that a server on the Mac renders each in time. Their audio is kept for the session,
   * so that Beni says them at once. A phrase that no voice could render is not said, which the
   * logs tell, as no turn is under way to show it: there is nothing to return.
   */
  async renderAcknowledgements(): Promise<void> {
    if (this.#settings.listeningCue && this.#wakeWord !== null) {
      const rendered = await this.#renderThePhrase(this.#listeningCueText());
      if (!rendered.ok) {
        this.#ports.logger.warn('listening_cue_unrendered', { reasons: rendered.error });
      }
    }
    const renderedWith: Partial<Record<SourceName, string | null>> = {};
    for (const source of this.#settings.sources) {
      renderedWith[source] = await this.#renderAcknowledgement(source);
    }
    this.#ports.logger.info('acknowledgements_ready', renderedWith);
  }

  /**
   * Renders the phrase of the source with the first voice of the chain that can, and returns the
   * name of that voice, or null when none could.
   */
  async #renderAcknowledgement(source: SourceName): Promise<string | null> {
    const rendered = await this.#renderThePhrase(this.#acknowledgementOf(source));
    if (rendered.ok) {
      return rendered.voice;
    }
    this.#ports.logger.warn('acknowledgement_unrendered', { source, reasons: rendered.error });
    return null;
  }

  /** Renders the text with the first voice of the chain that can, and keeps its audio for the session. */
  async #renderThePhrase(text: string): Promise<Rendered> {
    const rendered = await renderPhrase(this.#ports.voices, text, this.#settings.language);
    if (!rendered.ok) {
      return rendered;
    }
    this.#acknowledgementAudio.set(text, rendered.wav);
    return { ok: true, voice: rendered.voice };
  }

  /**
   * Renders text to WAV with the voice chain, for the robot's body, which sends the audio to the
   * robot. A phrase rendered at startup comes from memory. The first request during an utterance
   * times its audio, and is where what the robot says begins.
   */
  async renderSpeech(text: string): Promise<Synthesis> {
    const kept = this.#acknowledgementAudio.get(text);
    const { wav, attempts } =
      kept === undefined ? await this.#synthesize(text) : { wav: kept, attempts: [] };
    const utterance = this.#robotUtterance;
    if (utterance !== null && utterance.rendered === null) {
      utterance.rendered = makeSpoken(attempts, wav === null ? null : this.#ports.clock.now());
      // The body sends the robot the audio that it is handed, so what the robot says begins here.
      if (wav !== null) {
        this.#ownName.beginUtterance(utterance.text);
      }
    }
    return wav === null
      ? { ok: false, error: 'no voice of the chain could speak the text' }
      : { ok: true, wav };
  }

  /**
   * Has the brain read what it would read slowly after a pause, such as Twake Chat's mentions:
   * the startup waits for it, and each listening start asks again without waiting. Beni answers
   * as well without it, only later, so the outcome is only logged, and nothing is thrown.
   */
  async keepTheBrainWarm(): Promise<void> {
    try {
      await this.#keepTheBrainWarm();
    } catch (error: unknown) {
      this.#logBrainKeepWarmFailure(describeError(error));
    }
  }

  async #startListening(): Promise<void> {
    this.#enter('opening');
    // The recorder hands out its first frame before it says that audio flows, so the frames are
    // kept from the moment it starts, and the voice detector hears them once it has started too.
    const frames: AudioFrame[] = [];
    let listening: QuestionListening | null = null;
    const started = await this.#ports.recorder.start((frame) => {
      frames.push(frame);
      listening?.hearAndForget(frame);
    });
    if (!started.ok) {
      this.#reportProblem('recording', started.error);
      this.#enter('idle');
      return;
    }
    if (this.#closed) {
      await started.recording.discard();
      return;
    }
    listening = this.#beginTheQuestion({ kind: 'own', recording: started.recording }, frames);
  }

  /**
   * The question begins, with the frames that its audio holds already: the voice detector hears
   * them, and each frame to come, so that the question ends when the presenter stops speaking.
   * Beni starts keeping what it reads slowly warm, as the answer will need it. After "Hé Beni", the
   * start gives the question the cue that Beni says when nobody speaks.
   */
  #beginTheQuestion(
    microphone: QuestionMicrophone,
    frames: AudioFrame[],
    start: ListeningStart = ASKED,
  ): QuestionListening {
    const listening = this.#listenForTheEnd(frames, start);
    this.#questionAudio = { microphone, frames, listening, followUp: null };
    this.#listeningSince = this.#ports.clock.now();
    this.#keepWhatTheAnswerNeedsWarmAndForget();
    this.#enter('listening');
    return listening;
  }

  /**
   * Has the transcription, the voices and the brain stay warm, or warm up, as the answer to the
   * question that is being asked will need them. None is waited for here, though a voice may hold
   * the answer until its own warm-up ends.
   */
  #keepWhatTheAnswerNeedsWarmAndForget(): void {
    this.#keepTranscriptionWarmAndForget();
    this.#keepVoicesWarmAndForget();
    this.#keepTheBrainWarmAndForget();
  }

  /**
   * Opens the microphone, which then stays open, and waits for the wake word in what it hears,
   * from its first frame on, as the recorder hands it out before it says that audio flows.
   */
  async #startWaiting(wakeWord: WakeWordDetector): Promise<void> {
    this.#enter('opening');
    this.#wakeListening = this.#listenForTheWakeWord(wakeWord, 'wake-up');
    const started = await this.#startTheOpenMicrophone();
    if (!started.ok) {
      this.#showProblem('recording', started.error);
      await this.#stopHandsFree('failed');
      this.#enter('idle');
      return;
    }
    // Hands-free listening may have been muted, or have failed, while the microphone opened.
    if (this.#closed || this.#handsFree !== 'on') {
      await started.recording.discard();
      if (!this.#closed && this.#phase === 'opening') {
        this.#enter('idle');
      }
      return;
    }
    this.#openMicrophone = started.recording;
    // The phrase may have been heard already, if its audio came with the first frames. Whoever
    // listened for it may have stopped, if hands-free listening was muted and turned on again.
    if (this.#phase === 'opening') {
      this.#wakeListening ??= this.#listenForTheWakeWord(wakeWord, 'wake-up');
      this.#enter('waiting');
    }
  }

  /**
   * Hands-free listening was turned back on while a turn goes on, with the microphone closed: the
   * microphone opens, and the wake word stops the rest of the turn, as it does when the question
   * was asked in the open microphone. A turn that ends, or hands-free listening that is muted
   * again, before the microphone is open leaves it no use, so it is let go of: the end of the turn
   * opens one where there is need.
   */
  async #openTheMicrophoneForTheTurn(wakeWord: WakeWordDetector): Promise<void> {
    this.#wakeListening = this.#listenForTheWakeWord(wakeWord, 'interruption');
    const started = await this.#startTheOpenMicrophone();
    if (!started.ok) {
      this.#showProblem('recording', started.error);
      await this.#stopHandsFree('failed');
      return;
    }
    if (
      this.#closed ||
      this.#handsFree !== 'on' ||
      this.#openMicrophone !== null ||
      !isAnswering(this.#phase)
    ) {
      await started.recording.discard();
      return;
    }
    this.#openMicrophone = started.recording;
  }

  /**
   * Starts the microphone that stays open, whose frames go to whatever listens to them, from its
   * first on, as the recorder hands it out before it says that audio flows.
   */
  #startTheOpenMicrophone(): Promise<RecorderStart> {
    return this.#ports.recorder.start(
      (frame) => {
        this.#hearTheOpenMicrophone(frame);
      },
      (reason) => {
        this.#loseTheOpenMicrophone(reason);
      },
    );
  }

  /**
   * Listens for the wake word, in a detection of its own, which knows nothing of the audio before
   * it. While Beni waits, the wake word has Beni listen. During a turn that goes on in the open
   * microphone, it stops the turn, as the talk key does, wherever the turn is. Once it is heard,
   * what listened for it has no more to do, and the log tells that Beni woke, and when, as the
   * log's lines are dated, and no more.
   */
  #listenForTheWakeWord(wakeWord: WakeWordDetector, purpose: WakeWordPurpose): WakeListening {
    return new WakeListening({
      detection: wakeWord.start(),
      logger: this.#ports.logger,
      onWake: (laterFrames) => {
        this.#wakeListening = null;
        this.#ports.logger.info('wake_word');
        if (purpose === 'wake-up') {
          this.#beginTheQuestionAfterTheWakePhrase(laterFrames);
        } else {
          this.#interrupt(laterFrames);
        }
      },
      onFailure: (message) => {
        this.#stopHandsFreeForAProblem('wake word detection', message);
      },
    });
  }

  /**
   * Nothing listens for the wake word any more, and what did gives no verdict after this. Closing
   * cannot fail, so there is nothing to return.
   */
  #closeTheWakeListening(): void {
    this.#wakeListening?.close();
    this.#wakeListening = null;
  }

  /**
   * Hands a frame of the open microphone to what listens to it: the question, or the wake word, or
   * the next question that the wake word began while the turn it stopped ends. While Beni's own
   * voice may be saying its name, and for a moment after, the wake word detector is given nothing,
   * which keeps the name from stopping Beni: the question, and what follows the wake word, are
   * heard all the same, as the presenter may speak at any time. While Beni says its listening cue,
   * and in the 100 ms after it where the microphone hears it, no question is asked and nothing
   * listens for the wake word: the frames of a microphone that hears the cue go to nothing, as they
   * would hold Beni's own voice, and those of one that does not are kept for the window that follows
   * the cue.
   */
  #hearTheOpenMicrophone(frame: AudioFrame): void {
    const questionAudio = this.#questionAudio;
    if (questionAudio !== null) {
      questionAudio.frames.push(frame);
      questionAudio.listening.hearAndForget(frame);
      return;
    }
    if (this.#cue !== null) {
      this.#heardOverTheCue?.push(frame);
      return;
    }
    if (this.#nextQuestionFrames !== null) {
      this.#nextQuestionFrames.push(frame);
      return;
    }
    if (!this.#ownName.isCovering(this.#ports.clock.now())) {
      this.#wakeListening?.hearAndForget(frame);
    }
  }

  /**
   * The wake word was heard, while Beni waited or as it stopped a turn: the question begins, in the
   * microphone that is open, with the frames that came after the wake phrase, never with the phrase
   * or what came before it, which are dropped.
   */
  #beginTheQuestionAfterTheWakePhrase(laterFrames: readonly AudioFrame[]): void {
    this.#beginTheQuestion(
      OPEN_MICROPHONE,
      [...laterFrames],
      this.#decideTheStartAfterTheWakePhrase(),
    );
  }

  /**
   * With the cue on, the question begins with the cue's delay, in which Beni waits for speech
   * before it says the cue, so that the cue never talks over a question that follows the phrase.
   * The voice detector's verdicts on the first frames of that delay are ignored, as the end of the
   * phrase may still sound in them. Otherwise, or when no voice rendered the cue at startup, which
   * the startup logged, it is only listened to, and the log tells that the cue was unavailable.
   */
  #decideTheStartAfterTheWakePhrase(): ListeningStart {
    if (!this.#settings.listeningCue) {
      return ASKED;
    }
    const wav = this.#acknowledgementAudio.get(this.#listeningCueText());
    if (wav === undefined) {
      logListeningCue(this.#ports.logger, { outcome: 'unavailable' });
      return ASKED;
    }
    return { kind: 'after-the-phrase', cue: this.#makeTheCue(wav) };
  }

  /**
   * The wake word was heard during a turn: the turn stops as it does for the talk key, and the
   * next question begins as the turn ends, with the frames that came after the wake phrase, as
   * after a wake-up while Beni waits. The frames that come while the turn ends are kept for it, so
   * that none of what the presenter says is lost.
   */
  #interrupt(laterFrames: readonly AudioFrame[]): void {
    this.#nextQuestionFrames = [...laterFrames];
    this.#stopTheTurn();
  }

  /** The presenter pressed the talk key while Beni waited: the question begins now. */
  #startListeningInTheOpenMicrophone(): void {
    this.#closeTheWakeListening();
    this.#beginTheQuestion(OPEN_MICROPHONE, []);
  }

  /**
   * The presenter pressed the talk key in the window, before anyone spoke: the window gives way to
   * a question that begins now, in the open microphone, with none of the window's frames, as when
   * the talk key has Beni listen while it waits.
   */
  #startListeningInPlaceOfTheWindow(): void {
    const followUp = this.#takeTheQuestion()?.followUp ?? null;
    this.#logTheEndOfTheWindow(followUp, 'enter', this.#ports.clock.now());
    this.#beginTheQuestion(OPEN_MICROPHONE, []);
  }

  /**
   * The presenter pressed the talk key in the margin, where the answer is said and nothing is left
   * to stop: the margin ends, and the question begins now, in the open microphone, with none of
   * what the margin heard, as when the talk key has Beni listen while it waits. The turn is not
   * stopped, and no window opens.
   */
  #startListeningInPlaceOfTheMargin(): void {
    this.#endTheMargin?.('talk-key');
    this.#startListeningInTheOpenMicrophone();
  }

  /**
   * The answer is over, and Beni listens for a follow-up when it may: once the margin has gone by,
   * in which the turn can still be stopped, the window opens. Else, or once the margin has shown
   * that it may not, Beni returns to rest. A question that the talk key began in the margin goes
   * on in its place.
   */
  async #restOrListenForAFollowUp(
    askedInTheOpenMicrophone: boolean,
    spoken: Spoken,
  ): Promise<void> {
    if (!this.#isAFollowUpAllowed(askedInTheOpenMicrophone, spoken)) {
      await this.#returnToRest();
      return;
    }
    const marginEnd = await this.#waitOutTheMargin();
    if (this.#isCutShort()) {
      await this.#endTheTurnEarly();
      return;
    }
    if (marginEnd === 'talk-key') {
      return;
    }
    // The presenter may have muted hands-free listening, or the microphone may have been lost, as
    // the margin went by.
    if (this.#openMicrophone === null || this.#handsFree !== 'on') {
      await this.#returnToRest();
      return;
    }
    this.#openTheFollowUpWindow();
  }

  /**
   * Whether Beni listens for a follow-up once its answer is said: follow-ups are on, hands-free
   * listening is on with its microphone open, the question was asked in that microphone, as one
   * that the talk key asked in a microphone of its own was not, and the answer was said to its end.
   */
  #isAFollowUpAllowed(askedInTheOpenMicrophone: boolean, spoken: Spoken): boolean {
    return (
      this.#settings.followUps &&
      askedInTheOpenMicrophone &&
      this.#handsFree === 'on' &&
      this.#openMicrophone !== null &&
      isSaidToItsEnd(spoken)
    );
  }

  /**
   * Waits for the margin that follows the end of Beni's voice, in which the wake word still stops
   * the turn, as the end of Beni's voice may still be in the room. It ends sooner when the
   * presenter stops the turn or quits, or presses the talk key, which begins a question. However it
   * ends, it is over at once for the talk key.
   */
  async #waitOutTheMargin(): Promise<MarginEnd> {
    const { signal } = this.#turn.cancellation;
    if (signal.aborted) {
      return 'cut-short';
    }
    const over = Promise.withResolvers<MarginEnd>();
    const endTheMargin = (how: MarginEnd): void => {
      if (this.#endTheMargin === endTheMargin) {
        this.#endTheMargin = null;
      }
      over.resolve(how);
    };
    const endTheMarginCutShort = (): void => {
      endTheMargin('cut-short');
    };
    this.#endTheMargin = endTheMargin;
    const cancelTheTimer = this.#ports.clock.after(FOLLOW_UP_MARGIN_MS, () => {
      endTheMargin('time-up');
    });
    signal.addEventListener('abort', endTheMarginCutShort, { once: true });
    try {
      return await over.promise;
    } finally {
      cancelTheTimer();
      signal.removeEventListener('abort', endTheMarginCutShort);
    }
  }

  /**
   * The margin is over: Beni listens for a follow-up in the microphone that stays open, whose frames
   * go to a question of its own from now on, with no wake word. Nothing else hears them, so the
   * wake phrase said in the window is part of the question. The first speech makes it a question,
   * and 4.7 s of silence give it up.
   */
  #openTheFollowUpWindow(): void {
    this.#openTheWindow('answer', [], FOLLOW_UP_WINDOW_MS);
  }

  /**
   * The listening cue is over: Beni listens for the question in the microphone that stays open, as
   * it does for a follow-up, in a window that holds the frames that the microphone handed out as
   * the cue was said, if it does not hear the cue, and gives it up after 5 s without speech.
   */
  #openTheWindowAfterTheCue(heldFrames: readonly AudioFrame[]): void {
    this.#openTheWindow('cue', heldFrames, LISTENING_CUE_WINDOW_MS);
  }

  /**
   * Opens the window, whose frames go to a question of its own from now on, from the frames that it
   * holds already, if any, and the nobody-speaks time of which counts from this moment: the held
   * frames are heard by the voice detector, so that what it remembers of a voice in progress goes
   * on into the frames that follow, but their verdicts do not count, so that the window turns into
   * a question for a voice that goes on past them, from the first of them, and for no voice that
   * ended in them. The log tells what the window follows, so that the one after the cue is told
   * from a follow-up's.
   */
  #openTheWindow(after: WindowAfter, heldFrames: readonly AudioFrame[], windowMs: number): void {
    this.#closeTheWakeListening();
    const openedAt = this.#ports.clock.now();
    const followUp: FollowUpWindow = { after, openedAt, speechAt: null };
    const frames = [...heldFrames];
    this.#questionAudio = {
      microphone: OPEN_MICROPHONE,
      frames,
      listening: this.#listenForTheEnd(frames, {
        kind: 'window',
        followUp,
        windowMs,
        heldFrames: frames.length,
      }),
      followUp,
    };
    this.#listeningSince = openedAt;
    this.#ports.logger.info('follow_up_opened', { after });
    this.#enter('following-up');
  }

  /**
   * The voice detector heard the first speech in the window: it is a question from now on, which
   * ends as any question does, and what its answer will need starts to be kept warm. The listening
   * that the timings and the logs count, as the recording, runs from this speech, not from the
   * start of the window, in which Beni only waited for someone to speak.
   */
  #turnTheWindowIntoAQuestion(followUp: FollowUpWindow): void {
    if (this.#questionAudio?.followUp !== followUp || this.#phase !== 'following-up') {
      return;
    }
    const now = this.#ports.clock.now();
    followUp.speechAt = now;
    this.#listeningSince = now;
    this.#keepWhatTheAnswerNeedsWarmAndForget();
    this.#enter('listening');
  }

  /**
   * Never the audio, nor what was said: only what the window followed, how it ended, and how long
   * it was open, which is until its first speech made it a question, or until it ended otherwise. A
   * question that began with a key or the wake word has no window, so nothing is logged for it.
   */
  #logTheEndOfTheWindow(followUp: FollowUpWindow | null, how: FollowUpEnd, endedAt: number): void {
    if (followUp === null) {
      return;
    }
    this.#ports.logger.info('follow_up_ended', {
      after: followUp.after,
      how,
      windowMs: computeDurationMs(followUp.openedAt, followUp.speechAt ?? endedAt),
    });
  }

  /**
   * The microphone that stays open stopped by itself, as when it is unplugged. Nobody is there to
   * be told of a failure, which the recorder could not answer for, so it is logged here.
   */
  #loseTheOpenMicrophone(reason: string): void {
    try {
      this.#stopHandsFreeForAProblem('recording', reason);
    } catch (error: unknown) {
      makeFailureLogger(this.#ports.logger, 'capture_loss_failed')(error);
    }
  }

  /**
   * A wake word detector that cannot tell is not asked again, and a microphone that stopped cannot
   * be listened to, so Beni would wait for a wake word that it cannot hear: the presenter is told,
   * and hands-free listening stops, which leaves the talk key. It stops whatever the display does
   * with the problem, which no display should fail to show. The problem is shown even when the
   * presenter stopped the turn last under way, which a stop must not hide: only the quit does.
   */
  #stopHandsFreeForAProblem(stage: Stage, message: string): void {
    if (this.#closed) {
      return;
    }
    try {
      this.#showProblem(stage, message);
    } finally {
      this.#stopHandsFreeAndForget('failed');
    }
  }

  /** There is no caller to tell of a failure, so it is logged here. */
  #stopHandsFreeAndForget(why: HandsFreeStop): void {
    this.#stopHandsFree(why).catch(makeFailureLogger(this.#ports.logger, 'hands_free_stop_failed'));
  }

  /**
   * Hands-free listening stops, which the presenter asked for or a failure forced: nothing waits
   * for the wake word any more, and the microphone that stayed open is let go of, with the question
   * that was being asked in it, if any, as it cannot go on. The presenter is told, and Beni is
   * idle, where the talk key starts listening and the mute key turns hands-free listening back on.
   * A turn under way goes on, and rests in idle. The microphone is closed when this returns.
   */
  async #stopHandsFree(why: HandsFreeStop): Promise<void> {
    this.#handsFree = why;
    const openMicrophone = this.#takeTheOpenMicrophone();
    const droppedTheQuestion = this.#dropTheQuestionInTheOpenMicrophone(why);
    this.#show({ type: 'hands-free', muted: true });
    if (this.#phase === 'waiting' || droppedTheQuestion) {
      this.#enter('idle');
    }
    await openMicrophone?.discard();
  }

  /**
   * The microphone that stays open, if it is open, which the caller then lets go of. Nothing waits
   * for the wake word in it any more.
   */
  #takeTheOpenMicrophone(): Recording | null {
    const openMicrophone = this.#openMicrophone;
    this.#openMicrophone = null;
    this.#closeTheWakeListening();
    return openMicrophone;
  }

  /**
   * A question asked in the open microphone ends with it: it is dropped, with the audio that it
   * holds, unheard. So is the window, in which nobody has spoken yet, and so is the question that
   * it turned into. Whether there was one is returned.
   */
  #dropTheQuestionInTheOpenMicrophone(why: HandsFreeStop): boolean {
    // A cue is no question yet, so none ended: no question begins after it either.
    if (this.#dropTheCue()) {
      return true;
    }
    const questionAudio = this.#questionAudio;
    // A question asked in a microphone of its own stays open to its end.
    if (questionAudio === null || questionAudio.microphone.kind === 'own') {
      return false;
    }
    this.#takeTheQuestion();
    const now = this.#ports.clock.now();
    const { followUp } = questionAudio;
    this.#logTheEndOfTheWindow(followUp, why, now);
    // No question had begun in a window in which nobody had spoken, so none ended.
    if (!isASilentWindow(followUp)) {
      this.#logTheEndOfTheQuestion(why, now);
    }
    return true;
  }

  /**
   * Back at rest, once a question is given up or a turn is over: Beni waits for the wake word in
   * the microphone that is still open, or else is idle, where the talk key starts listening, and
   * waits for the wake word only if hands-free listening was turned on again meanwhile. The turn
   * that is over has nothing left for the wake word to stop.
   */
  async #returnToRest(): Promise<void> {
    this.#closeTheWakeListening();
    if (this.#openMicrophone !== null && this.#wakeWord !== null) {
      this.#wakeListening = this.#listenForTheWakeWord(this.#wakeWord, 'wake-up');
      this.#enter('waiting');
      return;
    }
    this.#enter('idle');
    if (this.#wakeWord !== null && this.#handsFree === 'on' && !this.#closed) {
      await this.#startWaiting(this.#wakeWord);
    }
  }

  /**
   * Has the voice detector hear the question's frames, those handed out already and those to
   * come, so that the question ends when the presenter stops speaking. The question then ends from
   * a verdict, never while this runs. How the listening begins decides what the first speech and a
   * wait for speech that nobody breaks do, once, in decideTheTermsOfTheListening.
   */
  #listenForTheEnd(
    frames: readonly AudioFrame[],
    start: ListeningStart = ASKED,
  ): QuestionListening {
    const terms = this.#decideTheTermsOfTheListening(start);
    const followUp = start.kind === 'window' ? start.followUp : null;
    const listening = new QuestionListening({
      detection: this.#ports.voiceDetector.start(),
      settings: terms.settings,
      ignoredMs: terms.ignoredMs,
      clock: this.#ports.clock,
      logger: this.#ports.logger,
      ...(terms.onSpeech === null ? {} : { onSpeech: terms.onSpeech }),
      onEnd: (how) => {
        if (how === 'no-speech') {
          terms.onNoSpeech();
        } else {
          this.#answerTheEndedQuestionAndForget(how);
        }
      },
      onFailure: (message) => {
        // A window that cannot tell speech from silence cannot tell that nobody speaks in it
        // either, and would listen to the room for as long as a question may last: it is given up,
        // whatever the display does with the problem. A question that the window has turned into
        // goes on, as any question does.
        const mustGiveTheWindowUp = isASilentWindow(followUp);
        try {
          this.#reportTheEndOfTheQuestionCannotBeHeard(message);
        } finally {
          if (mustGiveTheWindowUp) {
            this.#giveUpTheQuestionAndForget('detector-failed');
          }
        }
      },
    });
    for (const frame of frames) {
      listening.hearAndForget(frame);
    }
    return listening;
  }

  /**
   * What a listening does, which its start decides, once. The wait for speech is the question's,
   * 5 s by default, unless the start sets it: the cue's delay after "Hé Beni", where nobody
   * speaking has Beni say the cue, and the window's, which a follow-up's margin shortens and the
   * cue's does not, where nobody speaking has Beni give the window up. In a window, the first speech
   * makes it a question, and after "Hé Beni" it tells that the cue was skipped. After "Hé Beni" too,
   * the first frames are heard, and kept in the question, but their verdicts do not count: the end
   * of the phrase may still sound in them, and it is no question that follows the phrase. So are the
   * frames that a window after the cue holds, which were heard while the cue was said: they come
   * before the window's wait, which they do not shorten, and a voice that goes on past them is
   * heard from the first frame after them. Every other start counts every verdict.
   */
  #decideTheTermsOfTheListening(start: ListeningStart): ListeningTerms {
    const { question } = this.#settings;
    switch (start.kind) {
      case 'asked':
        return {
          settings: question,
          ignoredMs: 0,
          onSpeech: null,
          onNoSpeech: () => {
            this.#giveUpTheQuestionAndForget('no-speech');
          },
        };
      case 'after-the-phrase':
        return {
          settings: { ...question, noSpeechMs: LISTENING_CUE_DELAY_MS },
          ignoredMs: LISTENING_CUE_IGNORED_MS,
          onSpeech: () => {
            logListeningCue(this.#ports.logger, { outcome: 'skipped' });
          },
          // Nobody spoke after the phrase: Beni says the cue, which is no end of the question.
          onNoSpeech: () => {
            this.#startTheCue(start.cue);
          },
        };
      case 'window': {
        const heldMs = start.heldFrames * FRAME_MS;
        return {
          // The held frames count in the question's limit, which is 5 s at the least, so a window
          // that holds some would reach it before its own time were over, and be cut and answered
          // with nobody having spoken: the wait is held to the limit, as the settings hold it.
          settings: {
            ...question,
            noSpeechMs: Math.min(heldMs + start.windowMs, question.limitMs),
          },
          ignoredMs: heldMs,
          onSpeech: () => {
            this.#turnTheWindowIntoAQuestion(start.followUp);
          },
          onNoSpeech: () => {
            this.#giveUpTheQuestionAndForget('no-speech');
          },
        };
      }
    }
  }

  /**
   * The question ended on its own, so no press of the talk key asks for its answer, and the turn
   * has no caller to tell if it fails: the failure is logged here.
   */
  #answerTheEndedQuestionAndForget(how: 'silence' | 'time-limit'): void {
    this.#turnUnderWay = this.#answerTheQuestion(how);
    this.#turnUnderWay.catch(makeFailureLogger(this.#ports.logger, 'turn_failed'));
  }

  /** The cue that Beni says after "Hé Beni", from the audio that the startup rendered. */
  #makeTheCue(wav: Uint8Array): CueSaying {
    return new CueSaying({
      clock: this.#ports.clock,
      say: (cut) => this.#sayTheCue(wav, cut),
      hasAnEcho: this.#hasAnEchoOfTheCue,
      onOver: (how) => {
        this.#endTheCue(how);
      },
    });
  }

  /**
   * Nobody spoke within the cue's delay after "Hé Beni": the question that listened for it is
   * dropped, and Beni says the cue. A microphone that does not hear the cue holds what it hands out
   * from here on for the window that follows it, with the frames that the question was handed after
   * the delay, whose verdicts are not in, and which come before the cue just as much: it loses
   * nothing of a voice that goes on past the cue's end. One that hears it drops all of it. Nobody is
   * told of a failure of the cue's own, so it is logged here.
   */
  #startTheCue(cue: CueSaying): void {
    const dropped = this.#takeTheQuestion();
    this.#cue = cue;
    this.#heardOverTheCue = this.#hasAnEchoOfTheCue
      ? null
      : (dropped?.frames.slice(LISTENING_CUE_DELAY_FRAMES) ?? []);
    this.#enter('cueing');
    cue.begin().catch(makeFailureLogger(this.#ports.logger, 'listening_cue_failed'));
  }

  /**
   * The cue is no more, if there was one: no window opens after it, and what is said goes on to its
   * end. Whether there was a cue is returned.
   */
  #dropTheCue(): boolean {
    const cue = this.#cue;
    this.#cue = null;
    this.#heardOverTheCue = null;
    cue?.drop();
    return cue !== null;
  }

  /**
   * The cue is over: it was said to its end, or failed, and the wait for its echo is over where its
   * microphone has one, so that the window opens, with what the microphone held as it was said; or
   * the talk key cut it, which has the question begin at once, in the open microphone, with none of
   * the frames since the phrase, as a question that Enter began does, and Beni listens. Its 5 s
   * without speech then count from now, as the question's do.
   */
  #endTheCue(how: CueEnd): void {
    const held = this.#heardOverTheCue ?? [];
    this.#cue = null;
    this.#heardOverTheCue = null;
    if (how === 'cut') {
      this.#startListeningInTheOpenMicrophone();
      return;
    }
    this.#openTheWindowAfterTheCue(held);
  }

  /**
   * Says the cue with the output of the session, and logs how it went. The talk key aborts the
   * signal, which silences the cue at once: the speaker stops on the Mac, and so does the robot's
   * speech, or, when the robot has no speaker, the speech of its body is cancelled. A cue that was
   * cut is neither said nor failed, and a quit is no failure of it either.
   */
  async #sayTheCue(wav: Uint8Array, cut: AbortSignal): Promise<void> {
    let playing: Silenceable | null = null;
    // Each way holds what silences it, from the moment it can speak to the moment it is done.
    const hold = (audio: Silenceable | null): void => {
      playing = audio;
    };
    const silence = (): void => {
      if (playing !== null) {
        void this.#stopPlaying(playing);
      }
    };
    cut.addEventListener('abort', silence, { once: true });
    try {
      const said = await this.#sayWithTheOutput({
        onTheMac: async (speaker) => (await this.#playOnTheMac(speaker, wav, hold)).playback,
        throughTheRobotSpeaker: (body, speaker) =>
          this.#sayTheCueThroughTheRobot(cut, async (cue) => {
            const whole = await this.#sayWholeThroughTheRobot(cue, wav, speaker, hold);
            return whole.said;
          }),
        throughTheRobotBody: async (body) => {
          // The talk key cancels the body's speech, and has its answer to the request to speak go
          // unheeded, from the moment that the cue is asked for, as the LED changes go first.
          hold({ stop: () => this.#cancelTheRobotSpeech(body) });
          try {
            return await this.#sayTheCueThroughTheRobot(
              cut,
              async (cue) => (await this.#haveTheRobotSay(cue, body, whenAborted(cut))).said,
            );
          } finally {
            hold(null);
          }
        },
      });
      if (cut.aborted || this.#closed) {
        return;
      }
      logListeningCue(
        this.#ports.logger,
        said.ok ? { outcome: 'said' } : { outcome: 'failed', reason: said.error },
      );
    } finally {
      cut.removeEventListener('abort', silence);
    }
  }

  /**
   * Has the robot say the cue, as it says an answer, but for its LEDs: they stay blue, as Beni
   * listens, where an answer's speech releases them to the robot's own animations. The own-name
   * window covers the cue as it covers what the robot says, so that its own voice wakes nobody. How
   * the robot says it is the caller's: a robot with a speaker is written the audio rendered at
   * startup whole, as the Mac's speaker is, and the body gets it through renderSpeech.
   */
  async #sayTheCueThroughTheRobot(
    cut: AbortSignal,
    say: (cue: string) => Promise<BodySayResult>,
  ): Promise<Playback> {
    // The LED changes still in flight go first, so the robot is blue before it speaks.
    await this.#ledChanges;
    if (cut.aborted) {
      return CUT_SHORT;
    }
    return makeRobotCuePlayback(await say(this.#listeningCueText()));
  }

  /** There is no turn to tell of a failure, so it is logged here. */
  #giveUpTheQuestionAndForget(why: 'no-speech' | 'detector-failed'): void {
    this.#giveUpTheQuestion(why).catch(
      makeFailureLogger(this.#ports.logger, 'question_given_up_failed'),
    );
  }

  /**
   * Nobody spoke: the question is dropped, with the audio that it holds, and Beni goes back to
   * idle, where the next press of the talk key starts listening again. No turn begins, so nothing
   * is transcribed and no timings show. The microphone is let go of before idle, so that the
   * next question finds it free. A window that is given up has no question to log the end of: it
   * logs its own, and Beni goes back to waiting for the wake word, in the microphone that stays
   * open. The window is also given up when its voice detector cannot tell, which it logs apart.
   */
  async #giveUpTheQuestion(why: 'no-speech' | 'detector-failed'): Promise<void> {
    const questionAudio = this.#takeTheQuestion();
    if (questionAudio === null) {
      return;
    }
    const now = this.#ports.clock.now();
    if (questionAudio.followUp === null) {
      this.#logTheEndOfTheQuestion('no-speech', now);
    } else {
      this.#logTheEndOfTheWindow(questionAudio.followUp, why, now);
    }
    try {
      await discardTheOwnMicrophone(questionAudio);
    } finally {
      if (!this.#closed) {
        await this.#returnToRest();
      }
    }
  }

  /**
   * A voice detector that cannot tell is not asked again, so the presenter must know that the
   * question can no longer end on silence. The turn last under way stays the current one until
   * this question is answered, and its having been stopped must not hide the problem: only the
   * quit does.
   */
  #reportTheEndOfTheQuestionCannotBeHeard(message: string): void {
    if (!this.#closed) {
      this.#showProblem('voice detection', message);
    }
  }

  /** A brain that stays cold only costs latency, so the turn never waits for it. */
  #keepTheBrainWarmAndForget(): void {
    this.#keepTheBrainWarm().catch((error: unknown) => {
      this.#logBrainKeepWarmFailure(describeError(error));
    });
  }

  async #keepTheBrainWarm(): Promise<void> {
    const { brain } = this.#ports;
    if (brain.keepWarm === undefined) {
      return;
    }
    const warmth = await brain.keepWarm();
    if (!warmth.ok) {
      this.#logBrainKeepWarmFailure(warmth.error);
    }
  }

  /** A warm-up that the quit cuts, as it closes the tool servers, is no failure. */
  #logBrainKeepWarmFailure(message: string): void {
    if (!this.#closed) {
      this.#ports.logger.warn('brain_keep_warm_failed', { message });
    }
  }

  /**
   * Asks each voice of the chain that has something to warm, so that the answer starts as fast
   * after a pause as after another answer. The turn never waits for it, though a voice may hold
   * the answer until its own warm-up ends.
   */
  #keepVoicesWarmAndForget(): void {
    for (const voice of this.#ports.voices) {
      this.#keepVoiceWarm(voice).catch((error: unknown) => {
        this.#logVoiceKeepWarmFailure(voice, describeError(error));
      });
    }
  }

  /** A voice that stays cold only costs latency, so the outcome is only logged. */
  async #keepVoiceWarm(voice: VoiceProvider): Promise<void> {
    if (voice.keepWarm === undefined) {
      return;
    }
    const warmth = await voice.keepWarm();
    if (!warmth.ok) {
      this.#logVoiceKeepWarmFailure(voice, warmth.error);
    }
  }

  #logVoiceKeepWarmFailure(voice: VoiceProvider, message: string): void {
    this.#ports.logger.warn('voice_keep_warm_failed', { voice: voice.name, message });
  }

  /** While the presenter speaks; a failure only costs latency, so the turn never waits for it. */
  #keepTranscriptionWarmAndForget(): void {
    this.#keepTranscriptionWarm().catch((error: unknown) => {
      this.#ports.logger.warn('keep_warm_failed', { message: describeError(error) });
    });
  }

  /** The turn goes on whatever comes of it, so the outcome is only logged, never returned. */
  async #keepTranscriptionWarm(): Promise<void> {
    const warmPeriod = await this.#ports.transcriber.keepWarm();
    if (!warmPeriod.ok) {
      this.#ports.logger.warn('keep_warm_failed', { message: warmPeriod.error });
    } else if (!warmPeriod.opened) {
      this.#ports.logger.info('keep_warm_unavailable');
    }
  }

  /** The question being asked, whose end is no longer left to the voice detector, if any. */
  #takeTheQuestion(): QuestionAudio | null {
    const questionAudio = this.#questionAudio;
    this.#questionAudio = null;
    questionAudio?.listening.close();
    return questionAudio;
  }

  /** Never the audio, nor what was said: only how the question ended, and how long it lasted. */
  #logTheEndOfTheQuestion(how: QuestionEnd | HandsFreeStop, endedAt: number): void {
    this.#ports.logger.info('question_ended', {
      how,
      listeningMs: computeDurationMs(this.#listeningSince, endedAt),
    });
  }

  async #answerTheQuestion(how: QuestionEnd): Promise<void> {
    const questionAudio = this.#takeTheQuestion();
    if (questionAudio === null) {
      return;
    }
    this.#turn = makeTurn();
    // A question asked in the open microphone goes on through the turn, in which the wake word
    // stops Beni, wherever it is, as the talk key does.
    if (questionAudio.microphone.kind === 'open' && this.#wakeWord !== null) {
      this.#wakeListening = this.#listenForTheWakeWord(this.#wakeWord, 'interruption');
    }
    const endOfQuestion = this.#ports.clock.now();
    this.#logTheEndOfTheQuestion(how, endOfQuestion);
    this.#enter('transcribing');
    const heard = await this.#transcribe(questionAudio);
    const { followUp } = questionAudio;
    // A quit aborts the request under way, and a stop leaves it unheeded: what failed is not
    // shown, as it was no answer.
    if (this.#isCutShort()) {
      this.#logTheEndOfTheWindow(followUp, 'question', endOfQuestion);
      await this.#endTheTurnEarly();
      return;
    }
    // What a follow-up's window heard that holds no word, such as a noise in the room, is no
    // question to answer, nor one to say that Beni did not understand: nobody was asked to speak,
    // and Beni goes back to waiting in silence. The same goes for what could not be transcribed,
    // whose problem is shown, and which the log tells apart. The window after the listening cue is
    // different: Beni has said that it listens, so what it heard that holds no word is answered as
    // any question's is, with Beni saying that it did not understand.
    if (followUp !== null && !hasWords(heard.text)) {
      this.#logTheEndOfTheWindow(followUp, heard.failed ? 'unheard' : 'no-words', endOfQuestion);
      if (followUp.after === 'answer') {
        await this.#returnToRest();
        return;
      }
    } else {
      this.#logTheEndOfTheWindow(followUp, 'question', endOfQuestion);
    }
    this.#show({ type: 'heard', text: heard.text });
    let acknowledging: Promise<number | null> = Promise.resolve(null);
    const thought: Thought = hasWords(heard.text)
      ? await this.#think(heard.text, (source) => {
          acknowledging = this.#acknowledge(source);
        })
      : {
          text: SPOKEN_MESSAGES[this.#settings.language].notUnderstood,
          outcome: 'not-understood',
          thinkingMs: null,
          modelCalls: [],
          toolUses: [],
          leftOut: null,
        };
    // The answer waits for the end of the phrase, during which the presenter may quit or stop too.
    const acknowledgedAt = await acknowledging;
    if (this.#isCutShort()) {
      await this.#endTheTurnEarly();
      return;
    }
    this.#show({ type: 'answer', text: thought.text });
    this.#enter('speaking');
    // The brain sees an answer in the next questions once Beni has begun to say it, even if the
    // presenter stops it, and never sees a question left unanswered.
    if (thought.outcome === 'answered') {
      this.#addToTheHistory({ question: heard.text, answer: thought.text });
    }
    const spoken = await this.#speak(thought.text, this.#ports.output);
    if (this.#isCutShort()) {
      await this.#endTheTurnEarly();
      return;
    }
    const { attempts } = spoken;
    const timings: TurnTimings = {
      recordingMs: computeDurationMs(this.#listeningSince, endOfQuestion),
      transcriptionMs: heard.transcriptionMs,
      thinkingMs: thought.thinkingMs,
      modelCalls: thought.modelCalls,
      tools: thought.toolUses,
      synthesis: attempts,
      acknowledgementMs:
        acknowledgedAt === null ? null : computeDurationMs(endOfQuestion, acknowledgedAt),
      firstAudioMs:
        spoken.firstAudioAt === null ? null : computeDurationMs(endOfQuestion, spoken.firstAudioAt),
    };
    this.#show({ type: 'timings', timings });
    // Log fields are flat: the tools called and the voice that spoke, with the time each stage took.
    const { modelCalls, tools } = timings;
    const said = computeTextLength(thought.text);
    this.#ports.logger.info('turn', {
      outcome: thought.outcome,
      recordingMs: timings.recordingMs,
      transcriptionMs: timings.transcriptionMs,
      thinkingMs: timings.thinkingMs,
      modelMs:
        modelCalls.length === 0 ? null : modelCalls.map(({ durationMs }) => durationMs).join(', '),
      tools:
        tools.length === 0
          ? null
          : tools
              .map(({ tool, outcome }) => (outcome === 'succeeded' ? tool : `${tool} ${outcome}`))
              .join(', '),
      toolsMs: computeTotalMs(tools),
      voice: attempts.find(isHeard)?.voice ?? null,
      synthesisMs: computeTotalMs(attempts),
      acknowledgementMs: timings.acknowledgementMs,
      firstAudioMs: timings.firstAudioMs,
      answerCharacters: said.characters,
      answerSentences: said.sentences,
      leftOutCharacters: thought.leftOut?.characters ?? null,
      leftOutSentences: thought.leftOut?.sentences ?? null,
    });
    await this.#restOrListenForAFollowUp(questionAudio.microphone.kind === 'open', spoken);
  }

  /**
   * Whether the presenter has quit, or stopped the turn under way, which can happen at any await
   * of a turn: what fails then is their doing, not a problem, and the turn ends at its next step.
   */
  #isCutShort(): boolean {
    return this.#closed || this.#turn.stoppedDuring !== null;
  }

  /**
   * A turn cut short shows no timings. A quit logs it in place of a turn; a stop also shows it,
   * and goes on once the robot's speech it cancelled has stopped: back to rest, where the next
   * press of the talk key starts listening, or, when the wake word stopped the turn, to the next
   * question, in the microphone that is open. A turn cut short in the margin that follows its
   * answer is the exception: the answer is said, so it has shown its timings and logged `turn`
   * already, and the stop or the quit comes on top of them.
   */
  async #endTheTurnEarly(): Promise<void> {
    const { stoppedDuring, speechCancel } = this.#turn;
    if (this.#closed || stoppedDuring === null) {
      this.#ports.logger.info('turn_quit', { during: this.#quitDuring ?? this.#phase });
      return;
    }
    await speechCancel;
    this.#show({ type: 'stopped' });
    this.#ports.logger.info('turn_stopped', { during: stoppedDuring });
    const nextQuestionFrames = this.#nextQuestionFrames;
    this.#nextQuestionFrames = null;
    // Muting hands-free listening, or quitting, as the turn ended, has let go of the microphone.
    if (nextQuestionFrames !== null && this.#openMicrophone !== null) {
      this.#beginTheQuestionAfterTheWakePhrase(nextQuestionFrames);
      return;
    }
    await this.#returnToRest();
  }

  /** Asks the brain; when it cannot answer, Beni apologizes and the turn goes on. */
  async #think(question: string, onFirstRead: FirstReadListener): Promise<Thought> {
    this.#enter('thinking');
    const started = this.#ports.clock.now();
    const answer = await this.#askTheBrain(question, onFirstRead);
    const thinkingMs = computeDurationMs(started, this.#ports.clock.now());
    const { toolUses, modelCalls } = answer;
    if (!answer.ok) {
      this.#reportProblem('thinking', answer.error);
      return {
        text: SPOKEN_MESSAGES[this.#settings.language].apology,
        outcome: 'apologized',
        thinkingMs,
        modelCalls,
        toolUses,
        leftOut: null,
      };
    }
    return {
      text: answer.text,
      outcome: 'answered',
      thinkingMs,
      modelCalls,
      toolUses,
      leftOut: answer.leftOut,
    };
  }

  /** A brain that throws breaks its contract, but the turn must still end, with an apology. */
  async #askTheBrain(question: string, onFirstRead: FirstReadListener): Promise<Answer> {
    try {
      const answering = this.#ports.brain.answer(question, this.#history, {
        onFirstRead,
        signal: this.#turn.cancellation.signal,
      });
      return await this.#unlessStopped(answering, {
        ok: false,
        error: CUT_SHORT_REASON,
        toolUses: [],
        modelCalls: [],
      });
    } catch (error: unknown) {
      return { ok: false, error: describeError(error), toolUses: [], modelCalls: [] };
    }
  }

  /**
   * Adds the exchange to the history, which keeps only the last ones that the settings allow, the
   * oldest dropped first. Adding cannot fail, so there is nothing to return.
   */
  #addToTheHistory(exchange: Exchange): void {
    const { historyExchanges } = this.#settings;
    const history = [...this.#history, exchange];
    this.#history = history.slice(Math.max(0, history.length - historyExchanges));
  }

  /** The phrase that Beni says as the brain starts to read the source, in the session language. */
  #acknowledgementOf(source: SourceName): string {
    return SOURCES[source].acknowledgements[this.#settings.language];
  }

  /** The cue that Beni says after "Hé Beni" when nobody goes on speaking, in the session language. */
  #listeningCueText(): string {
    return SPOKEN_MESSAGES[this.#settings.language].listeningCue;
  }

  /**
   * Says the phrase of the source that the brain starts to read, from the audio rendered at
   * startup, while the brain goes on. Resolves once Beni has said it, to when its audio began, or
   * to null when Beni did not say it. The phrase only fills the wait, so a failure is only logged:
   * the turn awaits this only once the brain has answered, so it never rejects.
   */
  async #acknowledge(source: SourceName): Promise<number | null> {
    const text = this.#acknowledgementOf(source);
    const wav = this.#acknowledgementAudio.get(text);
    if (wav === undefined) {
      return null;
    }
    const said = await this.#sayTheAcknowledgement(text, wav);
    if (!said.ok) {
      // Once the presenter has quit or stopped the turn, what fails is their doing.
      if (!this.#isCutShort()) {
        this.#ports.logger.warn('acknowledgement_failed', { reason: said.error });
      }
      return null;
    }
    this.#ports.logger.info('acknowledgement', { source });
    return said.startedAt;
  }

  async #sayTheAcknowledgement(text: string, wav: Uint8Array): Promise<Acknowledged> {
    return this.#sayWithTheOutput({
      onTheMac: (speaker) => this.#acknowledgeOnTheMac(text, wav, speaker),
      throughTheRobotSpeaker: (body, speaker) =>
        this.#acknowledgeThroughTheRobot(text, body, async () => {
          const turn = this.#turn;
          const { said, firstFrameAt } = await this.#sayWholeThroughTheRobot(
            text,
            wav,
            speaker,
            (speech) => {
              turn.playing = speech;
            },
          );
          return {
            said,
            startedAt: firstFrameAt,
            withoutSound: "the robot's voice was cut before its first sound",
          };
        }),
      throughTheRobotBody: (body) =>
        this.#acknowledgeThroughTheRobot(text, body, async () => {
          const { said, rendered } = await this.#haveTheRobotSay(text, body);
          return {
            said,
            startedAt: rendered?.firstAudioAt ?? null,
            withoutSound: "the robot spoke without Beni's voices",
          };
        }),
    });
  }

  /**
   * Says a phrase that the startup rendered with the output of the session, the way that the output
   * has. A port that throws breaks its contract: the phrase then fails like any other way.
   */
  async #sayWithTheOutput<Said extends { readonly ok: boolean }>(
    ways: SayingWays<Said>,
  ): Promise<Said | { readonly ok: false; readonly error: string }> {
    try {
      return await chooseTheWay(this.#ports.output, ways);
    } catch (error: unknown) {
      return { ok: false, error: describeError(error) };
    }
  }

  /**
   * Plays a WAV that the startup rendered on the Mac's speaker, in one piece, and resolves once it
   * has played, with the moment its audio was handed to the speaker. What is told to `hold`, if
   * given, is the audio that plays, for whatever silences Beni to stop, and then null, once it is
   * over.
   */
  async #playOnTheMac(
    speaker: Speaker,
    wav: Uint8Array,
    hold: (playing: PlayingAudio | null) => void = () => undefined,
  ): Promise<{ readonly playback: Playback; readonly startedAt: number }> {
    const playing = speaker.start();
    hold(playing);
    try {
      playing.write(wav);
      const startedAt = this.#ports.clock.now();
      return { playback: await playing.finish(), startedAt };
    } finally {
      hold(null);
    }
  }

  async #acknowledgeOnTheMac(
    text: string,
    wav: Uint8Array,
    speaker: Speaker,
  ): Promise<Acknowledged> {
    this.#show({ type: 'acknowledgement', text });
    const turn = this.#turn;
    const { playback, startedAt } = await this.#playOnTheMac(speaker, wav, (playing) => {
      turn.playing = playing;
    });
    return playback.ok ? { ok: true, startedAt } : playback;
  }

  /**
   * Says a WAV that the startup rendered through the robot's speaker, in one piece, as the Mac's
   * speaker is written one, and resolves once the robot has said it, to its end or not, with when
   * its first frame went. What is told to `hold` is the speech, for whatever silences Beni to stop,
   * and then null, once it is over. The own-name window covers it, as it covers what the robot says,
   * from the speech to the end that the speaker reckons.
   */
  async #sayWholeThroughTheRobot(
    text: string,
    wav: Uint8Array,
    speaker: RobotSpeaker,
    hold: (speech: Silenceable | null) => void,
  ): Promise<{ readonly said: BodySayResult; readonly firstFrameAt: number | null }> {
    const speech = speaker.start();
    hold(speech);
    this.#ownName.beginUtterance(text);
    try {
      speech.write(wav);
      const said = await speech.finish();
      return { said, firstFrameAt: speech.firstFrameAt };
    } finally {
      hold(null);
      this.#ownName.endUtterance(this.#ports.clock.now());
    }
  }

  /**
   * Has the robot say the phrase as it says an answer, then shows on its LEDs that Beni still
   * thinks. How the robot says it is the caller's: the robot's speaker is written the audio
   * rendered at startup whole, as the Mac's is, and a stop silences it; the body gets it through
   * renderSpeech.
   */
  async #acknowledgeThroughTheRobot(
    text: string,
    body: RobotBody,
    say: () => Promise<RobotAcknowledgement>,
  ): Promise<Acknowledged> {
    const ready = await this.#readyTheRobotToSpeak(body);
    if (!ready.ok) {
      return ready;
    }
    this.#show({ type: 'acknowledgement', text });
    const { said, startedAt, withoutSound } = await say();
    if (!this.#isCutShort()) {
      this.#showOnTheLedsAndForget(body, 'amber');
    }
    if (!said.ok) {
      return { ok: false, error: `the robot did not speak: ${said.error}` };
    }
    return startedAt === null ? { ok: false, error: withoutSound } : { ok: true, startedAt };
  }

  /**
   * Returns what Beni heard: empty, and marked as failed, when the question could not be
   * transcribed, as against a transcript with no words.
   */
  async #transcribe({ microphone, frames }: QuestionAudio): Promise<Heard> {
    // The open microphone goes on, and the question's frames are all that it handed out.
    const stopped: RecordingStop =
      microphone.kind === 'own' ? await microphone.recording.stop() : { ok: true };
    if (!stopped.ok) {
      this.#reportProblem('recording', stopped.error);
      return { text: '', transcriptionMs: null, failed: true };
    }
    // The recording has handed out its last frame by now, so the WAV holds the whole question.
    const wav = encodeFramesAsWav(frames);
    const started = this.#ports.clock.now();
    const transcription = await this.#unlessStopped(
      this.#ports.transcriber.transcribe(wav, this.#settings.language),
      { ok: false, error: CUT_SHORT_REASON },
    );
    const transcriptionMs = computeDurationMs(started, this.#ports.clock.now());
    if (!transcription.ok) {
      this.#reportProblem('transcription', transcription.error);
      return { text: '', transcriptionMs, failed: true };
    }
    return { text: transcription.text.trim(), transcriptionMs, failed: false };
  }

  /**
   * Says the answer with the output of the session: on the Mac's speaker, or through the robot,
   * by its speaker, as the voice renders, if it has one, or by its body, once the voice has
   * rendered the whole of it, if not.
   */
  async #speak(text: string, output: OutputTarget): Promise<Spoken> {
    return chooseTheWay(output, {
      onTheMac: (speaker) => this.#speakOnTheMac(text, speaker),
      throughTheRobotSpeaker: (body, speaker) =>
        this.#speakThroughTheRobotSpeaker(text, body, speaker),
      throughTheRobotBody: (body) => this.#speakThroughTheRobot(text, body),
    });
  }

  /** Has each voice of the chain speak the answer in turn, until one is heard, if any is. */
  async #speakOnTheMac(text: string, speaker: Speaker): Promise<Spoken> {
    return this.#speakWithTheVoices(text, () => ({ kind: 'mac', audio: speaker.start() }));
  }

  /**
   * Has the robot say the answer as the voice renders it, as the Mac says it: through the robot's
   * speaker, which sends the robot frames of the audio as they come, so the voices have no budget
   * to render the whole in, as they have for the body. The LEDs are released first, as they are
   * before the body speaks, but not before the voice is asked: the LED changes go to the robot over
   * its Wi-Fi, one after the other, and the voice renders meanwhile, so that its first sound waits
   * for the slower of the two and not for both. The speaker tells whether the robot refused the
   * speech, or cut it.
   */
  async #speakThroughTheRobotSpeaker(
    text: string,
    body: RobotBody,
    speaker: RobotSpeaker,
  ): Promise<Spoken> {
    const ready = this.#readyTheRobotToSpeak(body);
    const spoken = await this.#speakWithTheVoices(text, () => ({
      kind: 'robot',
      audio: holdBackUntilReady(speaker.start(), ready),
    }));
    const readied = await ready;
    if (!readied.ok) {
      this.#reportProblem('robot', `Beni stays silent, as ${readied.error}`);
      return NOTHING_SPOKEN;
    }
    return spoken;
  }

  /**
   * Has each voice of the chain speak the answer in turn, until one is heard, if any is. Each is
   * given the outlet that the output starts for it, as its audio goes there.
   */
  async #speakWithTheVoices(text: string, start: () => VoiceOutlet): Promise<Spoken> {
    const attempts: SynthesisAttempt[] = [];
    for (const voice of this.#ports.voices) {
      const played = await this.#playTheVoice(voice, text, start());
      attempts.push(played.attempt);
      if (isHeard(played.attempt)) {
        return {
          ...makeSpoken(attempts, played.firstAudioAt),
          cutOnTheRobot: played.cutOnTheRobot === true,
        };
      }
      if (this.#isCutShort()) {
        break;
      }
    }
    return makeSpoken(attempts, null);
  }

  /**
   * Plays the voice's audio as it comes, with the outlet started just before the request so that
   * its own start overlaps the voice's; the voice's time runs from the request. A failure before
   * Beni speaks with the voice stops the audio unheard, and leaves the answer to the next voice;
   * one after that cuts Beni's voice. The own-name window covers the voice from the moment Beni
   * speaks with it to the end of its audio.
   */
  async #playTheVoice(
    voice: VoiceProvider,
    text: string,
    outlet: VoiceOutlet,
  ): Promise<VoicePlayed> {
    const turn = this.#turn;
    turn.playing = outlet.audio;
    try {
      return await this.#playOnTheSpeaker(voice, text, outlet);
    } finally {
      turn.playing = null;
      this.#ownName.endUtterance(this.#ports.clock.now());
    }
  }

  async #playOnTheSpeaker(
    voice: VoiceProvider,
    text: string,
    outlet: VoiceOutlet,
  ): Promise<VoicePlayed> {
    const { clock } = this.#ports;
    const { audio } = outlet;
    const askedAt = clock.now();
    const end = endAsHeardOn(outlet, await this.#streamTheVoice(voice, text, audio));
    const endedAt = clock.now();
    const durationMs = computeDurationMs(askedAt, endedAt);
    const makeAttempt = (outcome: SynthesisAttempt['outcome']): SynthesisAttempt => ({
      voice: voice.name,
      durationMs,
      outcome,
    });
    switch (end.kind) {
      case 'failed':
        await audio.stop();
        this.#reportProblem('synthesis', `${voice.name}: ${end.error}`);
        return { attempt: makeAttempt('failed'), firstAudioAt: null };
      case 'cut': {
        const { firstAudioAt } = end;
        await audio.stop();
        // The presenter quit or stopped the turn, which aborted the voice: Beni stops where it
        // is, and the terminal and the logs report no cut.
        if (this.#isCutShort()) {
          return { attempt: makeAttempt('cut'), firstAudioAt };
        }
        this.#reportProblem(
          'synthesis',
          `Beni's voice was cut, as ${voice.name} failed: ${end.error}`,
        );
        this.#ports.logger.warn('voice_cut', {
          voice: voice.name,
          synthesisMs: durationMs,
          cutAfterMs: computeDurationMs(firstAudioAt, endedAt),
          reason: end.error,
        });
        return { attempt: makeAttempt('cut'), firstAudioAt };
      }
      case 'whole': {
        if (outlet.kind === 'robot') {
          return this.#finishTheSpeech(outlet.audio, end.firstAudioAt, makeAttempt('spoke'));
        }
        const playback = await outlet.audio.finish();
        if (!playback.ok) {
          this.#reportProblem('playback', playback.error);
          return { attempt: makeAttempt('spoke'), firstAudioAt: null };
        }
        return { attempt: makeAttempt('spoke'), firstAudioAt: end.firstAudioAt };
      }
    }
  }

  /**
   * The voice's audio is all written to the robot's speech: waits for the robot to say it, and
   * tells how it went. The first audio is when the first frame went, which is when the robot began
   * to speak. A speech that was cut before its first frame, as a newer speech cuts one, has no such
   * time, and the time that the first piece was written stands for it.
   */
  async #finishTheSpeech(
    speech: RobotSpeech,
    firstWrittenAt: number,
    attempt: SynthesisAttempt,
  ): Promise<VoicePlayed> {
    const said = await speech.finish();
    if (!said.ok) {
      this.#reportProblem('robot', `the robot did not speak: ${said.error}`);
      return { attempt, firstAudioAt: null };
    }
    const firstAudioAt = speech.firstFrameAt ?? firstWrittenAt;
    if (!said.completed) {
      this.#reportProblem('robot', ROBOT_SPEECH_CUT);
      return { attempt, firstAudioAt, cutOnTheRobot: true };
    }
    return { attempt, firstAudioAt };
  }

  /**
   * Hands the voice's pieces to the playing audio as they come, from the moment PLAYBACK_START_MS
   * of audio has come, or once the voice is done if it gave less. The audio that has come is all
   * that the voice has given, so it counts the silence that waits for a sound, which the playing
   * audio does not get before the sound.
   */
  async #streamTheVoice(
    voice: VoiceProvider,
    text: string,
    playing: Pick<PlayingAudio, 'write'>,
  ): Promise<StreamEnd> {
    const waiting: Uint8Array[] = [];
    let firstAudioAt: number | null = null;
    const { signal } = this.#turn.cancellation;
    for await (const piece of askForSpeech(voice, text, this.#settings.language, signal)) {
      if (!piece.ok) {
        return firstAudioAt === null
          ? { kind: 'failed', error: piece.error }
          : { kind: 'cut', error: piece.error, firstAudioAt };
      }
      if (firstAudioAt !== null) {
        if (piece.bytes.length > 0) {
          playing.write(piece.bytes);
        }
        continue;
      }
      if (piece.bytes.length > 0) {
        waiting.push(piece.bytes);
      }
      if (computeWavAudioMs(joinBytes(waiting)) + piece.heldMs >= PLAYBACK_START_MS) {
        firstAudioAt = this.#startSpeaking(playing, waiting, text);
      }
    }
    if (firstAudioAt !== null) {
      return { kind: 'whole', firstAudioAt };
    }
    return isPlayableWav(joinBytes(waiting))
      ? { kind: 'whole', firstAudioAt: this.#startSpeaking(playing, waiting, text) }
      : { kind: 'failed', error: NO_AUDIO };
  }

  /**
   * Beni starts to speak with the voice: the pieces that waited go to the playing audio, and the
   * text that it says may name Beni. Returns the time Beni starts.
   */
  #startSpeaking(
    playing: Pick<PlayingAudio, 'write'>,
    waiting: readonly Uint8Array[],
    text: string,
  ): number {
    for (const piece of waiting) {
      playing.write(piece);
    }
    this.#ownName.beginUtterance(text);
    return this.#ports.clock.now();
  }

  /**
   * Has the robot say the answer, when it has no speaker of its own. The body gets the audio
   * through renderSpeech, which times it. A speech cut on the robot before its end is shown as a
   * problem, and was not said to its end; its timings stay, as they time the hand-over of the
   * audio to the body, not what the robot played.
   */
  async #speakThroughTheRobot(text: string, body: RobotBody): Promise<Spoken> {
    const ready = await this.#readyTheRobotToSpeak(body);
    if (!ready.ok) {
      this.#reportProblem('robot', `Beni stays silent, as ${ready.error}`);
      return NOTHING_SPOKEN;
    }
    const { said, rendered } = await this.#haveTheRobotSay(text, body);
    if (!said.ok) {
      this.#reportProblem('robot', `the robot did not speak: ${said.error}`);
      return makeSpoken(rendered?.attempts ?? [], null);
    }
    if (rendered === null) {
      this.#reportProblem(
        'robot',
        "the robot spoke without Beni's voices, so it may have said something else",
      );
      return NOTHING_SPOKEN;
    }
    if (!said.completed) {
      this.#reportProblem('robot', ROBOT_SPEECH_CUT);
      return { ...rendered, cutOnTheRobot: true };
    }
    return rendered;
  }

  /**
   * Readies the robot to speak: the LED changes still in flight go first, so the robot gets the
   * turn's requests in order; then the LEDs are released to the robot's own animations while it
   * speaks. Returns why the robot may not speak. After a quit or a stop, the robot gets no request
   * but the hand-back of the eyes at the exit, or the LEDs off of idle.
   */
  async #readyTheRobotToSpeak(body: RobotBody): Promise<BodyCommandResult> {
    await this.#ledChanges;
    if (this.#isCutShort()) {
      return CUT_SHORT;
    }
    this.#showOnTheLedsAndForget(body, 'released');
    await this.#ledChanges;
    return this.#isCutShort() ? CUT_SHORT : { ok: true };
  }

  /**
   * Has the robot say the text, while renderSpeech times the audio that the body renders, and the
   * own-name window is told of it, as it is of every utterance of the robot. A stop cancels the
   * speech: the body's answer to the request to speak then goes unheeded. The turn's stop is the
   * one that counts, unless the caller gives its own, as the cue does, which no turn owns: the talk
   * key cuts it.
   */
  async #haveTheRobotSay(
    text: string,
    body: RobotBody,
    whenStopped?: Promise<undefined>,
  ): Promise<RobotSaying> {
    const utterance: RobotUtterance = { text, rendered: null };
    this.#robotUtterance = utterance;
    try {
      const said = await this.#unlessStopped(body.say(text), CUT_SHORT, whenStopped);
      return { said, rendered: utterance.rendered };
    } finally {
      this.#robotUtterance = null;
      this.#ownName.endUtterance(this.#ports.clock.now());
    }
  }

  /**
   * Queues an LED change after the others, so that the changes keep their order without holding
   * up the turn. The LEDs only show what Beni is doing, so a failure is only logged.
   */
  #showOnTheLedsAndForget(body: RobotBody, leds: LedState): void {
    this.#changeTheLedsAndForget(leds, () =>
      leds === 'off'
        ? body.turnLedsOff()
        : leds === 'released'
          ? body.releaseLeds()
          : body.lightLeds(leds),
    );
  }

  /**
   * Queues the last LED change of the session, which hands the eyes back to the robot for good,
   * after the changes still in flight, so that the robot gets nothing of Beni after it.
   */
  #handTheEyesBackForGoodAndForget(body: RobotBody): void {
    this.#changeTheLedsAndForget('released', () => body.releaseLedsForGood());
  }

  #changeTheLedsAndForget(leds: LedState, change: () => Promise<BodyCommandResult>): void {
    this.#ledChanges = this.#ledChanges
      .then(async () => {
        const done = await change();
        if (!done.ok) {
          this.#ports.logger.warn('leds_failed', { leds, message: done.error });
        }
      })
      .catch((error: unknown) => {
        this.#ports.logger.warn('leds_failed', { leds, message: describeError(error) });
      });
  }

  /**
   * Tries each voice of the chain in order, until one speaks the text, within the robot's budget:
   * the voices before the last share it but for the last one's reserve, and one that has no time
   * left is skipped. Shows why the others failed.
   */
  async #synthesize(text: string): Promise<Synthesized> {
    const { clock, voices } = this.#ports;
    const deadline = clock.now() + ROBOT_SPEECH_BUDGET_MS;
    const attempts: SynthesisAttempt[] = [];
    for (const [index, voice] of voices.entries()) {
      const isLast = index === voices.length - 1;
      const shareEndsAt = isLast ? deadline : deadline - LAST_VOICE_RESERVE_MS;
      const started = clock.now();
      if (started >= shareEndsAt) {
        this.#ports.logger.warn('voice_skipped', { voice: voice.name });
        continue;
      }
      const overrun = new AbortController();
      const signal = AbortSignal.any([this.#turn.cancellation.signal, overrun.signal]);
      const pieces = askForSpeech(voice, text, this.#settings.language, signal);
      const speech = await gatherSpeech(
        takeUntil(pieces, clock, shareEndsAt, overrun, describeOverrun(isLast)),
      );
      const durationMs = computeDurationMs(started, clock.now());
      attempts.push({ voice: voice.name, durationMs, outcome: speech.ok ? 'spoke' : 'failed' });
      if (speech.ok) {
        return { wav: speech.wav, attempts };
      }
      if (this.#isCutShort()) {
        break;
      }
      this.#reportProblem('synthesis', `${voice.name}: ${speech.error}`);
    }
    return { wav: null, attempts };
  }

  /**
   * Moves the turn to its next phase, and shows it on the robot's LEDs. An impossible move is a
   * bug, so it throws.
   */
  #enter(phase: Phase): void {
    if (!NEXT_PHASES[this.#phase].includes(phase)) {
      throw new Error(`A turn cannot go from ${this.#phase} to ${phase}`);
    }
    this.#phase = phase;
    this.#show({ type: 'phase', phase });
    this.#ports.logger.info('phase', { phase });
    const leds = LEDS_BY_PHASE[phase];
    if (this.#ports.output.kind === 'robot' && leds !== null) {
      this.#showOnTheLedsAndForget(this.#ports.output.body, leds);
    }
  }

  /**
   * Shows and logs a problem with a stage; the turn goes on, so there is nothing to return. Once
   * the presenter has quit or stopped the turn, what fails is their doing, not a problem.
   */
  #reportProblem(stage: Stage, message: string): void {
    if (this.#isCutShort()) {
      return;
    }
    this.#showProblem(stage, message);
  }

  #showProblem(stage: Stage, message: string): void {
    this.#show({ type: 'problem', stage, message });
    this.#ports.logger.warn('problem', { stage, message });
  }

  #show(event: TurnEvent): void {
    this.#ports.display.show(event);
  }
}
