import type { SessionLanguage } from '../conversation/language.ts';

/**
 * The answers that the measurement of the wake word over Beni's own voice has Beni say, in each of
 * the session's languages: the longest that it gives, three sentences of up to 200 characters, as
 * the persona asks (see SPOKEN_LIMITS). They are fixed, and every run says them in the same order,
 * so that the runs are the same from one day to the next, and two conditions of one run hear the
 * same answers. Each is rendered by Beni's voices before the run starts, without the model.
 *
 * They are general knowledge and small talk, and say nothing of anyone: no mail, no chat, no
 * calendar. None says Beni's name or the wake phrase, so that what the wake word scores over them is
 * the voice, and not the name that wakes it (own-name.ts).
 */
export const ANSWER_TEXTS: Readonly<Record<SessionLanguage, readonly string[]>> = {
  fr: [
    "Demain, il fera doux avec un ciel dégagé le matin. Quelques nuages arriveront en début d'après-midi, sans pluie. " +
      "Les températures iront de huit degrés à l'aube à seize degrés l'après-midi.",
    'La tour Eiffel mesure environ trois cent trente mètres. ' +
      "Elle a été construite pour l'Exposition universelle de mille huit cent quatre-vingt-neuf. " +
      'Des millions de visiteurs la découvrent chaque année.',
    "Pour une bonne soupe de légumes, faites revenir un oignon dans un peu d'huile. " +
      'Ajoutez des carottes, des poireaux et des pommes de terre en morceaux. ' +
      'Laissez mijoter vingt minutes avant de mixer.',
    'Le train pour la ville voisine part toutes les trente minutes de la gare centrale. ' +
      'Le trajet dure environ quarante minutes, avec un arrêt à mi-chemin. ' +
      "Les billets s'achètent au guichet.",
    'Les abeilles jouent un rôle essentiel dans la pollinisation des fleurs et des arbres fruitiers. ' +
      "Une ruche abrite des dizaines de milliers d'individus l'été. " +
      'Elles font du miel avec le nectar récolté.',
  ],
  en: [
    'Tomorrow will be mild, with clear skies in the morning. ' +
      'A few clouds will arrive in the early afternoon, with no rain. ' +
      'Temperatures will climb from eight degrees at dawn to sixteen in the afternoon.',
    'The Eiffel Tower is about three hundred and thirty meters tall. ' +
      "It was built for the World's Fair of eighteen eighty-nine. " +
      'Several million visitors come to see it every year, from all over the world.',
    'To make a good vegetable soup, start by softening an onion in a little oil. ' +
      'Then add carrots, leeks and potatoes cut into pieces. ' +
      'Let it simmer for twenty minutes before blending it until smooth.',
    'The train to the next town leaves the central station every thirty minutes. ' +
      'The trip takes about forty minutes, with one stop halfway. ' +
      'Tickets can be bought at the desk or on the platform.',
    'Bees play an essential role in pollinating flowers and fruit trees. ' +
      'A single hive can hold tens of thousands of bees at the height of summer. ' +
      'They make honey from the nectar that they gather.',
  ],
};
