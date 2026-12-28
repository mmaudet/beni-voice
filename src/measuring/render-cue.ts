import { SPOKEN_MESSAGES } from '../conversation/messages.ts';
import { renderPhrase } from '../conversation/speech.ts';
import { describeNoVoiceLeft, type RenderOptions } from './render-options.ts';

/** Beni's listening cue as the command that measures says it: its text, and the audio of a voice. */
export interface RenderedCue {
  /** The text that Beni says as its cue, in the session language, as the conversation has it. */
  readonly text: string;
  /** The audio that the voice rendered, which the output plays in one piece. */
  readonly wav: Uint8Array;
  /** The name of the voice of the chain that rendered it. */
  readonly voice: string;
}

/** The cue rendered, or why the command that measures it refuses to run. */
export type CueRendering =
  { readonly ok: true; readonly cue: RenderedCue } | { readonly ok: false; readonly error: string };

/**
 * Renders the cue that Beni says after "Hé Beni", with the first voice of the chain that can, as the
 * conversation renders it at its startup, and keeps it in memory for the command's run. The command
 * renders it before it starts anything, so that it refuses, with the voices' reasons, having touched
 * nothing.
 */
export async function renderListeningCue({
  voices,
  remedies,
  language,
}: RenderOptions): Promise<CueRendering> {
  if (voices.length === 0) {
    return { ok: false, error: describeNoVoiceLeft('the listening cue', remedies) };
  }
  const text = SPOKEN_MESSAGES[language].listeningCue;
  const rendered = await renderPhrase(voices, text, language);
  return rendered.ok
    ? { ok: true, cue: { text, wav: rendered.wav, voice: rendered.voice } }
    : { ok: false, error: `No voice could render the listening cue: ${rendered.error}` };
}
