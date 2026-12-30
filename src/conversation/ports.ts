import type { AudioFrame } from '../audio/frames.ts';
import type { SessionLanguage } from './language.ts';
import type { SourceName } from './sources.ts';

/**
 * What Beni does: at rest it is idle, or it waits for its wake word while hands-free listening is
 * on; opening is the microphone starting, either to wait or to listen to a question. After an
 * answer, in hands-free listening, Beni stays in its speaking phase for a margin, then listens for
 * a follow-up question, with no wake word, in the following-up phase, until someone speaks. After
 * "Hé Beni", when nobody speaks in the time that follows the phrase, Beni says its listening cue,
 * in the cueing phase, which lasts 100 ms more where its microphone hears the cue, then listens for
 * the question as it does for a follow-up, in the following-up phase.
 */
export type Phase =
  | 'idle'
  | 'opening'
  | 'waiting'
  | 'following-up'
  | 'listening'
  | 'cueing'
  | 'transcribing'
  | 'thinking'
  | 'speaking';

export type Stage =
  | 'recording'
  | 'wake word detection'
  | 'voice detection'
  | 'transcription'
  | 'thinking'
  | 'synthesis'
  | 'playback'
  | 'robot';

/** A voice provider's attempt at the audio of an answer. */
export interface SynthesisAttempt {
  /** The provider's name, such as gradium or say. */
  readonly voice: string;
  /** From the request to the voice's last piece, or to its failure. */
  readonly durationMs: number;
  /**
   * spoke: it gave all of its audio, and the first voice that does speaks the answer. failed: it
   * failed before any of its audio played, so the next voice was asked. cut: it failed once its
   * audio had begun to play, which stopped Beni's voice.
   */
  readonly outcome: 'spoke' | 'failed' | 'cut';
}

export interface TurnTimings {
  readonly recordingMs: number;
  readonly transcriptionMs: number | null;
  /** How long the brain took to answer; null when Beni did not understand the question. */
  readonly thinkingMs: number | null;
  /**
   * Each call that the brain made to the language model while it thought, in order; empty when
   * Beni did not understand the question.
   */
  readonly modelCalls: readonly ModelCall[];
  /** Each tool that the brain called while it thought, in order. */
  readonly tools: readonly ToolUse[];
  /** Each voice of the chain asked for the answer's audio, in order; empty when none was. */
  readonly synthesis: readonly SynthesisAttempt[];
  /**
   * From the end of the recording to the moment the audio of the phrase that Beni says as the
   * brain starts to read Twake is handed to the speaker, or the first frame of it to the robot's
   * speaker, or its audio to the robot's body; null when Beni said none.
   */
  readonly acknowledgementMs: number | null;
  /**
   * From the end of the recording to the moment the answer's first samples are handed to the
   * Mac's speaker, or its first frame is sent to the robot, when the robot has a speaker, or its
   * whole audio is handed to the robot's body, when it has none; null when nothing was played.
   */
  readonly firstAudioMs: number | null;
}

export type TurnEvent =
  | { readonly type: 'phase'; readonly phase: Phase }
  | { readonly type: 'heard'; readonly text: string }
  /** The phrase that Beni says as the brain starts to read Twake, before the answer. */
  | { readonly type: 'acknowledgement'; readonly text: string }
  | { readonly type: 'answer'; readonly text: string }
  /** The presenter stopped the turn with the talk key. */
  | { readonly type: 'stopped' }
  /**
   * Hands-free listening was muted, or turned back on, which the presenter does with a key, or
   * which a failure of the microphone or of the wake word detector does.
   */
  | { readonly type: 'hands-free'; readonly muted: boolean }
  | { readonly type: 'timings'; readonly timings: TurnTimings }
  | { readonly type: 'problem'; readonly stage: Stage; readonly message: string };

/** What the Mac's wall clock shows: the moment, and the time zone that the Mac reads it in. */
export interface WallTime {
  readonly moment: Date;
  /** The name of the time zone in the IANA database, such as Europe/Paris. */
  readonly timeZone: string;
}

