import { rmSync } from 'node:fs';

import { makeSayVoice } from '../adapters/say-voice.ts';
import { makeTranscriptionClient } from '../adapters/transcription-client.ts';
import type { SessionLanguage, VoicesByLanguage } from '../conversation/language.ts';
import type { Transcriber } from '../conversation/ports.ts';
import { describeError } from '../errors.ts';
import { normalizeToOneLine } from '../text.ts';
import { fetchSaidQuestion, makeTestTempDir } from './support.ts';

/** A short question in French, which the service has the model hear after its French primer. */
const WARM_UP_PHRASE = 'Qui es-tu ?';
const WARM_UP_LANGUAGE: SessionLanguage = 'fr';

/**
 * The phrase that warms the transcription service up, a WAV as the microphone records it, which
 * say speaks. The setup makes it before it starts the service, so that a say or an ffmpeg that
 * cannot make it fails the setup on its own, with no service to stop and none to blame.
 */
export async function fetchWarmUpPhrase(voices: VoicesByLanguage): Promise<Uint8Array> {
  try {
    return await fetchSaidWarmUpPhrase(voices);
  } catch (error: unknown) {
    throw new Error(
      `The phrase that warms the tests' transcription service up could not be made: ${describeError(error)}`,
      { cause: error },
    );
  }
}

async function fetchSaidWarmUpPhrase(voices: VoicesByLanguage): Promise<Uint8Array> {
  const tempDir = makeTestTempDir();
  const session = new AbortController();
  try {
    const voice = makeSayVoice({ voices, tempDir, signal: session.signal });
    return await fetchSaidQuestion(voice, WARM_UP_PHRASE, WARM_UP_LANGUAGE);
  } finally {
    session.abort();
    removeTempDir(tempDir);
  }
}

/**
 * Removes a temporary folder. One that stays is no reason to fail the run, which is about the
 * service, so it is only told on stderr.
 */
export function removeTempDir(tempDir: string): void {
  try {
    rmSync(tempDir, { recursive: true, force: true });
  } catch (error: unknown) {
    process.stderr.write(
      `The temporary folder ${tempDir} could not be removed: ${describeError(error)}\n`,
    );
  }
}

/**
 * Why the service could not transcribe the phrase, a WAV as the microphone records it, into some
 * text: it refused the phrase, did not answer, or heard nothing in it. Null once it did.
 *
 * The warm-up is there because a first transcription once came back empty, during #92, and passed
 * on a rerun. Failing the run on a first empty text would trade a flaky test for a flaky setup, so
 * a transcription that fails or hears nothing is made once more, and only the second one's problem
 * counts. There is no third: a service that fails twice in a row is taken for broken, not cold.
 * When the second one answers, a line on stderr tells how the first went wrong, so that the runs
 * show how often a first transcription does.
 */
export async function findTranscriptionProblem(
  url: string,
  phrase: Uint8Array,
): Promise<string | null> {
  const session = new AbortController();
  try {
    const client = makeTranscriptionClient({ url, signal: session.signal });
    const firstProblem = await findAttemptProblem(client, phrase);
    if (firstProblem === null) {
      return null;
    }
    const secondProblem = await findAttemptProblem(client, phrase);
    if (secondProblem !== null) {
      return secondProblem.problem;
    }
    process.stderr.write(
      `The warm-up of the tests' transcription service needed a second try: the first transcription ${firstProblem.outcome}, the second one answered.\n`,
    );
    return null;
  } finally {
    session.abort();
  }
}

/** What went wrong with one transcription of the phrase, as the setup and the notice tell it. */
interface AttemptProblem {
  /** What the failure of the setup says after the name of the service. */
  readonly problem: string;
  /** What the notice of a second try says after "the first transcription". */
  readonly outcome: string;
}

/** What went wrong with one transcription of the phrase, or null once it gave some text. */
async function findAttemptProblem(
  client: Transcriber,
  phrase: Uint8Array,
): Promise<AttemptProblem | null> {
  const heard = await client.transcribe(phrase, WARM_UP_LANGUAGE);
  if (!heard.ok) {
    return {
      problem: `could not transcribe the phrase that warms it up: ${heard.error}`,
      outcome: `failed (${normalizeToOneLine(heard.error)})`,
    };
  }
  return heard.text.trim() === ''
    ? { problem: 'heard nothing in the phrase that warms it up', outcome: 'came back empty' }
    : null;
}
