import { randomUUID } from 'node:crypto';
import { readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';

import type { SessionLanguage, VoicesByLanguage } from '../conversation/language.ts';
import type { SpeechPiece, VoiceProvider } from '../conversation/ports.ts';
import { describeError } from '../errors.ts';
import { runProcess } from './processes.ts';
import { makeRequestSignal } from './abort-signals.ts';

export interface SayVoiceOptions {
  /** The installed macOS voice for each session language, such as Thomas in French. */
  readonly voices: VoicesByLanguage;
  /** A private directory for the one file say needs; each file is deleted right after use. */
  readonly tempDir: string;
  /** The sample rate of the WAV, in hertz: 22,050 by default, as the voices play it. */
  readonly sampleRate?: number;
  /** Aborting it stops any synthesis. */
  readonly signal: AbortSignal;
}

const DEFAULT_SAMPLE_RATE = 22_050;

/** Synthesizes WAV with macOS say, which can only write audio to a file. */
export function makeSayVoice(options: SayVoiceOptions): VoiceProvider {
  return {
    name: 'say',
    async *synthesize(
      text: string,
      language: SessionLanguage,
      signal?: AbortSignal,
    ): AsyncGenerator<SpeechPiece> {
      yield await fetchWavFromSay(
        text,
        language,
        options,
        makeRequestSignal(options.signal, signal),
      );
    },
  };
}

/** Has say write the text's WAV to a file, and reads it back; the file is gone when it returns. */
async function fetchWavFromSay(
  text: string,
  language: SessionLanguage,
  options: SayVoiceOptions,
  signal: AbortSignal,
): Promise<SpeechPiece> {
  const file = join(options.tempDir, `${randomUUID()}.wav`);
  const sampleRate = options.sampleRate ?? DEFAULT_SAMPLE_RATE;
  try {
    const said = await runProcess(
      'say',
      [
        ...['-v', options.voices[language], '-o', file],
        ...['--file-format=WAVE', `--data-format=LEI16@${String(sampleRate)}`, '-f', '-'],
      ],
      { input: text, signal },
    );
    if (!said.ok) {
      return { ok: false, error: said.error };
    }
    return { ok: true, bytes: await readFile(file) };
  } catch (error: unknown) {
    return { ok: false, error: describeError(error) };
  } finally {
    await rm(file, { force: true });
  }
}

/** Where System Settings adds a voice for say, as the path through its panes. */
export const MANAGE_VOICES_PATH =
  'System Settings > Accessibility > Spoken Content > System voice > Manage Voices';

/** The voices that say lacks, or why it could not list its voices to tell. */
export type MissingSayVoices =
  | { readonly ok: true; readonly missing: readonly string[] }
  | { readonly ok: false; readonly error: string };

/**
 * Finds which of the voices say lacks. say falls back to the default voice without any error when
 * the one asked for is missing, so its list of voices is the only way to know. A say that cannot
 * list them tells nothing of the voices, so that is an error, not a list of missing voices.
 */
export async function findMissingSayVoices(
  voices: readonly string[],
  signal: AbortSignal,
): Promise<MissingSayVoices> {
  const listed = await runProcess('say', ['-v', '?'], { signal });
  if (!listed.ok) {
    return listed;
  }
  // Lines look like "Thomas (Français (France)) fr_FR    # Bonjour…", with a localized suffix.
  const installed = listed.stdout
    .toString()
    .split('\n')
    .map((line) => /^(.+?)\s+[a-z]{2,3}_\w+\s+#/u.exec(line)?.[1] ?? '');
  const missing = voices.filter(
    (voice) => !installed.some((name) => name === voice || name.startsWith(`${voice} (`)),
  );
  return { ok: true, missing };
}

/** Tells whether a say voice is installed, which it is not when say cannot list its voices. */
export async function hasSayVoice(voice: string, signal: AbortSignal): Promise<boolean> {
  const found = await findMissingSayVoices([voice], signal);
  return found.ok && found.missing.length === 0;
}
