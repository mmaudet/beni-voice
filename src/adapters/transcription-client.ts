import type { SessionLanguage } from '../conversation/language.ts';
import type { Transcriber, Transcription } from '../conversation/ports.ts';
import { describeError } from '../errors.ts';

const HEALTH_TIMEOUT_MS = 2_000;
// Transcribing two minutes of audio, the service's limit, takes a few seconds; a service that
// takes longer is stuck.
const TRANSCRIPTION_TIMEOUT_MS = 30_000;

export interface TranscriptionClientOptions {
  /** Base URL of a service with an OpenAI-compatible transcription endpoint. */
  readonly url: string;
  /** Aborting it cancels any request. */
  readonly signal: AbortSignal;
}

export type ServiceHealth = { readonly ok: true } | { readonly ok: false; readonly error: string };

export function makeTranscriptionClient(options: TranscriptionClientOptions): Transcriber {
  const endpoint = makeServiceUrl(options.url, 'v1/audio/transcriptions');
  return {
    transcribe: async (wav: Uint8Array, language: SessionLanguage): Promise<Transcription> => {
      const form = new FormData();
      form.append('file', new Blob([new Uint8Array(wav)], { type: 'audio/wav' }), 'question.wav');
      form.append('language', language);
      let response: Response;
      try {
        response = await fetch(endpoint, {
          method: 'POST',
          body: form,
          signal: AbortSignal.any([options.signal, AbortSignal.timeout(TRANSCRIPTION_TIMEOUT_MS)]),
        });
      } catch (error: unknown) {
        return {
          ok: false,
          error: `the transcription service at ${options.url} did not answer: ${describeError(error)}`,
        };
      }
      const body = await readJson(response);
      if (!response.ok) {
        return { ok: false, error: findErrorMessage(body) ?? `HTTP ${String(response.status)}` };
      }
      if (!hasText(body)) {
        return { ok: false, error: 'the transcription service sent a response without text' };
      }
      return { ok: true, text: body.text };
    },
  };
}

/** Asks the transcription service whether it is up and its model is loaded. */
export async function fetchTranscriptionHealth(url: string): Promise<ServiceHealth> {
  try {
    const response = await fetch(makeServiceUrl(url, 'health'), {
      signal: AbortSignal.timeout(HEALTH_TIMEOUT_MS),
    });
    return response.ok ? { ok: true } : { ok: false, error: `HTTP ${String(response.status)}` };
  } catch (error: unknown) {
    return { ok: false, error: describeError(error) };
  }
}

function makeServiceUrl(base: string, path: string): URL {
  return new URL(path, base.endsWith('/') ? base : `${base}/`);
}

async function readJson(response: Response): Promise<unknown> {
  try {
    return await response.json();
  } catch {
    return null;
  }
}

function hasText(body: unknown): body is { text: string } {
  return (
    typeof body === 'object' && body !== null && 'text' in body && typeof body.text === 'string'
  );
}

/** Reads the message of an OpenAI-style error body: {"error": {"message": "..."}}. */
function findErrorMessage(body: unknown): string | null {
  if (typeof body !== 'object' || body === null || !('error' in body)) {
    return null;
  }
  const { error } = body;
  if (typeof error !== 'object' || error === null || !('message' in error)) {
    return null;
  }
  return typeof error.message === 'string' ? error.message : null;
}
