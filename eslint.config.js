import js from '@eslint/js';
import { defineConfig } from 'eslint/config';
import tseslint from 'typescript-eslint';

/**
 * Why the libraries that load ONNX Runtime are imported in two modules only: each of them imports
 * `src/adapters/onnxruntime-telemetry-off.ts` before the library, which switches ONNX Runtime's
 * telemetry off (#206). Static imports only: this rule does not see a dynamic `import()`.
 */
const ONNXRUNTIME_IMPORT_MESSAGE =
  'Only src/adapters/silero-vad.ts and src/adapters/livekit-wake-word.ts import this library, ' +
  "each after src/adapters/onnxruntime-telemetry-off.ts, which switches ONNX Runtime's telemetry off. " +
  'Go through one of them, or give a new module that import first and list it in eslint.config.js.';

export default defineConfig(
  { ignores: ['transcription/', 'wake-word/', 'robot/'] },
  js.configs.recommended,
  {
    files: ['src/**/*.ts'],
    extends: [tseslint.configs.strictTypeChecked, tseslint.configs.stylisticTypeChecked],
    languageOptions: {
      parserOptions: { projectService: true, tsconfigRootDir: import.meta.dirname },
    },
    rules: {
      eqeqeq: 'error',
      'no-console': 'error',
      'no-restricted-syntax': [
        'error',
        { selector: 'ExportDefaultDeclaration', message: 'Use named exports only.' },
        { selector: 'TSEnumDeclaration', message: 'Use a string union instead of an enum.' },
      ],
      '@typescript-eslint/explicit-function-return-type': ['error', { allowExpressions: true }],
      '@typescript-eslint/explicit-module-boundary-types': 'error',
    },
  },
  {
    files: ['src/**/*.ts'],
    ignores: ['src/adapters/silero-vad.ts', 'src/adapters/livekit-wake-word.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          paths: [
            { name: 'onnxruntime-node', message: ONNXRUNTIME_IMPORT_MESSAGE },
            { name: '@livekit/wakeword', message: ONNXRUNTIME_IMPORT_MESSAGE },
          ],
        },
      ],
    },
  },
);
