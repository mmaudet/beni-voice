import { describe, expect, it } from 'vitest';

import { hasWholePhrase } from './support.ts';

/** Log lines as beni-voice writes them. */
const LOGS = [
  '{"time":"2026-12-13T04:49:51.974Z","level":"info","event":"phase","phase":"thinking"}',
  '{"time":"2026-12-13T04:49:52.501Z","level":"info","event":"turn","outcome":"answered"}',
].join('\n');

describe('a phrase looked for as whole words', () => {
  it('is not found inside other words, accented ones included, nor in another case', () => {
    expect(hasWholePhrase(LOGS, 'se')).toBe(false);
    expect(hasWholePhrase(LOGS, 'Se.')).toBe(false);
    expect(hasWholePhrase('{"text":"Le réseau est lent."}', 'se')).toBe(false);
    expect(hasWholePhrase(LOGS, 'Turn.')).toBe(false);
  });

  it('is found as whole words, the punctuation around it aside', () => {
    expect(hasWholePhrase(`${LOGS}\n{"text":"se"}`, 'se.')).toBe(true);
    expect(hasWholePhrase('{"text":"Qui es-tu ?"}', 'Qui es-tu ?')).toBe(true);
    expect(hasWholePhrase('{"text":"Il a été là."}', 'été')).toBe(true);
    expect(hasWholePhrase('{"text":"C\'est (presque) fini ?"}', "C'est (presque) fini ?")).toBe(
      true,
    );
  });

  it('is found escaped as in a JSON string', () => {
    expect(hasWholePhrase('{"text":"Il a dit \\"oui\\"."}', 'Il a dit "oui".')).toBe(true);
  });

  it('is never found when it has no words', () => {
    expect(hasWholePhrase(LOGS, ' … ')).toBe(false);
  });
});
