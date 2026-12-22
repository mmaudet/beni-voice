import { describe, expect, it } from 'vitest';

import { joinBytes } from '../audio/join-bytes.ts';
import { makeStreamedWav } from '../audio/streamed-wav.ts';
import { computeWavAudioMs, encodeWav, WAV_HEADER_BYTES } from '../audio/wav.ts';
import {
  makeFailingAfterVoice,
  makeFailingVoice,
  makeSilentVoice,
  makeSpeakingVoice,
  makeThrowingAfterVoice,
  makeThrowingVoice,
} from './fake-voices.ts';
import type { SpeechPiece } from './ports.ts';
import { askForSpeech, type CutSpeechPiece, renderPhrase } from './speech.ts';

/** A WAV of 20 ms of silence, which a voice speaks in two pieces. */
const WAV = encodeWav(new Uint8Array(1_920), 48_000);
const PIECES = [WAV.slice(0, 20), WAV.slice(20)];

describe('the rendering of a phrase with the first voice of the chain that can speak it', () => {
  it('gives the audio of the first voice that speaks, with its name, and asks no voice after it', async () => {
    const asked: string[] = [];
    const voices = [makeFailingVoice('phonon', 'is down'), makeSpeakingVoice('say', PIECES, asked)];
    const unused = makeSpeakingVoice('gradium', PIECES, asked);

    const rendered = await renderPhrase([...voices, unused], "Je t'écoute.", 'fr');

    expect(rendered).toEqual({ ok: true, voice: 'say', wav: WAV });
    expect(asked).toEqual(["say: Je t'écoute. (fr)"]);
  });

  it('gives why each voice could not, in the order of the chain, when none can', async () => {
    const rendered = await renderPhrase(
      [
        makeFailingVoice('phonon', 'Phonon answered 503'),
        makeFailingVoice('gradium', 'the key was refused'),
        makeFailingVoice('say', 'no voice of that name'),
      ],
      "I'm listening.",
      'en',
    );

    expect(rendered).toEqual({
      ok: false,
      error:
        'phonon: Phonon answered 503; gradium: the key was refused; say: no voice of that name',
    });
  });

  it('takes a voice that throws for one that cannot, and goes on to the next', async () => {
    const throwing = makeThrowingVoice('phonon', 'the socket broke');

    const rendered = await renderPhrase(
      [throwing, makeSpeakingVoice('say', PIECES)],
      'Bonjour.',
      'fr',
    );

    expect(rendered).toEqual({ ok: true, voice: 'say', wav: WAV });
  });

  it('gives the reason of a voice that throws when no voice after it can speak', async () => {
    const rendered = await renderPhrase(
      [makeThrowingVoice('phonon', 'the socket broke')],
      'Bonjour.',
      'fr',
    );

    expect(rendered).toEqual({ ok: false, error: 'phonon: the socket broke' });
  });

  it('takes a voice that gives no audio for one that cannot', async () => {
    const rendered = await renderPhrase([makeSilentVoice('gradium')], 'Bonjour.', 'fr');

    expect(rendered).toEqual({ ok: false, error: 'gradium: gave no audio' });
  });

  it('gives no reason for a chain of no voice, which has none to ask', async () => {
    expect(await renderPhrase([], 'Bonjour.', 'fr')).toEqual({ ok: false, error: '' });
  });

  it('gives the audio of a voice that ends with 1.2 s of silence cut to 50 ms of it', async () => {
    const streamed = makeStreamedWav(encodeVoiceThenSilence(7_200, 28_800), 24_000);

    const rendered = await renderPhrase(
      [makeSpeakingVoice('phonon', [streamed])],
      "Je t'écoute.",
      'fr',
    );

    // 0.3 s of voice, then 50 ms of the silence that ends it.
    expect(rendered.ok && computeWavAudioMs(rendered.wav)).toBe(350);
  });

  it('leaves the audio of a voice that has no sound at all as it is', async () => {
    const rendered = await renderPhrase(
      [makeSpeakingVoice('say', [makeStreamedWav(new Uint8Array(96_000), 24_000)])],
      'Bonjour.',
      'fr',
    );

    expect(rendered.ok && computeWavAudioMs(rendered.wav)).toBe(2_000);
  });
});

/** 16-bit mono PCM of a voice, which is loud, for so many samples, and then so many of silence. */
function encodeVoiceThenSilence(voiceSamples: number, silentSamples: number): Uint8Array {
  const pcm = new Uint8Array((voiceSamples + silentSamples) * 2);
  const view = new DataView(pcm.buffer);
  for (let index = 0; index < voiceSamples; index += 1) {
    view.setInt16(index * 2, index % 2 === 0 ? 8_000 : -8_000, true);
  }
  return pcm;
}

/**
 * The pieces that askForSpeech gives, in order, as the bytes of each that has some, or the failure.
 */
async function listPieces(pieces: AsyncIterable<SpeechPiece>): Promise<(Uint8Array | string)[]> {
  const listed: (Uint8Array | string)[] = [];
  for await (const piece of pieces) {
    if (!piece.ok) {
      listed.push(`failed: ${piece.error}`);
    } else if (piece.bytes.length > 0) {
      listed.push(piece.bytes);
    }
  }
  return listed;
}

