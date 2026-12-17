import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  type CachedForecast,
  defaultCacheDirectory,
  readCachedForecast,
  writeCachedForecast,
} from './forecast-cache.ts';

const FORECAST: CachedForecast = {
  expiresAt: Date.parse('2026-12-17T07:30:00Z'),
  lastModified: 'Thu, 17 Dec 2026 04:38:06 GMT',
  body: { type: 'Feature', properties: { timeseries: [{ time: '2026-12-17T04:00:00Z' }] } },
};

let root = '';

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'forecast-cache-test-'));
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe('the folder where the forecasts are kept', () => {
  it("is MET Norway's own, in beni-voice's folder of the user's cache", () => {
    expect(defaultCacheDirectory()).toBe(join(homedir(), '.cache', 'beni-voice', 'met-norway'));
  });
});

describe('a forecast that is kept', () => {
  it('is read as it was kept, with its expiry and its Last-Modified', async () => {
    const directory = join(root, 'met-norway');

    expect(await writeCachedForecast(directory, 'complete_45.749_4.848_173', FORECAST)).toBeNull();

    expect(await readCachedForecast(directory, 'complete_45.749_4.848_173')).toEqual(FORECAST);
  });

  it('is kept in a folder that is created for it, with its parents', async () => {
    const directory = join(root, 'a', 'b', 'met-norway');

    await writeCachedForecast(directory, 'key', FORECAST);

    expect(await readdir(directory)).toEqual(['key.json']);
  });

  it('keeps a Last-Modified that MET Norway did not give as none', async () => {
    await writeCachedForecast(root, 'key', { ...FORECAST, lastModified: null });

    expect(await readCachedForecast(root, 'key')).toMatchObject({ lastModified: null });
  });

  it('is replaced by a newer one under the same key, and leaves no other file', async () => {
    await writeCachedForecast(root, 'key', FORECAST);
    await writeCachedForecast(root, 'key', { ...FORECAST, expiresAt: FORECAST.expiresAt + 1 });

    expect(await readCachedForecast(root, 'key')).toMatchObject({
      expiresAt: FORECAST.expiresAt + 1,
    });
    expect(await readdir(root)).toEqual(['key.json']);
  });

  it('is kept apart from the forecast of another key', async () => {
    await writeCachedForecast(root, 'one', FORECAST);
    await writeCachedForecast(root, 'two', { ...FORECAST, lastModified: 'other' });

    expect(await readCachedForecast(root, 'one')).toMatchObject({
      lastModified: FORECAST.lastModified,
    });
    expect(await readCachedForecast(root, 'two')).toMatchObject({ lastModified: 'other' });
  });

  it('is none when no forecast was kept, or the folder does not exist', async () => {
    expect(await readCachedForecast(root, 'key')).toBeNull();
    expect(await readCachedForecast(join(root, 'missing'), 'key')).toBeNull();
  });

  it.each([
    ['is not JSON', '{"expiresAt": 17, "lastMod'],
    ['is empty', ''],
    ['is not an object', '[1, 2]'],
    ['has no expiry', JSON.stringify({ lastModified: null, body: {} })],
    ['has an expiry that is not a number', JSON.stringify({ ...FORECAST, expiresAt: 'soon' })],
    ['has a Last-Modified that is not text', JSON.stringify({ ...FORECAST, lastModified: 5 })],
    ['has no body', JSON.stringify({ expiresAt: 1, lastModified: null })],
    ['has a body that is not an object', JSON.stringify({ ...FORECAST, body: 'forecast' })],
  ])('is none when what is kept %s: the forecast is asked for again', async (_, text) => {
    await writeFile(join(root, 'key.json'), text);

    expect(await readCachedForecast(root, 'key')).toBeNull();
  });

  it('is not kept, and the call goes on, when the folder cannot be written', async () => {
    const blocker = join(root, 'blocker');
    await writeFile(blocker, 'a file where the folder should be');

    const failure = await writeCachedForecast(join(blocker, 'met-norway'), 'key', FORECAST);

    expect(failure).toEqual(expect.any(String));
    expect(await readFile(blocker, 'utf8')).toBe('a file where the folder should be');
  });

  it.each(['../key', 'a/b', '', 'key with spaces', 'key\u0000'])(
    'is never kept under the name %j, which could leave the folder',
    async (key) => {
      await expect(writeCachedForecast(root, key, FORECAST)).rejects.toThrow('cannot be kept');
      await expect(readCachedForecast(root, key)).rejects.toThrow('cannot be kept');
      expect(await readdir(root)).toEqual([]);
    },
  );
});
