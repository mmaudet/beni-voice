import { describe, expect, it } from 'vitest';

import { SESSION_LANGUAGES } from './language.ts';
import { SPOKEN_MESSAGES } from './messages.ts';
import { isNameSaid } from './own-name.ts';

describe('the listening cue that Beni says after "Hé Beni"', () => {
  it.each(SESSION_LANGUAGES)(
    'says no name in a %s session, as nothing keeps the wake word detector from hearing it on the Mac',
    (language) => {
      expect(SPOKEN_MESSAGES[language].listeningCue).not.toBe('');
      expect(isNameSaid(SPOKEN_MESSAGES[language].listeningCue)).toBe(false);
    },
  );
});
