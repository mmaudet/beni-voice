import { describe, expect, it } from 'vitest';

import { encodeWav } from '../audio/wav.ts';
import {
  makeFailingVoice,
  makeSilentVoice,
  makeSpeakingVoice,
  makeThrowingVoice,
} from './fake-voices.ts';
import { renderPhrase } from './speech.ts';

/** A WAV of 20 ms of silence, which a voice speaks in two pieces. */
const WAV = encodeWav(new Uint8Array(1_920), 48_000);
const PIECES = [WAV.slice(0, 20), WAV.slice(20)];

describe('the rendering of a phrase with the first voice of the chain that can speak it', () => {
  it('gives the audio of the first voice that speaks, with its name, and asks no voice after it', async () => {
    const asked: string[] = [];
    const voices = [makeFailingVoice('phonon', 'is down'), makeSpeakingVoice('say', PIECES, asked)];
    const unused = makeSpeakingVoice('gradium', PIECES, asked);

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
    const throwing = makeThrowingVoice('phonon', 'the socket broke');

    const rendered = await renderPhrase(
      [throwing, makeSpeakingVoice('say', PIECES)],
      'Bonjour.',
      'fr',
    );

    expect(rendered).toEqual({ ok: true, voice: 'say', wav: WAV });
  });

  it('gives the reason of a voice that throws when no voice after it can speak', async () => {
    const rendered = await renderPhrase(
      [makeThrowingVoice('phonon', 'the socket broke')],
      'Bonjour.',
      'fr',
    );

    expect(rendered).toEqual({ ok: false, error: 'phonon: the socket broke' });
  });

  it('takes a voice that gives no audio for one that cannot', async () => {
    const rendered = await renderPhrase([makeSilentVoice('gradium')], 'Bonjour.', 'fr');

    expect(rendered).toEqual({ ok: false, error: 'gradium: gave no audio' });
  });

  it('gives no reason for a chain of no voice, which has none to ask', async () => {
    expect(await renderPhrase([], 'Bonjour.', 'fr')).toEqual({ ok: false, error: '' });
  });
});
