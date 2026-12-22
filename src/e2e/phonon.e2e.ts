import { setTimeout as sleep } from 'node:timers/promises';
import { beforeAll, describe, expect, inject, it } from 'vitest';

import { makePhononVoice } from '../adapters/phonon-voice.ts';
import type { SpeechLimits } from '../adapters/speech-stream.ts';
import { makeTranscriptionClient } from '../adapters/transcription-client.ts';
import { computeWavAudioMs } from '../audio/wav.ts';
import type { Config } from '../config.ts';
import { SPOKEN_MESSAGES } from '../conversation/messages.ts';
import type { VoiceProvider } from '../conversation/ports.ts';
import { gatherSpeech, renderPhrase } from '../conversation/speech.ts';
import {
  BeniVoiceProcess,
  describeCommandTurn,
  fetchTestConfig,
  findBeniLines,
  findFreePort,
  findLatePieces,
  occurrences,
  recordVoiceTurn,
  runCommandTurn,
  startFakeTranscription,
  THREE_SENTENCES,
} from './support.ts';

// End-to-end tests of Phonon, against the real server that the end-to-end setup starts with
// scripts/phonon.sh, or the one that BENI_PHONON_URL names, with the voice of the config file,
// and the real transcription service. Nothing is played aloud.

/** Twice what beni-voice gives Phonon, so that a busy Mac does not fail the round trip. */
const PHONON_LIMITS: SpeechLimits = {
  firstSamplesLimitMs: 4_000,
  pieceGapLimitMs: 4_000,
  wholeLimitMs: null,
};

let config: Config;

beforeAll(async () => {
  config = await fetchTestConfig();
});

/** The URL of a Phonon server on a port where nothing listens. */
async function makeUnusedPhononUrl(): Promise<string> {
  return `http://127.0.0.1:${String(await findFreePort())}/v1`;
}

function makeVoice(signal: AbortSignal): VoiceProvider {
  return makePhononVoice({
    url: config.voices.phononUrl,
    voices: config.voices.phonon,
    limits: PHONON_LIMITS,
    signal,
  });
}

describe("Phonon's server", () => {
  it('answers, with French among its languages', async () => {
    const response = await fetch(`${inject('phononUrl')}/models`);

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      data: [{ languages: expect.arrayContaining(['fr']) as unknown }],
    });
  });
});

describe("Phonon's voice", () => {
  it('says French that the transcription service hears back', async () => {
    const session = new AbortController();
    try {
      const transcriber = makeTranscriptionClient({
        url: config.transcriptionUrl,
        signal: session.signal,
      });

      const speech = await gatherSpeech(
        makeVoice(session.signal).synthesize("Bonjour, il fait beau aujourd'hui à Paris.", 'fr'),
      );
      if (!speech.ok) {
        throw new Error(`Phonon did not speak: ${speech.error}`);
      }
      const heard = await transcriber.transcribe(speech.wav, 'fr');

      expect(heard.ok ? 'heard' : heard.error).toBe('heard');
      const transcript = heard.ok ? heard.text.toLowerCase() : '';
      for (const word of ['bonjour', 'beau', 'paris']) {
        expect(transcript).toContain(word);
      }
    } finally {
      session.abort();
    }
  });

  it('still has the transcription service hear the last word of a sentence once the silence that ends its audio is cut', async () => {
    const session = new AbortController();
    try {
      const transcriber = makeTranscriptionClient({
        url: config.transcriptionUrl,
        signal: session.signal,
      });

      const rendered = await renderPhrase(
        [makeVoice(session.signal)],
        "Bonjour, il fait beau aujourd'hui à Paris.",
        'fr',
      );
      if (!rendered.ok) {
        throw new Error(`Phonon did not speak: ${rendered.error}`);
      }
      const heard = await transcriber.transcribe(rendered.wav, 'fr');

      expect(heard.ok ? 'heard' : heard.error).toBe('heard');
      expect(heard.ok ? heard.text.toLowerCase() : '').toContain('paris');
    } finally {
      session.abort();
    }
  });

  it('has the listening cue last less than 0.8 s, and its last word still heard, once the silence that ends its audio is cut', async () => {
    const session = new AbortController();
    try {
      const transcriber = makeTranscriptionClient({
        url: config.transcriptionUrl,
        signal: session.signal,
      });

      const rendered = await renderPhrase(
        [makeVoice(session.signal)],
        SPOKEN_MESSAGES.fr.listeningCue,
        'fr',
      );
      if (!rendered.ok) {
        throw new Error(`Phonon did not speak: ${rendered.error}`);
      }
      const heard = await transcriber.transcribe(rendered.wav, 'fr');

      // Phonon ends the cue with a silence that the cut leaves 50 ms of (see SILENCE_LEVEL_DBFS).
      expect(computeWavAudioMs(rendered.wav)).toBeLessThan(800);
      expect(heard.ok ? 'heard' : heard.error).toBe('heard');
      expect(heard.ok ? heard.text.toLowerCase() : '').toContain('écoute');
    } finally {
      session.abort();
    }
  });

  it('has Beni speak within 0.5 s of the request, kept warm while the presenter speaks, and stays ahead of him to the end', async () => {
    const session = new AbortController();
    try {
      const { writes, problems, logs } = await recordVoiceTurn(
        makeVoice(session.signal),
        THREE_SENTENCES,
      );

      expect(problems).toEqual([]);
      expect(logs).not.toContain('voice_keep_warm_failed');
      expect(writes[0]?.atMs ?? Number.POSITIVE_INFINITY).toBeLessThan(500);
      expect(findLatePieces(writes)).toEqual([]);
      expect(writes.at(-1)?.audioMs).toBeGreaterThan(5_000);
    } finally {
      session.abort();
    }
  });
});

