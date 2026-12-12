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
        },
      },
    ],
  },
});
