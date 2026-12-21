import { makeGradiumVoice } from './adapters/gradium-voice.ts';
import {
  makePhononVoice,
  type PhononProblemKind,
  type PhononVoiceOptions,
} from './adapters/phonon-voice.ts';
import { makeSayVoice } from './adapters/say-voice.ts';
import type { SpeechLimits } from './adapters/speech-stream.ts';
import type { OutputSettings, VoiceProviderName, VoiceSettings } from './config.ts';
import type { VoiceProvider } from './conversation/ports.ts';

// The voice chain that beni-voice speaks with, and the command that measures renders Beni's cue
// with: what each voice may take, what the presenter can do about a voice that is off, and the
// chain itself, in the order of the settings.

/**
 * Phonon's and Gradium's first samples come about 0.1 s after the request; past this, the next
 * voice speaks.
 */
const VOICE_FIRST_SAMPLES_LIMIT_MS = 2_000;
/**
 * Gradium then sends its audio about twice as fast as Beni speaks it, and Phonon faster still. For
 * the robot, the conversation keeps this gap in the reserve of the last voice of the chain.
 */
const VOICE_PIECE_GAP_LIMIT_MS = 2_000;
/**
 * For the robot only, which speaks once the whole audio of an answer is rendered. Gradium renders
 * three short sentences, Beni's longest answer, in about 6 s, and Phonon in about 2 s. The voices
 * of the chain also share one budget, which leaves the last one the time to speak (see the
 * conversation's ROBOT_SPEECH_BUDGET_MS).
 */
const VOICE_ROBOT_LIMIT_MS = 10_000;

/** What the presenter can do about each thing that keeps Phonon from speaking. */
export const PHONON_FIXES: Readonly<Record<PhononProblemKind, string>> = {
  language:
    'Leave Phonon out of voices.order for sessions in another language than French, as with: ' +
    'BENI_VOICES=gradium,say',
  'no answer':
    'Start it with: scripts/phonon.sh start, or, if it hangs, start it again with: ' +
    'scripts/phonon.sh stop, then scripts/phonon.sh start',
  'not phonon': "Stop what listens there, and start Phonon's server with: scripts/phonon.sh start",
  'cannot speak':
    "Check voices.phonon.fr, or BENI_PHONON_VOICE_FR, against the server's voices, or start the " +
    'server again with: scripts/phonon.sh stop, then scripts/phonon.sh start',
};

/** What Phonon and Gradium may take; the robot speaks once the whole audio of an answer is rendered. */
export function makeVoiceLimits(output: OutputSettings['kind']): SpeechLimits {
  return {
    firstSamplesLimitMs: VOICE_FIRST_SAMPLES_LIMIT_MS,
    pieceGapLimitMs: VOICE_PIECE_GAP_LIMIT_MS,
    wholeLimitMs: output === 'robot' ? VOICE_ROBOT_LIMIT_MS : null,
  };
}

export interface VoiceDependencies {
  /** Phonon's options, or null to leave Phonon out of the chain, as when it cannot speak. */
  readonly phonon: PhononVoiceOptions | null;
  /** Gradium's key, or null to leave Gradium out of the chain. */
  readonly gradiumKey: string | null;
  readonly limits: SpeechLimits;
  readonly tempDir: string;
  readonly signal: AbortSignal;
}

/** The voice chain, in the order of the settings. */
export function makeVoices(
  settings: VoiceSettings,
  dependencies: VoiceDependencies,
): VoiceProvider[] {
  const { phonon, gradiumKey, limits, tempDir, signal } = dependencies;
  const makers: Record<VoiceProviderName, () => VoiceProvider | null> = {
    phonon: () => (phonon === null ? null : makePhononVoice(phonon)),
    gradium: () =>
      gradiumKey === null
        ? null
        : makeGradiumVoice({
            url: settings.gradiumUrl,
            apiKey: gradiumKey,
            voices: settings.gradium,
            limits,
            signal,
          }),
    say: () => makeSayVoice({ voices: settings.say, tempDir, signal }),
  };
  return settings.order.flatMap((provider) => {
    const voice = makers[provider]();
    return voice === null ? [] : [voice];
  });
}
