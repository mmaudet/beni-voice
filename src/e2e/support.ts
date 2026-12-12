import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { type Config, fetchConfig } from '../config.ts';
import type { Recorder } from '../conversation/ports.ts';

// What the end-to-end tests share.

/** The repository root, where beni-voice runs and finds its config file. */
export const ROOT = fileURLToPath(new URL('../..', import.meta.url));

/** The name of every temporary folder a test makes, unlike those of beni-voice itself. */
export const TEST_TEMP_DIR_PREFIX = 'beni-voice-e2e-';

/** The config beni-voice would run with: its config file, with the environment's overrides. */
export async function fetchTestConfig(): Promise<Config> {
  const loaded = await fetchConfig(join(ROOT, 'beni-voice.config.json'), process.env);
  if (!loaded.ok) {
    throw new Error(loaded.errors.join('\n'));
  }
  return loaded.config;
}

/** A private temporary folder for one test, which the test removes. */
export function makeTestTempDir(): string {
  return mkdtempSync(join(tmpdir(), TEST_TEMP_DIR_PREFIX));
}

/** A recorder that hands over the given questions in turn, in place of the microphone. */
export function makeReplayRecorder(questions: readonly Uint8Array[]): Recorder {
  const pending = [...questions];
  return {
    start: () => {
      const wav = pending.shift();
      if (wav === undefined) {
        return Promise.resolve({ ok: false, error: 'the test has no question left to replay' });
      }
      return Promise.resolve({
        ok: true,
        recording: {
          stop: () => Promise.resolve({ ok: true, wav }),
          discard: () => Promise.resolve(),
        },
      });
    },
  };
}
