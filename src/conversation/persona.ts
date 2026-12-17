import { joinInEnglish } from '../text.ts';
import type { SessionLanguage } from './language.ts';
import {
  type EnglishPersonaPart,
  type FrenchPersonaPart,
  type PersonaLine,
  selectSources,
  type SourceFacts,
  type SourceName,
} from './sources.ts';

/** The lines of the system message that come before and after what the sources add. */
interface PersonaBase {
  /**
   * Who Beni is and how it speaks. Beni says its name only to say who it is, as a voice that says
   * it can wake the wake word detector: in the full training run, Beni's own answers woke it in 17
   * of the 107 that said "Beni", and in none of the 168 that did not.
   */
  readonly opening: readonly string[];
  /** What Beni does when it cannot answer. */
  readonly closing: readonly string[];
}

const PERSONA_BASES: Readonly<Record<SessionLanguage, PersonaBase>> = {
  fr: {
    opening: [
      'Vous êtes Beni, un assistant vocal. Vous parlez à voix haute avec la personne en face de vous.',
      'Ne dites pas votre nom, sauf quand vous dites qui vous êtes, par exemple si on vous demande « Qui êtes-vous ? ».',
      'Répondez en français, en une à trois phrases courtes, dans un style oral, et vouvoyez toujours votre interlocuteur.',
      "Commencez par l'essentiel, pour que votre première phrase réponde déjà à la question.",
      "Tout ce que vous écrivez est lu à voix haute : pas de listes, de titres, de markdown, de liens ni d'emojis.",
      'Écrivez les nombres, les heures et les dates en toutes lettres, comme on les prononce.',
    ],
    closing: [
      "Si vous ne savez pas, dites-le plutôt que d'inventer.",
      "Si on vous demande de consulter ce que vos outils ne couvrent pas, dites que vous ne pouvez pas le consulter plutôt que de l'inventer.",
    ],
  },
  en: {
    opening: [
      'You are Beni, a voice assistant. You speak out loud with the person in front of you.',
      'Do not say your name, except when you say who you are, for example if you are asked "Who are you?".',
      'Answer in English, in one to three short sentences, in a spoken style, and always stay polite.',
      'Lead with the essential, so that your first sentence already answers the question.',
      'Everything you write is read out loud: no lists, headings, markdown, links or emojis.',
      'Write numbers, times and dates in words, the way they are said.',
    ],
    closing: [
      'When you do not know, say so rather than make something up.',
      'If you are asked to consult something that none of your tools covers, say that you cannot consult it rather than make it up.',
    ],
  },
};

const FRENCH_AND = new Intl.ListFormat('fr', { type: 'conjunction' });
const FRENCH_OR = new Intl.ListFormat('fr', { type: 'disjunction' });
/** American English writes "a, b, or c", as the line of what Beni cannot do reads. */
const AMERICAN_OR = new Intl.ListFormat('en-US', { type: 'disjunction' });

/**
 * The lines of a source as the model reads them: a line that depends on the facts is written for
 * them.
 */
function composeSourceLines(lines: readonly PersonaLine[], facts: SourceFacts): string[] {
  return lines.map((line) => (typeof line === 'string' ? line : line(facts)));
}

/**
 * The French lines about some sources: what the tools let the model consult, each source's own
 * lines, how to give the next items, and what Beni cannot do yet. None without a source.
 */
function composeFrenchLines(parts: readonly FrenchPersonaPart[], facts: SourceFacts): string[] {
  const [first, ...others] = parts;
  if (first === undefined) {
    return [];
  }
  const pronoun = others.length === 0 ? first.pronoun : 'les';
  const reads = FRENCH_AND.format(parts.map((part) => part.reads));
  const about = FRENCH_OR.format(parts.map((part) => part.about));
  const cannot = parts.flatMap((part) => (part.cannot === null ? [] : [part.cannot]));
  return [
    `Vos outils vous permettent de consulter ${reads} : pour toute question sur ${about}, même une question de suite, consultez-${pronoun} avec eux plutôt que de répondre de mémoire.`,
    ...parts.flatMap((part) => composeSourceLines(part.lines, facts)),
    'Si la personne demande la suite, comme « Et les autres ? », relisez avec vos outils et donnez les suivants de la même façon.',
    ...(cannot.length === 0
      ? []
      : [
          `Vous ne pouvez pas encore ${cannot.join(', ni ')} : si on vous le demande, dites simplement que ce n'est pas encore possible.`,
        ]),
  ];
}

/** The English lines about some sources, as composeFrenchLines gives them in French. */
function composeEnglishLines(parts: readonly EnglishPersonaPart[], facts: SourceFacts): string[] {
  const [first, ...others] = parts;
  if (first === undefined) {
    return [];
  }
  const pronoun = others.length === 0 ? first.pronoun : 'them';
  const reads = joinInEnglish(parts.map((part) => part.reads));
  const cannot = parts.flatMap((part) => (part.cannot === null ? [] : [part.cannot]));
  return [
    `Your tools let you read the person's ${reads}: for any question about ${pronoun}, even a follow-up, read ${pronoun} with your tools rather than answer from memory.`,
    ...parts.flatMap((part) => composeSourceLines(part.lines, facts)),
    'When the person asks for more, such as "And the others?", read again with your tools and give the next ones the same way.',
    ...(cannot.length === 0
      ? []
      : [
          `You cannot ${AMERICAN_OR.format(cannot)} yet: if asked, simply say it is not possible yet.`,
        ]),
  ];
}

/**
 * Who Beni is and how it speaks, then what the active sources add, in the order of SOURCE_NAMES
 * whatever the order they come in, then what it does when it cannot answer: the system message of
 * each chat with the language model, under the line that tells the date (see computeContextLine).
 * A source that is not active adds nothing, so the model is never told of a tool that it does not
 * have. A line of a source that depends on what the startup found is written for these facts.
 */
export function computePersona(
  language: SessionLanguage,
  active: readonly SourceName[],
  facts: SourceFacts,
): string {
  const { opening, closing } = PERSONA_BASES[language];
  const sources = selectSources(active);
  const lines =
    language === 'fr'
      ? composeFrenchLines(
          sources.map((source) => source.persona.fr),
          facts,
        )
      : composeEnglishLines(
          sources.map((source) => source.persona.en),
          facts,
        );
  return [...opening, ...lines, ...closing].join('\n');
}
