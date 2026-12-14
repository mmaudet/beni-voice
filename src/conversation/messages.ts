import type { SessionLanguage } from './language.ts';
import type { ReadService } from './ports.ts';

export interface SpokenMessages {
  readonly notUnderstood: string;
  /** When the brain could not answer. */
  readonly apology: string;
  /** What Beni says as the brain starts to read each Twake service, before the answer. */
  readonly acknowledgements: Readonly<Record<ReadService, string>>;
}

export const SPOKEN_MESSAGES: Readonly<Record<SessionLanguage, SpokenMessages>> = {
  fr: {
    notUnderstood: "Désolé, je n'ai pas compris. Pouvez-vous répéter ?",
    apology: 'Désolé, je ne peux pas vous répondre pour le moment.',
    acknowledgements: {
      calendar: 'Je regarde votre agenda.',
      mail: 'Je regarde vos mails.',
      chat: 'Je regarde le chat.',
    },
  },
  en: {
    notUnderstood: "Sorry, I didn't catch that. Could you say it again?",
    apology: "Sorry, I can't answer right now.",
    acknowledgements: {
      calendar: 'Let me check your calendar.',
      mail: 'Let me check your mail.',
      chat: 'Let me check the chat.',
    },
  },
};