describe('the beni-voice command with Phonon', () => {
  it('speaks with Phonon first', async () => {
    const beniVoice = await runCommandTurn({ BENI_LANGUAGE: 'fr', BENI_VOICES: 'phonon,say' });

    expect(beniVoice.stdout).toContain('Voices: phonon, then say.');
    expect(beniVoice.stdout).toMatch(/· synthesis phonon \d+\.\d\d s ·/);
    expect(beniVoice.stdout).not.toContain('Problem with');
  });

  it('warns that Phonon is off without its server, says how to start it, and speaks with say', async () => {
    const url = await makeUnusedPhononUrl();

    const beniVoice = await runCommandTurn({
      BENI_LANGUAGE: 'fr',
      BENI_VOICES: 'phonon,say',
      BENI_PHONON_URL: url,
    });

    expect(beniVoice.stderr).toContain(`Phonon is off, as its server at ${url} did not answer: `);
    expect(beniVoice.stderr).toContain('Start it with: scripts/phonon.sh start');
    expect(beniVoice.stdout).toContain('Voices: say.');
    expect(beniVoice.stdout).toMatch(/· synthesis say \d+\.\d\d s ·/);
  });

  it('does not start with Phonon as its only voice and no server, and says how to bring it back', async () => {
    const beniVoice = new BeniVoiceProcess({
      BENI_LANGUAGE: 'fr',
      BENI_VOICES: 'phonon',
      BENI_PHONON_URL: await makeUnusedPhononUrl(),
    });

    expect(await beniVoice.exited).toBe(1);
    expect(beniVoice.stderr).toContain('beni-voice has no voice left to speak with.');
    expect(beniVoice.stderr).toContain('- Phonon: Start it with: scripts/phonon.sh start');
    expect(beniVoice.stdout).not.toContain('Beni is ready');
  });

  it('ends a turn quit during the answer as a quit: no problem, no cut, no timings', async () => {
    const beniVoice = new BeniVoiceProcess({ BENI_LANGUAGE: 'fr', BENI_VOICES: 'phonon,say' });
    await beniVoice.until(() => beniVoice.stdout.includes('Press Enter to talk'));
    beniVoice.pressEnter();
    await beniVoice.until(() => beniVoice.stdout.includes('Listening'));
    await sleep(1_500);
    beniVoice.pressEnter();
    await beniVoice.until(() => beniVoice.stdout.includes('Speaking'));
    beniVoice.interrupt();

    expect(await beniVoice.exited).toBe(0);
    expect(beniVoice.stdout).not.toContain('Problem with');
    expect(beniVoice.stdout).not.toMatch(/· synthesis /);
    expect(beniVoice.stderr).toContain('"event":"turn_quit"');
    expect(beniVoice.stderr).not.toContain('"event":"voice_cut"');
  });

  it('stops a turn with Enter while Beni speaks, leaving no ffplay, and listens at the next press', async () => {
    const beniVoice = new BeniVoiceProcess({ BENI_LANGUAGE: 'fr', BENI_VOICES: 'phonon,say' });
    await beniVoice.until(() => beniVoice.stdout.includes('Press Enter to talk'));
    beniVoice.pressEnter();
    await beniVoice.until(() => beniVoice.stdout.includes('Listening'));
    await sleep(1_500);
    beniVoice.pressEnter();
    await beniVoice.until(() => beniVoice.stdout.includes('Speaking'));

    beniVoice.pressEnter();
    await beniVoice.until(() => occurrences(beniVoice.stdout, 'Press Enter to talk') === 2);
    const ffplayLeft = beniVoice.findFfplayPids();
    beniVoice.pressEnter();
    await beniVoice.until(() => occurrences(beniVoice.stdout, 'Listening') === 2);
    beniVoice.interrupt();

    expect(await beniVoice.exited).toBe(0);
    expect(ffplayLeft).toEqual([]);
    expect(beniVoice.stdout).toContain('Stopped.');
    expect(beniVoice.stdout).not.toContain('Problem with');
    expect(beniVoice.stdout).not.toMatch(/· synthesis /);
    expect(beniVoice.stderr).toContain('"event":"turn_stopped","during":"speaking"');
    expect(beniVoice.stderr).not.toContain('"event":"voice_cut"');
  });

  // The command records the microphone, where nobody speaks: a fake transcription service hears
  // the question. The model and Twake are real, so the answer tells what the agenda holds: only
  // its line count, the timings and the logs are checked, as counts and booleans, so that a failed
  // expectation prints no line of the terminal or of the logs. Each gives the description of the
  // turn as its message, which holds no Twake data and names the stage of each problem, so that a
  // failure says which stage had it.
  it('says that it reads the agenda before the answer to a question about it', async () => {
    const transcription = await startFakeTranscription(
      "Qu'est-ce que j'ai à l'agenda aujourd'hui ?",
    );
    try {
      const beniVoice = await runCommandTurn(
        {
          BENI_LANGUAGE: 'fr',
          BENI_VOICES: 'phonon,say',
          BENI_TRANSCRIPTION_URL: transcription.url,
        },
        { showsTwakeData: true },
      );

      const description = describeCommandTurn(beniVoice);
      const beniLines = findBeniLines(beniVoice.stdout);
      expect(beniLines.length, description).toBe(2);
      expect(beniLines[0] === 'Beni: Je regarde votre agenda.', description).toBe(true);
      expect(beniVoice.stdout.includes('Problem with'), description).toBe(false);
      const timings = /· acknowledgement (\d+\.\d\d) s · first audio (\d+\.\d\d) s/.exec(
        beniVoice.stdout,
      );
      expect(timings?.length, description).toBe(3);
      expect(Number(timings?.[1]), description).toBeLessThan(Number(timings?.[2]));
      const acknowledgementsReady =
        '"event":"acknowledgements_ready","calendar":"phonon","mail":"phonon","chat":"phonon"';
      expect(beniVoice.stderr.includes(acknowledgementsReady), description).toBe(true);
      expect(beniVoice.stderr.includes('acknowledgement_failed'), description).toBe(false);
    } finally {
      await transcription.close();
    }
  });

  it('says that Phonon is off in an English session, and speaks with say', async () => {
    const beniVoice = await runCommandTurn({ BENI_LANGUAGE: 'en', BENI_VOICES: 'phonon,say' });

    expect(beniVoice.stderr).toContain(
      'Phonon is off, as it speaks only French here, and the session is in English.',
    );
    expect(beniVoice.stdout).toContain('Voices: say.');
    expect(beniVoice.stdout).toMatch(/· synthesis say \d+\.\d\d s ·/);
  });
});
