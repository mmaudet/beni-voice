import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { runLauncher } from './probe-launcher.ts';

const TIMEOUT_MS = 10_000;

let folder = '';

beforeEach(async () => {
  folder = await mkdtemp(join(tmpdir(), 'launcher-test-'));
});

afterEach(async () => {
  await rm(folder, { recursive: true, force: true });
});

/** A script that stands in for the launcher, which `sh` runs. */
async function makeLauncher(body: string, mode = 0o755): Promise<string> {
  const path = join(folder, 'launcher');
  await writeFile(path, `#!/bin/sh\n${body}\n`);
  await chmod(path, mode);
  return path;
}

describe('the Twake launcher, as the probes run it', () => {
  it('gives what it printed on stdout, with the arguments that it was given', async () => {
    const launcher = await makeLauncher(`printf '%s\\n' "$@"`);

    const result = await runLauncher(launcher, ['status', '--print-env', 'dav'], TIMEOUT_MS);

    expect(result).toEqual({ ok: true, stdout: 'status\n--print-env\ndav\n' });
  });

  it('gives its exit code and nothing of what it wrote on stderr, when it fails', async () => {
    const launcher = await makeLauncher(
      `echo 'no session for https://tom.twake.example, see /Users/presenter/.config/twake-ai' >&2\nexit 2`,
    );

    const result = await runLauncher(launcher, [], TIMEOUT_MS);

    expect(result).toEqual({ ok: false, failure: { kind: 'exit', code: 2 } });
  });

  it('gives the signal that stopped it', async () => {
    const launcher = await makeLauncher('kill -TERM $$');

    const result = await runLauncher(launcher, [], TIMEOUT_MS);

    expect(result).toEqual({ ok: false, failure: { kind: 'signal', signal: 'SIGTERM' } });
  });

  it('is stopped, and said to have run out of time, when it does not finish in time', async () => {
    const launcher = await makeLauncher('exec sleep 30');

    const result = await runLauncher(launcher, [], 200);

    expect(result).toEqual({ ok: false, failure: { kind: 'timeout', afterMs: 200 } });
  });

  it('is not installed when there is no such command', async () => {
    const result = await runLauncher(join(folder, 'missing'), [], TIMEOUT_MS);

    expect(result).toEqual({ ok: false, failure: { kind: 'not installed' } });
  });

  it('could not be started when the command is not one that can run', async () => {
    const launcher = await makeLauncher('exit 0', 0o644);

    const result = await runLauncher(launcher, [], TIMEOUT_MS);

    expect(result).toEqual({ ok: false, failure: { kind: 'not started' } });
  });
});
