import { chmodSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { type AudioFrame, FRAME_SAMPLES } from '../audio/frames.ts';
import { joinBytes } from '../audio/join-bytes.ts';
import { encodeWav } from '../audio/wav.ts';
import { fetchConfig } from '../config.ts';
import type { Recorder, RecorderStart, RecordingStop, WarmPeriod } from '../conversation/ports.ts';
import {
  computeMailSenderWords,
  computeMedian,
  describeCommandOutput,
  describeCommandTurn,
  describeLoad,
  describeLogsWithoutText,
  describeMemoryBroughtBack,
  describeSilentInferenceWait,
  fetchSayVoices,
  findLatePieces,
  hasInOrder,
  hasSaidWord,
  hasWholePhrase,
  isCommonAnswerWord,
  makeKeepWarmObserver,
  makePathWithout,
  makeReplayMicrophone,
  makeReplayRecorder,
  makeTestTempDir,
  normalizeWords,
  parseLogRecords,
  ROOT,
} from './support.ts';

/** Log lines as beni-voice writes them. */
const LOGS = [
  '{"time":"2026-12-13T04:49:51.974Z","level":"info","event":"phase","phase":"thinking"}',
  '{"time":"2026-12-13T04:49:52.501Z","level":"info","event":"turn","outcome":"answered"}',
].join('\n');

describe('a phrase looked for as whole words', () => {
  it('is not found inside other words, accented ones included, nor in another case', () => {
    expect(hasWholePhrase(LOGS, 'se')).toBe(false);
    expect(hasWholePhrase(LOGS, 'Se.')).toBe(false);
    expect(hasWholePhrase('{"text":"Le réseau est lent."}', 'se')).toBe(false);
    expect(hasWholePhrase(LOGS, 'Turn.')).toBe(false);
  });

  it('is found as whole words, the punctuation around it aside', () => {
    expect(hasWholePhrase(`${LOGS}\n{"text":"se"}`, 'se.')).toBe(true);
    expect(hasWholePhrase('{"text":"Qui es-tu ?"}', 'Qui es-tu ?')).toBe(true);
    expect(hasWholePhrase('{"text":"Il a été là."}', 'été')).toBe(true);
    expect(hasWholePhrase('{"text":"C\'est (presque) fini ?"}', "C'est (presque) fini ?")).toBe(
      true,
    );
  });

  it('is found escaped as in a JSON string', () => {
    expect(hasWholePhrase('{"text":"Il a dit \\"oui\\"."}', 'Il a dit "oui".')).toBe(true);
  });

  it('is never found when it has no words', () => {
    expect(hasWholePhrase(LOGS, ' … ')).toBe(false);
  });
});

describe('two phrases looked for in order', () => {
  const OUTPUT = 'Checking ffmpeg…\nTwake Chat is off.\nBeni is ready.\n';

  it('are found when the second comes after the first', () => {
    expect(hasInOrder(OUTPUT, 'Twake Chat is off.', 'Beni is ready.')).toBe(true);
  });

  it('are not found when the second comes before the first', () => {
    expect(hasInOrder(OUTPUT, 'Beni is ready.', 'Twake Chat is off.')).toBe(false);
  });

  it('are not found when the second is only the first again', () => {
    expect(hasInOrder(OUTPUT, 'Beni is ready.', 'Beni is ready.')).toBe(false);
  });

  it('are not found when either is missing', () => {
    expect(hasInOrder(OUTPUT, 'Twake Mail is off.', 'Beni is ready.')).toBe(false);
    expect(hasInOrder(OUTPUT, 'Twake Chat is off.', 'Bye.')).toBe(false);
  });
});

describe('the log records on stderr', () => {
  it('are the JSON lines, among the plain lines for the presenter', () => {
    const stderr = [
      'Twake Chat is off, as its MCP server did not start with mcp-twake-ai: not installed.',
      '{"level":"warn","event":"source_unavailable","source":"chat"}',
      '',
      '{"level":"info","event":"turn"}',
      '',
    ].join('\n');

    expect(parseLogRecords(stderr)).toEqual([
      { level: 'warn', event: 'source_unavailable', source: 'chat' },
      { level: 'info', event: 'turn' },
    ]);
  });

  it('are none when stderr holds plain lines only', () => {
    expect(parseLogRecords('Phonon is off, as it did not answer.\n')).toEqual([]);
  });

  it('are not read past a line that begins like one and does not parse, which fails the reading', () => {
    const stderr = ['{"level":"info","event":"turn"}', '{"level":"info","event":'].join('\n');

    expect(() => parseLogRecords(stderr)).toThrow(SyntaxError);
  });
});

/**
 * The terminal of a turn that a test of the command reads back, made up, as the terminal shows it:
 * the question about the agenda, the phrase that Beni says as it starts to read, an answer that
 * tells what the agenda holds, and two problems whose messages quote what a service returned.
 */
const TURN_TERMINAL = [
  '',
  'Press Enter to talk to Beni, Ctrl-C to quit.',
  'Opening the microphone…',
  'Listening. Stop speaking, or press Enter, when you are done.',
  'Transcribing…',
  "You:  Qu'est-ce que j'ai à l'agenda aujourd'hui ?",
  'Thinking…',
  'Beni: Je regarde votre agenda.',
  'Beni: Vous avez une réunion avec Hooli à quatorze heures, salle Jupiter.',
  'Speaking…',
  'Problem with synthesis: phonon: 503 {"detail":"the Globex voice is busy"}',
  'Problem with playback: ffplay: the sound card of Initech is gone',
  '',
].join('\n');

/** A line of the logs, as the JSON logger writes it. */
function makeLogLine(
  level: 'info' | 'warn' | 'error',
  event: string,
  fields: Readonly<Record<string, unknown>> = {},
): string {
  return JSON.stringify({ time: '2026-12-22T09:17:01.100Z', level, event, ...fields });
}

/**
 * What the turn above logs on stderr, among a plain line for the presenter: its phases, the
 * problems and their messages, and the fields of other records.
 */
const TURN_LOGS = [
  'Twake Chat is off, as its MCP server did not start with mcp-twake-ai: not installed.',
  makeLogLine('info', 'phase', { phase: 'opening' }),
  makeLogLine('info', 'phase', { phase: 'listening' }),
  makeLogLine('info', 'phase', { phase: 'transcribing' }),
  makeLogLine('info', 'phase', { phase: 'thinking' }),
  makeLogLine('info', 'acknowledgement', { source: 'calendar' }),
  makeLogLine('info', 'phase', { phase: 'speaking' }),
  makeLogLine('warn', 'problem', {
    stage: 'synthesis',
    message: 'phonon: 503 {"detail":"the Globex voice is busy"}',
  }),
  makeLogLine('warn', 'problem', {
    stage: 'playback',
    message: 'ffplay: the sound card of Initech is gone',
  }),
  makeLogLine('info', 'turn', {
    outcome: 'answered',
    tools: 'twake-dav__get_todays_schedule',
    voice: 'say',
  }),
  makeLogLine('info', 'phase', { phase: 'idle' }),
  '',
].join('\n');

describe('the description of a turn of the command', () => {
  it("gives the count of Beni's lines, the stage of each problem and the phases, and none of what was said or returned", () => {
    const description = describeCommandTurn({ stdout: TURN_TERMINAL, stderr: TURN_LOGS });

    expect(description).toBe(
      "Beni's lines: 2; problems with: synthesis, playback; " +
        'phases: opening, listening, transcribing, thinking, speaking, idle',
    );
    expect(description).not.toMatch(/Hooli|Jupiter|regarde|Globex|Initech|503|ffplay|schedule/);
  });

  it("reads the problems and the phases from the logs, and no line of the terminal but Beni's", () => {
    const description = describeCommandTurn({ stdout: TURN_TERMINAL, stderr: '' });

    expect(description).toBe("Beni's lines: 2; problems with: none; phases: none");
  });

  it('names as unknown a stage or a phase that the core does not have, whatever the logs hold there', () => {
    const stderr = [
      makeLogLine('info', 'phase', { phase: 'a meeting with Hooli' }),
      makeLogLine('info', 'phase', { phase: 14 }),
      makeLogLine('warn', 'problem', { stage: 'the agenda of Globex', message: 'a message' }),
      makeLogLine('warn', 'problem', { stage: 'toString', message: 'a message' }),
      makeLogLine('warn', 'problem', { message: 'a message' }),
    ].join('\n');

    const description = describeCommandTurn({ stdout: '', stderr });

    expect(description).toBe(
      "Beni's lines: 0; problems with: unknown, unknown, unknown; phases: unknown, unknown",
    );
  });

  it('leaves out a line of the logs that does not parse, instead of failing with a piece of it', () => {
    const stderr = [
      makeLogLine('info', 'phase', { phase: 'thinking' }),
      '{"time":"2026-12-22T09:17:01.100Z","level":"warn","event":"problem","stage":"synth',
      '{"event":"problem","stage": Hooli at two}',
      makeLogLine('warn', 'problem', { stage: 'playback', message: 'a message' }),
    ].join('\n');

    const description = describeCommandTurn({ stdout: '', stderr });

    expect(description).toBe("Beni's lines: 0; problems with: playback; phases: thinking");
  });
});

describe('the logs of a command, shown without the text of a problem or a failure', () => {
  it('keeps events, names and numbers, and leaves out the text of a problem or a failure', () => {
    const stderr = [
      makeLogLine('info', 'phase', { phase: 'thinking' }),
      makeLogLine('warn', 'problem', {
        stage: 'synthesis',
        message: 'phonon: 503 {"detail":"the Globex voice is busy"}',
      }),
      makeLogLine('error', 'turn_failed', {
        message: '429 {"error":"the key of Initech ending in 7f3a is over its budget"}',
      }),
      makeLogLine('warn', 'acknowledgement_failed', { reason: 'phonon: 503 for Globex' }),
      makeLogLine('warn', 'voice_cut', {
        voice: 'phonon',
        synthesisMs: 812,
        reason: 'the stream of Hooli ended',
      }),
      makeLogLine('warn', 'listening_cue_unrendered', { reasons: 'phonon: Jupiter is gone' }),
      makeLogLine('warn', 'source_unavailable', {
        source: 'chat',
        reason: 'mcp-twake-ai: Initech is not installed',
      }),
      makeLogLine('info', 'turn', {
        outcome: 'answered',
        thinkingMs: 1204,
        modelMs: '812, 1204',
        tools: 'twake-dav__get_todays_schedule',
        voice: 'say',
        leftOutCharacters: null,
      }),
    ].join('\n');

    const shown = describeLogsWithoutText(`${stderr}\n`);

    expect(shown).toBe(
      [
        makeLogLine('info', 'phase', { phase: 'thinking' }),
        makeLogLine('warn', 'problem', { stage: 'synthesis', message: '(left out)' }),
        makeLogLine('error', 'turn_failed', { message: '(left out)' }),
        makeLogLine('warn', 'acknowledgement_failed', { reason: '(left out)' }),
        makeLogLine('warn', 'voice_cut', {
          voice: 'phonon',
          synthesisMs: 812,
          reason: '(left out)',
        }),
        makeLogLine('warn', 'listening_cue_unrendered', { reasons: '(left out)' }),
        makeLogLine('warn', 'source_unavailable', { source: 'chat', reason: '(left out)' }),
        makeLogLine('info', 'turn', {
          outcome: 'answered',
          thinkingMs: 1204,
          modelMs: '812, 1204',
          tools: 'twake-dav__get_todays_schedule',
          voice: 'say',
          leftOutCharacters: null,
        }),
        '(lines that are no log record are left out: 0)',
        '',
      ].join('\n'),
    );
    expect(shown).not.toMatch(/Globex|Initech|Hooli|Jupiter|503|429|7f3a/);
  });

  it('leaves out a string that no field of the core names, and an object or a list', () => {
    const stderr = makeLogLine('warn', 'a_new_event', {
      detail: 'the agenda of Globex',
      attempt: 2,
      retried: true,
      error: { text: 'Initech said no' },
      items: ['Hooli', 'Jupiter'],
    });

    const shown = describeLogsWithoutText(stderr);

    expect(shown).toBe(
      [
        makeLogLine('warn', 'a_new_event', {
          detail: '(left out)',
          attempt: 2,
          retried: true,
          error: '(left out)',
          items: '(left out)',
        }),
        '(lines that are no log record are left out: 0)',
        '',
      ].join('\n'),
    );
    expect(shown).not.toMatch(/Globex|Initech|Hooli|Jupiter/);
  });

  it('keeps the voice that each source is rendered with', () => {
    const stderr = makeLogLine('info', 'acknowledgements_ready', {
      calendar: 'phonon',
      mail: 'phonon',
      chat: 'say',
      weather: null,
      web: 'phonon',
    });

    expect(describeLogsWithoutText(stderr)).toBe(
      `${stderr}\n(lines that are no log record are left out: 0)\n`,
    );
  });

  it('leaves out, and counts, the lines that are no log record', () => {
    const stderr = [
      'Twake Chat is off, as its MCP server did not start: Initech is not installed.',
      makeLogLine('info', 'phase', { phase: 'idle' }),
      '{"time":"2026-12-22T09:17:01.100Z","level":"warn","event":"problem","message":"Hooli at tw',
      '{"event":"problem","stage": Globex at two}',
      '["Jupiter"]',
      JSON.stringify({ msg: 'Initech said no' }),
      '   ',
      '',
    ].join('\n');

    const shown = describeLogsWithoutText(stderr);

    expect(shown).toBe(
      [
        makeLogLine('info', 'phase', { phase: 'idle' }),
        '(lines that are no log record are left out: 5)',
        '',
      ].join('\n'),
    );
    expect(shown).not.toMatch(/Initech|Hooli|Globex|Jupiter/);
  });

  it('says that it left nothing out of nothing', () => {
    expect(describeLogsWithoutText('')).toBe('(lines that are no log record are left out: 0)\n');
  });
});

describe('the output of a command that a failed wait shows', () => {
  const STDOUT = 'Beni: Vous avez une réunion avec Hooli à quatorze heures.\n';
  const STDERR = [
    makeLogLine('warn', 'problem', { stage: 'playback', message: 'ffplay: Initech is gone' }),
    'Phonon is off, as the server of Globex did not answer.',
    '',
  ].join('\n');

  it('is the terminal and stderr as they are, when the terminal shows no Twake data', () => {
    expect(describeCommandOutput({ stdout: STDOUT, stderr: STDERR }, false)).toBe(
      `${STDOUT}${STDERR}`,
    );
  });

  it('leaves out the terminal and the text of the logs when it may show Twake data', () => {
    const shown = describeCommandOutput({ stdout: STDOUT, stderr: STDERR }, true);

    expect(shown).toBe(
      [
        '(the terminal is left out, as it may show what Twake holds)',
        makeLogLine('warn', 'problem', { stage: 'playback', message: '(left out)' }),
        '(lines that are no log record are left out: 1)',
        '',
      ].join('\n'),
    );
    expect(shown).not.toMatch(/Hooli|Initech|Globex|réunion|ffplay/);
  });
});

const folders: string[] = [];

afterEach(() => {
  for (const folder of folders.splice(0)) {
    rmSync(folder, { recursive: true, force: true });
  }
});

/** A temporary folder that holds files of these names, each one that can be run or not. */
function makeFolderOf(files: Readonly<Record<string, 'runs' | 'does not run'>>): string {
  const folder = makeTestTempDir();
  folders.push(folder);
  for (const [name, runs] of Object.entries(files)) {
    const file = join(folder, name);
    writeFileSync(file, '#!/bin/sh\n');
    chmodSync(file, runs === 'runs' ? 0o755 : 0o644);
  }
  return folder;
}

describe('the PATH without a command', () => {
  it('leaves out the folders that hold the command, and keeps the others in order', () => {
    const first = makeFolderOf({ ffmpeg: 'runs' });
    const second = makeFolderOf({ 'mcp-twake-ai': 'runs', uv: 'runs' });
    const third = makeFolderOf({});
    const fourth = makeFolderOf({ 'mcp-twake-ai': 'runs' });

    const path = makePathWithout('mcp-twake-ai', [first, second, third, fourth].join(delimiter));

    expect(path).toBe([first, third].join(delimiter));
  });

  it('keeps a folder whose file of that name cannot be run, or is a folder', () => {
    const notRunnable = makeFolderOf({ 'mcp-twake-ai': 'does not run' });
    const holdsAFolder = makeFolderOf({});
    mkdirSync(join(holdsAFolder, 'mcp-twake-ai'));

    const path = makePathWithout('mcp-twake-ai', [notRunnable, holdsAFolder].join(delimiter));

    expect(path).toBe([notRunnable, holdsAFolder].join(delimiter));
  });

  it('leaves out the empty entries, which stand for the current folder', () => {
    const first = makeFolderOf({});
    const second = makeFolderOf({});

    const path = makePathWithout('mcp-twake-ai', [first, '', second].join(delimiter));

    expect(path).toBe([first, second].join(delimiter));
  });
});

describe('the pieces of audio that came late', () => {
  it('are none while each piece comes before the audio before it has played', () => {
    const writes = [
      { atMs: 100, audioMs: 250 },
      { atMs: 300, audioMs: 500 },
      { atMs: 600, audioMs: 750 },
    ];

    expect(findLatePieces(writes)).toEqual([]);
  });

  it('are those that came once the audio before them had played, from the first piece', () => {
    const writes = [
      { atMs: 100, audioMs: 250 },
      { atMs: 400, audioMs: 500 },
      { atMs: 500, audioMs: 750 },
    ];

    expect(findLatePieces(writes)).toEqual([{ atMs: 400, audioMs: 500 }]);
  });
});

/** A WAV of 16-bit mono samples 0, 1, 2 and so on, as many as asked, at the sample rate given. */
function makeCountingWav(length: number, sampleRate: number): Uint8Array {
  const samples = Int16Array.from({ length }, (_, index) => index);
  return encodeWav(new Uint8Array(samples.buffer), sampleRate);
}

/** A WAV as say writes it, with a filler chunk between its format and its data. */
function withFillerChunk(wav: Uint8Array): Uint8Array {
  const filler = new Uint8Array(12);
  filler.set(new TextEncoder().encode('FLLR'));
  new DataView(filler.buffer).setUint32(4, 4, true);
  // The format chunk ends at the 36th byte of a WAV that encodeWav writes.
  const filled = joinBytes([wav.subarray(0, 36), filler, wav.subarray(36)]);
  new DataView(filled.buffer).setUint32(4, filled.length - 8, true);
  return filled;
}

/**
 * Starts the recorder, and returns how it started, and the frames it handed out, which go on
 * filling as it records.
 */
async function startAndCollect(
  recorder: Recorder,
): Promise<{ started: RecorderStart; frames: AudioFrame[] }> {
  const frames: AudioFrame[] = [];
  const started = await recorder.start((frame) => {
    frames.push(frame);
  });
  return { started, frames };
}

/** Stops the recording of a recorder that started. */
async function stopStarted(started: RecorderStart): Promise<RecordingStop> {
  if (!started.ok) {
    throw new Error(`the recorder did not start: ${started.error}`);
  }
  return started.recording.stop();
}

describe('the replay microphone', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('hands out a frame as it starts, then 31 every 100 ms, and stays open once its sounds are over', async () => {
    vi.useFakeTimers();
    const microphone = makeReplayMicrophone([makeCountingWav(40 * FRAME_SAMPLES, 16_000)]);

    const { frames } = await startAndCollect(microphone);
    const handedOut = [frames.length];
    for (let burst = 0; burst < 3; burst += 1) {
      vi.advanceTimersByTime(100);
      handedOut.push(frames.length);
    }

    expect(handedOut).toEqual([1, 32, 40, 40]);
    expect(microphone.isOpen).toBe(true);
  });

  it('hands out a sound that it is told to say once its sounds are over, at the same pace', async () => {
    vi.useFakeTimers();
    const microphone = makeReplayMicrophone([makeCountingWav(2 * FRAME_SAMPLES, 16_000)]);
    const { frames } = await startAndCollect(microphone);
    vi.advanceTimersByTime(100);
    const beforeTheSound = frames.length;

    microphone.say(makeCountingWav(40 * FRAME_SAMPLES, 16_000));
    const atOnce = frames.length;
    vi.advanceTimersByTime(100);
    const afterABurst = frames.length;
    vi.advanceTimersByTime(100);

    expect([beforeTheSound, atOnce, afterABurst, frames.length]).toEqual([2, 2, 33, 42]);
    expect(frames.slice(2).map((frame) => frame[0])).toEqual(
      Array.from({ length: 40 }, (_, index) => index * FRAME_SAMPLES),
    );
  });

  it('hands out a sound that it is told to say while its sounds still come, after them', async () => {
    vi.useFakeTimers();
    const microphone = makeReplayMicrophone([makeCountingWav(40 * FRAME_SAMPLES, 16_000)]);
    const { frames } = await startAndCollect(microphone);

    microphone.say(makeCountingWav(10 * FRAME_SAMPLES, 16_000));
    vi.advanceTimersByTime(100);
    const afterABurst = frames.length;
    vi.advanceTimersByTime(100);

    expect([afterABurst, frames.length]).toEqual([32, 50]);
    expect(frames.slice(39, 42).map((frame) => frame[0])).toEqual([39 * FRAME_SAMPLES, 0, 512]);
  });

  it('hears nothing that is said once it is closed', async () => {
    vi.useFakeTimers();
    const microphone = makeReplayMicrophone([makeCountingWav(FRAME_SAMPLES, 16_000)]);
    const { started, frames } = await startAndCollect(microphone);
    await stopStarted(started);

    microphone.say(makeCountingWav(10 * FRAME_SAMPLES, 16_000));
    vi.advanceTimersByTime(1_000);

    expect(frames).toHaveLength(1);
    expect(microphone.isOpen).toBe(false);
  });

  it('is closed once it is stopped, and hands out nothing more', async () => {
    vi.useFakeTimers();
    const microphone = makeReplayMicrophone([makeCountingWav(40 * FRAME_SAMPLES, 16_000)]);
    const { started, frames } = await startAndCollect(microphone);
    vi.advanceTimersByTime(100);

    await stopStarted(started);
    vi.advanceTimersByTime(1_000);

    expect(frames).toHaveLength(32);
    expect(microphone.isOpen).toBe(false);
  });

  it('starts once', async () => {
    const microphone = makeReplayMicrophone([makeCountingWav(FRAME_SAMPLES, 16_000)]);
    await startAndCollect(microphone);

    const again = await startAndCollect(microphone);

    expect(again.started).toEqual({
      ok: false,
      error: 'the replayed microphone was started already',
    });
  });
});

