import { setTimeout as sleep } from 'node:timers/promises';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { makeStreamedWav } from '../audio/streamed-wav.ts';
import type { VoiceProvider, Warmth } from '../conversation/ports.ts';
import { gatherSpeech } from '../conversation/speech.ts';
import { isRecord } from '../json.ts';
import {
  closeFakeHttpServers,
  type FakeAnswer,
  type FakeHttpServer,
  makeSteadyAnswer,
  startFakeHttpServer,
} from './fake-http-server.ts';
import {
  fetchPhononProblem,
  makePhononVoice,
  type PhononVoice,
  type PhononVoiceOptions,
} from './phonon-voice.ts';
import type { SpeechLimits } from './speech-stream.ts';

/** Phonon sends 24 kHz. */
const STREAMED_WAV = makeStreamedWav(new Uint8Array([1, 0, 2, 0]), 24_000);

const STEADY_WAV = makeStreamedWav(new Uint8Array(12).fill(7), 24_000);

/** STEADY_WAV in a piece every 60 ms, so that it takes longer in all than between two pieces. */
const STEADY_PIECE_MS = 60;

afterEach(closeFakeHttpServers);

function makeOptions(url: string, limits: Partial<SpeechLimits> = {}): PhononVoiceOptions {
  return {
    url: `${url}/v1`,
    voices: { fr: 'Marius' },
    limits: {
      firstSamplesLimitMs: limits.firstSamplesLimitMs ?? 5_000,
      pieceGapLimitMs: limits.pieceGapLimitMs ?? 5_000,
      wholeLimitMs: limits.wholeLimitMs ?? null,
    },
    signal: new AbortController().signal,
  };
}

function makeVoice(url: string, limits: Partial<SpeechLimits> = {}): VoiceProvider {
  return makePhononVoice(makeOptions(url, limits));
}

/** How Phonon's server lists its model. */
function makeModelList(languages: readonly string[]): FakeAnswer {
  return {
    status: 200,
    body: { data: [{ created: 0, id: 'models', languages, object: 'model' }], object: 'list' },
  };
}

const SPOKEN: FakeAnswer = { status: 200, bytes: STREAMED_WAV, contentType: 'audio/wav' };

/** How Phonon's server refuses a text while it says another, as it says one at a time. */
const BUSY: FakeAnswer = {
  status: 429,
  body: {
    error: {
      code: 'server_busy',
      message: 'the server is busy; retry after an active request finishes',
      param: null,
      type: 'server_error',
    },
  },
};

const BUSY_REASON = 'the server is busy; retry after an active request finishes (HTTP 429)';

/** How long a request that would not wait has to reach the server, in the tests below. */
const TIME_TO_ASK_MS = 50;

/** The texts that the server was asked to say, in order. */
function findTextsAsked(phonon: FakeHttpServer): unknown[] {
  return phonon.requests.map(({ body }) => (isRecord(body) ? body.input : null));
}

interface HeldWarmUp {
  readonly warming: Promise<Warmth>;
  readonly releaseTheWarmUp: () => void;
}

/** Starts a warm-up whose answer the server holds back until the release returned is called. */
async function startAHeldWarmUp(phonon: FakeHttpServer, voice: PhononVoice): Promise<HeldWarmUp> {
  const releaseTheWarmUp = phonon.holdNextAnswer();
  const warming = voice.keepWarm();
  await vi.waitFor(() => {
    expect(phonon.requests).toHaveLength(1);
  });
  return { warming, releaseTheWarmUp };
}

