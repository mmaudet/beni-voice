import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    projects: [
      { test: { name: 'unit', include: ['src/**/*.test.ts'] } },
      {
        test: {
          name: 'e2e',
          include: ['src/**/*.e2e.ts'],
          testTimeout: 60_000,
          // The end-to-end tests share the microphone and the transcription service.
          fileParallelism: false,
          // Starts that service from the checkout, unless BENI_TRANSCRIPTION_URL names one, and a
          // Phonon server with scripts/phonon.sh, unless BENI_PHONON_URL names one.
          globalSetup: ['src/e2e/global-setup.ts', 'src/e2e/phonon-setup.ts'],
        },
      },
    ],
  },
});