/** The Mac's clocks: a monotonic one, for durations, and the wall clock, for dates. */
export interface Clock {
  /** A monotonic reading, in milliseconds, whose differences are durations. */
  now(): number;
  /** What the wall clock shows now, which tells the date and the time of day. */
  wallTime(): WallTime;
  /**
   * Calls the function once, after the given milliseconds, unless the function that it returns
   * cancels the call first. A call to come does not keep the process alive.
   */
  after(ms: number, call: () => void): () => void;
}

export type RecorderStart =
  | { readonly ok: true; readonly recording: Recording }
  | { readonly ok: false; readonly error: string };

/**
 * Told of each frame of the microphone's audio, 32 ms of 16 kHz mono 16-bit samples, as the
 * recorder hands it out. Telling cannot fail the capture, so there is nothing to return.
 */
export type FrameListener = (frame: AudioFrame) => void;

/**
 * Told, once, that the capture stopped on its own, with why, as when the microphone is unplugged or
 * the process that captures it dies. Telling cannot fail the capture, so there is nothing to return.
 */
export type LossListener = (reason: string) => void;

export interface Recorder {
  /**
   * Starts capturing the microphone, and resolves once audio is flowing: the listener has been told
   * of the first frame by then. It goes on being told of each frame, whole and in order, until the
   * recording ends. A capture that stops on its own while it is recording tells the loss listener,
   * if given, which a capture that a stop or a discard ended never does.
   */
  start(onFrame: FrameListener, onLost?: LossListener): Promise<RecorderStart>;
}

/** What a frame of the microphone's audio holds, as the voice detector hears it. */
export type VoiceActivity = 'speech' | 'silence';

/** The voice detector's verdict on a frame, or why it could not give one. */
export type VoiceReading =
  | { readonly ok: true; readonly activity: VoiceActivity }
  | { readonly ok: false; readonly error: string };

/** Tells speech from silence in the frames of a question, as the microphone hands them out. */
export interface VoiceDetector {
  /** Starts the detection of a new question, which knows nothing of the audio before it. */
  start(): VoiceDetection;
}

/** The detection of one question. */
export interface VoiceDetection {
  /**
   * Tells whether the question's next frame holds speech, in the light of the frames before it.
   * The frames come in order, one at a time: the next is given once this verdict has come.
   */
  detect(frame: AudioFrame): Promise<VoiceReading>;
}

/** The wake word detector's verdict on a frame, or why it could not give one. */
export type WakeWordReading =
  { readonly ok: true; readonly woke: boolean } | { readonly ok: false; readonly error: string };

/** Hears the phrase that wakes Beni, "Hé Beni", in the frames of the microphone. */
export interface WakeWordDetector {
  /**
   * Starts a new detection, which knows nothing of the audio before it. A detector runs one
   * detection at a time: starting one ends the detection before it.
   */
  start(): WakeWordDetection;
}

/** The detection of one stretch of the microphone's audio. */
export interface WakeWordDetection {
  /**
   * Tells whether the phrase has just ended in the frames so far, the given one included. The
   * frames come in order, one at a time: the next is given once this verdict has come. A phrase
   * is heard once: the detection hears no other in the 2 s that follow.
   */
  detect(frame: AudioFrame): Promise<WakeWordReading>;
}

export type RecordingStop = { readonly ok: true } | { readonly ok: false; readonly error: string };

export interface Recording {
  /**
   * Stops capturing, once the listener has been told of the frames that the capture still held, the
   * last one padded with zeros to a whole frame, so that none of the audio is lost. Fails when the
   * capture had stopped on its own.
   */
  stop(): Promise<RecordingStop>;
  /** Stops capturing at once, and drops what the capture still holds. */
  discard(): Promise<void>;
}

/**
 * How many pages of memory came back while the transcription service ran something, as it counted
 * them: pages that the Mac had compressed or swapped out while nothing used them, and that were
 * used again. The first two are the service's own, the last two the Mac's, which counts for every
 * process. Each is null when the service does not give it (see the transcription service in the
 * README).
 */
