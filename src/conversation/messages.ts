import type { SessionLanguage } from './language.ts';

export interface SpokenMessages {
  readonly notUnderstood: string;
  /** When the brain could not answer. */
  readonly apology: string;
  /**
   * What Beni says after "Hé Beni" when nobody goes on speaking, to tell that it listens. It is
   * rendered at startup, and does not name Beni, so that its own voice never wakes the detector.
   */
  readonly listeningCue: string;
}

export const SPOKEN_MESSAGES: Readonly<Record<SessionLanguage, SpokenMessages>> = {
  fr: {
    notUnderstood: "Désolé, je n'ai pas compris. Pouvez-vous répéter ?",
    apology: 'Désolé, je ne peux pas vous répondre pour le moment.',
    listeningCue: "Je t'écoute.",
  },
  en: {
    notUnderstood: "Sorry, I didn't catch that. Could you say it again?",
    apology: "Sorry, I can't answer right now.",
    listeningCue: "I'm listening.",
  },
};
