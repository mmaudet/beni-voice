import { isRecord } from '../json.ts';

/** A page that Staan found, as the model reads it. */
export interface WebResult {
  readonly title: string;
  /** The host of the page, such as www.lemonde.fr, which names its source. */
  readonly site: string | null;
  /** When the page was published, as Staan gives it in ISO 8601, or null when it gives none. */
  readonly published_date: string | null;
  /** What Staan picked out of the page for the query, the most relevant first. */
  readonly excerpts: readonly string[];
}

/** The results of Staan's answer, or null when it holds none to read, not even an empty list. */
export function readResults(body: unknown): readonly WebResult[] | null {
  if (!isRecord(body) || !isRecord(body.web) || !Array.isArray(body.web.results)) {
    return null;
  }
  const results: readonly unknown[] = body.web.results;
  return results.flatMap(readResult);
}

/** The result as the model reads it, or none when it has no title to name it by. */
function readResult(result: unknown): readonly WebResult[] {
  if (!isRecord(result) || typeof result.title !== 'string') {
    return [];
  }
  return [
    {
      title: result.title,
      site: readText(result.hostname),
      published_date: readText(result.published_date),
      excerpts: readExcerpts(result),
    },
  ];
}

/** The text that Staan gives for a field, or null when it gives none. */
function readText(field: unknown): string | null {
  return typeof field === 'string' && field !== '' ? field : null;
}

/**
 * The excerpts that Staan picked out of a page. Where it picked none, as it cannot read every page,
 * the preview of the page in the search is all there is to read.
 */
function readExcerpts(result: Readonly<Record<string, unknown>>): readonly string[] {
  const picked = readPickedExcerpts(result.extra_snippets);
  if (picked.length > 0) {
    return picked;
  }
  const preview = readText(result.snippet);
  return preview === null ? [] : [preview];
}

/** The text of each excerpt in Staan's list of them, which scores them. */
function readPickedExcerpts(excerpts: unknown): readonly string[] {
  if (!Array.isArray(excerpts)) {
    return [];
  }
  const list: readonly unknown[] = excerpts;
  return list.flatMap((excerpt) => {
    const text = isRecord(excerpt) ? readText(excerpt.chunk) : null;
    return text === null ? [] : [text];
  });
}
