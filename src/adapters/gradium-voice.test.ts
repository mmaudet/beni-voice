import { afterEach, describe, expect, it } from 'vitest';

import { encodeWav, WAV_HEADER_BYTES } from '../audio/wav.ts';
import type { VoiceProvider } from '../conversation/ports.ts';
import { gatherSpeech } from '../conversation/speech.ts';
import { closeFakeHttpServers, type FakeAnswer, startFakeHttpServer } from './fake-http-server.ts';
import { makeGradiumVoice } from './gradium-voice.ts';
import type { SpeechLimits } from './speech-stream.ts';

const API_KEY = 'fake-gradium-key';
const VOICES = { fr: 'voice-fr', en: 'voice-en' };
const STREAMED_WAV = makeStreamedWav(new Uint8Array([1, 0, 2, 0]));

afterEach(closeFakeHttpServers);

function makeVoice(
  url: string,
  limits: Partial<SpeechLimits> = {},
  signal = new AbortController().signal,
): VoiceProvider {
  return makeGradiumVoice({
    url: `${url}/api`,
    apiKey: API_KEY,
    voices: VOICES,
    limits: {
      firstSamplesLimitMs: limits.firstSamplesLimitMs ?? 5_000,
      pieceGapLimitMs: limits.pieceGapLimitMs ?? 5_000,
      wholeLimitMs: limits.wholeLimitMs ?? null,
    },
    signal,
  });
}

const STEADY_WAV = makeStreamedWav(new Uint8Array(12).fill(7));

/** STEADY_WAV in a piece every 60 ms, so that it takes longer in all than between two pieces. */
function makeSteadyAnswer(): FakeAnswer {
  const samples = Array.from({ length: 6 }, (_, index) => ({
    afterMs: 60,
    bytes: STEADY_WAV.subarray(WAV_HEADER_BYTES + index * 2, WAV_HEADER_BYTES + 2 + index * 2),
  }));
  return {
    status: 200,
    contentType: 'audio/wav',
    pieces: [{ afterMs: 0, bytes: STEADY_WAV.subarray(0, WAV_HEADER_BYTES) }, ...samples],
  };
}

/** A WAV as Gradium streams it: its header leaves the sizes open, as they are not known yet. */
function makeStreamedWav(pcm: Uint8Array): Uint8Array {
  const wav = encodeWav(pcm, 48_000);
  const header = new DataView(wav.buffer);
  header.setUint32(4, 0xff_ff_ff_ff, true);
  header.setUint32(40, 0xff_ff_ff_ff, true);
  return wav;
}