describe('the check of Phonon at startup', () => {
  it('finds nothing wrong with a server that speaks French and says a short text', async () => {
    const phonon = await startFakeHttpServer({
      routes: { 'GET /v1/models': makeModelList(['fr']), 'POST /v1/audio/speech': SPOKEN },
    });

    const problem = await fetchPhononProblem(makeOptions(phonon.url), 'fr');

    expect(problem).toBeNull();
    expect(phonon.requests).toEqual([
      { route: 'GET /v1/models', body: null },
      {
        route: 'POST /v1/audio/speech',
        body: { input: 'Bonjour.', voice: 'Marius', response_format: 'wav' },
      },
    ]);
  });

  it('finds that Phonon speaks only French, in an English session, without asking', async () => {
    const phonon = await startFakeHttpServer({ routes: {} });

    const problem = await fetchPhononProblem(makeOptions(phonon.url), 'en');

    expect(problem).toEqual({
      kind: 'language',
      reason: 'it speaks only French here, and the session is in English',
    });
    expect(phonon.requests).toEqual([]);
  });

  it('finds a server that is not running', async () => {
    const phonon = await startFakeHttpServer('no answer');
    await phonon.close();

    const problem = await fetchPhononProblem(makeOptions(phonon.url), 'fr');

    expect(problem?.kind).toBe('no answer');
    expect(problem?.reason.startsWith(`its server at ${phonon.url}/v1 did not answer: `)).toBe(
      true,
    );
  });

  it('finds a server that does not list its languages within 2 s', async () => {
    const phonon = await startFakeHttpServer({ routes: { 'GET /v1/models': 'no answer' } });

    const problem = await fetchPhononProblem(makeOptions(phonon.url), 'fr');

    expect(problem?.kind).toBe('no answer');
    expect(problem?.reason.startsWith(`its server at ${phonon.url}/v1 did not answer: `)).toBe(
      true,
    );
  });

  it('finds a server that speaks another language', async () => {
    const phonon = await startFakeHttpServer({
      routes: { 'GET /v1/models': makeModelList(['en']), 'POST /v1/audio/speech': SPOKEN },
    });

    const problem = await fetchPhononProblem(makeOptions(phonon.url), 'fr');

    expect(problem).toEqual({
      kind: 'not phonon',
      reason: `its server at ${phonon.url}/v1 speaks en, not fr`,
    });
  });

  it('finds a server that does not list its languages', async () => {
    const phonon = await startFakeHttpServer({ routes: { 'POST /v1/audio/speech': SPOKEN } });

    const problem = await fetchPhononProblem(makeOptions(phonon.url), 'fr');

    expect(problem).toEqual({
      kind: 'not phonon',
      reason: `its server at ${phonon.url}/v1 did not list its languages (HTTP 404)`,
    });
  });

  it('finds a server that refuses the voice, with its reason', async () => {
    const phonon = await startFakeHttpServer({
      routes: {
        'GET /v1/models': makeModelList(['fr']),
        'POST /v1/audio/speech': {
          status: 400,
          body: { error: { message: "unknown voice 'Marius'; this server has Arnaud, default" } },
        },
      },
    });

    const problem = await fetchPhononProblem(makeOptions(phonon.url), 'fr');

    expect(problem).toEqual({
      kind: 'cannot speak',
      reason:
        "it could not say a short text: Phonon refused the request: unknown voice 'Marius'; " +
        'this server has Arnaud, default (HTTP 400)',
    });
  });

  it('finds a server too slow to say a short text', async () => {
    const phonon = await startFakeHttpServer({
      routes: { 'GET /v1/models': makeModelList(['fr']), 'POST /v1/audio/speech': 'no answer' },
    });

    const problem = await fetchPhononProblem(
      makeOptions(phonon.url, { firstSamplesLimitMs: 50 }),
      'fr',
    );

    expect(problem).toEqual({
      kind: 'cannot speak',
      reason: 'it could not say a short text: Phonon sent no audio within 0.05 s',
    });
  });
});

