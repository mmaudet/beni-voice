import { describe, expect, it } from 'vitest';

import { encodeWav } from '../audio/wav.ts';
import { makeFailingVoice, makeSpeakingVoice } from '../conversation/fake-voices.ts';
import { SPOKEN_MESSAGES } from '../conversation/messages.ts';
import { renderListeningCue } from './render-cue.ts';

const WAV = encodeWav(new Uint8Array(1_920), 48_000);
const PIECES = [WAV];

describe("the rendering of Beni's listening cue, before the command that measures it touches anything", () => {
  it('renders the cue of the session language with the first voice that can, and names it', async () => {
    const asked: string[] = [];

    const rendered = await renderListeningCue({
      voices: [makeFailingVoice('phonon', 'is down'), makeSpeakingVoice('say', PIECES, asked)],
      remedies: [],
      language: 'fr',
    });

    expect(rendered).toEqual({
      ok: true,
      cue: { text: SPOKEN_MESSAGES.fr.listeningCue, wav: WAV, voice: 'say' },
    });
    expect(asked).toEqual([`say: ${SPOKEN_MESSAGES.fr.listeningCue} (fr)`]);
  });

  it('renders the English cue for an English session, and renders it once', async () => {
    const asked: string[] = [];

    const rendered = await renderListeningCue({
      voices: [
        makeSpeakingVoice('gradium', PIECES, asked),
        makeSpeakingVoice('say', PIECES, asked),
      ],
      remedies: [],
      language: 'en',
    });

    expect(rendered.ok && rendered.cue.text).toBe(SPOKEN_MESSAGES.en.listeningCue);
    expect(asked).toEqual([`gradium: ${SPOKEN_MESSAGES.en.listeningCue} (en)`]);
  });

  it('refuses with why each voice could not, in the order of the chain, when none can', async () => {
    const rendered = await renderListeningCue({
      voices: [
        makeFailingVoice('phonon', 'Phonon answered 503'),
        makeFailingVoice('say', 'Voice "Nobody" not found'),
      ],
      remedies: ['Phonon: Start it with: scripts/phonon.sh start'],
      language: 'fr',
    });

    expect(rendered).toEqual({
      ok: false,
      error:
        'No voice could render the listening cue: phonon: Phonon answered 503; ' +
        'say: Voice "Nobody" not found',
    });
  });

  it('refuses with how to bring a voice back when the chain has none left', async () => {
    const rendered = await renderListeningCue({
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
        'No voice is left to render the listening cue with. Bring one back, or add "say" to ' +
        'voices.order in beni-voice.config.json:\n' +
        '- Gradium: Add its key to the Keychain\n' +
        '- Phonon: Start it with: scripts/phonon.sh start',
    });
  });

  it('refuses without a list when the chain has none left and nothing says how to bring one back', async () => {
    const rendered = await renderListeningCue({ voices: [], remedies: [], language: 'en' });

    expect(rendered).toEqual({
      ok: false,
      error:
        'No voice is left to render the listening cue with. Bring one back, or add "say" to ' +
        'voices.order in beni-voice.config.json.',
    });
  });
});