describe('the replay recorder', () => {
  it('hands out a question as whole frames of its samples, in order, by the time it starts', async () => {
    const question = withFillerChunk(makeCountingWav(2.5 * FRAME_SAMPLES, 16_000));
    const recorder = makeReplayRecorder([question]);

    const { started, frames } = await startAndCollect(recorder);

    expect(started.ok).toBe(true);
    expect(frames.map((frame) => [frame[0], frame.at(-1)])).toEqual([
      [0, 511],
      [512, 1023],
    ]);
  });

  it('hands out what is left of its last frame, padded with zeros, as it stops', async () => {
    const recorder = makeReplayRecorder([makeCountingWav(2.5 * FRAME_SAMPLES, 16_000)]);
    const { started, frames } = await startAndCollect(recorder);
    const handedOutAtStart = frames.length;

    const stopped = await stopStarted(started);

    expect(stopped).toEqual({ ok: true });
    expect(handedOutAtStart).toBe(2);
    expect(frames).toHaveLength(3);
    expect(frames.at(-1)).toEqual(
      Int16Array.from({ length: FRAME_SAMPLES }, (_, index) =>
        index < FRAME_SAMPLES / 2 ? 2 * FRAME_SAMPLES + index : 0,
      ),
    );
  });

  it('hands out a question that is shorter than a frame as one padded frame, as it stops', async () => {
    const recorder = makeReplayRecorder([makeCountingWav(3, 16_000)]);
    const { started, frames } = await startAndCollect(recorder);
    const handedOutAtStart = frames.length;

    await stopStarted(started);

    expect(handedOutAtStart).toBe(0);
    expect(frames.map((frame) => [...frame.subarray(0, 4)])).toEqual([[0, 1, 2, 0]]);
  });

  it('hands out its questions in turn, one at each start, then has none left', async () => {
    const recorder = makeReplayRecorder([
      makeCountingWav(FRAME_SAMPLES, 16_000),
      makeCountingWav(2 * FRAME_SAMPLES, 16_000),
    ]);

    const first = await startAndCollect(recorder);
    const second = await startAndCollect(recorder);
    const third = await startAndCollect(recorder);

    expect([first.frames.length, second.frames.length, third.frames.length]).toEqual([1, 2, 0]);
    expect(third.started).toEqual({ ok: false, error: 'the test has no question left to replay' });
  });

  it('refuses a question that is not at the microphone rate, which would play too slow or fast', () => {
    expect(() => makeReplayRecorder([makeCountingWav(2 * FRAME_SAMPLES, 22_050)])).toThrow(
      /16 kHz mono 16-bit/,
    );
  });

  it('refuses a question that holds no samples', () => {
    expect(() => makeReplayRecorder([makeCountingWav(0, 16_000)])).toThrow(/holds no samples/);
  });
});