describe('the Gradium voice', () => {
  it.each([
    ['fr', 'voice-fr'],
    ['en', 'voice-en'],
  ] as const)(
    'asks with its key for WAV audio of the text, in the %s voice',
    async (language, voiceId) => {
      const gradium = await startFakeHttpServer({
        status: 200,
        bytes: STREAMED_WAV,
        contentType: 'audio/wav',
      });

      const speech = await gatherSpeech(makeVoice(gradium.url).synthesize('Bonjour.', language));

      expect(speech).toEqual({ ok: true, wav: STREAMED_WAV });
      expect(gradium.requests).toEqual([
        {
          route: 'POST /api/speech/tts',
          body: {
            text: 'Bonjour.',
            voice_id: voiceId,
            model_name: 'default',
            output_format: 'wav',
            only_audio: true,
          },
        },
      ]);
      expect(gradium.headers.map((headers) => headers['x-api-key'])).toEqual([API_KEY]);
    },
  );

  it('says why Gradium refused the request', async () => {
    const gradium = await startFakeHttpServer({
      status: 401,
      body: { detail: 'Invalid or expired API key' },
    });

    const speech = await gatherSpeech(makeVoice(gradium.url).synthesize('Bonjour.', 'fr'));

    expect(speech).toEqual({
      ok: false,
      error: 'Gradium refused the request: Invalid or expired API key (HTTP 401)',
    });
  });

  it('hides the key, whole or by its end, in the reason of a refusal', async () => {
    const gradium = await startFakeHttpServer({
      status: 401,
      body: { detail: `The key ${API_KEY} is invalid; it ends in ${API_KEY.slice(-4)}` },
    });

    const speech = await gatherSpeech(makeVoice(gradium.url).synthesize('Bonjour.', 'fr'));

    expect(speech).toEqual({
      ok: false,
      error: 'Gradium refused the request: The key … is invalid; it ends in … (HTTP 401)',
    });
  });

  it('gives the status of a refusal without a reason', async () => {
    const gradium = await startFakeHttpServer({ status: 422, body: { detail: [{ msg: 'x' }] } });

    const speech = await gatherSpeech(makeVoice(gradium.url).synthesize('Bonjour.', 'fr'));

    expect(speech).toEqual({ ok: false, error: 'Gradium refused the request: HTTP 422' });
  });

  it('gives up on Gradium when it does not answer in time', async () => {
    const gradium = await startFakeHttpServer('no answer');

    const speech = await gatherSpeech(
      makeVoice(gradium.url, { firstSamplesLimitMs: 50 }).synthesize('Bonjour.', 'fr'),
    );

    expect(speech).toEqual({ ok: false, error: 'Gradium sent no audio within 0.05 s' });
  });

  it('gives up on Gradium when its first samples come too late after the header', async () => {
    const gradium = await startFakeHttpServer({
      status: 200,
      contentType: 'audio/wav',
      pieces: [
        { afterMs: 0, bytes: STREAMED_WAV.subarray(0, WAV_HEADER_BYTES) },
        { afterMs: 300, bytes: STREAMED_WAV.subarray(WAV_HEADER_BYTES) },
      ],
    });

    const speech = await gatherSpeech(
      makeVoice(gradium.url, { firstSamplesLimitMs: 100 }).synthesize('Bonjour.', 'fr'),
    );

    expect(speech).toEqual({ ok: false, error: 'Gradium sent no audio within 0.1 s' });
  });

  it('passes the first samples on before the rest of the audio has come', async () => {
    const gradium = await startFakeHttpServer({
      status: 200,
      contentType: 'audio/wav',
      pieces: [
        { afterMs: 0, bytes: STREAMED_WAV },
        { afterMs: 2_000, bytes: new Uint8Array([3, 0]) },
      ],
    });
    const pieces = makeVoice(gradium.url).synthesize('Bonjour.', 'fr')[Symbol.asyncIterator]();

    const first = await pieces.next();
    await pieces.return?.();

    const audio =
      first.done === true || !first.value.ok ? null : Uint8Array.from(first.value.bytes);
    expect(audio).toEqual(STREAMED_WAV);
  });

  it('stops where the audio is when the session ends, as on Ctrl-C', async () => {
    const gradium = await startFakeHttpServer(makeSteadyAnswer());
    const session = new AbortController();
    const voice = makeVoice(gradium.url, {}, session.signal);
    const pieces = voice.synthesize('Bonjour.', 'fr')[Symbol.asyncIterator]();

    const first = await pieces.next();
    session.abort();
    const next = await pieces.next();

    expect(first.value).toMatchObject({ ok: true });
    expect(next.value).toEqual({
      ok: false,
      error: expect.stringMatching(/^Gradium stopped sending audio: /) as string,
    });
  });

  it('gives up on Gradium when it sends nothing for too long once the audio has begun', async () => {
    const gradium = await startFakeHttpServer({
      status: 200,
      contentType: 'audio/wav',
      pieces: [
        { afterMs: 0, bytes: STREAMED_WAV },
        { afterMs: 300, bytes: new Uint8Array([3, 0]) },
      ],
    });

    const speech = await gatherSpeech(
      makeVoice(gradium.url, { pieceGapLimitMs: 100 }).synthesize('Bonjour.', 'fr'),
    );

    expect(speech).toEqual({ ok: false, error: 'Gradium sent nothing for 0.1 s' });
  });

  it('waits for the whole of a slow but steady audio, with no limit in all', async () => {
    const gradium = await startFakeHttpServer(makeSteadyAnswer());

    const speech = await gatherSpeech(
      makeVoice(gradium.url, { firstSamplesLimitMs: 100, pieceGapLimitMs: 100 }).synthesize(
        'Bonjour.',
        'fr',
      ),
    );

    expect(speech).toEqual({ ok: true, wav: STEADY_WAV });
  });

  it('gives up on Gradium when the whole audio takes too long, given a limit in all', async () => {
    const gradium = await startFakeHttpServer(makeSteadyAnswer());

    const speech = await gatherSpeech(
      makeVoice(gradium.url, { pieceGapLimitMs: 100, wholeLimitMs: 150 }).synthesize(
        'Bonjour.',
        'fr',
      ),
    );

    expect(speech).toEqual({ ok: false, error: 'Gradium did not answer within 0.15 s' });
  });

  it('says when Gradium stops sending audio in the middle', async () => {
    const gradium = await startFakeHttpServer({
      status: 200,
      contentType: 'audio/wav',
      pieces: [
        { afterMs: 0, bytes: STREAMED_WAV },
        { afterMs: 20, bytes: new Uint8Array([3]) },
      ],
      end: 'drop',
    });

    const speech = await gatherSpeech(makeVoice(gradium.url).synthesize('Bonjour.', 'fr'));

    expect(speech.ok ? '' : speech.error).toMatch(/^Gradium stopped sending audio: /);
  });

  it('says when Gradium cannot be reached', async () => {
    const gradium = await startFakeHttpServer('no answer');
    await gradium.close();

    const speech = await gatherSpeech(makeVoice(gradium.url).synthesize('Bonjour.', 'fr'));

    expect(speech.ok).toBe(false);
    expect(speech.ok ? '' : speech.error).toMatch(/^Gradium did not answer: fetch failed/);
  });

  it.each([
    ['JSON', new TextEncoder().encode('{"audio": "UklGRg=="}')],
    [
      'a WAV header without samples, as a stream cut short sends',
      makeStreamedWav(new Uint8Array()),
    ],
  ])('refuses %s in place of WAV audio', async (_, bytes) => {
    const gradium = await startFakeHttpServer({ status: 200, bytes, contentType: 'audio/wav' });

    const speech = await gatherSpeech(makeVoice(gradium.url).synthesize('Bonjour.', 'fr'));

    expect(speech).toEqual({ ok: false, error: 'Gradium answered without WAV audio' });
  });
});
