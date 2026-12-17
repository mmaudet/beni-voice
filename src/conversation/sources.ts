import type { AllowedTools } from './allowed-tools.ts';
import type { SessionLanguage } from './language.ts';
import type { ToolServer } from './ports.ts';

/** The sources that Beni reads, in the order of its system message. */
export const SOURCE_NAMES = ['calendar', 'mail', 'chat', 'weather', 'web'] as const;

/** What the brain reads with the tools of a server, such as the presenter's calendar. */
export type SourceName = (typeof SOURCE_NAMES)[number];

/** What the startup found of the sources' data, which their persona may tell the model. */
export interface SourceFacts {
  /** The id of the mail's inbox, which search_emails takes as its mailboxId; null if not found. */
  readonly inboxId: string | null;
}

/**
 * A line of a source's persona: its text, or a function of the facts when the text depends on
 * them.
 */
export type PersonaLine = string | ((facts: SourceFacts) => string);

/**
 * What a source adds to the French system message: lines of its own, and the pieces of the lines
 * that speak of several sources at once, which the persona puts together.
 */
export interface FrenchPersonaPart {
  /** How to read the source, and how to answer about it. */
  readonly lines: readonly PersonaLine[];
  /** What its tools let the model consult, after "consulter": "ses mails". */
  readonly reads: string;
  /** What a question about it is about, after "pour toute question sur": "ses mails". */
  readonly about: string;
  /** What stands for it after "consultez-" when the message names no other source. */
  readonly pronoun: 'le' | 'la' | 'les';
  /** What Beni cannot do with it yet, after "Vous ne pouvez pas encore", or null if nothing. */
  readonly cannot: string | null;
}

/** What a source adds to the English system message, as FrenchPersonaPart does to the French. */
export interface EnglishPersonaPart {
  /** How to read the source, and how to answer about it. */
  readonly lines: readonly PersonaLine[];
  /** What its tools let the model read, after "the person's": "chat messages". */
  readonly reads: string;
  /** What stands for it after "about" and "read" when the message names no other source. */
  readonly pronoun: 'it' | 'them';
  /** What Beni cannot do with it yet, after "You cannot", or null if nothing. */
  readonly cannot: string | null;
}

/**
 * How a source's server starts, as plain data: the adapter that starts it turns it into a process,
 * so the conversation core knows no path and no Node.
 */
export type SourceLaunch =
  | {
      /** Started by the launcher of Twake's MCP servers, over stdio. */
      readonly kind: 'twake';
      readonly command: string;
      readonly args: readonly string[];
      /** The arguments of the same command that open the session its server uses, for a hint. */
      readonly loginArgs: readonly string[];
      /**
       * The arguments of the same command that print the environment of its server, with the
       * addresses of the account's services and no secret, for the self-test's probes.
       */
      readonly printEnvArgs: readonly string[];
    }
  | {
      /** A server of beni-voice's own, run over stdio by the Node that runs beni-voice. */
      readonly kind: 'own';
      /** Its script in src/servers, such as weather-server.ts. */
      readonly script: string;
      /**
       * The account, in beni-voice's service of the Keychain, that holds the key it needs. A server
       * whose service takes no key declares none, and starts without reading the Keychain.
       */
      readonly keyAccount?: string;
    };

/**
 * What Beni knows of a source, declared once: how its server starts, the tools Beni may call on
 * it, what Beni says as it starts to read it, and what the model is told of it. The name of its
 * server and its tools come from AllowedTools.
 */
export interface Source extends AllowedTools {
  /** Its name for the presenter, such as Twake Calendar, in what the startup says of it. */
  readonly displayName: string;
  readonly launch: SourceLaunch;
  /**
   * How long a call of one of its tools may take, when it is not the limit that the config gives
   * the tools of every source (tools.timeoutMs).
   */
  readonly callTimeoutMs?: number;
  /**
   * How many calls of its tools one question may make: the model's next ones are refused, for the
   * model to answer with what the first ones read. Without it, the model may call them as often as
   * its rounds of calls allow.
   */
  readonly maxCallsPerTurn?: number;
  /** What Beni says as the brain starts to read the source, before the answer. */
  readonly acknowledgements: Readonly<Record<SessionLanguage, string>>;
  /** What the model is told of the source, in each session language. */
  readonly persona: {
    readonly fr: FrenchPersonaPart;
    readonly en: EnglishPersonaPart;
  };
}

/** The launcher of Twake's MCP servers, which signs in to Twake with its own sessions. */
export const TWAKE_LAUNCHER = 'mcp-twake-ai';

/** The agent for which the launcher keeps beni-voice's own sessions with Twake. */
const TWAKE_AGENT = 'beni-voice';