describe('the say voices that the setup of the tests reads', () => {
  it("are the config file's, whatever the environment sets of the other settings", async () => {
    const file = await fetchConfig(join(ROOT, 'beni-voice.config.json'), {});

    const voices = await fetchSayVoices({
      BENI_SOURCES: 'no such source',
      BENI_PHONON_URL: 'not a URL',
      BENI_TRANSCRIPTION_URL: '',
    });

    expect(voices).toEqual(file.ok && file.config.voices.say);
  });

  it('are overridden by the environment, one for each language', async () => {
    const voices = await fetchSayVoices({
      BENI_SAY_VOICE_FR: 'Amélie',
      BENI_SAY_VOICE_EN: 'Daniel',
    });

    expect(voices).toEqual({ fr: 'Amélie', en: 'Daniel' });
  });

  it('are refused, as the config refuses them, when a voice name is blank', async () => {
    await expect(fetchSayVoices({ BENI_SAY_VOICE_FR: ' ' })).rejects.toThrow(
      'BENI_SAY_VOICE_FR must be a voice name',
    );
  });
});

describe('the median of numbers', () => {
  it('is the middle number of an odd count, whatever their order', () => {
    expect(computeMedian([22, 281, 8])).toBe(22);
    expect(computeMedian([-58, 286, -167])).toBe(-58);
    expect(computeMedian([160, 213, 247])).toBe(213);
  });

  it('is the mean of the two middle numbers of an even count', () => {
    expect(computeMedian([4, 1, 3, 2])).toBe(2.5);
  });

  it('is null for no number', () => {
    expect(computeMedian([])).toBeNull();
  });
});

