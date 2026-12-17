import { existsSync } from 'node:fs';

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
import { WAKE_WORD_MODEL_PATH } from './livekit-wake-word.ts';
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

/**
 * Why the tests that need the wake word model and these voices cannot run on this machine, or null
 * when they can. The model is trained, not fetched, so a checkout that has not trained it has none.
 */
export async function findWakeWordSkipReason(voices: readonly string[]): Promise<string | null> {
  if (!existsSync(WAKE_WORD_MODEL_PATH)) {
    return `The model is missing at ${WAKE_WORD_MODEL_PATH}. Train it with: npm run wake-word-model.`;
  }
  return findSpeechSkipReason(voices);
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
  return cutIntoFrames(pcm);
}

/** The microphone's frames of the samples, the last one padded with zeros if it falls short. */
export function cutIntoFrames(pcm: Uint8Array): AudioFrame[] {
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