describe('the Phonon voice', () => {
  it('asks for WAV audio of the text in its French voice', async () => {
    const phonon = await startFakeHttpServer({
      status: 200,
      bytes: STREAMED_WAV,
      contentType: 'audio/wav',
    });

    const speech = await gatherSpeech(makeVoice(phonon.url).synthesize('Bonjour.', 'fr'));

    expect(speech).toEqual({ ok: true, wav: STREAMED_WAV });
    expect(phonon.requests).toEqual([
      {
        route: 'POST /v1/audio/speech',
        body: { input: 'Bonjour.', voice: 'Marius', response_format: 'wav' },
      },
    ]);
  });

  it("says why Phonon refused the request, from the error body of OpenAI's API", async () => {
    const phonon = await startFakeHttpServer({
      status: 400,
      body: {
        error: {
          code: null,
          message: "unknown voice 'Marius'; this server has Arnaud, default",
          param: 'voice',
          type: 'invalid_request_error',
        },
      },
    });

    const speech = await gatherSpeech(makeVoice(phonon.url).synthesize('Bonjour.', 'fr'));

    expect(speech).toEqual({
      ok: false,
      error:
        "Phonon refused the request: unknown voice 'Marius'; this server has Arnaud, default " +
        '(HTTP 400)',
    });
  });

  it('gives the status of a refusal without a reason', async () => {
    const phonon = await startFakeHttpServer({ status: 503, body: { detail: 'busy' } });

    const speech = await gatherSpeech(makeVoice(phonon.url).synthesize('Bonjour.', 'fr'));

    expect(speech).toEqual({ ok: false, error: 'Phonon refused the request: HTTP 503' });
  });

  it('refuses to speak English, without asking the server, as it speaks only French here', async () => {
    const phonon = await startFakeHttpServer({
      status: 200,
      bytes: STREAMED_WAV,
      contentType: 'audio/wav',
    });

    const speech = await gatherSpeech(makeVoice(phonon.url).synthesize('Hello.', 'en'));

    expect(speech).toEqual({
      ok: false,
      error: 'Phonon is off, as it speaks only French here, and the session is in English',
    });
    expect(phonon.requests).toEqual([]);
  });

  it('passes the first samples on before the rest of the audio has come', async () => {
    const phonon = await startFakeHttpServer({
      status: 200,
      contentType: 'audio/wav',
      pieces: [
        { afterMs: 0, bytes: STREAMED_WAV },
        { afterMs: 2_000, bytes: new Uint8Array([3, 0]) },
      ],
    });
    const pieces = makeVoice(phonon.url).synthesize('Bonjour.', 'fr')[Symbol.asyncIterator]();

    const first = await pieces.next();
    await pieces.return?.();

    const audio =
      first.done === true || !first.value.ok ? null : Uint8Array.from(first.value.bytes);
    expect(audio).toEqual(STREAMED_WAV);
  });

  it('gives up on Phonon when it sends no audio in time', async () => {
    const phonon = await startFakeHttpServer('no answer');

    const speech = await gatherSpeech(
      makeVoice(phonon.url, { firstSamplesLimitMs: 50 }).synthesize('Bonjour.', 'fr'),
    );

    expect(speech).toEqual({ ok: false, error: 'Phonon sent no audio within 0.05 s' });
  });

  it('stops asking Phonon as soon as its request is cancelled', async () => {
    const phonon = await startFakeHttpServer('no answer');
    const cancellation = new AbortController();

    const speech = gatherSpeech(
      makeVoice(phonon.url).synthesize('Bonjour.', 'fr', cancellation.signal),
    );
    cancellation.abort();

    expect(await speech).toEqual({
      ok: false,
      error: 'Phonon did not answer: This operation was aborted',
    });
  });

  it('gives up on Phonon when it sends nothing for too long once the audio has begun', async () => {
    const phonon = await startFakeHttpServer({
      status: 200,
      contentType: 'audio/wav',
      pieces: [
        { afterMs: 0, bytes: STREAMED_WAV },
        { afterMs: 300, bytes: new Uint8Array([3, 0]) },
      ],
    });

    const speech = await gatherSpeech(
      makeVoice(phonon.url, { pieceGapLimitMs: 100 }).synthesize('Bonjour.', 'fr'),
    );

    expect(speech).toEqual({ ok: false, error: 'Phonon sent nothing for 0.1 s' });
  });

  it('gives up on Phonon when the whole audio takes too long, given a limit in all', async () => {
    const phonon = await startFakeHttpServer(makeSteadyAnswer(STEADY_WAV, STEADY_PIECE_MS));

    const speech = await gatherSpeech(
      makeVoice(phonon.url, { pieceGapLimitMs: 100, wholeLimitMs: 150 }).synthesize(
        'Bonjour.',
        'fr',
      ),
    );

    expect(speech).toEqual({ ok: false, error: 'Phonon did not answer within 0.15 s' });
  });

  it('refuses a WAV header without samples, as a stream cut short sends', async () => {
    const phonon = await startFakeHttpServer({
      status: 200,
      bytes: makeStreamedWav(new Uint8Array(), 24_000),
      contentType: 'audio/wav',
    });

    const speech = await gatherSpeech(makeVoice(phonon.url).synthesize('Bonjour.', 'fr'));

    expect(speech).toEqual({ ok: false, error: 'Phonon answered without WAV audio' });
  });

  it('says when Phonon cannot be reached', async () => {
    const phonon = await startFakeHttpServer('no answer');
    await phonon.close();

    const speech = await gatherSpeech(makeVoice(phonon.url).synthesize('Bonjour.', 'fr'));

    expect(speech.ok ? '' : speech.error).toMatch(/^Phonon did not answer: fetch failed/);
  });
});