export interface MemoryBroughtBack {
  /** The service's faults that needed I/O, which read from the swap file or from a file. */
  readonly processPageIns: number | null;
  /** The service's faults that needed none, which is how pages that the Mac decompressed return. */
  readonly processMinorFaults: number | null;
  /** The pages that the Mac swapped in. */
  readonly hostSwapIns: number | null;
  /** The pages that the Mac decompressed. */
  readonly hostDecompressions: number | null;
}

/**
 * How long a transcription request waited for the silent inference that the service was running as
 * the request came, how long that silent inference lasted, whether it failed, and what memory came
 * back while it ran. The service runs one between requests, about every half second, while a warm
 * period is open, and, unless it is started with idle inferences off, an idle one about every 30 s
 * while none is (see the transcription service in the README).
 */
export interface SilentInferenceWait {
  /** In milliseconds. 0 when the request came after the silent inference was over. */
  readonly waitedMs: number;
  /**
   * In milliseconds. The last silent inference that the service ran before it took the request,
   * from its start to its end, or to the failure when it failed.
   */
  readonly lastedMs: number;
  /** True when that silent inference failed, which ended the warm period that it ran in. */
  readonly failed: boolean;
  /** Null when the service gives none of the figures, as an older one does not. */
  readonly memoryBroughtBack: MemoryBroughtBack | null;
}

export type Transcription =
  | {
      readonly ok: true;
      readonly text: string;
      /**
       * Null for a service that tells of no silent inference, such as an older one, and when none
       * ran before this request. For a test to read: no part of the conversation does.
       */
      readonly silentInference: SilentInferenceWait | null;
      /**
       * What came back while the service took this request and transcribed it, which holds nothing
       * of the silent inference that the request waited for. Null when the service gives none of
       * the figures. For a test to read: no part of the conversation does.
       */
      readonly memoryBroughtBack: MemoryBroughtBack | null;
    }
  | { readonly ok: false; readonly error: string };

/** opened is false when the service has no warm periods, as a replacement service may not. */
export type WarmPeriod =
  { readonly ok: true; readonly opened: boolean } | { readonly ok: false; readonly error: string };

export interface Transcriber {
  /** Asks the service to keep its model fast until the next transcription, when it can. */
  keepWarm(): Promise<WarmPeriod>;
  transcribe(wav: Uint8Array, language: SessionLanguage): Promise<Transcription>;
}

/** A tool offered to the model, under a name that no other tool server uses. */
export interface ChatTool {
  readonly name: string;
  readonly description: string;
  /** The JSON Schema of its arguments. */
  readonly parameters: Readonly<Record<string, unknown>>;
}

/** A call the model asks for, with its arguments as the JSON text the model wrote. */
export interface ToolCall {
  readonly id: string;
  readonly name: string;
  readonly arguments: string;
}

/** One message of a chat with a language model. */
export type ChatMessage =
  | { readonly role: 'system' | 'user'; readonly content: string }
  | {
      readonly role: 'assistant';
      readonly content: string;
      /** The tools the model called in this message, whose results follow it. */
      readonly toolCalls: readonly ToolCall[];
    }
  | { readonly role: 'tool'; readonly toolCallId: string; readonly content: string };

/** The model's next message: its text, empty when it calls tools to answer first. */
export type ChatReply =
  | { readonly ok: true; readonly text: string; readonly toolCalls: readonly ToolCall[] }
  | { readonly ok: false; readonly error: string };

/** How much the model reasons before its next message: a little, or not at all. */
export type ReasoningEffort = 'low' | 'none';

/** A language model to chat with, such as Qwen behind an OpenAI-compatible API. */
export interface ChatModel {
  /**
   * Returns the assistant's next message after these ones, which may call the tools offered, or
   * a failure at once when the signal aborts the request.
   */
  complete(
    messages: readonly ChatMessage[],
    tools: readonly ChatTool[],
    reasoningEffort: ReasoningEffort,
    signal?: AbortSignal,
  ): Promise<ChatReply>;
}

