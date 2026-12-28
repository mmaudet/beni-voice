import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { makeGradiumVoice } from './adapters/gradium-voice.ts';
import {
  describeHowToAddKey,
  fetchKeychainSecret,
  GRADIUM_API_KEY_ITEM,
  type KeychainItem,
  type KeychainSecret,
} from './adapters/keychain.ts';
import {
  fetchPhononProblem,
  makePhononVoice,
  type PhononProblem,
  type PhononProblemKind,
  type PhononVoiceOptions,
} from './adapters/phonon-voice.ts';
import { makeSayVoice } from './adapters/say-voice.ts';
import type { SpeechLimits } from './adapters/speech-stream.ts';
import type { OutputSettings, VoiceProviderName, VoiceSettings } from './config.ts';
import type { SessionLanguage } from './conversation/language.ts';
import type { VoiceProvider } from './conversation/ports.ts';

// The voice chain that beni-voice speaks with, and the command that measures renders Beni's cue
// with: what each voice may take, what the presenter can do about a voice that is off, the chain
// itself, in the order of the settings, and how it starts.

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
 * For the robot only, whose body speaks once the whole audio of an answer is rendered. Gradium
 * renders three short sentences, Beni's longest answer, in about 6 s, and Phonon in about 2 s. The
 * voices of the chain also share one budget, which leaves the last one the time to speak (see the
 * conversation's ROBOT_SPEECH_BUDGET_MS). The robot's speaker says the audio as it comes, as the
 * Mac does, so with it the voices have no such limit (#150).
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

/**
 * What Phonon and Gradium may take. The robot's body speaks once the whole audio of an answer is
 * rendered, so the whole is limited; its speaker says the audio as it comes, as the Mac's does, so
 * with it, when the robot streaming is on, the voices take as long as they need.
 */
export function makeVoiceLimits(
  output: OutputSettings['kind'],
  robotStreaming = false,
): SpeechLimits {
  return {
    firstSamplesLimitMs: VOICE_FIRST_SAMPLES_LIMIT_MS,
    pieceGapLimitMs: VOICE_PIECE_GAP_LIMIT_MS,
    wholeLimitMs: output === 'robot' && !robotStreaming ? VOICE_ROBOT_LIMIT_MS : null,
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

/** What the start of the voice chain takes of the settings. */
export interface VoiceStartupSettings {
  readonly voices: VoiceSettings;
  readonly language: SessionLanguage;
  readonly output: Pick<OutputSettings, 'kind'>;
  /** Whether the robot's speaker says the voices as they render; off when absent. */
  readonly robotStreaming?: boolean;
}

/** What the start of the voice chain asks of the outside, which a test replaces. */
export interface VoiceStartupPorts {
  /** Reads the key of an item of the Keychain. */
  readonly fetchKey: (item: KeychainItem, signal: AbortSignal) => Promise<KeychainSecret>;
  /** Tells why Phonon cannot speak in the session, or null when it can. */
  readonly fetchPhononProblem: (
    options: PhononVoiceOptions,
    language: SessionLanguage,
  ) => Promise<PhononProblem | null>;
  /** Tells the presenter of a voice that is off. */
  readonly tell: (notice: string) => void;
  /** Makes the folder that the voice that says writes its audio in. */
  readonly makeTempDir: () => string;
}

const STARTUP_PORTS: VoiceStartupPorts = {
  fetchKey: (item, signal) => fetchKeychainSecret(item, signal),
  fetchPhononProblem,
  tell: (notice) => {
    process.stderr.write(notice);
  },
  // The voice that says needs a file, which it deletes right after it has rendered: the folder goes
  // at the exit.
  makeTempDir: () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'beni-voice-'));
    process.on('exit', () => {
      rmSync(tempDir, { recursive: true, force: true });
    });
    return tempDir;
  },
};

/** The voice chain that started, and what the presenter can do about the voices that are off. */
export interface StartedVoices {
  readonly voices: VoiceProvider[];
  /** How to bring back each voice of the order that is off, Gradium's first, as its notice says. */
  readonly remedies: string[];
}

/**
 * Starts the voice chain as beni-voice starts it, and as the command that measures does: Gradium's
 * key is read from the Keychain, Phonon is checked, and the chain is made in the order of the
 * settings, with the voices that are off left out, each of which the presenter is told of with how
 * to bring it back. Returns null once the signal has aborted, with nothing more told: whoever quits
 * has no need of the voices.
 */
export async function startVoices(
  settings: VoiceStartupSettings,
  signal: AbortSignal,
  ports: VoiceStartupPorts = STARTUP_PORTS,
): Promise<StartedVoices | null> {
  const { voices: voiceSettings } = settings;
  // A call, as the signal comes while the startup awaits, which a check of the flag would not see.
  const hasQuit = (): boolean => signal.aborted;
  const remedies: string[] = [];
  const gradiumKey = voiceSettings.order.includes('gradium')
    ? await ports.fetchKey(GRADIUM_API_KEY_ITEM, signal)
    : null;
  if (hasQuit()) {
    return null;
  }
  if (gradiumKey !== null && !gradiumKey.ok) {
    const fix = describeHowToAddKey(GRADIUM_API_KEY_ITEM);
    ports.tell(
      `Gradium is off, as its key could not be read from the Keychain: ${gradiumKey.error}\n${fix}\n`,
    );
    remedies.push(`Gradium: ${fix}`);
  }
  const limits = makeVoiceLimits(settings.output.kind, settings.robotStreaming);
  const phononOptions: PhononVoiceOptions = {
    url: voiceSettings.phononUrl,
    voices: voiceSettings.phonon,
    limits,
    signal,
  };
  const phononProblem = voiceSettings.order.includes('phonon')
    ? await ports.fetchPhononProblem(phononOptions, settings.language)
    : null;
  if (hasQuit()) {
    return null;
  }
  if (phononProblem !== null) {
    const fix = PHONON_FIXES[phononProblem.kind];
    ports.tell(`Phonon is off, as ${phononProblem.reason}.\n${fix}\n`);
    remedies.push(`Phonon: ${fix}`);
  }
  const voices = makeVoices(voiceSettings, {
    phonon: phononProblem === null ? phononOptions : null,
    gradiumKey: gradiumKey?.ok ? gradiumKey.secret : null,
    limits,
    tempDir: ports.makeTempDir(),
    signal,
  });
  return { voices, remedies };
}
