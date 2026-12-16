import { createHash } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describeError, isNotFoundError } from '../errors.ts';

/** A model file that beni-voice runs only as published: where it is fetched, and its SHA-256. */
export interface PinnedModel {
  readonly url: string;
  /** The SHA-256 of the file, in lowercase hexadecimal. */
  readonly sha256: string;
}

/**
 * Silero VAD's model (MIT), from the commit of its v6.3 release in github.com/snakers4/silero-vad.
 * The detector is written for this model's inputs, so no other file is run, whatever its name.
 */
export const SILERO_MODEL: PinnedModel = {
  url:
    'https://raw.githubusercontent.com/snakers4/silero-vad/' +
    '63d4a2a7bfce8cd9bb39ed8fa0afcb5236d73e01/src/silero_vad/data/silero_vad.onnx',
  sha256: 'f6f4407b41e05e277e7f5cfd9b9ae957b1dfe763c6076a934734c0b448e09b31',
};

/** Where the model is kept, in a folder that git ignores. */
export const SILERO_MODEL_PATH: string = fileURLToPath(
  new URL('../../models/silero_vad.onnx', import.meta.url),
);

/** The command that fetches the model, which the messages that say it is missing give. */
const FETCH_COMMAND = 'npm run vad-model';

/** What the model's server may take to send 2 MB. */
const DOWNLOAD_TIMEOUT_MS = 60_000;

export type ModelFetch =
  | { readonly ok: true; readonly bytes: Uint8Array }
  | { readonly ok: false; readonly error: string };

export type ModelEnsure =
  | { readonly ok: true; readonly downloaded: boolean }
  | { readonly ok: false; readonly error: string };

/**
 * Fetches the model stored at the path, whose SHA-256 must be the one given. What is run is what
 * was checked, as the bytes returned are those that were hashed. The error of a model that is
 * missing or wrong says how to fetch the right one.
 */
export async function fetchStoredModel(path: string, sha256: string): Promise<ModelFetch> {
  let bytes: Uint8Array;
  try {
    bytes = await readFile(path);
  } catch (error: unknown) {
    return {
      ok: false,
      error: isNotFoundError(error)
        ? `the voice detection model is missing at ${path}. Fetch it with: ${FETCH_COMMAND}`
        : `the voice detection model at ${path} could not be read: ${describeError(error)}`,
    };
  }
  const actual = computeSha256(bytes);
  if (actual !== sha256) {
    return {
      ok: false,
      error:
        `the voice detection model at ${path} is not the one that beni-voice pins: its SHA-256 ` +
        `is ${actual}, not ${sha256}. Remove it, then fetch the right one with: ${FETCH_COMMAND}`,
    };
  }
  return { ok: true, bytes };
}

/**
 * Makes sure that the model is at the path, as pinned: it is fetched, once its SHA-256 has been
 * checked, only when the file there is missing or another one. Nothing partial is ever left at the
 * path.
 */
export async function ensureModel(
  model: PinnedModel,
  path: string,
  signal: AbortSignal,
): Promise<ModelEnsure> {
  if ((await fetchStoredModel(path, model.sha256)).ok) {
    return { ok: true, downloaded: false };
  }
  const received = await fetchPublishedModel(model, signal);
  if (!received.ok) {
    return received;
  }
  const partial = `${path}.partial`;
  try {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(partial, received.bytes);
    await rename(partial, path);
  } catch (error: unknown) {
    await rm(partial, { force: true });
    return { ok: false, error: `the model could not be saved at ${path}: ${describeError(error)}` };
  }
  return { ok: true, downloaded: true };
}

/** The bytes the model's server sends, if they are the pinned file. */
async function fetchPublishedModel(model: PinnedModel, signal: AbortSignal): Promise<ModelFetch> {
  let response: Response;
  try {
    response = await fetch(model.url, {
      signal: AbortSignal.any([signal, AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS)]),
    });
  } catch (error: unknown) {
    return { ok: false, error: `${model.url} did not answer: ${describeError(error)}` };
  }
  if (!response.ok) {
    return { ok: false, error: `${model.url} answered HTTP ${String(response.status)}` };
  }
  let bytes: Uint8Array;
  try {
    bytes = new Uint8Array(await response.arrayBuffer());
  } catch (error: unknown) {
    return { ok: false, error: `${model.url} stopped sending: ${describeError(error)}` };
  }
  const actual = computeSha256(bytes);
  if (actual !== model.sha256) {
    return {
      ok: false,
      error:
        `${model.url} sent a file whose SHA-256 is ${actual}, not the ${model.sha256} that ` +
        'beni-voice pins, so it kept none',
    };
  }
  return { ok: true, bytes };
}

function computeSha256(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}
