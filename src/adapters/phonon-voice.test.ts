import { afterEach, describe, expect, it } from 'vitest';

import type { VoiceProvider } from '../conversation/ports.ts';
import { gatherSpeech } from '../conversation/speech.ts';
import {
  closeFakeHttpServers,
  makeSteadyAnswer,
  makeStreamedWav,
  startFakeHttpServer,
} from './fake-http-server.ts';
import { makePhononVoice } from './phonon-voice.ts';
import type { SpeechLimits } from './speech-stream.ts';

/** Phonon sends 24 kHz. */
const STREAMED_WAV = makeStreamedWav(new Uint8Array([1, 0, 2, 0]), 24_000);

const STEADY_WAV = makeStreamedWav(new Uint8Array(12).fill(7), 24_000);

/** STEADY_WAV in a piece every 60 ms, so that it takes longer in all than between two pieces. */
const STEADY_PIECE_MS = 60;

afterEach(closeFakeHttpServers);

function makeVoice(url: string, limits: Partial<SpeechLimits> = {}): VoiceProvider {
  return makePhononVoice({
    url: `${url}/v1`,
    voices: { fr: 'Marius' },
    limits: {
      firstSamplesLimitMs: limits.firstSamplesLimitMs ?? 5_000,
      pieceGapLimitMs: limits.pieceGapLimitMs ?? 5_000,
      wholeLimitMs: limits.wholeLimitMs ?? null,
    },
    signal: new AbortController().signal,
  });
}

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