/** How the French line of the unread mail has the model answer, once it can search the mail. */
const FRENCH_UNREAD_MAIL_ANSWER =
  'et commencez par l’expéditeur du plus récent, avec son sujet résumé en quelques mots, puis dites combien il y en a, dans une même phrase, comme dans « Le plus récent vient de Claire Martin, sur le budget ; vous avez cent mails non lus. » Un mail suivi passe avant le plus récent, s’il y en a un ; ne dites pas si un mail est suivi ou non. Ne citez les autres expéditeurs que par leur nom, s’ils tiennent dans vos trois phrases courtes.';

/**
 * The French line of the important unread mail. With the inbox's id, the model searches the inbox
 * directly: a model left to find the inbox may search the unread mail of every mailbox.
 */
function computeFrenchUnreadMailLine({ inboxId }: SourceFacts): string {
  return inboxId === null
    ? `Pour ses mails importants non lus, trouvez sa boîte de réception avec list_mailboxes, puis ses mails non lus avec search_emails, ${FRENCH_UNREAD_MAIL_ANSWER}`
    : `Pour ses mails importants non lus, trouvez ses mails non lus avec search_emails, en passant toujours mailboxId "${inboxId}", qui est sa boîte de réception, ${FRENCH_UNREAD_MAIL_ANSWER}`;
}

/** How the English line of the unread mail has the model answer, once it can search the mail. */
const ENGLISH_UNREAD_MAIL_ANSWER =
  'and start with the sender of the latest one, with its subject summed up in a few words, then say how many there are, in one sentence, as in “The latest is from Claire Martin, about the budget; you have a hundred unread emails.” A flagged mail comes before the latest, if there is one; do not say whether a mail is flagged. Mention the other senders only by name, if they fit in your three short sentences.';

/** The English line of the important unread mail, as computeFrenchUnreadMailLine's in French. */
function computeEnglishUnreadMailLine({ inboxId }: SourceFacts): string {
  return inboxId === null
    ? `For their important unread mail, find their inbox with list_mailboxes, then its unread mail with search_emails, ${ENGLISH_UNREAD_MAIL_ANSWER}`
    : `For their important unread mail, find their unread mail with search_emails, always passing mailboxId "${inboxId}", which is their inbox, ${ENGLISH_UNREAD_MAIL_ANSWER}`;
}

