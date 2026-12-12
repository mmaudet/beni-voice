import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

import { fetchConfig } from './config.ts';

const SHIPPED_CONFIG = fileURLToPath(new URL('../beni-voice.config.json', import.meta.url));

const BASE_FILE = {
  language: 'fr',
  transcription: { url: 'http://127.0.0.1:8765' },
  llm: { baseUrl: 'https://ai-api.linagora.com/v1', model: 'qwen3.8-scaleway' },
  logLevel: 'warn',
};

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function writeConfigFile(content: object): string {
  const dir = mkdtempSync(join(tmpdir(), 'beni-voice-config-test-'));
  tempDirs.push(dir);
  const path = join(dir, 'beni-voice.config.json');
  writeFileSync(path, JSON.stringify(content));
  return path;
}

describe('the language model settings', () => {
  it('are Qwen on Scaleway, through ai-api.linagora.com, in the shipped config', async () => {
    const loaded = await fetchConfig(SHIPPED_CONFIG, {});

    expect(loaded.ok && loaded.config.llm).toEqual({
      baseUrl: 'https://ai-api.linagora.com/v1',
      model: 'qwen3.8-scaleway',
    });
  });

  it('are overridden by the environment', async () => {
    const path = writeConfigFile({ ...BASE_FILE, output: 'mac' });

    const loaded = await fetchConfig(path, {
      BENI_LLM_BASE_URL: 'http://127.0.0.1:9000/v1',
      BENI_LLM_MODEL: 'deepseek-v4.1-flash-1017-scaleway',
    });

    expect(loaded.ok && loaded.config.llm).toEqual({
      baseUrl: 'http://127.0.0.1:9000/v1',
      model: 'deepseek-v4.1-flash-1017-scaleway',
    });
  });

  it('rejects a base URL that is not http(s), and a model without a name', async () => {
    const path = writeConfigFile({
      ...BASE_FILE,
      output: 'mac',
      llm: { baseUrl: 'ftp://ai-api.linagora.com/v1', model: ' ' },
    });

    const loaded = await fetchConfig(path, {});

    expect(loaded).toEqual({
      ok: false,
      errors: [
        '"llm.baseUrl" in beni-voice.config.json must be an http(s) URL, not "ftp://ai-api.linagora.com/v1"',
        '"llm.model" in beni-voice.config.json must be a model name, not " "',
      ],
    });
  });
});

describe('the output target setting', () => {
  it('is the Mac in the shipped config', async () => {
    const loaded = await fetchConfig(SHIPPED_CONFIG, {});

    expect(loaded.ok && loaded.config.output).toEqual({ kind: 'mac' });
  });

  it('selects the robot, with the daemon URL and the TTS endpoint port', async () => {
    const path = writeConfigFile({
      ...BASE_FILE,
      output: 'robot',
      robot: { daemonUrl: 'http://127.0.0.1:8770', ttsPort: 8771 },
    });

    const loaded = await fetchConfig(path, {});

    expect(loaded.ok && loaded.config.output).toEqual({
      kind: 'robot',
      daemonUrl: 'http://127.0.0.1:8770/',
      ttsPort: 8771,
    });
  });

  it('is overridden by the environment', async () => {
    const path = writeConfigFile({
      ...BASE_FILE,
      output: 'mac',
      robot: { daemonUrl: 'http://127.0.0.1:8770', ttsPort: 8771 },
    });

    const loaded = await fetchConfig(path, {
      BENI_OUTPUT: 'robot',
      BENI_DAEMON_URL: 'http://127.0.0.1:18770',
      BENI_TTS_PORT: '18771',
    });

    expect(loaded.ok && loaded.config.output).toEqual({
      kind: 'robot',
      daemonUrl: 'http://127.0.0.1:18770/',
      ttsPort: 18771,
    });
  });

  it('ignores the robot settings for the Mac', async () => {
    const path = writeConfigFile({ ...BASE_FILE, output: 'mac', robot: { ttsPort: 'none' } });

    const loaded = await fetchConfig(path, {});

    expect(loaded.ok && loaded.config.output).toEqual({ kind: 'mac' });
  });

  it('rejects an unknown target, and a robot without usable settings', async () => {
    const path = writeConfigFile({
      ...BASE_FILE,
      output: 'robot',
      robot: { daemonUrl: 'ftp://127.0.0.1', ttsPort: 70_000 },
    });

    const unknown = await fetchConfig(path, { BENI_OUTPUT: 'speaker' });
    const unusable = await fetchConfig(path, {});

    expect(unknown).toEqual({
      ok: false,
      errors: ['BENI_OUTPUT must be "mac" or "robot", not "speaker"'],
    });
    expect(unusable).toEqual({
      ok: false,
      errors: [
        '"robot.daemonUrl" in beni-voice.config.json must be an http(s) URL, not "ftp://127.0.0.1"',
        '"robot.ttsPort" in beni-voice.config.json must be a port from 1 to 65535, not 70000',
      ],
    });
  });
});
