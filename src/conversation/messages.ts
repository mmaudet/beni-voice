import type { SessionLanguage } from './language.ts';

export interface SpokenMessages {
  readonly notUnderstood: string;
  /** When the brain could not answer. */
  readonly apology: string;
}

export const SPOKEN_MESSAGES: Readonly<Record<SessionLanguage, SpokenMessages>> = {
  fr: {
    notUnderstood: "Désolé, je n'ai pas compris. Pouvez-vous répéter ?",
    apology: 'Désolé, je ne peux pas vous répondre pour le moment.',
  },
  en: {
    notUnderstood: "Sorry, I didn't catch that. Could you say it again?",
    apology: "Sorry, I can't answer right now.",
  },
};