/** A tool as its server describes it. */
export interface ToolDescription {
  readonly name: string;
  readonly description: string;
  /** The JSON Schema of its arguments. */
  readonly inputSchema: Readonly<Record<string, unknown>>;
  /** Whether its server says that it only reads, and changes nothing. */
  readonly readOnly: boolean;
}

export type ToolResult =
  { readonly ok: true; readonly content: string } | { readonly ok: false; readonly error: string };

/** What the caller of a tool asks of the call, besides its arguments. */
export interface ToolCallOptions {
  /** How long the call may take, in place of the time that its server gives a call. */
  readonly timeoutMs?: number;
}

/** A server of tools, such as Twake Calendar's MCP server. */
export interface ToolServer {
  /** Its name, such as twake-dav, which prefixes the names of its tools for the model. */
  readonly name: string;
  /** The tools it offered when it started. */
  readonly tools: readonly ToolDescription[];
  /** Runs one of its tools, and returns the result as text. */
  callTool(
    name: string,
    args: Readonly<Record<string, unknown>>,
    options?: ToolCallOptions,
  ): Promise<ToolResult>;
}

/** A call that the brain made to the language model during a turn. */
export interface ModelCall {
  /** From the request to the model's reply, or to its failure. */
  readonly durationMs: number;
}

/** A tool that the brain called during a turn. */
export interface ToolUse {
  /** The tool's name, as the model called it. */
  readonly tool: string;
  readonly durationMs: number;
  /** A refused call, to a tool not offered or with arguments that do not parse, ran nothing. */
  readonly outcome: 'succeeded' | 'failed' | 'refused';
}

/** How long a text is, in characters and in sentences. */
export interface TextLength {
  readonly characters: number;
  readonly sentences: number;
}

/**
 * The brain's answer, which is what Beni says, or why it has none, with the calls it made to the
 * language model and the tools it called on the way. An answer longer than Beni says tells how
 * much of the model's text was left out.
 */
export type Answer =
  | {
      readonly ok: true;
      readonly text: string;
      readonly leftOut: TextLength | null;
      readonly toolUses: readonly ToolUse[];
      readonly modelCalls: readonly ModelCall[];
    }
  | {
      readonly ok: false;
      readonly error: string;
      readonly toolUses: readonly ToolUse[];
      readonly modelCalls: readonly ModelCall[];
    };

/** A question of the session, and Beni's answer to it. */
export interface Exchange {
  readonly question: string;
  readonly answer: string;
}

/**
 * Told as the brain is about to run the first call of an allowed tool in a turn, with the source
 * that the tool reads. Telling cannot fail the brain's answer, so there is nothing to return.
 */
export type FirstReadListener = (source: SourceName) => void;

/** What the brain's caller asks of it with a question, besides the earlier exchanges. */
export interface AnswerOptions {
  /** Told before the first call that the brain runs, never for a call that it refuses. */
  readonly onFirstRead?: FirstReadListener;
  /** Aborts the brain's requests to the model, as when the turn that asked is over. */
  readonly signal?: AbortSignal;
}

/** What answers the presenter's questions, text in and text out, in the session's language. */
export interface Brain {
  /** Answers a question, in the light of the session's last exchanges, oldest first. */
  answer(question: string, history: readonly Exchange[], options?: AnswerOptions): Promise<Answer>;
  /**
   * Reads what its tools would read slowly after a pause, and drops it, so that the next answer
   * that needs it comes in time. A brain with nothing to warm has none.
   */
  keepWarm?(): Promise<Warmth>;
}

/** A voice's whole WAV, or why it could not give it. */
export type Synthesis =
  { readonly ok: true; readonly wav: Uint8Array } | { readonly ok: false; readonly error: string };

/** The next piece of a voice's WAV, the header first, or why the voice stopped, which ends it. */
export type SpeechPiece =
  | { readonly ok: true; readonly bytes: Uint8Array }
  | { readonly ok: false; readonly error: string };

