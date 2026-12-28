import { describe, expect, it, vi } from 'vitest';

import type { BodyCommandResult } from '../conversation/ports.ts';
import { makeSpeechCut } from './robot-saying.ts';

/** Lets what a cut starts run its course: the cut hands nothing back to wait for. */
async function settle(): Promise<void> {
  await new Promise((resolve) => setImmediate(resolve));
}

describe('cutting what the robot says', () => {
  it('has the body cancel its speech, once for each cut', async () => {
    const cancelSpeech = vi.fn((): Promise<BodyCommandResult> => Promise.resolve({ ok: true }));
    const cut = makeSpeechCut({ cancelSpeech });

    cut();
    await settle();
    cut();
    await settle();

    expect(cancelSpeech).toHaveBeenCalledTimes(2);
  });

  it('is no matter to the cut when the body cannot cancel', async () => {
    const cancelSpeech = vi.fn((): Promise<BodyCommandResult> =>
      Promise.resolve({ ok: false, error: 'not talking' }),
    );

    makeSpeechCut({ cancelSpeech })();
    await settle();

    expect(cancelSpeech).toHaveBeenCalledTimes(1);
  });

  it('is no matter to the cut when the body throws, and nothing is left unhandled', async () => {
    const cancelSpeech = vi.fn((): Promise<BodyCommandResult> =>
      Promise.reject(new Error('the cockpit is gone')),
    );
    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);
    try {
      makeSpeechCut({ cancelSpeech })();
      await settle();
    } finally {
      process.off('unhandledRejection', unhandled);
    }

    expect(cancelSpeech).toHaveBeenCalledTimes(1);
    expect(unhandled).not.toHaveBeenCalled();
  });
});