/** How much audio each piece that askForSpeech gives says that it holds back, in milliseconds. */
async function listHeldMs(pieces: AsyncIterable<CutSpeechPiece>): Promise<number[]> {
  const listed: number[] = [];
  for await (const piece of pieces) {
    if (piece.ok) {
      listed.push(piece.heldMs);
    }
  }
  return listed;
}

describe("the silence that ends a voice's audio, as the pieces of a voice go by", () => {
  // The voice's WAV leaves its sizes open, as a streamed one does: 24 kHz, 16-bit mono.
  const header = makeStreamedWav(new Uint8Array(0), 24_000);
  const voice = encodeVoiceThenSilence(1_000, 0);
  const silence = (samples: number): Uint8Array => new Uint8Array(samples * 2);
  const join = (...parts: Uint8Array[]): Uint8Array => joinBytes(parts);

  it('has the voice go on as it comes, and the silence after it wait for a sound, or for the end', async () => {
    const soundAfterwards = encodeVoiceThenSilence(10, 500);
    const pieces = [join(header, voice), silence(3_000), soundAfterwards, silence(20_000)];

    const listed = await listPieces(
      askForSpeech(makeSpeakingVoice('phonon', pieces), 'Oui.', 'fr'),
    );

    expect(listed).toEqual([
      join(header, voice),
      join(silence(3_000), encodeVoiceThenSilence(10, 0)),
      silence(1_200),
    ]);
  });

  it('tells with each piece how much of the audio that the voice has given it holds back, even when it hands out no byte', async () => {
    const pieces = [
      join(header, voice),
      silence(2_400),
      encodeVoiceThenSilence(10, 4_800),
      silence(2_400),
    ];

    const heldMs = await listHeldMs(
      askForSpeech(makeSpeakingVoice('phonon', pieces), 'Oui.', 'fr'),
    );

    // At 24 000 samples a second, 2400 samples are 100 ms. The first silence waits for a sound, the
    // sound that follows hands it out and leaves 200 ms to wait, and the end hands out 50 ms.
    expect(heldMs).toEqual([0, 100, 200, 300, 0]);
  });

  it('gives the same bytes whatever pieces the voice cuts its audio into', async () => {
    const whole = join(header, voice, silence(3_000), encodeVoiceThenSilence(10, 20_500));
    const inOnePiece = join(
      ...(await listPieces(askForSpeech(makeSpeakingVoice('phonon', [whole]), 'Oui.', 'fr'))).map(
        (piece) => (typeof piece === 'string' ? new Uint8Array(0) : piece),
      ),
    );
    const small = Array.from({ length: Math.ceil(whole.length / 7) }, (_, index) =>
      whole.slice(index * 7, index * 7 + 7),
    );

    const inSmallPieces = join(
      ...(await listPieces(askForSpeech(makeSpeakingVoice('phonon', small), 'Oui.', 'fr'))).map(
        (piece) => (typeof piece === 'string' ? new Uint8Array(0) : piece),
      ),
    );

    expect(inSmallPieces).toEqual(inOnePiece);
    expect(inOnePiece.length).toBe(WAV_HEADER_BYTES + 2 * (1_000 + 3_000 + 10 + 1_200));
  });

  it('gives what the voice said before it failed, whole, and then the failure', async () => {
    const pieces = [join(header, voice), silence(5_000)];

    const listed = await listPieces(
      askForSpeech(
        makeFailingAfterVoice('gradium', pieces, 'Gradium sent nothing for 2 s'),
        'Oui.',
        'fr',
      ),
    );

    expect(listed).toEqual([
      join(header, voice),
      silence(5_000),
      'failed: Gradium sent nothing for 2 s',
    ]);
  });

  it('gives what the voice said before it threw, whole, and then the failure that its throw is', async () => {
    const pieces = [join(header, voice), silence(5_000)];

    const listed = await listPieces(
      askForSpeech(makeThrowingAfterVoice('gradium', pieces, 'the socket broke'), 'Oui.', 'fr'),
    );

    expect(listed).toEqual([join(header, voice), silence(5_000), 'failed: the socket broke']);
  });

  it('gives a header that the voice failed before it was whole, as it came', async () => {
    const listed = await listPieces(
      askForSpeech(
        makeFailingAfterVoice('gradium', [header.slice(0, 30)], 'it broke'),
        'Oui.',
        'fr',
      ),
    );

    expect(listed).toEqual([header.slice(0, 30), 'failed: it broke']);
  });

  it('gives no piece of silence that it holds when its reader stops reading', async () => {
    const pieces = [join(header, voice), silence(5_000), silence(5_000)];
    const reading = askForSpeech(makeSpeakingVoice('phonon', pieces), 'Oui.', 'fr');

    const first = await reading.next();
    await reading.return(undefined);

    expect(first.done).toBe(false);
    expect(first.value).toEqual({ ok: true, bytes: join(header, voice), heldMs: 0 });
  });
});