export interface VoiceProvider {
  readonly name: string;
  /**
   * Gives the text's WAV in pieces, in order, as they come. The signal, if given, aborts the
   * request, which ends the pieces with a failure.
   */
  synthesize(
    text: string,
    language: SessionLanguage,
    signal?: AbortSignal,
  ): AsyncIterable<SpeechPiece>;
  /**
   * Asks the voice's service to stay fast for the next answer, as a server that runs on the Mac
   * slows down once idle. A voice with nothing to warm, such as a cloud API, has none. A voice whose
   * server says one text at a time holds a synthesis asked during the warm-up until it ends.
   */
  keepWarm?(): Promise<Warmth>;
}

/** Whether a service is warm for the next answer, or why it could not be warmed. */
export type Warmth = { readonly ok: true } | { readonly ok: false; readonly error: string };

export type Playback = { readonly ok: true } | { readonly ok: false; readonly error: string };

export interface Speaker {
  /** Starts playing a WAV that comes in pieces, the first of which holds its header. */
  start(): PlayingAudio;
}

/** A WAV that plays its pieces as they come, from a start that may be well before the first. */
export interface PlayingAudio {
  /**
   * Hands on the next piece, which the player keeps until it plays it, so there is nothing to wait
   * for: a failure to play shows in the result of finish.
   */
  write(piece: Uint8Array): void;
  /** Says that the WAV is whole, and resolves once all of it has played. */
  finish(): Promise<Playback>;
  /** Stops the playback where it is. The turn could do nothing with a failure to stop. */
  stop(): Promise<void>;
}

/** How a command to the robot's body went. */
export type BodyCommandResult =
  { readonly ok: true } | { readonly ok: false; readonly error: string };

/**
 * How a request to speak went: the robot's body took it and said the text, to its end or not, or
 * it refused.
 */
export type BodySayResult =
  | {
      readonly ok: true;
      /**
       * Whether the robot said all of the text. It did not when the speech was cut before its end,
       * as a newer speech, a cancel or the end of the intercom does.
       */
      readonly completed: boolean;
    }
  | { readonly ok: false; readonly error: string };

/**
 * The robot's speaker, as the Mac's is Beni's voice's way out: it turns the pieces of a WAV that
 * come into the frames that the robot plays, and sends them to the robot as they come. It is not the
 * Mac's Speaker, as the robot's speaker is taken from nebi-cockpit, which may refuse it, and as it
 * is the speech's own end, and not the speaker's, that says whether the robot said it all.
 */
export interface RobotSpeaker {
  /** Begins a speech, which sends nothing and asks nothing of the robot before it has its first frames. */
  start(): RobotSpeech;
}

/**
 * A speech that the robot says as its pieces come, the first of which holds the WAV's header. The
 * robot is asked for its speaker once the first frames are whole, and the frames go from the moment
 * that it hands it over: the first one sent is the point of no return, before which a speech has
 * said nothing and may fail without a trace. The robot then plays to the end of the frames sent,
 * which is the end that the speaker reckons; and when the voice falls behind, the speaker fills in
 * with frames of silence, at the same pace, so that this end stays right.
 */
export interface RobotSpeech {
  /**
   * Hands on the next piece, which the speaker keeps until it sends its frames, so there is nothing
   * to wait for: the robot refusing its speaker shows in the result of finish.
   */
  write(piece: Uint8Array): void;
  /**
   * Says that the WAV is whole, and resolves once the robot has said all of it, which is the end
   * that the speaker reckons, or why it could not: as when nebi-cockpit does not hand over the
   * robot's speaker, or when the audio is not one that the robot can say. A speech that was cut
   * before its end, as a stop, a newer speech or the end of the intercom does, is said, but not
   * completed.
   */
  finish(): Promise<BodySayResult>;
  /** Cuts the speech where it is, and resolves once the robot's talk is over. Never fails. */
  stop(): Promise<void>;
  /**
   * When the speaker sent the robot its first frame, on the clock that it shares with the
   * conversation, or null while it has sent none: the speech has said nothing until then, and the
   * time still counts after the speech ends.
   */
  readonly firstFrameAt: number | null;
}

export type LedColor = 'blue' | 'amber' | 'soft-white';

