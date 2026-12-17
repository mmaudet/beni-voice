import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { describeError } from '../errors.ts';
import { isRecord } from '../json.ts';

/**
 * Where the forecasts of MET Norway are kept, unless a test says otherwise: under beni-voice's
 * folder of the user's cache, where its voices and its wake word keep their models. The folder may
 * be deleted at any time: the forecasts are asked for again.
 */
export function defaultCacheDirectory(): string {
  return join(homedir(), '.cache', 'beni-voice', 'met-norway');
}

/** A forecast that MET Norway gave, with what is needed to ask for it again in due time. */
export interface CachedForecast {
  /** Until when it is kept as it is, without asking, in milliseconds since the epoch. */
  readonly expiresAt: number;
  /** MET Norway's Last-Modified, which is given back as If-Modified-Since, or null if none. */
  readonly lastModified: string | null;
  /** The JSON that MET Norway answered with. */
  readonly body: unknown;
}

/** The names that a forecast is kept under are made of these, so that they stay in the folder. */
const KEY = /^[A-Za-z0-9._-]+$/;

/**
 * The forecast kept under a key, or null when there is none, or when what is kept is not a
 * forecast, as a file that was cut short would be: the forecast is then asked for again.
 */
export async function readCachedForecast(
  directory: string,
  key: string,
): Promise<CachedForecast | null> {
  const path = makePath(directory, key);
  let kept: unknown;
  try {
    kept = JSON.parse(await readFile(path, 'utf8'));
  } catch {
    return null;
  }
  if (
    isRecord(kept) &&
    typeof kept.expiresAt === 'number' &&
    Number.isFinite(kept.expiresAt) &&
    (kept.lastModified === null || typeof kept.lastModified === 'string') &&
    isRecord(kept.body)
  ) {
    return { expiresAt: kept.expiresAt, lastModified: kept.lastModified, body: kept.body };
  }
  return null;
}

/**
 * Keeps a forecast under a key, as a whole or not at all, so that a reader never finds half of it.
 * A forecast that cannot be kept is no failure for the call that has it: this says why, or null.
 */
export async function writeCachedForecast(
  directory: string,
  key: string,
  forecast: CachedForecast,
): Promise<string | null> {
  const path = makePath(directory, key);
  const temporary = `${path}.${String(process.pid)}.tmp`;
  try {
    await mkdir(directory, { recursive: true });
    await writeFile(temporary, JSON.stringify(forecast));
    await rename(temporary, path);
    return null;
  } catch (error: unknown) {
    await rm(temporary, { force: true }).catch(() => undefined);
    return describeError(error);
  }
}

function makePath(directory: string, key: string): string {
  if (!KEY.test(key)) {
    throw new Error(`a forecast cannot be kept under the name ${JSON.stringify(key)}`);
  }
  return join(directory, `${key}.json`);
}
