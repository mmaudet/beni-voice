import { describe, expect, it } from 'vitest';

import { encodeWav } from '../audio/wav.ts';
import type { SessionLanguage } from './language.ts';
import type { SpeechPiece, VoiceProvider } from './ports.ts';
import { renderPhrase } from './speech.ts';

/** A WAV of 20 ms of silence, which a voice speaks as one piece. */
const WAV = encodeWav(new Uint8Array(1_920), 48_000);

/** A voice that speaks the WAV in two pieces, and notes the texts and the languages it was asked for. */
function makeSpeakingVoice(name: string, asked: string[] = []): VoiceProvider {
  return {
    name,
    // eslint-disable-next-line @typescript-eslint/require-await -- the voice's pieces are an async iterable
    async *synthesize(text: string, language: SessionLanguage): AsyncGenerator<SpeechPiece> {
      asked.push(`${name}: ${text} (${language})`);
      yield { ok: true, bytes: WAV.slice(0, 20) };
      yield { ok: true, bytes: WAV.slice(20) };
    },
  };
}

/** A voice that cannot speak: it gives its reason as the failure of its first piece. */
function makeFailingVoice(name: string, error: string): VoiceProvider {
  return {
    name,
    // eslint-disable-next-line @typescript-eslint/require-await -- the voice's pieces are an async iterable
    async *synthesize(): AsyncGenerator<SpeechPiece> {
      yield { ok: false, error };
    },
  };
}

describe('the rendering of a phrase with the first voice of the chain that can speak it', () => {
  it('gives the audio of the first voice that speaks, with its name, and asks no voice after it', async () => {
    const asked: string[] = [];
    const voices = [makeFailingVoice('phonon', 'is down'), makeSpeakingVoice('say', asked)];
    const unused = makeSpeakingVoice('gradium', asked);

    const rendered = await renderPhrase([...voices, unused], "Je t'écoute.", 'fr');

    expect(rendered).toEqual({ ok: true, voice: 'say', wav: WAV });
    expect(asked).toEqual(["say: Je t'écoute. (fr)"]);
  });

  it('gives why each voice could not, in the order of the chain, when none can', async () => {
    const rendered = await renderPhrase(
      [
        makeFailingVoice('phonon', 'Phonon answered 503'),
        makeFailingVoice('gradium', 'the key was refused'),
        makeFailingVoice('say', 'no voice of that name'),
      ],
      "I'm listening.",
      'en',
    );

    expect(rendered).toEqual({
      ok: false,
      error:
        'phonon: Phonon answered 503; gradium: the key was refused; say: no voice of that name',
    });
  });

  it('takes a voice that throws for one that cannot, and goes on to the next', async () => {
    const throwing: VoiceProvider = {
      name: 'phonon',
      // eslint-disable-next-line require-yield -- the voice breaks its contract before its first piece
      async *synthesize(): AsyncGenerator<SpeechPiece> {
        await Promise.resolve();
        throw new Error('the socket broke');
      },
    };

    const rendered = await renderPhrase([throwing, makeSpeakingVoice('say')], 'Bonjour.', 'fr');

    expect(rendered).toEqual({ ok: true, voice: 'say', wav: WAV });
  });

  it('takes a voice that gives no audio for one that cannot', async () => {
    const silent: VoiceProvider = {
      name: 'gradium',
      // eslint-disable-next-line require-yield -- the voice ends without a single piece
      async *synthesize(): AsyncGenerator<SpeechPiece> {
        await Promise.resolve();
      },
    };

    const rendered = await renderPhrase([silent], 'Bonjour.', 'fr');

    expect(rendered).toEqual({ ok: false, error: 'gradium: gave no audio' });
  });

  it('gives no reason for a chain of no voice, which has none to ask', async () => {
    expect(await renderPhrase([], 'Bonjour.', 'fr')).toEqual({ ok: false, error: '' });
  });
});
