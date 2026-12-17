import {
  type AudioFrame,
  FRAME_SAMPLES,
  FrameCutter,
  MICROPHONE_SAMPLE_RATE,
} from '../audio/frames.ts';
import { findWavPcm } from '../audio/wav.ts';
import type { SessionLanguage } from '../conversation/language.ts';
import type { VoiceProvider } from '../conversation/ports.ts';
import { gatherSpeech } from '../conversation/speech.ts';
import { ensureFullStop, joinInEnglish } from '../text.ts';
import { findMissingSayVoices, MANAGE_VOICES_PATH } from './say-voice.ts';

// What the tests of the detectors share to hear speech: what say speaks, as the microphone's frames.

/** A second of silence, in whole frames. */
export const SECOND_FRAMES = 32;

/**
 * Why the tests that need these macOS voices cannot run on this machine, or null when they can. A
 * say that lacks a voice speaks with its default one, without telling.
 */
export async function findSpeechSkipReason(voices: readonly string[]): Promise<string | null> {
  const found = await findMissingSayVoices(voices, new AbortController().signal);
  if (!found.ok) {
    return `say could not list its voices: ${ensureFullStop(found.error)}`;
  }
  if (found.missing.length === 0) {
    return null;
  }
  return `Missing macOS voices: ${joinInEnglish(found.missing)}. Add them in ${MANAGE_VOICES_PATH}.`;
}

/** The microphone's frames of what say speaks. */
export async function sayFrames(
  voice: VoiceProvider,
  language: SessionLanguage,
  text: string,
): Promise<AudioFrame[]> {
  const said = await gatherSpeech(voice.synthesize(text, language));
  if (!said.ok) {
    throw new Error(said.error);
  }
  const pcm = findWavPcm(said.wav, MICROPHONE_SAMPLE_RATE);
  if (pcm === null) {
    throw new Error('say did not write 16 kHz mono 16-bit samples');
  }
  const cutter = new FrameCutter();
  return [...cutter.push(pcm), ...cutter.flush()];
}

/** What say spoke for the text, which the test had it speak beforehand. */
export function getSpoken(
  spoken: ReadonlyMap<string, readonly AudioFrame[]>,
  text: string,
): readonly AudioFrame[] {
  const frames = spoken.get(text);
  if (frames === undefined) {
    throw new Error(`nobody said ${text}`);
  }
  return frames;
}

/** As many frames of digital silence as asked. */
export function silence(frames: number): AudioFrame[] {
  return Array.from({ length: frames }, () => new Int16Array(FRAME_SAMPLES));
}
