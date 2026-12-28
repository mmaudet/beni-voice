import { describe, expect, it } from 'vitest';

import { describeNoVoiceLeft } from './render-options.ts';

describe('what the command says when no voice is left to render with', () => {
  it('says what could not be rendered, and how to bring a voice back', () => {
    expect(describeNoVoiceLeft('the listening cue', [])).toBe(
      'No voice is left to render the listening cue with. Bring one back, or add "say" to ' +
        'voices.order in beni-voice.config.json.',
    );
  });

  it('lists how to bring back each voice that is off, one to a line, when the startup says how', () => {
    expect(
      describeNoVoiceLeft('the answers', [
        'phonon: start it, or unset BENI_PHONON_URL',
        'gradium: set GRADIUM_API_KEY',
      ]),
    ).toBe(
      'No voice is left to render the answers with. Bring one back, or add "say" to ' +
        'voices.order in beni-voice.config.json:\n' +
        '- phonon: start it, or unset BENI_PHONON_URL\n' +
        '- gradium: set GRADIUM_API_KEY',
    );
  });
});