const OPENED: WarmPeriod = { ok: true, opened: true };

describe('the warm period of a turn, told from the answer to its request', () => {
  it('says the warm period opened when the service answers that it opened one', async () => {
    const observer = makeKeepWarmObserver();
    const turn = observer.beginTurn();

    await observer.observe(() => Promise.resolve(OPENED))();

    expect(turn.describeWarmPeriod()).toBe('warm period opened');
  });

  it('says the warm period is not opened when the service answers that it has no warm periods', async () => {
    const observer = makeKeepWarmObserver();
    const turn = observer.beginTurn();

    await observer.observe(() => Promise.resolve({ ok: true, opened: false }))();

    expect(turn.describeWarmPeriod()).toBe(
      'warm period not opened: the service has no warm periods',
    );
  });

  it('says the warm period is not opened, with the error, when the service answers with a failure', async () => {
    const observer = makeKeepWarmObserver();
    const turn = observer.beginTurn();
    const error = 'the transcription service at http://127.0.0.1:1 did not answer: timed out';

    await observer.observe(() => Promise.resolve({ ok: false, error }))();

    expect(turn.describeWarmPeriod()).toBe(`warm period not opened: ${error}`);
  });

  it('says the warm period is not opened, with the error as the conversation describes it, when the request throws', async () => {
    const observer = makeKeepWarmObserver();
    const turn = observer.beginTurn();
    const failure = new Error('the client broke', { cause: new Error('the socket closed') });

    await expect(observer.observe(() => Promise.reject(failure))()).rejects.toBe(failure);

    expect(turn.describeWarmPeriod()).toBe(
      'warm period not opened: the client broke: the socket closed',
    );
  });

  it('says the warm period is unknown while its request has no answer', () => {
    const observer = makeKeepWarmObserver();
    const turn = observer.beginTurn();

    void observer.observe(() => new Promise<WarmPeriod>(() => undefined))();

    expect(turn.describeWarmPeriod()).toBe('warm period unknown: no answer yet');
  });

  it('says the warm period is unknown when no request was seen', () => {
    const observer = makeKeepWarmObserver();

    expect(observer.beginTurn().describeWarmPeriod()).toBe('warm period unknown: no request seen');
  });

  it('says what a late answer came to once it has come, not before', async () => {
    const observer = makeKeepWarmObserver();
    const answer = Promise.withResolvers<WarmPeriod>();
    const turn = observer.beginTurn();
    const asking = observer.observe(() => answer.promise)();

    expect(turn.describeWarmPeriod()).toBe('warm period unknown: no answer yet');

    answer.resolve({ ok: false, error: 'HTTP 503' });
    await asking;

    expect(turn.describeWarmPeriod()).toBe('warm period not opened: HTTP 503');
  });

  it('says the warm period opened when one of its requests opened it, though another failed', async () => {
    const observer = makeKeepWarmObserver();
    const turn = observer.beginTurn();

    await observer.observe(() => Promise.resolve({ ok: false, error: 'HTTP 500' }))();
    await observer.observe(() => Promise.resolve(OPENED))();

    expect(turn.describeWarmPeriod()).toBe('warm period opened');
  });

  it('says the warm period is unknown while a request has no answer, though another failed', async () => {
    const observer = makeKeepWarmObserver();
    const turn = observer.beginTurn();

    await observer.observe(() => Promise.resolve({ ok: false, error: 'HTTP 500' }))();
    void observer.observe(() => new Promise<WarmPeriod>(() => undefined))();

    expect(turn.describeWarmPeriod()).toBe('warm period unknown: no answer yet');
  });

  it('gives the reason of each request when none of them opened the warm period', async () => {
    const observer = makeKeepWarmObserver();
    const turn = observer.beginTurn();

    await observer.observe(() => Promise.resolve({ ok: false, error: 'HTTP 500' }))();
    await observer.observe(() => Promise.resolve({ ok: true, opened: false }))();

    expect(turn.describeWarmPeriod()).toBe(
      'warm period not opened: HTTP 500; the service has no warm periods',
    );
  });
});

