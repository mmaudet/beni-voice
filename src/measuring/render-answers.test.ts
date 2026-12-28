import { describe, expect, it } from 'vitest';

import { encodeWav } from '../audio/wav.ts';
import { makeFailingVoice, makeSpeakingVoice } from '../conversation/fake-voices.ts';
import type { SpeechPiece, VoiceProvider } from '../conversation/ports.ts';
import { ANSWER_TEXTS } from './answer-texts.ts';
import { renderAnswers } from './render-answers.ts';

const WAV = encodeWav(new Uint8Array(1_920), 48_000);
const PIECES = [WAV];

/** A voice that speaks the texts that it is told to and fails on the others, as a service that is flaky does. */
function makeVoiceThatSpeaksOnly(name: string, spoken: readonly string[]): VoiceProvider {
  return {
    name,
    synthesize: (text) =>
      ReadableStream.from<SpeechPiece>(
        spoken.includes(text)
          ? [{ ok: true, bytes: WAV }]
          : [{ ok: false, error: `${name} cannot say that` }],
      ),
  };
}

describe("the rendering of Beni's long answers, before the command that measures them touches anything", () => {
  it('renders each answer of the session language, in order, with the first voice that can, and names it', async () => {
    const asked: string[] = [];

    const rendered = await renderAnswers({
      voices: [makeFailingVoice('phonon', 'is down'), makeSpeakingVoice('say', PIECES, asked)],
      remedies: [],
      language: 'fr',
    });

    expect(rendered).toEqual({
      ok: true,
      rendered: {
        voices: ['say'],
        answers: ANSWER_TEXTS.fr.map((text) => ({ text, wav: WAV })),
      },
    });
    expect(asked).toEqual(ANSWER_TEXTS.fr.map((text) => `say: ${text} (fr)`));
  });

  it('renders the English answers for an English session', async () => {
    const asked: string[] = [];

    const rendered = await renderAnswers({
      voices: [makeSpeakingVoice('say', PIECES, asked)],
      remedies: [],
      language: 'en',
    });

    expect(rendered.ok && rendered.rendered.answers.map(({ text }) => text)).toEqual(
      ANSWER_TEXTS.en,
    );
    expect(asked).toEqual(ANSWER_TEXTS.en.map((text) => `say: ${text} (en)`));
  });

  it('renders each answer with the first voice that can say it, and names each voice that it used, once', async () => {
    // The first voice says the first and the fourth; the second says the others.
    const [first, , , fourth] = ANSWER_TEXTS.en;
    const asked: string[] = [];

    const rendered = await renderAnswers({
      voices: [
        makeVoiceThatSpeaksOnly('phonon', [first ?? '', fourth ?? '']),
        makeSpeakingVoice('say', PIECES, asked),
      ],
      remedies: [],
      language: 'en',
    });

    expect(rendered.ok && rendered.rendered.voices).toEqual(['phonon', 'say']);
    expect(asked).toHaveLength(ANSWER_TEXTS.en.length - 2);
  });

  it('refuses with which answer no voice could render, and why each voice could not, when one cannot', async () => {
    const [first, second] = ANSWER_TEXTS.fr;

    const rendered = await renderAnswers({
      voices: [
        makeVoiceThatSpeaksOnly('phonon', [first ?? '']),
        makeVoiceThatSpeaksOnly('say', [first ?? '', second ?? '']),
      ],
      remedies: [],
      language: 'fr',
    });

    expect(rendered).toEqual({
      ok: false,
      error:
        'No voice could render the answer 3 of 5: phonon: phonon cannot say that; ' +
        'say: say cannot say that',
    });
  });

  it('refuses with how to bring a voice back when the chain has none left', async () => {
    const rendered = await renderAnswers({
      voices: [],
      remedies: [
        'Gradium: Add its key to the Keychain',
        'Phonon: Start it with: scripts/phonon.sh start',
      ],
      language: 'fr',
    });

    expect(rendered).toEqual({
      ok: false,
      error:
        'No voice is left to render the answers with. Bring one back, or add "say" to ' +
        'voices.order in beni-voice.config.json:\n' +
        '- Gradium: Add its key to the Keychain\n' +
        '- Phonon: Start it with: scripts/phonon.sh start',
    });
  });
});
