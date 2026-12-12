import type { SessionLanguage } from './language.ts';

export type Phase = 'idle' | 'opening' | 'listening' | 'transcribing' | 'speaking';

export type Stage = 'recording' | 'transcription' | 'synthesis' | 'playback';

export interface TurnTimings {
  readonly recordingMs: number;
  readonly transcriptionMs: number | null;
  readonly synthesisMs: number | null;
  /**
   * From the end of the recording to the moment the answer's audio is handed to the speaker;
   * null when nothing was played.
   */
  readonly firstAudioMs: number | null;
}

export type TurnEvent =
  | { readonly type: 'phase'; readonly phase: Phase }
  | { readonly type: 'heard'; readonly text: string }
  | { readonly type: 'answer'; readonly text: string }
  | { readonly type: 'timings'; readonly timings: TurnTimings }
  | { readonly type: 'problem'; readonly stage: Stage; readonly message: string };

/** A monotonic clock, in milliseconds. */
export interface Clock {
  now(): number;
}

export type RecorderStart =
  | { readonly ok: true; readonly recording: Recording }
  | { readonly ok: false; readonly error: string };

export interface Recorder {
  /** Starts capturing the microphone, and resolves once audio is flowing. */
  start(): Promise<RecorderStart>;
}

export type RecordedAudio =
  { readonly ok: true; readonly wav: Uint8Array } | { readonly ok: false; readonly error: string };

export interface Recording {
  /** Stops capturing and returns the audio as 16 kHz mono 16-bit WAV. */
  stop(): Promise<RecordedAudio>;
  /** Stops capturing and drops the audio, so there is nothing to return. */
  discard(): Promise<void>;
}

export type Transcription =
  { readonly ok: true; readonly text: string } | { readonly ok: false; readonly error: string };

/** opened is false when the service has no warm periods, as a replacement service may not. */
export type WarmPeriod =
  { readonly ok: true; readonly opened: boolean } | { readonly ok: false; readonly error: string };

export interface Transcriber {
  /** Asks the service to keep its model fast until the next transcription, when it can. */
  keepWarm(): Promise<WarmPeriod>;
  transcribe(wav: Uint8Array, language: SessionLanguage): Promise<Transcription>;
}

export type Synthesis =
  { readonly ok: true; readonly wav: Uint8Array } | { readonly ok: false; readonly error: string };

export interface VoiceProvider {
  readonly name: string;
  synthesize(text: string, language: SessionLanguage): Promise<Synthesis>;
}

export type Playback = { readonly ok: true } | { readonly ok: false; readonly error: string };

export interface Speaker {
  /** Plays WAV audio and resolves once it has played. */
  play(wav: Uint8Array): Promise<Playback>;
}

/** Where Beni speaks. */
export interface OutputTarget {
  readonly kind: 'mac';
  readonly speaker: Speaker;
}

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
}
