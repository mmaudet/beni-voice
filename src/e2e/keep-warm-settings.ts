/**
 * What the environment gives the keep-warm test: how long it idles before each question, and how
 * many of its questions it asks (#226). Without them it keeps its 15 s and all its questions, as
 * the self-test runs it. One question after a pause of 10 minutes shows what a question meets after
 * a long silence, with the same audio as every other run of the test.
 */

const IDLE_MS_ENV = 'BENI_KEEP_WARM_IDLE_MS';
const QUESTIONS_ENV = 'BENI_KEEP_WARM_QUESTIONS';

/** The pause before each question when the environment gives none. */
const DEFAULT_IDLE_MS = 15_000;

/**
 * The longest pause that the test takes: a day. Node runs a timer whose delay does not fit a 32-bit
 * signed integer, 2,147,483,647 ms, after 1 ms, with a warning, so a longer pause would not be made
 * at all, and neither would the test's time limit, which holds one pause for each question, hold.
 * A day is far above what is measured, and a few of them stay far below that figure.
 */
const MAX_IDLE_MS = 86_400_000;

/**
 * What the test takes on top of its pauses and the time that its questions take to say: the
 * questions that `say` makes, the greeting before the first pause, and the transcriptions.
 */
const TIME_LIMIT_MARGIN_MS = 30_000;

export interface KeepWarmSettings {
  /** How long the test idles before each question, in milliseconds. */
  readonly idleMs: number;
  /** How many of its questions the test asks, the first ones in their order. */
  readonly questionCount: number;
}

/**
 * The settings, or what is wrong with each variable that the environment gives, with the default
 * settings that the test's time limit holds when it cannot have the given ones.
 */
export type ParsedKeepWarmSettings =
  | { readonly ok: true; readonly settings: KeepWarmSettings }
  | {
      readonly ok: false;
      readonly settings: KeepWarmSettings;
      readonly errors: readonly string[];
    };

/**
 * Reads the pause and the number of questions from the environment: BENI_KEEP_WARM_IDLE_MS, in
 * milliseconds, and BENI_KEEP_WARM_QUESTIONS, at most the number that the test has. A variable that
 * is not set keeps its default, 15,000 ms and all the questions. One that is set, empty or not, must
 * be a whole number from 1 to the most that it allows, in digits only, or the error names it, with
 * its value and that most, and both settings are the defaults.
 */
export function parseKeepWarmSettings(
  env: NodeJS.ProcessEnv,
  availableQuestions: number,
): ParsedKeepWarmSettings {
  const defaults: KeepWarmSettings = { idleMs: DEFAULT_IDLE_MS, questionCount: availableQuestions };
  const idleMs = parseWholeNumber(env[IDLE_MS_ENV], {
    variable: IDLE_MS_ENV,
    defaultValue: defaults.idleMs,
    max: MAX_IDLE_MS,
    unit: 'milliseconds',
  });
  const questionCount = parseWholeNumber(env[QUESTIONS_ENV], {
    variable: QUESTIONS_ENV,
    defaultValue: defaults.questionCount,
    max: availableQuestions,
    unit: 'questions',
  });
  if (!idleMs.ok || !questionCount.ok) {
    const errors = [idleMs, questionCount].flatMap((parsed) => (parsed.ok ? [] : [parsed.error]));
    return { ok: false, settings: defaults, errors };
  }
  return { ok: true, settings: { idleMs: idleMs.value, questionCount: questionCount.value } };
}

/**
 * The time limit of the test: a pause and the time to say the question for each question that it
 * asks, which `speakingMs` lists, and a margin for the rest.
 */
export function computeTimeLimitMs(idleMs: number, speakingMs: readonly number[]): number {
  const speaking = speakingMs.reduce((total, ms) => total + ms, 0);
  return speakingMs.length * idleMs + speaking + TIME_LIMIT_MARGIN_MS;
}

interface WholeNumberRule {
  readonly variable: string;
  /** What the test takes when the environment does not give the variable. */
  readonly defaultValue: number;
  readonly max: number;
  /** What the number counts, as the error says it. */
  readonly unit: string;
}

type ParsedWholeNumber =
  { readonly ok: true; readonly value: number } | { readonly ok: false; readonly error: string };

/** A whole number from 1 to the most, written in digits only, or the default of a variable not set. */
function parseWholeNumber(value: string | undefined, rule: WholeNumberRule): ParsedWholeNumber {
  if (value === undefined) {
    return { ok: true, value: rule.defaultValue };
  }
  const number = /^\d+$/.test(value) ? Number(value) : Number.NaN;
  if (!Number.isInteger(number) || number < 1 || number > rule.max) {
    return {
      ok: false,
      error:
        `${rule.variable} must be a whole number of ${rule.unit} from 1 to ${String(rule.max)}, ` +
        `not ${JSON.stringify(value)}`,
    };
  }
  return { ok: true, value: number };
}