/** What the robot's LEDs show: a color, the robot's own animations, or nothing. */
export type LedState = LedColor | 'released' | 'off';

/**
 * The robot's body, through nebi-cockpit. It offers only what beni-voice may do with the robot:
 * speak, light its LEDs and pause its own voice wake-up, never move. While the robot is paused or
 * faulted, its LEDs show it: the body hands the eyes back to the robot if a color of Beni's is on
 * them as it finds the robot stopped, and the LED commands leave them alone until it is resumed,
 * but for the hand-back as beni-voice ends.
 */
export interface RobotBody {
  /**
   * Lights every LED in one color, which holds off the robot's own LED animations. A robot that
   * stands keeps its own eyes instead, whatever the color, as a color held on them flickers: the
   * body hands them back to it, and lights the color if the robot sits down while it is the newest
   * change. A robot whose posture is not known counts as one that sits.
   */
  lightLeds(color: LedColor): Promise<BodyCommandResult>;
  /** Hands the LEDs back to the robot's own animations, such as the one while Beni speaks. */
  releaseLeds(): Promise<BodyCommandResult>;
  /**
   * Hands the LEDs back to the robot's own animations as beni-voice ends, and leaves them its own:
   * what Beni asked before, and was held for the robot's resume or followed the robot's posture,
   * is never sent after it, and nor is a later LED command. It is made whatever the robot is, even
   * stopped, as the robot's own light is never hidden by a hand-back, and whatever came of the
   * session's abort, as nebi-cockpit goes on holding the last color once beni-voice has gone.
   */
  releaseLedsForGood(): Promise<BodyCommandResult>;
  /**
   * Turns every LED off, and keeps them off until the next LED command. A robot that stands keeps
   * its own eyes instead, as it does for a color.
   */
  turnLedsOff(): Promise<BodyCommandResult>;
  /**
   * Has Beni say the text, and resolves once it is said, or cut. The body renders the audio with
   * Conversation.renderSpeech, and sends it to the robot.
   */
  say(text: string): Promise<BodySayResult>;
  /** Silences Beni at once, whatever the robot is saying. */
  cancelSpeech(): Promise<BodyCommandResult>;
  /**
   * Readies the body at startup: turns its LEDs off, as Beni is idle, unless the robot is paused or
   * faulted, and checks that the robot can play Beni's voice, which, through nebi-cockpit, starts
   * the robot's intercom, and so its microphone, for a few seconds. As for any LED change, a robot
   * that stands keeps its own eyes. When the body is not ready, says why, and what the presenter
   * can do about it, in whole sentences.
   */
  prepare(): Promise<BodyCommandResult>;
  /**
   * Pauses the robot's own offline voice wake-up while beni-voice drives the robot, as the robot's
   * own assistant may answer to the same phrase as Beni (#159).
   */
  pauseOwnWakeUp(): Promise<BodyCommandResult>;
  /** Resumes the robot's own voice wake-up, as beni-voice lets the robot go. */
  resumeOwnWakeUp(): Promise<BodyCommandResult>;
}

/**
 * Where Beni speaks: on the Mac's speaker, or through the robot. The robot's body lights its LEDs
 * and pauses its wake-up, and says Beni's voice too, once the voice chain has rendered the whole of
 * each phrase. With a speaker of its own, the robot says the voice as it renders, as the Mac does,
 * and the body says nothing.
 */
export type OutputTarget =
  | { readonly kind: 'mac'; readonly speaker: Speaker }
  | { readonly kind: 'robot'; readonly body: RobotBody; readonly speaker?: RobotSpeaker };

export interface Display {
  /** Shows a turn event to the presenter. Showing cannot fail, so there is nothing to return. */
  show(event: TurnEvent): void;
}

export type LogFields = Readonly<Record<string, string | number | boolean | null>>;

/**
 * Structured logs carry metadata only: never transcripts, answers or audio. Logging cannot fail
 * a turn, so there is nothing to return.
 */
export interface Logger {
  info(event: string, fields?: LogFields): void;
  warn(event: string, fields?: LogFields): void;
  error(event: string, fields?: LogFields): void;
}
