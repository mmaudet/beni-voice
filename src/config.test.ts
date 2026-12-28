import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

import {
  fetchConfig,
  listensThroughTheRobot,
  makeBrainSettings,
  makeConversationSettings,
  type OutputSettings,
} from './config.ts';

const SHIPPED_CONFIG = fileURLToPath(new URL('../beni-voice.config.json', import.meta.url));

const BASE_FILE = {
  language: 'fr',
  place: 'Paris',
  transcription: { url: 'http://127.0.0.1:8775' },
  llm: { baseUrl: 'https://ai-api.linagora.com/v1', model: 'qwen3.8-scaleway' },
  voices: {
    order: ['gradium', 'say'],
    phonon: { url: 'http://127.0.0.1:8880/v1', fr: 'phonon-fr' },
    gradium: { url: 'https://eu.api.gradium.ai/api', fr: 'gradium-fr', en: 'gradium-en' },
    say: { fr: 'Thomas', en: 'Samantha' },
  },
  sources: ['calendar', 'mail', 'chat'],
  tools: { maxRounds: 3, timeoutMs: 5000 },
  history: { exchanges: 10 },
  question: { silenceMs: 800, noSpeechMs: 5000, limitMs: 30_000 },
  handsFree: 'on',
  followUps: 'on',
  listeningCue: 'on',
  robotStreaming: 'off',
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

describe('the transcription setting', () => {
  it("is the service on 127.0.0.1:8775 in the shipped config, off the 8765 of nebi's CLI daemon and the 8790 of mcp-twake-ai's gateway", async () => {
    const loaded = await fetchConfig(SHIPPED_CONFIG, {});

    expect(loaded.ok && loaded.config.transcriptionUrl).toBe('http://127.0.0.1:8775/');
  });
});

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

describe('the voice settings', () => {
  it('are Phonon on this Mac, then Gradium on its EU endpoint, then say, in the shipped config', async () => {
    const loaded = await fetchConfig(SHIPPED_CONFIG, {});

    expect(loaded.ok && loaded.config.voices).toEqual({
      order: ['phonon', 'gradium', 'say'],
      phononUrl: 'http://127.0.0.1:8880/v1',
      phonon: { fr: 'Coralie' },
      gradiumUrl: 'https://eu.api.gradium.ai/api',
      gradium: { fr: 'F7Iib4MAyHIRed0x', en: 'Bla6SbVMczYnOhfK' },
      say: { fr: 'Thomas', en: 'Samantha' },
    });
  });

  it('are overridden by the environment', async () => {
    const path = writeConfigFile({ ...BASE_FILE, output: 'mac' });

    const loaded = await fetchConfig(path, {
      BENI_VOICES: 'phonon, say, gradium',
      BENI_PHONON_URL: 'http://127.0.0.1:9200/v1',
      BENI_PHONON_VOICE_FR: 'beni',
      BENI_GRADIUM_URL: 'http://127.0.0.1:9100/api',
      BENI_GRADIUM_VOICE_FR: 'other-fr',
      BENI_GRADIUM_VOICE_EN: 'other-en',
      BENI_SAY_VOICE_FR: 'Amélie',
      BENI_SAY_VOICE_EN: 'Daniel',
    });

    expect(loaded.ok && loaded.config.voices).toEqual({
      order: ['phonon', 'say', 'gradium'],
      phononUrl: 'http://127.0.0.1:9200/v1',
      phonon: { fr: 'beni' },
      gradiumUrl: 'http://127.0.0.1:9100/api',
      gradium: { fr: 'other-fr', en: 'other-en' },
      say: { fr: 'Amélie', en: 'Daniel' },
    });
  });

  it('rejects a Phonon URL that is not http(s), and a Phonon voice without a name', async () => {
    const path = writeConfigFile({
      ...BASE_FILE,
      output: 'mac',
      voices: { ...BASE_FILE.voices, phonon: { url: '127.0.0.1:8880', fr: ' ' } },
    });

    const loaded = await fetchConfig(path, {});

    expect(loaded).toEqual({
      ok: false,
      errors: [
        '"voices.phonon.url" in beni-voice.config.json must be an http(s) URL, not "127.0.0.1:8880"',
        '"voices.phonon.fr" in beni-voice.config.json must be a voice name, not " "',
      ],
    });
  });

  it.each([[[]], [['say', 'say']], [['gradium', 'espeak']], ['gradium;say']])(
    'rejects %j as the order of the voice providers',
    async (order) => {
      const path = writeConfigFile({
        ...BASE_FILE,
        output: 'mac',
        voices: { ...BASE_FILE.voices, order },
      });

      const loaded = await fetchConfig(path, {});

      expect(loaded).toEqual({
        ok: false,
        errors: [
          `"voices.order" in beni-voice.config.json must be a list of voice providers among "phonon", "gradium" and "say", each once, not ${JSON.stringify(order)}`,
        ],
      });
    },
  );

  it('rejects a Gradium URL that is not http(s), and voices without a name', async () => {
    const path = writeConfigFile({
      ...BASE_FILE,
      output: 'mac',
      voices: {
        order: ['gradium', 'say'],
        phonon: BASE_FILE.voices.phonon,
        gradium: { url: 'wss://eu.api.gradium.ai/api', fr: '', en: 'gradium-en' },
        say: { fr: 'Thomas' },
      },
    });

    const loaded = await fetchConfig(path, {});

    expect(loaded).toEqual({
      ok: false,
      errors: [
        '"voices.gradium.url" in beni-voice.config.json must be an http(s) URL, not "wss://eu.api.gradium.ai/api"',
        '"voices.gradium.fr" in beni-voice.config.json must be a voice name, not ""',
        '"voices.say.en" in beni-voice.config.json must be a voice name, not undefined',
      ],
    });
  });
});

describe('the place setting', () => {
  it('is Paris in the shipped config', async () => {
    const loaded = await fetchConfig(SHIPPED_CONFIG, {});

    expect(loaded.ok && loaded.config.place).toBe('Paris');
  });

  it('is read from the config file', async () => {
    const path = writeConfigFile({ ...BASE_FILE, output: 'mac', place: 'Lyon' });

    const loaded = await fetchConfig(path, {});

    expect(loaded.ok && loaded.config.place).toBe('Lyon');
  });

  it('is overridden by the environment', async () => {
    const path = writeConfigFile({ ...BASE_FILE, output: 'mac' });

    const loaded = await fetchConfig(path, { BENI_PLACE: 'Montréal' });

    expect(loaded.ok && loaded.config.place).toBe('Montréal');
  });

  it.each([
    ['an empty name', '', '""'],
    ['a blank name', '  ', '"  "'],
    ['a number', 42, '42'],
    ['null', null, 'null'],
    ['no name', undefined, 'undefined'],
  ])('rejects %s as the place in the config file', async (_what, place, shown) => {
    const path = writeConfigFile({ ...BASE_FILE, output: 'mac', place });

    const loaded = await fetchConfig(path, {});

    expect(loaded).toEqual({
      ok: false,
      errors: [`"place" in beni-voice.config.json must be a city name, not ${shown}`],
    });
  });

  it('rejects an empty override, whatever the file says', async () => {
    const path = writeConfigFile({ ...BASE_FILE, output: 'mac' });

    const loaded = await fetchConfig(path, { BENI_PLACE: '' });

    expect(loaded).toEqual({
      ok: false,
      errors: ['BENI_PLACE must be a city name, not ""'],
    });
  });
});

describe('the sources setting', () => {
  it('is the calendar, the mail, the chat, the weather and the web, in the shipped config', async () => {
    const loaded = await fetchConfig(SHIPPED_CONFIG, {});

    expect(loaded.ok && loaded.config.sources).toEqual([
      'calendar',
      'mail',
      'chat',
      'weather',
      'web',
    ]);
  });

  it('is overridden by the environment, with names separated by commas', async () => {
    const path = writeConfigFile({ ...BASE_FILE, output: 'mac' });

    const loaded = await fetchConfig(path, { BENI_SOURCES: 'mail, chat' });

    expect(loaded.ok && loaded.config.sources).toEqual(['mail', 'chat']);
  });

  it('is read from the config file as a list', async () => {
    const path = writeConfigFile({ ...BASE_FILE, output: 'mac', sources: ['calendar'] });

    const loaded = await fetchConfig(path, {});

    expect(loaded.ok && loaded.config.sources).toEqual(['calendar']);
  });

  it('can name the weather, from the file and from the environment', async () => {
    const path = writeConfigFile({ ...BASE_FILE, output: 'mac', sources: ['weather'] });

    const fromTheFile = await fetchConfig(path, {});
    const fromTheEnvironment = await fetchConfig(path, { BENI_SOURCES: 'chat, weather' });

    expect(fromTheFile.ok && fromTheFile.config.sources).toEqual(['weather']);
    expect(fromTheEnvironment.ok && fromTheEnvironment.config.sources).toEqual(['chat', 'weather']);
  });

  it('can name the web, from the file and from the environment', async () => {
    const path = writeConfigFile({ ...BASE_FILE, output: 'mac', sources: ['web'] });

    const fromTheFile = await fetchConfig(path, {});
    const fromTheEnvironment = await fetchConfig(path, { BENI_SOURCES: 'weather, web' });

    expect(fromTheFile.ok && fromTheFile.config.sources).toEqual(['web']);
    expect(fromTheEnvironment.ok && fromTheEnvironment.config.sources).toEqual(['weather', 'web']);
  });

  it('can be none, so that Beni reads nothing', async () => {
    const emptied = writeConfigFile({ ...BASE_FILE, output: 'mac', sources: [] });
    const full = writeConfigFile({ ...BASE_FILE, output: 'mac' });

    const fromTheFile = await fetchConfig(emptied, {});
    const fromTheEnvironment = await fetchConfig(full, { BENI_SOURCES: '' });

    expect(fromTheFile.ok && fromTheFile.config.sources).toEqual([]);
    expect(fromTheEnvironment.ok && fromTheEnvironment.config.sources).toEqual([]);
  });

  it.each([
    [['calendar', 'contacts']],
    [['mail', 'mail']],
    ['calendar;mail'],
    ['Calendar'],
    [3],
    [null],
  ])('rejects %j as the list of sources, and lists the valid ones', async (sources) => {
    const path = writeConfigFile({ ...BASE_FILE, output: 'mac', sources });

    const loaded = await fetchConfig(path, {});

    expect(loaded).toEqual({
      ok: false,
      errors: [
        '"sources" in beni-voice.config.json must be a list of sources among "calendar", "mail", ' +
          `"chat", "weather" and "web", each once, not ${JSON.stringify(sources)}`,
      ],
    });
  });

  it('rejects an unknown name in the environment, whatever the file says', async () => {
    const path = writeConfigFile({ ...BASE_FILE, output: 'mac' });

    const loaded = await fetchConfig(path, { BENI_SOURCES: 'calendar,contacts' });

    expect(loaded).toEqual({
      ok: false,
      errors: [
        'BENI_SOURCES must be a list of sources among "calendar", "mail", "chat", "weather" and ' +
          '"web", each once, not "calendar,contacts"',
      ],
    });
  });
});

describe('the tool settings', () => {
  it('allow three rounds of calls of five seconds at most, in the shipped config', async () => {
    const loaded = await fetchConfig(SHIPPED_CONFIG, {});

    expect(loaded.ok && loaded.config.tools).toEqual({ maxRounds: 3, timeoutMs: 5000 });
  });

  it('are overridden by the environment', async () => {
    const path = writeConfigFile({ ...BASE_FILE, output: 'mac' });

    const loaded = await fetchConfig(path, { BENI_TOOL_ROUNDS: '2', BENI_TOOL_TIMEOUT_MS: '8000' });

    expect(loaded.ok && loaded.config.tools).toEqual({ maxRounds: 2, timeoutMs: 8000 });
  });

  it('reject no round, and a timeout out of range', async () => {
    const path = writeConfigFile({
      ...BASE_FILE,
      output: 'mac',
      tools: { maxRounds: 0, timeoutMs: 60_000 },
    });

    const loaded = await fetchConfig(path, { BENI_TOOL_ROUNDS: '6' });

    expect(loaded).toEqual({
      ok: false,
      errors: [
        'BENI_TOOL_ROUNDS must be a number of rounds from 1 to 5, not "6"',
        '"tools.timeoutMs" in beni-voice.config.json must be a duration in milliseconds from ' +
          '1000 to 30000, not 60000',
      ],
    });
  });
});

describe('the history setting', () => {
  it('is the last ten exchanges of the session, in the shipped config', async () => {
    const loaded = await fetchConfig(SHIPPED_CONFIG, {});

    expect(loaded.ok && loaded.config.history).toEqual({ exchanges: 10 });
  });

  it('is overridden by the environment', async () => {
    const path = writeConfigFile({ ...BASE_FILE, output: 'mac' });

    const loaded = await fetchConfig(path, { BENI_HISTORY_EXCHANGES: '3' });

    expect(loaded.ok && loaded.config.history).toEqual({ exchanges: 3 });
  });

  it('can be none, so that each question is asked alone', async () => {
    const path = writeConfigFile({ ...BASE_FILE, output: 'mac', history: { exchanges: 0 } });

    const loaded = await fetchConfig(path, {});

    expect(loaded.ok && loaded.config.history).toEqual({ exchanges: 0 });
  });

  it.each([2.5, -1, 101, 'ten', null])('rejects %j in the config file', async (exchanges) => {
    const path = writeConfigFile({ ...BASE_FILE, output: 'mac', history: { exchanges } });

    const loaded = await fetchConfig(path, {});

    expect(loaded).toEqual({
      ok: false,
      errors: [
        '"history.exchanges" in beni-voice.config.json must be a number of exchanges from 0 to ' +
          `100, not ${JSON.stringify(exchanges)}`,
      ],
    });
  });

  it('rejects an override that is not a whole number, whatever the file says', async () => {
    const path = writeConfigFile({ ...BASE_FILE, output: 'mac' });

    const loaded = await fetchConfig(path, { BENI_HISTORY_EXCHANGES: '1.5' });

    expect(loaded).toEqual({
      ok: false,
      errors: ['BENI_HISTORY_EXCHANGES must be a number of exchanges from 0 to 100, not "1.5"'],
    });
  });
});

describe('the question settings', () => {
  it('end a question after 0.8 s of silence, give up after 5 s without speech and cut it at 30 s, in the shipped config', async () => {
    const loaded = await fetchConfig(SHIPPED_CONFIG, {});

    expect(loaded.ok && loaded.config.question).toEqual({
      silenceMs: 800,
      noSpeechMs: 5000,
      limitMs: 30_000,
    });
  });

  it('are overridden by the environment', async () => {
    const path = writeConfigFile({ ...BASE_FILE, output: 'mac' });

    const loaded = await fetchConfig(path, {
      BENI_QUESTION_SILENCE_MS: '600',
      BENI_QUESTION_NO_SPEECH_MS: '3000',
      BENI_QUESTION_LIMIT_MS: '20000',
    });

    expect(loaded.ok && loaded.config.question).toEqual({
      silenceMs: 600,
      noSpeechMs: 3000,
      limitMs: 20_000,
    });
  });

  it('reject durations out of range in the config file', async () => {
    const path = writeConfigFile({
      ...BASE_FILE,
      output: 'mac',
      question: { silenceMs: 50, noSpeechMs: 500, limitMs: 500_000 },
    });

    const loaded = await fetchConfig(path, {});

    expect(loaded).toEqual({
      ok: false,
      errors: [
        '"question.silenceMs" in beni-voice.config.json must be a duration in milliseconds from ' +
          '100 to 5000, not 50',
        '"question.noSpeechMs" in beni-voice.config.json must be a duration in milliseconds ' +
          'from 1000 to 30000, not 500',
        '"question.limitMs" in beni-voice.config.json must be a duration in milliseconds from ' +
          '5000 to 120000, not 500000',
      ],
    });
  });

  it('reject an override that is not a whole number of milliseconds, whatever the file says', async () => {
    const path = writeConfigFile({ ...BASE_FILE, output: 'mac' });

    const loaded = await fetchConfig(path, { BENI_QUESTION_SILENCE_MS: '0.8' });

    expect(loaded).toEqual({
      ok: false,
      errors: [
        'BENI_QUESTION_SILENCE_MS must be a duration in milliseconds from 100 to 5000, not "0.8"',
      ],
    });
  });

  it('reject a wait for speech that is longer than the question may last', async () => {
    const path = writeConfigFile({
      ...BASE_FILE,
      output: 'mac',
      question: { silenceMs: 800, noSpeechMs: 20_000, limitMs: 10_000 },
    });

    const fromTheFile = await fetchConfig(path, {});
    const fromTheEnvironment = await fetchConfig(path, {
      BENI_QUESTION_NO_SPEECH_MS: '5000',
      BENI_QUESTION_LIMIT_MS: '5000',
    });

    expect(fromTheFile).toEqual({
      ok: false,
      errors: [
        '"question.noSpeechMs" in beni-voice.config.json must be at most ' +
          '"question.limitMs" in beni-voice.config.json (10000 ms), not 20000',
      ],
    });
    expect(fromTheEnvironment.ok).toBe(true);
  });
});

describe('the hands-free setting', () => {
  it('is on in the shipped config', async () => {
    const loaded = await fetchConfig(SHIPPED_CONFIG, {});

    expect(loaded.ok && loaded.config.handsFree).toBe(true);
  });

  it('is off when the config file says "off"', async () => {
    const path = writeConfigFile({ ...BASE_FILE, output: 'mac', handsFree: 'off' });

    const loaded = await fetchConfig(path, {});

    expect(loaded.ok && loaded.config.handsFree).toBe(false);
  });

  it('is overridden by the environment, whichever way', async () => {
    const on = writeConfigFile({ ...BASE_FILE, output: 'mac', handsFree: 'on' });
    const off = writeConfigFile({ ...BASE_FILE, output: 'mac', handsFree: 'off' });

    const turnedOff = await fetchConfig(on, { BENI_HANDS_FREE: 'off' });
    const turnedOn = await fetchConfig(off, { BENI_HANDS_FREE: 'on' });

    expect(turnedOff.ok && turnedOff.config.handsFree).toBe(false);
    expect(turnedOn.ok && turnedOn.config.handsFree).toBe(true);
  });

  it.each([[true], ['yes'], [1]])('rejects %j in the config file', async (value) => {
    const path = writeConfigFile({ ...BASE_FILE, output: 'mac', handsFree: value });

    const loaded = await fetchConfig(path, {});

    expect(loaded).toEqual({
      ok: false,
      errors: [
        `"handsFree" in beni-voice.config.json must be "on" or "off", not ${JSON.stringify(value)}`,
      ],
    });
  });

  it('rejects an override that is neither "on" nor "off", whatever the file says', async () => {
    const path = writeConfigFile({ ...BASE_FILE, output: 'mac' });

    const loaded = await fetchConfig(path, { BENI_HANDS_FREE: 'true' });

    expect(loaded).toEqual({
      ok: false,
      errors: ['BENI_HANDS_FREE must be "on" or "off", not "true"'],
    });
  });

  it('is required in the config file, as every setting is', async () => {
    const withoutIt = Object.entries(BASE_FILE).filter(([key]) => key !== 'handsFree');
    const path = writeConfigFile({ ...Object.fromEntries(withoutIt), output: 'mac' });

    const loaded = await fetchConfig(path, {});

    expect(loaded).toEqual({
      ok: false,
      errors: ['"handsFree" in beni-voice.config.json must be "on" or "off", not undefined'],
    });
  });
});

describe('the follow-ups setting', () => {
  it('is on in the shipped config', async () => {
    const loaded = await fetchConfig(SHIPPED_CONFIG, {});

    expect(loaded.ok && loaded.config.followUps).toBe(true);
  });

  it('is off when the config file says "off"', async () => {
    const path = writeConfigFile({ ...BASE_FILE, output: 'mac', followUps: 'off' });

    const loaded = await fetchConfig(path, {});

    expect(loaded.ok && loaded.config.followUps).toBe(false);
  });

  it('is overridden by the environment, whichever way', async () => {
    const on = writeConfigFile({ ...BASE_FILE, output: 'mac', followUps: 'on' });
    const off = writeConfigFile({ ...BASE_FILE, output: 'mac', followUps: 'off' });

    const turnedOff = await fetchConfig(on, { BENI_FOLLOW_UPS: 'off' });
    const turnedOn = await fetchConfig(off, { BENI_FOLLOW_UPS: 'on' });

    expect(turnedOff.ok && turnedOff.config.followUps).toBe(false);
    expect(turnedOn.ok && turnedOn.config.followUps).toBe(true);
  });

  it.each([[true], ['yes'], [1]])('rejects %j in the config file', async (value) => {
    const path = writeConfigFile({ ...BASE_FILE, output: 'mac', followUps: value });

    const loaded = await fetchConfig(path, {});

    expect(loaded).toEqual({
      ok: false,
      errors: [
        `"followUps" in beni-voice.config.json must be "on" or "off", not ${JSON.stringify(value)}`,
      ],
    });
  });

  it('rejects an override that is neither "on" nor "off", whatever the file says', async () => {
    const path = writeConfigFile({ ...BASE_FILE, output: 'mac' });

    const loaded = await fetchConfig(path, { BENI_FOLLOW_UPS: 'true' });

    expect(loaded).toEqual({
      ok: false,
      errors: ['BENI_FOLLOW_UPS must be "on" or "off", not "true"'],
    });
  });

  it('is required in the config file, as every setting is', async () => {
    const withoutIt = Object.entries(BASE_FILE).filter(([key]) => key !== 'followUps');
    const path = writeConfigFile({ ...Object.fromEntries(withoutIt), output: 'mac' });

    const loaded = await fetchConfig(path, {});

    expect(loaded).toEqual({
      ok: false,
      errors: ['"followUps" in beni-voice.config.json must be "on" or "off", not undefined'],
    });
  });

  it('is independent of the hands-free setting, which the conversation checks for itself', async () => {
    const path = writeConfigFile({
      ...BASE_FILE,
      output: 'mac',
      handsFree: 'off',
      followUps: 'on',
    });

    const loaded = await fetchConfig(path, {});

    expect(loaded.ok && [loaded.config.handsFree, loaded.config.followUps]).toEqual([false, true]);
  });
});

describe('the listening cue setting', () => {
  it('is off in the shipped config', async () => {
    const loaded = await fetchConfig(SHIPPED_CONFIG, {});

    expect(loaded.ok && loaded.config.listeningCue).toBe(false);
  });

  it('is off when the config file says "off"', async () => {
    const path = writeConfigFile({ ...BASE_FILE, output: 'mac', listeningCue: 'off' });

    const loaded = await fetchConfig(path, {});

    expect(loaded.ok && loaded.config.listeningCue).toBe(false);
  });

  it('is overridden by the environment, whichever way', async () => {
    const on = writeConfigFile({ ...BASE_FILE, output: 'mac', listeningCue: 'on' });
    const off = writeConfigFile({ ...BASE_FILE, output: 'mac', listeningCue: 'off' });

    const turnedOff = await fetchConfig(on, { BENI_LISTENING_CUE: 'off' });
    const turnedOn = await fetchConfig(off, { BENI_LISTENING_CUE: 'on' });

    expect(turnedOff.ok && turnedOff.config.listeningCue).toBe(false);
    expect(turnedOn.ok && turnedOn.config.listeningCue).toBe(true);
  });

  it.each([[true], ['yes'], [1]])('rejects %j in the config file', async (value) => {
    const path = writeConfigFile({ ...BASE_FILE, output: 'mac', listeningCue: value });

    const loaded = await fetchConfig(path, {});

    expect(loaded).toEqual({
      ok: false,
      errors: [
        `"listeningCue" in beni-voice.config.json must be "on" or "off", not ${JSON.stringify(value)}`,
      ],
    });
  });

  it('rejects an override that is neither "on" nor "off", whatever the file says', async () => {
    const path = writeConfigFile({ ...BASE_FILE, output: 'mac' });

    const loaded = await fetchConfig(path, { BENI_LISTENING_CUE: 'true' });

    expect(loaded).toEqual({
      ok: false,
      errors: ['BENI_LISTENING_CUE must be "on" or "off", not "true"'],
    });
  });

  it('is required in the config file, as every setting is', async () => {
    const withoutIt = Object.entries(BASE_FILE).filter(([key]) => key !== 'listeningCue');
    const path = writeConfigFile({ ...Object.fromEntries(withoutIt), output: 'mac' });

    const loaded = await fetchConfig(path, {});

    expect(loaded).toEqual({
      ok: false,
      errors: ['"listeningCue" in beni-voice.config.json must be "on" or "off", not undefined'],
    });
  });

  it('is independent of the hands-free and follow-ups settings, which the conversation checks for itself', async () => {
    const path = writeConfigFile({
      ...BASE_FILE,
      output: 'mac',
      handsFree: 'off',
      followUps: 'off',
      listeningCue: 'on',
    });

    const loaded = await fetchConfig(path, {});

    expect(
      loaded.ok && [loaded.config.handsFree, loaded.config.followUps, loaded.config.listeningCue],
    ).toEqual([false, false, true]);
  });
});

/** What the config says of the robot output's streaming: null for the Mac's, which has none. */
async function fetchStreaming(
  path: string,
  env: Record<string, string> = {},
): Promise<boolean | null> {
  const loaded = await fetchConfig(path, env);
  if (!loaded.ok) {
    throw new Error(loaded.errors.join('\n'));
  }
  return loaded.config.output.kind === 'robot' ? loaded.config.output.streaming : null;
}

/** The environment that has the shipped config's robot output, which its file already describes. */
const ROBOT_OUTPUT_ENV = { BENI_OUTPUT: 'robot' };

describe('the robot streaming setting', () => {
  it("is off in the shipped config, for the robot's output", async () => {
    expect(await fetchStreaming(SHIPPED_CONFIG, ROBOT_OUTPUT_ENV)).toBe(false);
  });

  it('is on when the config file says "on"', async () => {
    const path = writeConfigFile({
      ...BASE_FILE,
      output: 'robot',
      robot: { cockpitUrl: 'http://127.0.0.1:8000' },
      robotStreaming: 'on',
    });

    expect(await fetchStreaming(path)).toBe(true);
  });

  it('is overridden by the environment, whichever way', async () => {
    const robot = { output: 'robot', robot: { cockpitUrl: 'http://127.0.0.1:8000' } };
    const on = writeConfigFile({ ...BASE_FILE, ...robot, robotStreaming: 'on' });
    const off = writeConfigFile({ ...BASE_FILE, ...robot, robotStreaming: 'off' });

    expect(await fetchStreaming(on, { BENI_ROBOT_STREAMING: 'off' })).toBe(false);
    expect(await fetchStreaming(off, { BENI_ROBOT_STREAMING: 'on' })).toBe(true);
  });

  it.each([[true], ['yes'], [1], [null]])('rejects %j in the config file', async (value) => {
    const path = writeConfigFile({ ...BASE_FILE, output: 'mac', robotStreaming: value });

    const loaded = await fetchConfig(path, {});

    expect(loaded).toEqual({
      ok: false,
      errors: [
        `"robotStreaming" in beni-voice.config.json must be "on" or "off", not ${JSON.stringify(value)}`,
      ],
    });
  });

  it('rejects an override that is neither "on" nor "off", whatever the file says', async () => {
    const path = writeConfigFile({ ...BASE_FILE, output: 'mac' });

    const loaded = await fetchConfig(path, { BENI_ROBOT_STREAMING: 'true' });

    expect(loaded).toEqual({
      ok: false,
      errors: ['BENI_ROBOT_STREAMING must be "on" or "off", not "true"'],
    });
  });

  it('is required in the config file, as every setting is', async () => {
    const withoutIt = Object.entries(BASE_FILE).filter(([key]) => key !== 'robotStreaming');
    const path = writeConfigFile({ ...Object.fromEntries(withoutIt), output: 'mac' });

    const loaded = await fetchConfig(path, {});

    expect(loaded).toEqual({
      ok: false,
      errors: ['"robotStreaming" in beni-voice.config.json must be "on" or "off", not undefined'],
    });
  });

  it("is checked whatever the output is, and carried by the robot's output only", async () => {
    const mac = writeConfigFile({ ...BASE_FILE, output: 'mac', robotStreaming: 'on' });
    const robot = writeConfigFile({
      ...BASE_FILE,
      output: 'robot',
      robot: { cockpitUrl: 'http://127.0.0.1:8000' },
      robotStreaming: 'on',
    });

    const withTheMac = await fetchConfig(mac, {});
    const withTheRobot = await fetchConfig(robot, {});

    expect(withTheMac.ok && withTheMac.config.output).toEqual({ kind: 'mac' });
    expect(withTheRobot.ok && withTheRobot.config.output).toEqual({
      kind: 'robot',
      cockpitUrl: 'http://127.0.0.1:8000/',
      input: 'robot',
      streaming: true,
    });
  });

  it("is told with the output's errors, so that one run says all that is wrong", async () => {
    const path = writeConfigFile({
      ...BASE_FILE,
      output: 'robot',
      robot: { cockpitUrl: 'ftp://127.0.0.1' },
      robotStreaming: 'maybe',
    });

    const loaded = await fetchConfig(path, {});

    expect(loaded).toEqual({
      ok: false,
      errors: [
        '"robotStreaming" in beni-voice.config.json must be "on" or "off", not "maybe"',
        '"robot.cockpitUrl" in beni-voice.config.json must be an http(s) URL, not "ftp://127.0.0.1"',
      ],
    });
  });

  it('is told with the other errors, so that one run says all that is wrong', async () => {
    const path = writeConfigFile({
      ...BASE_FILE,
      output: 'mac',
      handsFree: 'maybe',
      robotStreaming: 'maybe',
    });

    const loaded = await fetchConfig(path, {});

    expect(loaded).toEqual({
      ok: false,
      errors: [
        '"handsFree" in beni-voice.config.json must be "on" or "off", not "maybe"',
        '"robotStreaming" in beni-voice.config.json must be "on" or "off", not "maybe"',
      ],
    });
  });
});

describe("the conversation's settings", () => {
  it('are the language, the history, the active sources, the question limits, the follow-ups and the listening cue of the config', async () => {
    const path = writeConfigFile({
      ...BASE_FILE,
      output: 'mac',
      language: 'en',
      history: { exchanges: 4 },
      sources: ['mail'],
      question: { silenceMs: 600, noSpeechMs: 3000, limitMs: 20_000 },
      followUps: 'off',
      listeningCue: 'on',
    });

    const loaded = await fetchConfig(path, {});

    expect(loaded.ok && makeConversationSettings(loaded.config)).toEqual({
      language: 'en',
      historyExchanges: 4,
      sources: ['mail'],
      question: { silenceMs: 600, noSpeechMs: 3000, limitMs: 20_000 },
      followUps: false,
      listeningCue: true,
      listensThroughTheRobot: false,
    });
  });

  it('say no listening cue when the config turns it off', async () => {
    const path = writeConfigFile({
      ...BASE_FILE,
      output: 'mac',
      followUps: 'on',
      listeningCue: 'off',
    });

    const loaded = await fetchConfig(path, {});

    expect(loaded.ok && makeConversationSettings(loaded.config).listeningCue).toBe(false);
  });

  it("listen through the robot only with the robot's output and its microphone as the input", async () => {
    const path = writeConfigFile({
      ...BASE_FILE,
      output: 'robot',
      robot: { cockpitUrl: 'http://127.0.0.1:8000' },
    });

    const robotInput = await fetchConfig(path, {});
    const macInput = await fetchConfig(path, { BENI_INPUT: 'mac' });

    expect(
      robotInput.ok && makeConversationSettings(robotInput.config).listensThroughTheRobot,
    ).toBe(true);
    expect(macInput.ok && makeConversationSettings(macInput.config).listensThroughTheRobot).toBe(
      false,
    );
  });

  it('can be for another session language than the config, as the tests need', async () => {
    const path = writeConfigFile({ ...BASE_FILE, output: 'mac', language: 'en' });

    const loaded = await fetchConfig(path, {});

    expect(loaded.ok && makeConversationSettings(loaded.config, 'fr').language).toBe('fr');
  });

  it('can be for the sources that started rather than those of the config', async () => {
    const path = writeConfigFile({ ...BASE_FILE, output: 'mac' });

    const loaded = await fetchConfig(path, {});

    expect(loaded.ok && makeConversationSettings(loaded.config, 'fr', ['chat']).sources).toEqual([
      'chat',
    ]);
  });
});

describe("the brain's settings", () => {
  it('are the language and the default city of the config', async () => {
    const path = writeConfigFile({ ...BASE_FILE, output: 'mac', language: 'en', place: 'Lyon' });

    const loaded = await fetchConfig(path, {});

    expect(loaded.ok && makeBrainSettings(loaded.config)).toEqual({
      language: 'en',
      place: 'Lyon',
    });
  });

  it('can be for another session language than the config, as the tests need', async () => {
    const path = writeConfigFile({ ...BASE_FILE, output: 'mac', language: 'en' });

    const loaded = await fetchConfig(path, {});

    expect(loaded.ok && makeBrainSettings(loaded.config, 'fr').language).toBe('fr');
  });
});

describe('the output target setting', () => {
  it('is the Mac in the shipped config', async () => {
    const loaded = await fetchConfig(SHIPPED_CONFIG, {});

    expect(loaded.ok && loaded.config.output).toEqual({ kind: 'mac' });
  });

  it("selects the robot, with nebi-cockpit's URL", async () => {
    const path = writeConfigFile({
      ...BASE_FILE,
      output: 'robot',
      robot: { cockpitUrl: 'http://127.0.0.1:8000' },
    });

    const loaded = await fetchConfig(path, {});

    expect(loaded.ok && loaded.config.output).toEqual({
      kind: 'robot',
      cockpitUrl: 'http://127.0.0.1:8000/',
      input: 'robot',
      streaming: false,
    });
  });

  it("listens through the robot's microphone by default with the robot output, and through the Mac's with input mac", async () => {
    const path = writeConfigFile({
      ...BASE_FILE,
      output: 'robot',
      robot: { cockpitUrl: 'http://127.0.0.1:8000' },
    });

    const byDefault = await fetchConfig(path, {});
    const onTheMac = await fetchConfig(path, { BENI_INPUT: 'mac' });

    expect(byDefault.ok && byDefault.config.output).toEqual({
      kind: 'robot',
      cockpitUrl: 'http://127.0.0.1:8000/',
      input: 'robot',
      streaming: false,
    });
    expect(onTheMac.ok && onTheMac.config.output).toEqual({
      kind: 'robot',
      cockpitUrl: 'http://127.0.0.1:8000/',
      input: 'mac',
      streaming: false,
    });
  });

  it("refuses the robot's microphone with the Mac's output, and an input that it does not know", async () => {
    const robotInput = writeConfigFile({ ...BASE_FILE, output: 'mac', input: 'robot' });
    const unknownInput = writeConfigFile({ ...BASE_FILE, output: 'mac', input: 'headset' });

    expect(await fetchConfig(robotInput, {})).toEqual({
      ok: false,
      errors: [
        '"input" in beni-voice.config.json must be "mac" with the Mac\'s output, not "robot"',
      ],
    });
    expect(await fetchConfig(unknownInput, {})).toEqual({
      ok: false,
      errors: ['"input" in beni-voice.config.json must be "robot" or "mac", not "headset"'],
    });
  });

  it.each<{ what: string; output: OutputSettings; listens: boolean }>([
    { what: "the Mac's output", output: { kind: 'mac' }, listens: false },
    {
      what: "the robot's output and the Mac's microphone",
      output: {
        kind: 'robot',
        cockpitUrl: 'http://127.0.0.1:8000/',
        input: 'mac',
        streaming: false,
      },
      listens: false,
    },
    {
      what: "the robot's output and its own microphone",
      output: {
        kind: 'robot',
        cockpitUrl: 'http://127.0.0.1:8000/',
        input: 'robot',
        streaming: false,
      },
      listens: true,
    },
  ])('says whether Beni listens through the robot with $what', ({ output, listens }) => {
    expect(listensThroughTheRobot(output)).toBe(listens);
  });

  it('is overridden by the environment', async () => {
    const path = writeConfigFile({
      ...BASE_FILE,
      output: 'mac',
      robot: { cockpitUrl: 'http://127.0.0.1:8000' },
    });

    const loaded = await fetchConfig(path, {
      BENI_OUTPUT: 'robot',
      BENI_COCKPIT_URL: 'http://127.0.0.1:9000',
    });

    expect(loaded.ok && loaded.config.output).toEqual({
      kind: 'robot',
      cockpitUrl: 'http://127.0.0.1:9000/',
      input: 'robot',
      streaming: false,
    });
  });

  it('ignores the robot settings and the environment variables that it does not know', async () => {
    const path = writeConfigFile({
      ...BASE_FILE,
      output: 'robot',
      robot: { voice: 'loud', port: 9000, cockpitUrl: 'http://127.0.0.1:8000' },
    });

    const loaded = await fetchConfig(path, { BENI_ROBOT_VOICE: 'loud', BENI_ROBOT_PORT: '9000' });

    expect(loaded.ok && loaded.config.output).toEqual({
      kind: 'robot',
      cockpitUrl: 'http://127.0.0.1:8000/',
      input: 'robot',
      streaming: false,
    });
  });

  it('ignores the robot settings for the Mac', async () => {
    const path = writeConfigFile({ ...BASE_FILE, output: 'mac', robot: { cockpitUrl: 'none' } });

    const loaded = await fetchConfig(path, {});

    expect(loaded.ok && loaded.config.output).toEqual({ kind: 'mac' });
  });

  it('rejects an unknown target, and a robot without usable settings', async () => {
    const path = writeConfigFile({
      ...BASE_FILE,
      output: 'robot',
      robot: { cockpitUrl: 'ftp://127.0.0.1' },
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
        '"robot.cockpitUrl" in beni-voice.config.json must be an http(s) URL, not "ftp://127.0.0.1"',
      ],
    });
  });
});
