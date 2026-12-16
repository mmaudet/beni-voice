import type { SessionLanguage } from './language.ts';
import type { WallTime } from './ports.ts';

/** The locale that writes the date for each session language; English is American English. */
const LOCALES: Readonly<Record<SessionLanguage, string>> = { fr: 'fr', en: 'en-US' };

/**
 * The words of the line in each session language, around the date and the time, which come already
 * written as that language reads them, and the place.
 */
const CONTEXT_LINE_TEMPLATES: Readonly<
  Record<SessionLanguage, (date: string, time: string, place: string) => string>
> = {
  fr: (date, time, place) =>
    `Nous sommes le ${date} et il est ${time} ; la ville par défaut de la personne est ${place}.`,
  en: (date, time, place) =>
    `Today is ${date}, and the time is ${time}; the person's default city is ${place}.`,
};

/**
 * The first line of the system message: the weekday and the date, the time in the clock's time
 * zone, and the presenter's default city, in the session language. The model has no clock, so it
 * answers "Quel jour sommes-nous ?" from this line, and takes "demain" for the day after it. The
 * time is on 24 hours in both languages: some versions of ICU put a no-break space before "PM",
 * which would make the line differ from one machine to the next.
 */
export function computeContextLine(
  language: SessionLanguage,
  wallTime: WallTime,
  place: string,
): string {
  const { moment, timeZone } = wallTime;
  const locale = LOCALES[language];
  const date = new Intl.DateTimeFormat(locale, {
    timeZone,
    weekday: 'long',
    day: 'numeric',
    month: 'long',
    year: 'numeric',
  }).format(moment);
  const time = new Intl.DateTimeFormat(locale, {
    timeZone,
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).format(moment);
  return CONTEXT_LINE_TEMPLATES[language](date, time, place);
}
