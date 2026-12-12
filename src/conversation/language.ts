export const SESSION_LANGUAGES = ['fr', 'en'] as const;

export type SessionLanguage = (typeof SESSION_LANGUAGES)[number];

/** A voice for each session language, named as its provider names it. */
export type VoicesByLanguage = Readonly<Record<SessionLanguage, string>>;

/** The name of each session language, in the operator's terminal. */
export const LANGUAGE_NAMES: Readonly<Record<SessionLanguage, string>> = {
  fr: 'French',
  en: 'English',
};

export function toSessionLanguage(raw: string): SessionLanguage | null {
  return SESSION_LANGUAGES.find((language) => language === raw) ?? null;
}