describe('the turns that the observer of the requests for a warm period tells apart', () => {
  it('gives each request to the turn that began last when it was sent', async () => {
    const observer = makeKeepWarmObserver();

    const first = observer.beginTurn();
    await observer.observe(() => Promise.resolve(OPENED))();
    const second = observer.beginTurn();
    await observer.observe(() => Promise.resolve({ ok: false, error: 'HTTP 500' }))();
    const third = observer.beginTurn();
    await observer.observe(() => Promise.resolve({ ok: true, opened: false }))();

    expect(first.describeWarmPeriod()).toBe('warm period opened');
    expect(second.describeWarmPeriod()).toBe('warm period not opened: HTTP 500');
    expect(third.describeWarmPeriod()).toBe(
      'warm period not opened: the service has no warm periods',
    );
  });

  it('gives an answer that comes after the next question began to the turn that sent the request', async () => {
    const observer = makeKeepWarmObserver();
    const answer = Promise.withResolvers<WarmPeriod>();
    const first = observer.beginTurn();
    const asking = observer.observe(() => answer.promise)();
    const second = observer.beginTurn();

    answer.resolve(OPENED);
    await asking;

    expect(first.describeWarmPeriod()).toBe('warm period opened');
    expect(second.describeWarmPeriod()).toBe('warm period unknown: no request seen');
  });

  it('gives a request sent before the first question began to no turn', async () => {
    const observer = makeKeepWarmObserver();

    await observer.observe(() => Promise.resolve(OPENED))();

    expect(observer.beginTurn().describeWarmPeriod()).toBe('warm period unknown: no request seen');
  });

  it('says what a turn came to when it is asked, after later turns began', async () => {
    const observer = makeKeepWarmObserver();
    const first = observer.beginTurn();
    await observer.observe(() => Promise.resolve({ ok: false, error: 'HTTP 500' }))();
    observer.beginTurn();
    await observer.observe(() => Promise.resolve(OPENED))();

    expect(first.describeWarmPeriod()).toBe('warm period not opened: HTTP 500');
  });

  it('hands back the answer of the request as it is', async () => {
    const observer = makeKeepWarmObserver();
    const answer: WarmPeriod = { ok: false, error: 'HTTP 500' };
    observer.beginTurn();

    await expect(observer.observe(() => Promise.resolve(answer))()).resolves.toBe(answer);
  });

  it('throws the failure of the request again as it is', async () => {
    const observer = makeKeepWarmObserver();
    const failure = new Error('the service is gone');
    observer.beginTurn();

    await expect(observer.observe(() => Promise.reject(failure))()).rejects.toBe(failure);
  });
});

