import type { SessionLanguage } from '../conversation/language.ts';
import type { VoiceProvider } from '../conversation/ports.ts';
import { renderPhrase } from '../conversation/speech.ts';
import { ANSWER_TEXTS } from './answer-texts.ts';

/** One of Beni's long answers as the command that measures says it: its text, and the audio of a voice. */
export interface RenderedAnswer {
  /** The text of the answer, as the set holds it, which the body's speech is asked for. */
  readonly text: string;
  /** The audio that the voice rendered, which the output plays in one piece. */
  readonly wav: Uint8Array;
}

/** The set of answers, rendered: in the order of the set, and the voices that rendered them. */
export interface RenderedAnswers {
  readonly answers: readonly RenderedAnswer[];
  /** The names of the voices of the chain that rendered them, each once, in the order they were first used. */
  readonly voices: readonly string[];
}

/** The answers rendered, or why the command that measures them refuses to run. */
export type AnswersRendering =
  | { readonly ok: true; readonly rendered: RenderedAnswers }
  | { readonly ok: false; readonly error: string };

export interface AnswersOptions {
  /** The voice chain, as beni-voice speaks with it: those that are left, in the order of the settings. */
  readonly voices: readonly VoiceProvider[];
  /** How to bring back each voice of the order that is off, as the startup of the chain says it. */
  readonly remedies: readonly string[];
  readonly language: SessionLanguage;
}

/**
 * Renders the fixed set of long answers of the session language, one after the other, each with the
 * first voice of the chain that can, as the conversation renders what it says, and keeps the audio
 * in memory for the command's run. The command renders them before it starts anything, so that it
 * refuses, with the voices' reasons, having touched nothing, and the model is not asked: the answers
 * are the set's, whatever the model would say.
 */
export async function renderAnswers({
  voices,
  remedies,
  language,
}: AnswersOptions): Promise<AnswersRendering> {
  if (voices.length === 0) {
    const how = 'Bring one back, or add "say" to voices.order in beni-voice.config.json';
    return {
      ok: false,
      error:
        `No voice is left to render the answers with. ${how}` +
        (remedies.length === 0 ? '.' : `:\n${remedies.map((remedy) => `- ${remedy}`).join('\n')}`),
    };
  }
  const texts = ANSWER_TEXTS[language];
  const answers: RenderedAnswer[] = [];
  const used = new Set<string>();
  for (const [index, text] of texts.entries()) {
    const rendered = await renderPhrase(voices, text, language);
    if (!rendered.ok) {
      return {
        ok: false,
        error:
          `No voice could render the answer ${String(index + 1)} of ${String(texts.length)}: ` +
          rendered.error,
      };
    }
    answers.push({ text, wav: rendered.wav });
    used.add(rendered.voice);
  }
  return { ok: true, rendered: { answers, voices: [...used] } };
}
