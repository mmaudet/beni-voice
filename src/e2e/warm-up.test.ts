import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  closeFakeHttpServers,
  type FakeAnswer,
  startFakeHttpServer,
} from '../adapters/fake-http-server.ts';
import { MICROPHONE_SAMPLE_RATE } from '../audio/frames.ts';
import { encodeWav, findWavPcm } from '../audio/wav.ts';
import { makeSilentWav, makeTestTempDir } from './support.ts';
import { fetchWarmUpPhrase, findTranscriptionProblem, removeTempDir } from './warm-up.ts';

afterEach(closeFakeHttpServers);

afterEach(() => {
  vi.restoreAllMocks();
});

/** A phrase as the microphone records it, which the service is not asked to understand here. */
const PHRASE = makeSilentWav(500);

const TRANSCRIPTIONS = 'POST /v1/audio/transcriptions';

const SOME_TEXT: FakeAnswer = { status: 200, body: { text: 'Qui es-tu ?' } };
const NO_TEXT: FakeAnswer = { status: 200, body: { text: '' } };
const REFUSAL: FakeAnswer = { status: 500, body: { error: { message: 'transcription failed' } } };

const NOTHING_HEARD = 'heard nothing in the phrase that warms it up';
const REFUSED = 'could not transcribe the phrase that warms it up: transcription failed';

/**
 * What the transcription of the phrase found, the routes that it asked the service, and what it
 * wrote on stderr, which the test keeps from the terminal.
 */
interface Outcome {
  readonly problem: string | null;
  readonly routes: readonly string[];
  readonly notes: readonly string[];
}

/** The line that tells of a second try, after a first transcription that went wrong this way. */
function makeSecondTryNote(firstOutcome: string): string {
  return `The warm-up of the tests' transcription service needed a second try: the first transcription ${firstOutcome}, the second one answered.\n`;
}

/** The transcription of the phrase, against a service that gives the same answer every time. */
async function transcribeAgainst(answer: FakeAnswer): Promise<Outcome> {
  const service = await startFakeHttpServer(answer);
  const written = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
  const problem = await findTranscriptionProblem(service.url, PHRASE);
  return {
    problem,
    routes: service.requests.map((request) => request.route),
    notes: written.mock.calls.map(([text]) => String(text)),
  };
}

/**
 * The transcription of the phrase, against a service that gives the first answer to the first
 * request, and the second to the next.
 */
async function transcribeInTwoTries(first: FakeAnswer, second: FakeAnswer): Promise<Outcome> {
  const service = await startFakeHttpServer(first);
  const written = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
  // The answer to a request is chosen as it comes, so the first one, held back, can be followed by
  // another that the service gives from then on.
  const releaseFirst = service.holdNextAnswer();
  const found = findTranscriptionProblem(service.url, PHRASE);
  await vi.waitFor(() => {
    expect(service.requests).toHaveLength(1);
  });
  service.changeAnswer(second);
  releaseFirst();
  const problem = await found;
  return {
    problem,
    routes: service.requests.map((request) => request.route),
    notes: written.mock.calls.map(([text]) => String(text)),
  };
}

describe('the transcription of the phrase that warms the service up', () => {
  it('is no problem once the service gives some text, after one request and no word', async () => {
    expect(await transcribeAgainst(SOME_TEXT)).toEqual({
      problem: null,
      routes: [TRANSCRIPTIONS],
      notes: [],
    });
  });

  it.each([
    { first: 'no text', answer: NO_TEXT, outcome: 'came back empty' },
    { first: 'a refusal', answer: REFUSAL, outcome: 'failed (transcription failed)' },
    {
      first: 'a refusal over two lines',
      answer: { status: 500, body: { error: { message: 'busy\nretry later' } } },
      outcome: 'failed (busy; retry later)',
    },
  ])(
    'is no problem when the first try gets $first and the second gives some text, which a line on stderr tells',
    async ({ answer, outcome }) => {
      expect(await transcribeInTwoTries(answer, SOME_TEXT)).toEqual({
        problem: null,
        routes: [TRANSCRIPTIONS, TRANSCRIPTIONS],
        notes: [makeSecondTryNote(outcome)],
      });
    },
  );

  it.each(['', ' \n'])('is a problem when both tries get %j, which is no text', async (text) => {
    expect(await transcribeAgainst({ status: 200, body: { text } })).toEqual({
      problem: NOTHING_HEARD,
      routes: [TRANSCRIPTIONS, TRANSCRIPTIONS],
      notes: [],
    });
  });

  it('is a problem when both tries are refused, and says why', async () => {
    expect(await transcribeAgainst(REFUSAL)).toEqual({
      problem: REFUSED,
      routes: [TRANSCRIPTIONS, TRANSCRIPTIONS],
      notes: [],
    });
  });

  it('is the problem of the second try, whatever the first one was', async () => {
    expect(await transcribeInTwoTries(REFUSAL, NO_TEXT)).toEqual({
      problem: NOTHING_HEARD,
      routes: [TRANSCRIPTIONS, TRANSCRIPTIONS],
      notes: [],
    });
  });

  it('is a problem when the service does not answer, and says so', async () => {
    const service = await startFakeHttpServer(SOME_TEXT);
    await service.close();

    const problem = await findTranscriptionProblem(service.url, PHRASE);

    expect(problem).toContain(
      `could not transcribe the phrase that warms it up: the transcription service at ${service.url} did not answer`,
    );
  });
});