/** Every source, by name: the presenter's Twake Calendar, Mail and Chat, the weather and the web. */
export const SOURCES: Readonly<Record<SourceName, Source>> = {
  calendar: {
    serverName: 'twake-dav',
    displayName: 'Twake Calendar',
    launch: {
      kind: 'twake',
      command: TWAKE_LAUNCHER,
      args: ['run', 'dav', '--agent', TWAKE_AGENT],
      loginArgs: ['login'],
      printEnvArgs: ['status', '--print-env', 'dav', '--agent', TWAKE_AGENT],
    },
    tools: [
      'get_todays_schedule',
      'get_events_in_range',
      'get_next_event',
      'search_events',
      'list_calendars',
    ],
    acknowledgements: { fr: 'Je regarde votre agenda.', en: 'Let me check your calendar.' },
    persona: {
      fr: {
        lines: [
          "Pour un autre jour qu'aujourd'hui, utilisez get_events_in_range avec une période en anglais, comme tomorrow, next monday ou this week.",
          'Pour l’agenda d’un jour, dites dans une même phrase combien d’événements il compte et le prochain avec son heure, comme dans « Vous avez quatre rendez-vous aujourd’hui ; le prochain est le point équipe, à quatorze heures. » Ne citez les autres que par leur nom, s’ils tiennent dans vos trois phrases courtes.',
        ],
        reads: "l'agenda Twake de la personne",
        about: 'son agenda',
        pronoun: 'le',
        cannot: "créer, modifier ni supprimer d'événement",
      },
      en: {
        lines: [
          'For a day other than today, use get_events_in_range with a period in English, such as tomorrow, next Monday or this week.',
          'For a day’s agenda, say in one sentence how many events it holds and the next one with its time, as in “You have four meetings today; the next one is the team meeting, at two in the afternoon.” Mention the others only by name, if they fit in your three short sentences.',
        ],
        reads: 'Twake calendar',
        pronoun: 'it',
        cannot: 'create, change or delete events',
      },
    },
  },
  mail: {
    serverName: 'twake-mail',
    displayName: 'Twake Mail',
    launch: {
      kind: 'twake',
      command: TWAKE_LAUNCHER,
      args: ['run', 'mail', '--agent', TWAKE_AGENT],
      loginArgs: ['login'],
      printEnvArgs: ['status', '--print-env', 'mail', '--agent', TWAKE_AGENT],
    },
    tools: ['search_emails', 'get_email', 'get_thread', 'get_thread_emails', 'list_mailboxes'],
    acknowledgements: { fr: 'Je regarde vos mails.', en: 'Let me check your mail.' },
    persona: {
      fr: {
        lines: [
          computeFrenchUnreadMailLine,
          'Pour ce que dit un mail, lisez-le avec get_email, puis résumez-le en quelques mots plutôt que de le lire en entier.',
        ],
        reads: 'ses mails',
        about: 'ses mails',
        pronoun: 'les',
        cannot: 'envoyer, répondre à ou transférer un mail',
      },
      en: {
        lines: [
          computeEnglishUnreadMailLine,
          'For what a mail says, read it with get_email, then sum it up in a few words rather than read it out in full.',
        ],
        reads: 'mail',
        pronoun: 'it',
        cannot: 'send, reply to or forward mail',
      },
    },
  },
  chat: {
    serverName: 'twake-chat',
    displayName: 'Twake Chat',
    launch: {
      kind: 'twake',
      command: TWAKE_LAUNCHER,
      args: ['run', 'chat', '--agent', TWAKE_AGENT],
      loginArgs: ['login', '--chat', '--agent', TWAKE_AGENT],
      printEnvArgs: ['status', '--print-env', 'chat', '--agent', TWAKE_AGENT],
    },
    tools: [
      'get_mentions',
      'get_unread',
      'get_messages',
      'get_thread',
      'list_rooms',
      'get_room_info',
    ],
    acknowledgements: { fr: 'Je regarde le chat.', en: 'Let me check the chat.' },
    persona: {
      fr: {
        lines: [
          'Pour les mentions dans le chat, utilisez get_mentions, et commencez par qui a mentionné la personne en dernier, dans quel salon et à quel propos, en quelques mots, puis dites combien il y en a, dans une même phrase, comme dans « La dernière fois, c’est Paul, dans le salon Produit, à propos de la démo ; on vous a mentionné trois fois. » Ne citez les autres que par leur nom, s’ils tiennent dans vos trois phrases courtes.',
          'Pour ses messages non lus dans le chat, commencez par l’auteur et le salon du plus récent, puis dites combien il y en a, dans une même phrase, comme dans « Le dernier vient de Sophie, dans le salon Support ; vous avez douze messages non lus. » Ne résumez pas ce qu’ils disent. Ne citez les autres salons que par leur nom, s’ils tiennent dans vos trois phrases courtes.',
        ],
        reads: 'ses messages du chat',
        about: 'le chat',
        pronoun: 'le',
        cannot: 'écrire dans le chat',
      },
      en: {
        lines: [
          'For chat mentions, use get_mentions, and start with who mentioned the person last, in which room and about what, in a few words, then say how many there are, in one sentence, as in “The last time was Paul, in the Product room, about the demo; you were mentioned three times.” Mention the others only by name, if they fit in your three short sentences.',
          'For their unread chat messages, start with the author and the room of the latest one, then say how many there are, in one sentence, as in “The latest is from Sophie, in the Support room; you have twelve unread messages.” Do not sum up what they say. Mention the other rooms only by name, if they fit in your three short sentences.',
        ],
        reads: 'chat messages',
        pronoun: 'them',
        cannot: 'write in the chat',
      },
    },
  },
  weather: {
    serverName: 'met-norway',
    displayName: 'MET Norway',
    // MET Norway takes no key: the weather starts without reading the Keychain.
    launch: { kind: 'own', script: 'weather-server.ts' },
    tools: ['get_weather'],
    acknowledgements: { fr: 'Je regarde la météo.', en: 'Let me check the weather.' },
    persona: {
      fr: {
        lines: [
          'Pour la météo, utilisez get_weather avec le lieu demandé, ou avec la ville par défaut de la personne, donnée dans la première ligne, si aucun lieu n’est cité, avec country, à chaque appel, le code ISO à deux lettres du pays du lieu, ou du pays de la personne pour sa ville par défaut, et days pour le nombre de jours, compté à partir d’aujourd’hui : pour demain, demandez deux jours et ne parlez que du second.',
          'Pour la météo d’un jour, dites dans une même phrase le ciel, la température la plus basse et la plus haute, et la quantité de pluie, comme dans « Aujourd’hui à Lyon, le ciel sera dégagé, entre douze et vingt-trois degrés, sans pluie. » ou « Demain à Lyon, le ciel sera couvert, entre huit et quatorze degrés, avec deux millimètres de pluie. » Pour plusieurs jours, dites une phrase par jour en nommant le jour, et ne donnez les jours suivants que s’ils tiennent dans vos trois phrases courtes.',
          'Pour le temps qu’il fait maintenant, ou la météo d’aujourd’hui, dites d’abord les conditions du moment, le ciel et la température actuelle, dans une même phrase, comme dans « À Lyon, il fait onze degrés, sous un ciel couvert. », puis donnez la journée.',
        ],
        reads: 'la météo',
        about: 'la météo',
        pronoun: 'la',
        cannot: null,
      },
      en: {
        lines: [
          'For the weather, use get_weather with the place asked for, or with the person’s default city, given in the first line, when no place is named, with country, on every call, the two-letter ISO code of the place’s country, or of the person’s own country for their default city, and days for how many days it covers, counted from today: for tomorrow, ask for two days and speak only of the second.',
          'For a day’s weather, say in one sentence the sky, the lowest and the highest temperature, and the amount of rain, as in “In Lyon today, the sky will be clear, between twelve and twenty-three degrees, with no rain.” or “In Lyon tomorrow, the sky will be overcast, between eight and fourteen degrees, with two millimeters of rain.” For several days, say one sentence per day, naming the day, and give the following days only if they fit in your three short sentences.',
          'For what the weather is like now, or today, first say the current conditions, the sky and the current temperature, in one sentence, as in “In Lyon, it is eleven degrees, under an overcast sky.” Then give the day.',
        ],
        reads: 'local weather',
        pronoun: 'it',
        cannot: null,
      },
    },
  },
  web: {
    serverName: 'staan',
    displayName: 'Staan',
    launch: { kind: 'own', script: 'web-server.ts', keyAccount: 'staan.ai' },
    tools: ['search_web'],
    // Staan reads the pages of the results before it answers, which takes longer than a reading of
    // Twake or of the weather.
    callTimeoutMs: 10_000,
    // Staan bills each search, which may take up to 10 s.
    maxCallsPerTurn: 1,
    acknowledgements: { fr: 'Je cherche sur le web.', en: 'Let me search the web.' },
    persona: {
      fr: {
        lines: [
          'Pour chercher sur le web, utilisez search_web avec quelques mots-clés, quand on vous le demande, ou quand la réponse dépend de faits récents ou qui changent, comme l’actualité, des résultats, des prix ou des horaires d’ouverture ; pour tout le reste, répondez de mémoire, sans chercher.',
          'Ne cherchez qu’une fois par question : répondez ensuite avec ce que vous avez trouvé, ou dites que vous n’avez rien trouvé.',
          'Après une recherche, dites en une ou deux phrases ce que disent les sources, et nommez la principale en quelques mots, par son nom et non par son adresse, comme dans « D’après Le Monde, la maire sortante est réélue avec cinquante-quatre pour cent des voix. »',
          'Un résultat donne la date de sa page, published_date, quand Staan a pu la lire : pour l’actualité, tenez-en compte, dites quand elle date si ce n’est pas aujourd’hui, comme dans « D’après Le Monde, hier, la maire sortante est réélue. », et ne présentez jamais un article ancien, ou sans date, comme celui d’aujourd’hui.',
        ],
        reads: 'le web',
        about: 'l’actualité',
        pronoun: 'la',
        cannot: null,
      },
      en: {
        lines: [
          'To search the web, use search_web with a few keywords, when asked to, or when the answer depends on recent or changing facts, such as news, results, prices or opening hours; for anything else, answer from memory, without searching.',
          'Search only once per question: then answer with what you found, or say that you found nothing.',
          'After a search, say in one or two short sentences what the sources say, and name the main one in a few words, by its name and not its address, as in “According to Le Monde, the mayor is re-elected with fifty-four percent of the votes.”',
          'A result gives the date of its page, published_date, when Staan could read it: for the news, mind it, say when it dates from if it is not today, as in “According to Le Monde, yesterday, the mayor is re-elected.”, and never present an old article, or one with no date, as today’s.',
        ],
        reads: 'news from the web',
        pronoun: 'it',
        cannot: null,
      },
    },
  },
};

/** The declarations of the named sources, in the order of SOURCE_NAMES whatever the order given. */
export function selectSources(names: readonly SourceName[]): Source[] {
  return SOURCE_NAMES.filter((name) => names.includes(name)).map((name) => SOURCES[name]);
}

/** The source whose tools a server runs, or null for a server that no source uses. */
export function findSourceOfServer(serverName: string): SourceName | null {
  return SOURCE_NAMES.find((name) => SOURCES[name].serverName === serverName) ?? null;
}

/**
 * The sources that the servers run the tools of, in the order of the servers: the ones that Beni
 * reads, which are those whose servers started.
 */
export function findActiveSources(servers: readonly Pick<ToolServer, 'name'>[]): SourceName[] {
  return servers.flatMap((server) => findSourceOfServer(server.name) ?? []);
}
