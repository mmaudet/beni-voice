import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { closeFakeHttpServers, startFakeHttpServer } from './fake-http-server.ts';
import { ensureModel, fetchStoredModel } from './silero-model.ts';

afterEach(closeFakeHttpServers);

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'beni-voice-model-test-'));
  tempDirs.push(dir);
  return dir;
}

/** The bytes of a stand-in for the model, whose SHA-256 is the first test vector of FIPS 180-4. */
const MODEL = new TextEncoder().encode('abc');
const MODEL_SHA256 = 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad';
const OTHER_MODEL = new TextEncoder().encode('abd');
const OTHER_MODEL_SHA256 = 'a52d159f262b2c6ddb724a61840befc36eb30c88877a4030b65cbe86298449c9';

describe('fetching the stored voice detection model', () => {
  it('gives the bytes of the file once its SHA-256 is the pinned one', async () => {
    const path = join(makeTempDir(), 'model.onnx');
    writeFileSync(path, MODEL);

    const stored = await fetchStoredModel(path, MODEL_SHA256);

    expect(stored).toEqual({ ok: true, bytes: Buffer.from(MODEL) });
  });

  it('says where the model should be, and how to fetch it, when it is missing', async () => {
    const path = join(makeTempDir(), 'model.onnx');

    const stored = await fetchStoredModel(path, MODEL_SHA256);

    expect(stored).toEqual({
      ok: false,
      error: `the voice detection model is missing at ${path}. Fetch it with: npm run vad-model`,
    });
  });

  it('refuses another file than the pinned one, naming both SHA-256', async () => {
    const path = join(makeTempDir(), 'model.onnx');
    writeFileSync(path, OTHER_MODEL);

    const stored = await fetchStoredModel(path, MODEL_SHA256);

    expect(stored).toEqual({
      ok: false,
      error:
        `the voice detection model at ${path} is not the one that beni-voice pins: its SHA-256 ` +
        `is ${OTHER_MODEL_SHA256}, not ${MODEL_SHA256}. Remove it, then fetch the right one ` +
        'with: npm run vad-model',
    });
  });

  it('says why a file that cannot be read cannot, when it is no missing file', async () => {
    const stored = await fetchStoredModel(makeTempDir(), MODEL_SHA256);

    expect(stored.ok).toBe(false);
    expect(!stored.ok && stored.error).toMatch(
      /^the voice detection model at .+ could not be read: /,
    );
  });
});

describe('ensuring the voice detection model', () => {
  it('keeps what the server sends at the path, folder included, once its SHA-256 is the pinned one', async () => {
    const server = await startFakeHttpServer({
      status: 200,
      bytes: MODEL,
      contentType: 'application/octet-stream',
    });
    const path = join(makeTempDir(), 'models', 'model.onnx');

    const ensured = await ensureModel(
      { url: `${server.url}/model.onnx`, sha256: MODEL_SHA256 },
      path,
      new AbortController().signal,
    );

    expect(ensured).toEqual({ ok: true, downloaded: true });
    expect(readFileSync(path)).toEqual(Buffer.from(MODEL));
    expect(readdirSync(join(path, '..'))).toEqual(['model.onnx']);
    expect(server.requests.map((request) => request.route)).toEqual(['GET /model.onnx']);
  });

  it('refuses what has another SHA-256 than the pinned one, and keeps nothing of it', async () => {
    const server = await startFakeHttpServer({
      status: 200,
      bytes: OTHER_MODEL,
      contentType: 'application/octet-stream',
    });
    const path = join(makeTempDir(), 'models', 'model.onnx');

    const ensured = await ensureModel(
      { url: `${server.url}/model.onnx`, sha256: MODEL_SHA256 },
      path,
      new AbortController().signal,
    );

    expect(ensured).toEqual({
      ok: false,
      error:
        `${server.url}/model.onnx sent a file whose SHA-256 is ${OTHER_MODEL_SHA256}, not the ` +
        `${MODEL_SHA256} that beni-voice pins, so it kept none`,
    });
    expect(existsSync(path)).toBe(false);
    expect(existsSync(`${path}.partial`)).toBe(false);
  });

  it('says that the server refused', async () => {
    const server = await startFakeHttpServer({ status: 404, body: { error: 'not found' } });
    const path = join(makeTempDir(), 'models', 'model.onnx');

    const ensured = await ensureModel(
      { url: `${server.url}/model.onnx`, sha256: MODEL_SHA256 },
      path,
      new AbortController().signal,
    );

    expect(ensured).toEqual({ ok: false, error: `${server.url}/model.onnx answered HTTP 404` });
  });

  it('says that the server did not answer', async () => {
    const server = await startFakeHttpServer({ status: 200, body: {} });
    await server.close();
    const path = join(makeTempDir(), 'models', 'model.onnx');

    const ensured = await ensureModel(
      { url: `${server.url}/model.onnx`, sha256: MODEL_SHA256 },
      path,
      new AbortController().signal,
    );

    expect(!ensured.ok && ensured.error).toMatch(
      new RegExp(`^${server.url}/model.onnx did not answer: `),
    );
  });

  it('does not fetch again a model that is there already, and right', async () => {
    const server = await startFakeHttpServer({
      status: 200,
      bytes: MODEL,
      contentType: 'application/octet-stream',
    });
    const path = join(makeTempDir(), 'model.onnx');
    writeFileSync(path, MODEL);

    const ensured = await ensureModel(
      { url: `${server.url}/model.onnx`, sha256: MODEL_SHA256 },
      path,
      new AbortController().signal,
    );

    expect(ensured).toEqual({ ok: true, downloaded: false });
    expect(server.requests).toEqual([]);
  });

  it('replaces a file that is not the pinned one', async () => {
    const server = await startFakeHttpServer({
      status: 200,
      bytes: MODEL,
      contentType: 'application/octet-stream',
    });
    const path = join(makeTempDir(), 'model.onnx');
    writeFileSync(path, OTHER_MODEL);

    const ensured = await ensureModel(
      { url: `${server.url}/model.onnx`, sha256: MODEL_SHA256 },
      path,
      new AbortController().signal,
    );

    expect(ensured).toEqual({ ok: true, downloaded: true });
    expect(readFileSync(path)).toEqual(Buffer.from(MODEL));
  });
});
