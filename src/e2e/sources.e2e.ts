import { describe, expect, it } from 'vitest';

import { SOURCES, type SourceName } from '../conversation/sources.ts';
import {
  BeniVoiceProcess,
  findFreePort,
  hasInOrder,
  makePathWithout,
  parseLogRecords,
} from './support.ts';

// End-to-end tests of the beni-voice command with sources whose servers do not start, against the
// real transcription service, language model, say and microphone, as the other tests of the
// command are. They need no Twake: its launcher is put out of reach. The command then runs with
// the PATH that it has here, but for the folders that hold the launcher, so ffmpeg must not live
// in one of them. Nothing on the machine moves.

/** The sources whose servers the Twake launcher starts. */
const TWAKE_SOURCES = ['calendar', 'mail', 'chat'] as const satisfies readonly SourceName[];

/** The launcher that the three Twake sources start their servers with. */
const TWAKE_LAUNCHER = SOURCES.calendar.command;

/** Why each of their servers does not start, when the launcher is not found. */
const LAUNCHER_NOT_FOUND = `${TWAKE_LAUNCHER} is not installed`;

describe('the beni-voice command with the Twake launcher out of reach', () => {
  it('writes a line for each Twake source and logs why, then says that Beni is ready', async () => {
    const beniVoice = new BeniVoiceProcess({ PATH: makePathWithout(TWAKE_LAUNCHER) });

    await beniVoice.until(() =>
      TWAKE_SOURCES.every((name) => findLineOf(beniVoice.stderr, name) !== null),
    );
    await beniVoice.until(() => beniVoice.stdout.includes('Beni is ready'));
    await beniVoice.until(() => beniVoice.stdout.includes('Press Enter to talk'));
    beniVoice.interrupt();

    expect(await beniVoice.exited).toBe(0);
    for (const name of TWAKE_SOURCES) {
      const line = findLineOf(beniVoice.stderr, name) ?? '';
      expect(line, `the line of ${name} says why`).toContain(`: ${LAUNCHER_NOT_FOUND}. `);
      expect(line, `the line of ${name} says how to log in`).toContain(
        `log in to Twake with: ${TWAKE_LAUNCHER} login`,
      );
      // stdout and stderr are two pipes: only the order in which their chunks arrive tells which
      // line was written first, and Beni writes these lines, then that it is ready, in a row.
      expect(
        hasInOrder(beniVoice.output, line, 'Beni is ready'),
        `the line of ${name} comes before "Beni is ready"`,
      ).toBe(true);
    }
    const records = parseLogRecords(beniVoice.stderr);
    const unavailable = records.filter(({ event }) => event === 'source_unavailable');
    expect(unavailable.map(({ source }) => source)).toEqual(TWAKE_SOURCES);
    expect(
      unavailable.every(({ level, reason }) => level === 'warn' && reason === LAUNCHER_NOT_FOUND),
    ).toBe(true);
    // No waiting phrase is rendered for a source that did not start.
    const phrases = records.find(({ event }) => event === 'acknowledgements_ready');
    expect(phrases).toBeDefined();
    expect(TWAKE_SOURCES.some((name) => phrases !== undefined && name in phrases)).toBe(false);
    expect(beniVoice.stdout).toContain('Bye.');
  });

  it('still refuses to start when another check fails, and shows only its problems', async () => {
    const url = `http://127.0.0.1:${String(await findFreePort())}`;
    const beniVoice = new BeniVoiceProcess({
      PATH: makePathWithout(TWAKE_LAUNCHER),
      BENI_TRANSCRIPTION_URL: url,
    });

    expect(await beniVoice.exited).toBe(1);
    expect(beniVoice.stderr).toContain(`The transcription service is not reachable at ${url}/`);
    expect(beniVoice.stdout).not.toContain('Beni is ready');
    expect(TWAKE_SOURCES.some((name) => findLineOf(beniVoice.stderr, name) !== null)).toBe(false);
  });
});

/** The line on stderr that tells that the Twake source did not start, or null if it has not come. */
function findLineOf(stderr: string, name: SourceName): string | null {
  const start = `${SOURCES[name].displayName} is off, as its MCP server did not start with `;
  return stderr.split('\n').find((line) => line.startsWith(start)) ?? null;
}
