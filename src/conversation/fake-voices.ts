import type { SpeechPiece, VoiceProvider } from './ports.ts';

// The voices that the tests of the rendering of a phrase, and of the silence that ends a voice's
// audio, ask: each gives its pieces as a stream, so that none is a generator, which a lint rule
// would have each of them excuse.

/**
 * A voice that speaks the given pieces, and notes the text and the language that it was asked for,
 * each as `name: text (language)`.
 */
export function makeSpeakingVoice(
  name: string,
  pieces: readonly Uint8Array[],
  asked: string[] = [],
): VoiceProvider {
  return {
    name,
    synthesize: (text, language) => {
      asked.push(`${name}: ${text} (${language})`);
      return ReadableStream.from(pieces.map((bytes): SpeechPiece => ({ ok: true, bytes })));
    },
  };
}

/** A voice that cannot speak: it gives its reason as the failure of its first piece. */
export function makeFailingVoice(name: string, error: string): VoiceProvider {
  return {
    name,
    synthesize: () => ReadableStream.from<SpeechPiece>([{ ok: false, error }]),
  };
}

/** A voice that breaks its contract: its pieces end in a throw, before the first of them. */
export function makeThrowingVoice(name: string, message: string): VoiceProvider {
  return {
    name,
    synthesize: () =>
      new ReadableStream<SpeechPiece>({ pull: () => Promise.reject(new Error(message)) }),
  };
}

/** A voice that speaks the given pieces, and then fails, with the reason as one more piece. */
export function makeFailingAfterVoice(
  name: string,
  pieces: readonly Uint8Array[],
  error: string,
): VoiceProvider {
  return {
    name,
    synthesize: () =>
      ReadableStream.from<SpeechPiece>([
        ...pieces.map((bytes): SpeechPiece => ({ ok: true, bytes })),
        { ok: false, error },
      ]),
  };
}

/** A voice that speaks the given pieces, and then breaks its contract: its pieces end in a throw. */
export function makeThrowingAfterVoice(
  name: string,
  pieces: readonly Uint8Array[],
  message: string,
): VoiceProvider {
  return {
    name,
    synthesize: () => {
      let next = 0;
      return new ReadableStream<SpeechPiece>({
        pull: (controller) => {
          const bytes = pieces[next];
          next += 1;
          if (bytes === undefined) {
            return Promise.reject(new Error(message));
          }
          controller.enqueue({ ok: true, bytes });
          return Promise.resolve();
        },
      });
    },
  };
}

/** A voice that ends without a single piece. */
export function makeSilentVoice(name: string): VoiceProvider {
  return {
    name,
    synthesize: () => ReadableStream.from<SpeechPiece>([]),
  };
}
