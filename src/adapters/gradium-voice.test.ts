import { afterEach, describe, expect, it } from 'vitest';

import { encodeWav } from '../audio/wav.ts';
import type { VoiceProvider } from '../conversation/ports.ts';
import { gatherSpeech } from '../conversation/speech.ts';
import { closeFakeHttpServers, startFakeHttpServer } from './fake-http-server.ts';
import { makeGradiumVoice } from './gradium-voice.ts';

const API_KEY = 'fake-gradium-key';
const VOICES = { fr: 'voice-fr', en: 'voice-en' };
const STREAMED_WAV = makeStreamedWav(new Uint8Array([1, 0, 2, 0]));

afterEach(closeFakeHttpServers);

function makeVoice(url: string, timeoutMs = 5_000): VoiceProvider {
  return makeGradiumVoice({
    url: `${url}/api`,
    apiKey: API_KEY,
    voices: VOICES,
    timeoutMs,
    signal: new AbortController().signal,
  });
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

  it('gives up on Gradium when it takes too long', async () => {
    const gradium = await startFakeHttpServer('no answer');

    const speech = await gatherSpeech(makeVoice(gradium.url, 50).synthesize('Bonjour.', 'fr'));

    expect(speech).toEqual({ ok: false, error: 'Gradium did not answer within 0.05 s' });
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
