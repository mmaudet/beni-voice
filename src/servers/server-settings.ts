import { type SessionLanguage, toSessionLanguage } from '../conversation/language.ts';
import { API_KEY_ENV, LANGUAGE_ENV, TOOL_TIMEOUT_ENV } from '../server-env.ts';
import type { Reading } from './service-reading.ts';

/** The limit that beni-voice's config gives a call of a tool, when the server is not told. */
const DEFAULT_TOOL_TIMEOUT_MS = 5_000;

/** What the server keeps of a call's limit, for its answer to reach the client in time. */
const ANSWER_MARGIN_MS = 500;

/** The least that the server gives its service, whatever the limit leaves. */
const MIN_DEADLINE_MS = 100;

/** What beni-voice gives each server that it runs itself, through its environment. */
export interface CallSettings {
  /** How long all the requests of a call may take. */
  readonly deadlineMs: number;
}

/** What beni-voice gives a server whose service takes a key, on top of the rest. */
export interface ServerSettings extends CallSettings {
  readonly apiKey: string;
}

/** The deadline of a server's calls, from its environment, for a server that needs no key. */
export function readCallSettings(env: Readonly<Record<string, string | undefined>>): CallSettings {
  return { deadlineMs: computeDeadlineMs(env[TOOL_TIMEOUT_ENV]) };
}

/**
 * The key and the deadline of a server, from its environment, or why it cannot start. The name is
 * the one that the server's source goes by, for the message.
 */
export function readServerSettings(
  env: Readonly<Record<string, string | undefined>>,
  name: string,
): Reading<ServerSettings> {
  const apiKey = env[API_KEY_ENV];
  if (apiKey === undefined || apiKey === '') {
    return {
      ok: false,
      error: `The ${name} server needs its API key in ${API_KEY_ENV}, which beni-voice sets from the Keychain.`,
    };
  }
  return { ok: true, value: { apiKey, ...readCallSettings(env) } };
}

/**
 * The language of the session, which beni-voice sets from its config for every server of its own,
 * or why the server cannot start. The language is the same for the whole run, so a server reads it
 * as it starts, and the model has no say in it. The name is the one that the server's source goes
 * by, for the message.
 */
export function readSessionLanguage(
  env: Readonly<Record<string, string | undefined>>,
  name: string,
): Reading<SessionLanguage> {
  const raw = env[LANGUAGE_ENV];
  const language = raw === undefined ? null : toSessionLanguage(raw);
  return language === null
    ? {
        ok: false,
        error: `The ${name} server needs the language of the session, fr or en, in ${LANGUAGE_ENV}, which beni-voice sets from its config.`,
      }
    : { ok: true, value: language };
}

/**
 * How long all the requests of a call may take. The client holds a call to its limit, which runs
 * until it has the answer, so the deadline sits below it: a slow service then gives a tool error
 * that the model reads, where a call that outlasted the limit would be one that Beni apologizes
 * for.
 */
function computeDeadlineMs(limit: string | undefined): number {
  const parsed = limit === undefined ? DEFAULT_TOOL_TIMEOUT_MS : Number(limit);
  const limitMs = Number.isInteger(parsed) && parsed > 0 ? parsed : DEFAULT_TOOL_TIMEOUT_MS;
  return Math.max(limitMs - ANSWER_MARGIN_MS, MIN_DEADLINE_MS);
}