describe('the load that a notice gives', () => {
  it('gives the load average that it is given, to a tenth', () => {
    expect(describeLoad(13.24)).toBe('load average 13.2');
  });

  it('says that the load is unknown when the system gives none', () => {
    expect(describeLoad(null)).toBe('load average unknown');
  });

  it('gives the load as it is now when it is given none', () => {
    expect(describeLoad()).toMatch(/^load average \d+\.\d$/u);
  });
});

describe('the silent inference that a transcription met, as the notice words it', () => {
  it('gives the wait and the duration of the silent inference that the request waited for', () => {
    expect(
      describeSilentInferenceWait({
        waitedMs: 41,
        lastedMs: 63,
        failed: false,
        memoryBroughtBack: null,
      }),
    ).toBe('waited 41 ms for the last silent inference, which lasted 63 ms');
  });

  it('gives a wait of 0 ms for a request that came after the silent inference', () => {
    expect(
      describeSilentInferenceWait({
        waitedMs: 0,
        lastedMs: 63,
        failed: false,
        memoryBroughtBack: null,
      }),
    ).toBe('waited 0 ms for the last silent inference, which lasted 63 ms');
  });

  it('says that the silent inference failed, and after how long, when it did', () => {
    expect(
      describeSilentInferenceWait({
        waitedMs: 3500,
        lastedMs: 5577,
        failed: true,
        memoryBroughtBack: null,
      }),
    ).toBe('waited 3500 ms for the last silent inference, which failed after 5577 ms');
  });

  it('says that the service told of none when it told of none', () => {
    expect(describeSilentInferenceWait(null)).toBe('the service told of no silent inference');
  });
});

