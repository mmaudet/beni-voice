import { basename } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import { isRecord } from '../json.ts';
import { runProcess } from './processes.ts';

const PROBE = new URL('./test-native-module-probe.ts', import.meta.url).href;

/**
 * The programs that load onnxruntime: the command and the measuring tool, which the presenter runs,
 * and the two modules that load a model, which every other process that loads one goes through,
 * the processes that the end-to-end tests start and the tests' own among them.
 */
const PROGRAMS = [
  { name: 'the command', file: fileURLToPath(new URL('../main.ts', import.meta.url)) },
  { name: 'the measuring tool', file: fileURLToPath(new URL('../measure.ts', import.meta.url)) },
  { name: 'the voice detector', file: fileURLToPath(new URL('./silero-vad.ts', import.meta.url)) },
  {
    name: 'the wake word detector',
    file: fileURLToPath(new URL('./livekit-wake-word.ts', import.meta.url)),
  },
] as const;

/** What the environment of a program may hold of the switch: nothing, or a refusal of it. */
const ENVIRONMENTS = [
  { state: 'unset', value: undefined },
  { state: 'set to 0', value: '0' },
] as const;

interface FirstNativeModule {
  readonly name: string;
  readonly telemetrySwitch: string | null;
}

/**
 * Runs a program with the probe, in an environment that the test makes: the switch as it is given,
 * whatever this process holds of it, as the processes that the end-to-end tests start get theirs
 * from the process of the test. Gives the first native module that the program asks for, and what
 * the switch held then.
 */
async function seeTheFirstNativeModule(
  file: string,
  value: string | undefined,
): Promise<FirstNativeModule> {
  const ran = await runProcess(process.execPath, ['--import', PROBE, file], {
    env: { ...process.env, ORT_DISABLE_TELEMETRY: value },
    signal: AbortSignal.timeout(20_000),
  });
  if (!ran.ok) {
    throw new Error(`the probe did not stop ${basename(file)} at a native module: ${ran.error}`);
  }
  const said: unknown = JSON.parse(ran.stdout.toString());
  if (
    !isRecord(said) ||
    typeof said.file !== 'string' ||
    !(typeof said.telemetrySwitch === 'string' || said.telemetrySwitch === null)
  ) {
    throw new Error(`the probe said something else than what it says: ${ran.stdout.toString()}`);
  }
  return { name: basename(said.file), telemetrySwitch: said.telemetrySwitch };
}

describe.each(ENVIRONMENTS)('with ORT_DISABLE_TELEMETRY $state in the environment', ({ value }) => {
  it.each(PROGRAMS)(
    '$name asks for onnxruntime with ORT_DISABLE_TELEMETRY at 1',
    async ({ file }) => {
      const first = await seeTheFirstNativeModule(file, value);

      expect(first).toEqual({ name: 'onnxruntime_binding.node', telemetrySwitch: '1' });
    },
    30_000,
  );
});