describe("keeping Phonon's server warm", () => {
  it('has the server say a short French text with the voice, which nobody hears', async () => {
    const phonon = await startFakeHttpServer({ routes: { 'POST /v1/audio/speech': SPOKEN } });

    const warmth = await makeVoice(phonon.url).keepWarm?.();

    expect(warmth).toEqual({ ok: true });
    expect(phonon.requests).toEqual([
      {
        route: 'POST /v1/audio/speech',
        body: { input: 'Bonjour.', voice: 'Marius', response_format: 'wav' },
      },
    ]);
  });

  it('says why the server could not say it', async () => {
    const phonon = await startFakeHttpServer({ status: 503, body: { detail: 'busy' } });

    const warmth = await makeVoice(phonon.url).keepWarm?.();

    expect(warmth).toEqual({ ok: false, error: 'Phonon refused the request: HTTP 503' });
  });

  it('asks the server once when asked again during the warm-up, as it would refuse the second', async () => {
    const phonon = await startFakeHttpServer(SPOKEN);
    const voice = makePhononVoice(makeOptions(phonon.url));
    const { warming, releaseTheWarmUp } = await startAHeldWarmUp(phonon, voice);
    phonon.changeAnswer(BUSY);

    const second = voice.keepWarm();
    await sleep(TIME_TO_ASK_MS);
    const askedDuringTheWarmUp = findTextsAsked(phonon);
    releaseTheWarmUp();

    expect(askedDuringTheWarmUp).toEqual(['Bonjour.']);
    expect(await warming).toEqual({ ok: true });
    expect(await second).toEqual({ ok: true });
  });

  it('warms the server again once the warm-up has ended', async () => {
    const phonon = await startFakeHttpServer(SPOKEN);
    const voice = makePhononVoice(makeOptions(phonon.url));

    await voice.keepWarm();
    await voice.keepWarm();

    expect(findTextsAsked(phonon)).toEqual(['Bonjour.', 'Bonjour.']);
  });

  it('does not ask a busy server again, as it is warm already', async () => {
    const phonon = await startFakeHttpServer(BUSY);

    const warmth = await makeVoice(phonon.url).keepWarm?.();

    expect(warmth).toEqual({ ok: false, error: `Phonon refused the request: ${BUSY_REASON}` });
    expect(phonon.requests).toHaveLength(1);
  });
});

describe('an answer asked of a busy Phonon', () => {
  it('asks the server again until it takes the answer', async () => {
    const phonon = await startFakeHttpServer(BUSY);

    const speaking = gatherSpeech(makeVoice(phonon.url).synthesize('Il fait beau.', 'fr'));
    await vi.waitFor(() => {
      expect(phonon.requests.length).toBeGreaterThan(1);
    });
    phonon.changeAnswer(SPOKEN);

    expect(await speaking).toEqual({ ok: true, wav: STREAMED_WAV });
  });

  it('gives why the server was busy, when it is still busy at the limit of the first samples', async () => {
    const phonon = await startFakeHttpServer(BUSY);

    const speech = await gatherSpeech(
      makeVoice(phonon.url, { firstSamplesLimitMs: 300 }).synthesize('Il fait beau.', 'fr'),
    );

    expect(speech).toEqual({
      ok: false,
      error: `Phonon was still busy after 0.3 s: ${BUSY_REASON}`,
    });
    expect(phonon.requests.length).toBeGreaterThan(1);
  });
});