describe('the memory that came back, as the notice words it', () => {
  it('gives each figure by the name that the service logs it under', () => {
    expect(
      describeMemoryBroughtBack({
        processPageIns: 3,
        processMinorFaults: 310,
        hostSwapIns: 1200,
        hostDecompressions: 40_210,
      }),
    ).toBe(
      'process_page_ins=3 process_minor_faults=310 host_swap_ins=1200 host_decompressions=40210',
    );
  });

  it('gives a figure of 0, which is a figure', () => {
    expect(
      describeMemoryBroughtBack({
        processPageIns: 0,
        processMinorFaults: 9,
        hostSwapIns: 0,
        hostDecompressions: 380,
      }),
    ).toBe('process_page_ins=0 process_minor_faults=9 host_swap_ins=0 host_decompressions=380');
  });

  it('leaves out a figure that the service did not give', () => {
    expect(
      describeMemoryBroughtBack({
        processPageIns: null,
        processMinorFaults: 9,
        hostSwapIns: null,
        hostDecompressions: 380,
      }),
    ).toBe('process_minor_faults=9 host_decompressions=380');
  });

  it('says that the service gave none when it gave none', () => {
    expect(describeMemoryBroughtBack(null)).toBe('none given');
    expect(
      describeMemoryBroughtBack({
        processPageIns: null,
        processMinorFaults: null,
        hostSwapIns: null,
        hostDecompressions: null,
      }),
    ).toBe('none given');
  });
});

describe('the words of a text', () => {
  it('are those of three letters or more, lowercase and without accents', () => {
    expect(normalizeWords("L'Équipe de Coopérative Générale, R2D & Co")).toEqual([
      'equipe',
      'cooperative',
      'generale',
      'r2d',
    ]);
  });
});

describe('the words that any answer says, whoever it names', () => {
  it('are French and English articles, prepositions and pronouns, and quantities', () => {
    for (const word of ['les', 'dans', 'the', 'and', 'plus', 'tous']) {
      expect(isCommonAnswerWord(word), word).toBe(true);
    }
  });

  it('are numbers in digits', () => {
    expect(isCommonAnswerWord('100')).toBe(true);
    expect(isCommonAnswerWord('2026')).toBe(true);
  });

  it('are not the words of a name, even with digits in them', () => {
    for (const word of ['cyberdyne', 'produits', 'r2d', 'paul']) {
      expect(isCommonAnswerWord(word), word).toBe(false);
    }
  });

  it('are not the words that tell a kind of sender, which the mail leaves out for itself', () => {
    for (const word of ['support', 'equipe', 'notifications', 'bot']) {
      expect(isCommonAnswerWord(word), word).toBe(false);
    }
  });

  it('leave a room named "Les Produits 2026" with the word of its name', () => {
    const roomWords = normalizeWords('Les Produits 2026').filter(
      (word) => !isCommonAnswerWord(word),
    );

    expect(roomWords).toEqual(['produits']);
    expect(hasSaidWord('Vous avez été mentionné dans les salons, trois fois.', roomWords)).toBe(
      false,
    );
    expect(hasSaidWord('La dernière fois, dans le salon Produits.', roomWords)).toBe(true);
  });
});

