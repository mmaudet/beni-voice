import type { SessionLanguage } from './language.ts';

export interface SpokenMessages {
  readonly notUnderstood: string;
}

export const SPOKEN_MESSAGES: Readonly<Record<SessionLanguage, SpokenMessages>> = {
  fr: { notUnderstood: "Désolé, je n'ai pas compris. Pouvez-vous répéter ?" },
  en: { notUnderstood: "Sorry, I didn't catch that. Could you say it again?" },
};