describe('an answer asked while Phonon warms up', () => {
  it('waits for the warm-up to end, as the server says one text at a time', async () => {
    const phonon = await startFakeHttpServer(SPOKEN);
    const voice = makePhononVoice(makeOptions(phonon.url));
    const { warming, releaseTheWarmUp } = await startAHeldWarmUp(phonon, voice);
    phonon.changeAnswer(BUSY);

    const speaking = gatherSpeech(voice.synthesize('Il fait beau.', 'fr'));
    await sleep(TIME_TO_ASK_MS);
    const askedDuringTheWarmUp = findTextsAsked(phonon);
    phonon.changeAnswer(SPOKEN);
    releaseTheWarmUp();

    expect(askedDuringTheWarmUp).toEqual(['Bonjour.']);
    expect(await speaking).toEqual({ ok: true, wav: STREAMED_WAV });
    expect(await warming).toEqual({ ok: true });
    expect(findTextsAsked(phonon)).toEqual(['Bonjour.', 'Il fait beau.']);
  });

  it('goes ahead once a warm-up that failed has ended', async () => {
    const phonon = await startFakeHttpServer({ status: 503, body: { detail: 'busy' } });
    const voice = makePhononVoice(makeOptions(phonon.url));
    const { warming, releaseTheWarmUp } = await startAHeldWarmUp(phonon, voice);

    const speaking = gatherSpeech(voice.synthesize('Il fait beau.', 'fr'));
    await sleep(TIME_TO_ASK_MS);
    const askedDuringTheWarmUp = findTextsAsked(phonon);
    phonon.changeAnswer(SPOKEN);
    releaseTheWarmUp();

    expect(askedDuringTheWarmUp).toEqual(['Bonjour.']);
    expect(await warming).toEqual({ ok: false, error: 'Phonon refused the request: HTTP 503' });
    expect(await speaking).toEqual({ ok: true, wav: STREAMED_WAV });
  });

  it('goes ahead once the warm-up has run out of time', async () => {
    const phonon = await startFakeHttpServer('no answer');
    const voice = makePhononVoice(makeOptions(phonon.url, { firstSamplesLimitMs: 1_000 }));
    const warming = voice.keepWarm();
    await vi.waitFor(() => {
      expect(phonon.requests).toHaveLength(1);
    });
    phonon.changeAnswer(SPOKEN);

    const speaking = gatherSpeech(voice.synthesize('Il fait beau.', 'fr'));
    await sleep(TIME_TO_ASK_MS);
    const askedDuringTheWarmUp = findTextsAsked(phonon);

    expect(askedDuringTheWarmUp).toEqual(['Bonjour.']);
    expect(await speaking).toEqual({ ok: true, wav: STREAMED_WAV });
    expect(await warming).toEqual({ ok: false, error: 'Phonon sent no audio within 1 s' });
  });

  it('asks again while the server goes on with a warm-up that its limit gave up on', async () => {
    const phonon = await startFakeHttpServer('no answer');
    const voice = makePhononVoice(makeOptions(phonon.url, { firstSamplesLimitMs: 1_000 }));
    const warming = voice.keepWarm();
    await vi.waitFor(() => {
      expect(phonon.requests).toHaveLength(1);
    });
    phonon.changeAnswer(BUSY);

    const speaking = gatherSpeech(voice.synthesize('Il fait beau.', 'fr'));
    const warmth = await warming;
    await vi.waitFor(() => {
      expect(findTextsAsked(phonon)).toContain('Il fait beau.');
    });
    phonon.changeAnswer(SPOKEN);

    expect(warmth).toEqual({ ok: false, error: 'Phonon sent no audio within 1 s' });
    expect(await speaking).toEqual({ ok: true, wav: STREAMED_WAV });
  });

  it('asks nothing, and stops waiting, when the synthesis is cancelled during the warm-up', async () => {
    const phonon = await startFakeHttpServer(SPOKEN);
    const voice = makePhononVoice(makeOptions(phonon.url));
    const { warming, releaseTheWarmUp } = await startAHeldWarmUp(phonon, voice);
    const cancellation = new AbortController();

    const speaking = gatherSpeech(voice.synthesize('Il fait beau.', 'fr', cancellation.signal));
    await sleep(TIME_TO_ASK_MS);
    cancellation.abort();
    const speech = await speaking;
    const asked = findTextsAsked(phonon);
    releaseTheWarmUp();
    await warming;

    expect(speech).toEqual({
      ok: false,
      error: 'Phonon did not answer: This operation was aborted',
    });
    expect(asked).toEqual(['Bonjour.']);
  });

  it('asks nothing, and does not wait, when the synthesis is cancelled before it is asked', async () => {
    const phonon = await startFakeHttpServer(SPOKEN);
    const voice = makePhononVoice(makeOptions(phonon.url));
    const { warming, releaseTheWarmUp } = await startAHeldWarmUp(phonon, voice);
    const cancellation = new AbortController();
    cancellation.abort();

    const speech = await gatherSpeech(voice.synthesize('Il fait beau.', 'fr', cancellation.signal));
    releaseTheWarmUp();
    await warming;

    expect(speech).toEqual({
      ok: false,
      error: 'Phonon did not answer: This operation was aborted',
    });
    expect(findTextsAsked(phonon)).toEqual(['Bonjour.']);
  });
});