describe('the phrase that warms the service up, made with say', () => {
  const VOICES = { fr: 'Amélie', en: 'Daniel' };
  let commands: string;
  let tempRoot: string;

  // The only commands on the PATH are those that a test installs, and the folder that holds what
  // the phrase leaves is private, so that no test depends on the Mac that runs it, or on another.
  beforeEach(() => {
    commands = makeTestTempDir();
    tempRoot = makeTestTempDir();
    vi.stubEnv('PATH', commands);
    vi.stubEnv('TMPDIR', tempRoot);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(commands, { recursive: true, force: true });
    rmSync(tempRoot, { recursive: true, force: true });
  });

  /** Installs a command that runs the shell script, whatever it is asked. */
  function installCommand(name: string, script: readonly string[]): void {
    const file = join(commands, name);
    writeFileSync(file, `#!/bin/sh\n${script.join('\n')}\n`);
    chmodSync(file, 0o755);
  }

  it('is spoken by say in French, then resampled, and leaves no folder behind', async () => {
    const spoken = join(commands, 'spoken.wav');
    writeFileSync(spoken, encodeWav(new Uint8Array(4), 22_050));
    installCommand('say', [
      // What say is asked, for the test to read back, and the file that it is asked to write.
      `printf '%s\\n' "$@" > '${join(commands, 'say-arguments')}'`,
      `/bin/cat > '${join(commands, 'say-input')}'`,
      'while [ $# -gt 0 ]; do',
      `  if [ "$1" = '-o' ]; then /bin/cat '${spoken}' > "$2"; fi`,
      '  shift',
      'done',
    ]);
    // Four bytes, which are two samples, in place of what ffmpeg makes of the WAV.
    installCommand('ffmpeg', ['/bin/cat > /dev/null', String.raw`printf '\001\002\003\004'`]);

    const phrase = await fetchWarmUpPhrase(VOICES);

    const sayArguments = readFileSync(join(commands, 'say-arguments'), 'utf8').split('\n');
    expect(sayArguments).toContain('Amélie');
    expect(sayArguments).not.toContain('Daniel');
    expect(readFileSync(join(commands, 'say-input'), 'utf8')).toBe('Qui es-tu ?');
    expect(Array.from(findWavPcm(phrase, MICROPHONE_SAMPLE_RATE) ?? [])).toEqual([1, 2, 3, 4]);
    expect(readdirSync(tempRoot)).toEqual([]);
  });

  it('cannot be made without say, as its failure says, and leaves no folder behind', async () => {
    await expect(fetchWarmUpPhrase(VOICES)).rejects.toThrow(
      "The phrase that warms the tests' transcription service up could not be made: say could not speak the question: say is not installed",
    );

    expect(readdirSync(tempRoot)).toEqual([]);
  });

  it('cannot be made where no temporary folder can be, as its failure says', async () => {
    const blocker = join(tempRoot, 'blocker');
    writeFileSync(blocker, 'a file where the folder should be');
    vi.stubEnv('TMPDIR', blocker);

    await expect(fetchWarmUpPhrase(VOICES)).rejects.toThrow(
      /could not be made: ENOTDIR: not a directory, mkdtemp/,
    );
  });
});

describe('the removal of a temporary folder', () => {
  let root: string;

  beforeEach(() => {
    root = makeTestTempDir();
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it('takes the folder and what it holds, without a word', () => {
    const note = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    const folder = join(root, 'folder');
    mkdirSync(folder);
    writeFileSync(join(folder, 'file'), 'what a phrase leaves');

    removeTempDir(folder);

    expect(existsSync(folder)).toBe(false);
    expect(note).not.toHaveBeenCalled();
  });

  it('is told on stderr, and the setup goes on, when a folder cannot be removed', () => {
    const note = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    const blocker = join(root, 'blocker');
    writeFileSync(blocker, 'a file where the folder should be');
    const folder = join(blocker, 'folder');

    removeTempDir(folder);

    expect(note).toHaveBeenCalledWith(
      expect.stringContaining(`The temporary folder ${folder} could not be removed: ENOTDIR`),
    );
  });
});
