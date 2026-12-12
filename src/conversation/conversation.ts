import { describeError } from '../errors.ts';
import type { SessionLanguage } from './language.ts';
import { SPOKEN_MESSAGES } from './messages.ts';
import type {
  Clock,
  Display,
  Logger,
  OutputTarget,
  Phase,
  Recorder,
  Recording,
  Stage,
  Transcriber,
  TurnEvent,
  TurnTimings,
  VoiceProvider,
} from './ports.ts';

export interface ConversationPorts {
  readonly clock: Clock;
  readonly recorder: Recorder;
  readonly transcriber: Transcriber;
  /** The voice provider chain, tried in order. */
  readonly voices: readonly VoiceProvider[];
  readonly output: OutputTarget;
  readonly display: Display;
  readonly logger: Logger;
}

export interface ConversationSettings {
  readonly language: SessionLanguage;
}

const NEXT_PHASES: Readonly<Record<Phase, readonly Phase[]>> = {
  idle: ['opening'],
  opening: ['listening', 'idle'],
  listening: ['transcribing'],
  transcribing: ['speaking'],
  speaking: ['idle'],
};

interface Heard {
  readonly text: string;
  readonly transcriptionMs: number | null;
}

interface Spoken {
  readonly synthesisMs: number | null;
  readonly firstAudioAt: number | null;
}

export class Conversation {
  readonly #ports: ConversationPorts;
  readonly #settings: ConversationSettings;
  #phase: Phase = 'idle';
  #recording: Recording | null = null;
  #listeningSince = 0;
  #closed = false;

  constructor(ports: ConversationPorts, settings: ConversationSettings) {
    this.#ports = ports;
    this.#settings = settings;
  }

  /**
   * The presenter pressed the talk key: start listening when idle, or end the question and
   * answer it when listening. Outcomes are shown on the display, so there is nothing to return.
   */
  async pushToTalk(): Promise<void> {
    if (this.#closed) {
      return;
    }
    if (this.#phase === 'idle') {
      await this.#startListening();
    } else if (this.#phase === 'listening') {
      await this.#answerTheQuestion();
    }
  }

  /** Stops listening and drops the question, for a clean exit. The audio is simply gone. */
  async shutdown(): Promise<void> {
    this.#closed = true;
    const recording = this.#recording;
    this.#recording = null;
    await recording?.discard();
  }

  async #startListening(): Promise<void> {
    this.#enter('opening');
    const started = await this.#ports.recorder.start();
    if (!started.ok) {
      this.#reportProblem('recording', started.error);
      this.#enter('idle');
      return;
    }
    if (this.#closed) {
      await started.recording.discard();
      return;
    }
    this.#recording = started.recording;
    this.#listeningSince = this.#ports.clock.now();
    this.#keepTranscriptionWarmAndForget();
    this.#enter('listening');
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

  async #answerTheQuestion(): Promise<void> {
    const recording = this.#recording;
    if (recording === null) {
      return;
    }
    this.#recording = null;
    const endOfQuestion = this.#ports.clock.now();
    this.#enter('transcribing');
    const heard = await this.#transcribe(recording);
    this.#show({ type: 'heard', text: heard.text });
    const understood = hasWords(heard.text);
    const answer = understood ? heard.text : SPOKEN_MESSAGES[this.#settings.language].notUnderstood;
    this.#show({ type: 'answer', text: answer });
    this.#enter('speaking');
    const spoken = await this.#speak(answer);
    const timings: TurnTimings = {
      recordingMs: computeDurationMs(this.#listeningSince, endOfQuestion),
      transcriptionMs: heard.transcriptionMs,
      synthesisMs: spoken.synthesisMs,
      firstAudioMs:
        spoken.firstAudioAt === null ? null : computeDurationMs(endOfQuestion, spoken.firstAudioAt),
    };
    this.#show({ type: 'timings', timings });
    this.#ports.logger.info('turn', {
      outcome: understood ? 'echoed' : 'not-understood',
      ...timings,
    });
    this.#enter('idle');
  }

  /** Returns what Beni heard, empty when the question could not be transcribed. */
  async #transcribe(recording: Recording): Promise<Heard> {
    const audio = await recording.stop();
    if (!audio.ok) {
      this.#reportProblem('recording', audio.error);
      return { text: '', transcriptionMs: null };
    }
    const started = this.#ports.clock.now();
    const transcription = await this.#ports.transcriber.transcribe(
      audio.wav,
      this.#settings.language,
    );
    const transcriptionMs = computeDurationMs(started, this.#ports.clock.now());
    if (!transcription.ok) {
      this.#reportProblem('transcription', transcription.error);
      return { text: '', transcriptionMs };
    }
    return { text: transcription.text.trim(), transcriptionMs };
  }

  /** Synthesizes the answer and plays it; with no voice left, the answer stays in the terminal. */
  async #speak(text: string): Promise<Spoken> {
    const started = this.#ports.clock.now();
    const wav = await this.#synthesize(text);
    if (wav === null) {
      return { synthesisMs: null, firstAudioAt: null };
    }
    const firstAudioAt = this.#ports.clock.now();
    const synthesisMs = computeDurationMs(started, firstAudioAt);
    const playback = await this.#ports.output.speaker.play(wav);
    if (!playback.ok) {
      this.#reportProblem('playback', playback.error);
      return { synthesisMs, firstAudioAt: null };
    }
    return { synthesisMs, firstAudioAt };
  }

  /** Tries each voice of the chain in order; null when none could speak, after showing why. */
  async #synthesize(text: string): Promise<Uint8Array | null> {
    for (const voice of this.#ports.voices) {
      const speech = await voice.synthesize(text, this.#settings.language);
      if (speech.ok) {
        return speech.wav;
      }
      this.#reportProblem('synthesis', `${voice.name}: ${speech.error}`);
    }
    return null;
  }

  /** Moves the turn to its next phase. An impossible move is a bug, so it throws. */
  #enter(phase: Phase): void {
    if (!NEXT_PHASES[this.#phase].includes(phase)) {
      throw new Error(`A turn cannot go from ${this.#phase} to ${phase}`);
    }
    this.#phase = phase;
    this.#show({ type: 'phase', phase });
    this.#ports.logger.info('phase', { phase });
  }

  /** Shows and logs a problem with a stage; the turn goes on, so there is nothing to return. */
  #reportProblem(stage: Stage, message: string): void {
    this.#show({ type: 'problem', stage, message });
    this.#ports.logger.warn('problem', { stage, message });
  }

  #show(event: TurnEvent): void {
    this.#ports.display.show(event);
  }
}

/** The time between two clock readings, in whole milliseconds. */
function computeDurationMs(from: number, to: number): number {
  return Math.round(to - from);
}

function hasWords(text: string): boolean {
  return /[\p{L}\p{N}]/u.test(text);
}
