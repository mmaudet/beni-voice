import { capExcerpts } from './excerpt-cap.ts';
import type { ServedTool, ToolOutcome } from './serve-tools.ts';
import { type CallLimits, makeCallLimits, type Reading } from './service-reading.ts';
import type { WebResult } from './staan-answers.ts';
import type { Market, Staan } from './staan.ts';

/** The most that Staan takes of a query: it rejects a longer one. */
const MAX_QUERY_LENGTH = 400;

/** Beni reads the first five results, though Staan gives ten, the most relevant first. */
const MAX_RESULTS = 5;

/**
 * The most that a result gives the model of its excerpts, all of them together. They go to the
 * model as input, and Beni says three sentences at most.
 */
const MAX_EXCERPT_CHARACTERS = 500;

/**
 * The tool that searches the web with Staan, which reads the pages of the best results and returns
 * the excerpts that answer the query. The market follows the language of the session, and all that
 * the model chooses is the query. The request of a call has the deadline of the call.
 */
export function makeWebTool(client: Staan, market: Market, deadlineMs: number): ServedTool {
  return {
    name: 'search_web',
    description:
      'Searches the web with Staan and reads the best results, the most relevant first. Each result ' +
      'has its title, its site, the date of its page when Staan could read one, and excerpts of ' +
      'its page, which are what the site says and may be out of date or wrong. Each result gives ' +
      `at most ${String(MAX_EXCERPT_CHARACTERS)} characters of excerpts. Give a few keywords as ` +
      'the query, not a whole question. Returns the market that was searched, which follows the ' +
      'language of the conversation, and an empty list of results when the web has nothing for ' +
      'the query.',
    inputSchema: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          maxLength: MAX_QUERY_LENGTH,
          description: 'A few keywords to search for, in the language of the conversation.',
        },
      },
      required: ['query'],
    },
    run: (args, signal) =>
      fetchWebResults(args, client, market, makeCallLimits(signal, deadlineMs)),
  };
}

/** The query that the model asked for, or what it must fix. */
function parseQuery(args: Readonly<Record<string, unknown>>): Reading<string> {
  const query = typeof args.query === 'string' ? args.query.trim() : '';
  if (query === '' || query.length > MAX_QUERY_LENGTH) {
    return {
      ok: false,
      error: `query must be the keywords to search for, up to ${String(MAX_QUERY_LENGTH)} characters.`,
    };
  }
  return { ok: true, value: query };
}

async function fetchWebResults(
  args: Readonly<Record<string, unknown>>,
  client: Staan,
  market: Market,
  limits: CallLimits,
): Promise<ToolOutcome> {
  const query = parseQuery(args);
  if (!query.ok) {
    return query;
  }
  const results = await client.fetchResults(query.value, market, limits);
  if (!results.ok) {
    return results;
  }
  return {
    ok: true,
    text: JSON.stringify({ market, results: results.value.slice(0, MAX_RESULTS).map(capResult) }),
  };
}

/** The result as the model reads it, with the excerpts that fit in the limit. */
function capResult(result: WebResult): WebResult {
  return { ...result, excerpts: capExcerpts(result.excerpts, MAX_EXCERPT_CHARACTERS) };
}
