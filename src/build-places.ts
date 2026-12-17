import { mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { runProcess } from './adapters/processes.ts';
import { describeError } from './errors.ts';
import { buildPlaceList } from './servers/geonames-places.ts';
import { PLACE_LIST_PATH } from './servers/place-list.ts';

/** GeoNames' places of over 15,000 people and capitals, a zip of 3 MB with one text file in it. */
const GEONAMES_URL = 'https://download.geonames.org/export/dump/cities15000.zip';
const ZIP_MEMBER = 'cities15000.txt';

/** The zip takes seconds to download, and is well under this size. */
const DOWNLOAD_TIMEOUT_MS = 60_000;
const MAX_ZIP_BYTES = 20_000_000;

/** What the text file of GeoNames may hold: it is 8.5 MB now. */
const MAX_TEXT_BYTES = 100_000_000;

/**
 * Rebuilds the list of places that the weather server reads, as `npm run places` asks: it downloads
 * GeoNames' cities15000 into a folder of its own, which it removes, reads the text file out of the
 * zip, and writes data/places.tsv. A path as an argument names a zip already downloaded, in place
 * of the download. What GeoNames sends is data to read, not to trust.
 */
async function main(): Promise<number> {
  const given = process.argv[2];
  const folder = await mkdtemp(join(tmpdir(), 'places-build-'));
  try {
    const zipPath = given === undefined ? await downloadZip(folder) : resolve(given);
    const text = await readZipMember(zipPath);
    const list = buildPlaceList(text);
    const temporary = `${PLACE_LIST_PATH}.${String(process.pid)}.tmp`;
    await writeFile(temporary, list.text);
    await rename(temporary, PLACE_LIST_PATH);
    process.stdout.write(
      `Wrote ${String(list.places)} places to ${PLACE_LIST_PATH}, ` +
        `${(Buffer.byteLength(list.text) / 1_000_000).toFixed(1)} MB. ` +
        `${String(list.leftOut)} of GeoNames' places were left out, as their names are not names.\n`,
    );
    return 0;
  } catch (error: unknown) {
    process.stderr.write(`The list of places could not be built: ${describeError(error)}\n`);
    return 1;
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
}

/** Downloads the zip into the folder, which nothing else uses, and returns its path. */
async function downloadZip(folder: string): Promise<string> {
  const response = await fetch(GEONAMES_URL, { signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS) });
  if (!response.ok) {
    throw new Error(`GeoNames answered HTTP ${String(response.status)}`);
  }
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (bytes.length > MAX_ZIP_BYTES) {
    throw new Error(`GeoNames sent ${String(bytes.length)} bytes, more than it should`);
  }
  const zipPath = join(folder, 'cities15000.zip');
  await writeFile(zipPath, bytes);
  return zipPath;
}

/** The text of the zip's file, which unzip writes to its output and never to the disk. */
async function readZipMember(zipPath: string): Promise<string> {
  const unzipped = await runProcess('unzip', ['-p', zipPath, ZIP_MEMBER], {
    signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
  });
  if (!unzipped.ok) {
    throw new Error(`${ZIP_MEMBER} could not be read from ${zipPath}: ${unzipped.error}`);
  }
  if (unzipped.stdout.length > MAX_TEXT_BYTES) {
    throw new Error(`${ZIP_MEMBER} is larger than it should be`);
  }
  return unzipped.stdout.toString('utf8');
}

process.exit(await main());