describe('the words that name the sender of a mail', () => {
  it('are those of its name', () => {
    expect(computeMailSenderWords('Coopérative Générale', 'noreply@cg.example')).toEqual([
      'cooperative',
      'generale',
    ]);
  });

  it('are those of the address before the @ when the name has none', () => {
    expect(computeMailSenderWords('', 'claire.martin@example.org')).toEqual(['claire', 'martin']);
  });

  it('are not those of the address when the name has some', () => {
    expect(computeMailSenderWords('Initech', 'jobs-digest@initech.example')).toEqual(['initech']);
  });

  it('leave out the words that tell a kind of sender, not which one', () => {
    expect(computeMailSenderWords('Hooli Bot', 'bot@hooli.example')).toEqual(['hooli']);
    expect(computeMailSenderWords('Notifications Initech', 'x@initech.example')).toEqual([
      'initech',
    ]);
  });

  it('leave out the words that any answer says, French or English, and the numbers', () => {
    expect(computeMailSenderWords('Acme Plus', 'info@acme.example')).toEqual(['acme']);
    expect(computeMailSenderWords('Les Cyberdyne', 'contact@cyberdyne.example')).toEqual([
      'cyberdyne',
    ]);
    expect(computeMailSenderWords('The Tyrell', 'hello@tyrell.example')).toEqual(['tyrell']);
    expect(computeMailSenderWords('Vandelay 100', 'contact@vandelay100.example')).toEqual([
      'vandelay',
    ]);
  });

  it('are those of the address when the name only holds words that any answer says', () => {
    expect(computeMailSenderWords('Les Plus', 'camille.durand@example.org')).toEqual([
      'camille',
      'durand',
    ]);
  });

  it('are those of the address when the name only tells a kind of sender', () => {
    expect(computeMailSenderWords('Support', 'camille.durand@example.org')).toEqual([
      'camille',
      'durand',
    ]);
  });

  it('are none when a sender tells nothing but its kind', () => {
    expect(computeMailSenderWords('', 'noreply@umbrella.example')).toEqual([]);
    expect(computeMailSenderWords('Notifications', 'no-reply@umbrella.example')).toEqual([]);
    expect(computeMailSenderWords('', 'ne-pas-repondre@vandelay.example')).toEqual([]);
    expect(computeMailSenderWords('', 'nepasrepondre@vandelay.example')).toEqual([]);
    expect(computeMailSenderWords('', '')).toEqual([]);
  });
});

describe('an answer that names the sender of an unread mail', () => {
  /**
   * The senders of a made-up inbox: services with a name, some whose name holds a word that any
   * answer says, such as "Plus", "Les", "The" or a number, senders with no name whose address tells
   * not to reply, and a person.
   */
  const INBOX: readonly (readonly [name: string, address: string])[] = [
    ['Initech', 'notifications@initech.example'],
    ['Globex Corporation', 'notifications@globex.example'],
    ['Hooli Bot', 'bot@hooli.example'],
    ['', 'noreply@umbrella.example'],
    ['', 'ne-pas-repondre@vandelay.example'],
    ['Acme Plus', 'info@acme.example'],
    ['Les Cyberdyne', 'contact@cyberdyne.example'],
    ['The Tyrell', 'hello@tyrell.example'],
    ['Vandelay 100', 'contact@vandelay100.example'],
    ['Équipe Soylent', 'support@soylent.example'],
    ['Camille Durand', 'camille.durand@example.org'],
    ['Newsletter Pied Piper', 'newsletters@piedpiper.example'],
  ];
  const SENDER_WORDS = INBOX.flatMap(([name, address]) => computeMailSenderWords(name, address));

  it('says a word of the name of one of them, whatever its case and accents', () => {
    const first = 'Le plus récent vient de Hooli, sur une alerte ; vous avez cent mails non lus.';

    expect(hasSaidWord(first, SENDER_WORDS)).toBe(true);
    expect(hasSaidWord('Le plus récent vient de GLOBEX, sur une facture.', SENDER_WORDS)).toBe(
      true,
    );
    expect(hasSaidWord('Camille Durand vous a écrit ; vous avez douze mails.', SENDER_WORDS)).toBe(
      true,
    );
    expect(hasSaidWord("Le plus récent vient de l'équipe Soylent.", SENDER_WORDS)).toBe(true);
  });

  it('says the distinctive word of a name that holds one that any answer says', () => {
    expect(hasSaidWord('Le plus récent vient d’Acme, sur une facture.', SENDER_WORDS)).toBe(true);
    expect(hasSaidWord('Le plus récent vient des Cyberdyne.', SENDER_WORDS)).toBe(true);
    expect(
      hasSaidWord('The latest is from Tyrell; you have a hundred unread emails.', SENDER_WORDS),
    ).toBe(true);
    expect(hasSaidWord('Le plus récent vient de Vandelay, sur une commande.', SENDER_WORDS)).toBe(
      true,
    );
  });

  it('says it as a whole word, not inside another', () => {
    expect(hasSaidWord('Le plus récent vient de Globexia, sur un devis.', SENDER_WORDS)).toBe(
      false,
    );
    expect(hasSaidWord('Vous avez des newsletters.', ['news'])).toBe(false);
  });

  it('is not one that sums the unread mail up, or says a kind of mail', () => {
    const answers = [
      'Vous avez cent mails non lus, dont plusieurs notifications automatiques.',
      'Le plus récent est une newsletter du support ; vous avez cent mails non lus.',
      'Vous avez cent mails non lus, dont un message de l’équipe.',
      'Oui, vous avez des mails importants non lus ; le plus récent date de ce matin.',
      'Aucun bot ne vous a écrit, mais vous avez douze mails non lus.',
      // The made-up sender of the persona's example, who wrote nothing to the presenter.
      'Le plus récent vient de Claire Martin, sur le budget ; vous avez cent mails non lus.',
    ];

    for (const answer of answers) {
      expect(hasSaidWord(answer, SENDER_WORDS), answer).toBe(false);
    }
  });

  it('is not one that says only what any answer says, in French or in English', () => {
    const answers = [
      'Vous avez plus de dix mails non lus.',
      'Les mails non lus sont nombreux ; vous en avez cent.',
      'Il n’y a pas de mail important ; vous avez cent mails non lus.',
      'Je ne peux pas dire lequel est le plus important.',
      'Vous avez 100 mails non lus.',
      'You have a hundred unread emails; the latest is not important.',
      'The most recent of your unread emails is not urgent.',
    ];

    for (const answer of answers) {
      expect(hasSaidWord(answer, SENDER_WORDS), answer).toBe(false);
    }
  });
});
