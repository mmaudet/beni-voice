import { spawnSync } from 'node:child_process';
import { readFileSync, rmSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { loadavg } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { makeDaemonBody } from '../adapters/daemon-body.ts';
import { makeGradiumVoice } from '../adapters/gradium-voice.ts';
import { makeSayVoice } from '../adapters/say-voice.ts';
import type { SpeechLimits } from '../adapters/speech-stream.ts';
import { SYSTEM_CLOCK } from '../adapters/system-clock.ts';
import { makeTranscriptionClient } from '../adapters/transcription-client.ts';
import { startTtsEndpoint } from '../adapters/tts-endpoint.ts';
import { type Config, makeConversationSettings } from '../config.ts';
import { Conversation, type ConversationPorts } from '../conversation/conversation.ts';
import { NAME_MARGIN_MS } from '../conversation/own-name.ts';
import type { Brain, Phase, Stage, TurnEvent, VoiceProvider } from '../conversation/ports.ts';
import { isRecord } from '../json.ts';
import {
  ALWAYS_SPEAKING,
  BENI_NAME,
  BeniVoiceProcess,
  CALENDAR_READING_BRAIN,
  type CapturedLogs,
  ECHO_BRAIN,
  fetchGradiumKey,
  fetchSaidQuestion,
  fetchTestConfig,
  findFreePort,
  type HandsFreeDetectors,
  joinWavs,
  LEAD_IN_MS,
  makeCapturedLogs,
  makeReplayMicrophone,
  makeReplayRecorder,
  makeSilentWav,
  makeTestTempDir,
  MARGIN_OF_SILENCE_MS,
  occurrences,
  parseLogRecords,
  PAUSE_AFTER_PHRASE_MS,
  phasesOf,
  PRIMER_WORD,
  type ReplayMicrophone,
  ROOT,
  SILENCE_THAT_ENDS_THE_WINDOW_MS,
  startHandsFreeDetectors,
  textsOf,
} from './support.ts';

// End-to-end tests of the robot output against the oh-my-beni daemon in mock mode, started with
// scripts/robot-daemon.sh: the daemon simulates its robot, and no real robot is contacted.
// Recording proxies sit between beni-voice and the daemon, and between the daemon and
// beni-voice's TTS endpoint.

const QUESTION = "Qu'est-ce que j'ai à l'agenda aujourd'hui ?";
const KEY_WORDS = ['agenda', 'aujourd'];

/**
 * The daemon routes of one robot turn: listening, thinking, the sway guard, speech, idle, exit.
 * Each LED change reads the body's mode first.
 */
const TURN_ROUTES = [
  'GET /api/state',
  'POST /api/led/pixels',
  'GET /api/state',
  'POST /api/led/pixels',
  'POST /api/safety',
  'GET /api/state',
  'GET /api/state',
  'POST /api/led/preset',
  'POST /api/voice/say',
  'GET /api/state',
  'POST /api/led/preset',
  'GET /api/state',
  'POST /api/led/preset',
];

/**
 * The daemon routes of a turn in which the brain reads the calendar, but the reads of the body's
 * state: Beni says the phrase as it says an answer, the LEDs go back to amber, then the answer.
 */
const READING_TURN_ROUTES = [
  'POST /api/led/pixels',
  'POST /api/led/pixels',
  'POST /api/safety',
  'POST /api/led/preset',
  'POST /api/voice/say',
  'POST /api/led/pixels',
  'POST /api/safety',
  'POST /api/led/preset',
  'POST /api/voice/say',
  'POST /api/led/preset',
  'POST /api/led/preset',
];

/** The same turn on a paused robot, whose LEDs Beni leaves alone. */
const PAUSED_TURN_ROUTES = TURN_ROUTES.filter((route) => !route.startsWith('POST /api/led/'));

/** The LED changes of one turn, each one skipped on a paused robot. */
const LED_CHANGES_PER_TURN = TURN_ROUTES.length - PAUSED_TURN_ROUTES.length;

/** The LED changes of one turn, before the one of Beni's exit. */
const LED_CHANGES_BEFORE_EXIT = LED_CHANGES_PER_TURN - 1;

/** How long an LED change may take to reach the daemon. */
const LED_CHANGE_MS = 1_000;

/** How long the daemon may take to fetch the answer's audio once asked to say it. */
const SPEECH_FETCHED_MS = 10_000;

/** How long the robot speaks before the presenter stops it. */
const SPEAKING_BEFORE_THE_STOP_MS = 300;

/** What wakes Beni, and the question that the presenter asks as they interrupt it. */
const WAKE_PHRASE = 'Hé Beni';
const LATER_QUESTION = 'Quel temps fait-il à Paris ?';
const LATER_KEY_WORDS = ['temps', 'paris'];

/** How long a hands-free session may take to hear the wake phrase and a question, and to answer. */
const HANDS_FREE_LIMIT_MS = 30_000;

/** The phases of a session in which "Hé Beni" stops the first answer, and a question follows. */
const PHASES_OF_AN_INTERRUPTED_SESSION: readonly Phase[] = [
  'opening',
  'waiting',
  'listening',
  'transcribing',
  'thinking',
  'speaking',
  'listening',
  'transcribing',
  'thinking',
  'speaking',
  'waiting',
];

/** An answer that names Beni, as the persona lets Beni do when it says who it is. */
const NAMING_ANSWER = 'Je suis Beni, votre assistant vocal.';

/** How much longer than the window's margin the test waits for it to be over. */
const MARGIN_AFTER_THE_NAME_MS = 500;

/** The phases of a session in which the answer, which names Beni, is heard to its end. */
const PHASES_OF_A_NAMED_ANSWER: readonly Phase[] = [
  'opening',
  'waiting',
  'listening',
  'transcribing',
  'thinking',
  'speaking',
  'waiting',
];

/** The phases of that session once the wake phrase, said a second after the answer, wakes Beni. */
const PHASES_OF_A_NAMED_ANSWER_THEN_ANOTHER: readonly Phase[] = [
  ...PHASES_OF_A_NAMED_ANSWER,
  'listening',
  'transcribing',
  'thinking',
  'speaking',
  'waiting',
];

/**
 * The phases of a session with follow-ups, once the robot has said the answer to its end, and the
 * margin has gone by: Beni listens for a follow-up.
 */
const PHASES_OF_AN_ANSWER_THEN_A_WINDOW: readonly Phase[] = [
  'opening',
  'waiting',
  'listening',
  'transcribing',
  'thinking',
  'speaking',
  'following-up',
];

/** The phases of that session once a follow-up, said in the window, is answered and opens another. */
const PHASES_OF_A_FOLLOW_UP_THAT_OPENS_ANOTHER_WINDOW: readonly Phase[] = [
  ...PHASES_OF_AN_ANSWER_THEN_A_WINDOW,
  'listening',
  'transcribing',
  'thinking',
  'speaking',
  'following-up',
];

/**
 * The phases of a session with follow-ups in which another client cuts the robot's speech: the
 * daemon says that the robot did not say the answer to its end, so no window opens, and Beni waits
 * for its phrase.
 */
const PHASES_OF_AN_ANSWER_THAT_WAS_CUT: readonly Phase[] = [
  'opening',
  'waiting',
  'listening',
  'transcribing',
  'thinking',
  'speaking',
  'waiting',
];

/** What the terminal says when the daemon reports that it cut the robot's voice before its end. */
const SPEECH_CUT_BY_THE_DAEMON =
  "the daemon reports that the robot's voice was cut before its end, as a newer speech, a cancel " +
  "or the robot's disconnection does";

/** How much sooner than the margin the window may open, for the slack of the timers and clocks. */
const MARGIN_SLACK_MS = 50;

/**
 * The least that the robot must speak for, for a test to tell a margin that counts from the
 * daemon's answer to the request to speak from one that counts from the start of the speech: the
 * speech must outlast the margin.
 */
const LEAST_SPEECH_MS = NAME_MARGIN_MS;

/** How long the robot's resume may take to show on its LEDs. */
const RESUME_SHOWN_MS = 2_000;

const TEST_OPERATOR = { by: 'beni-voice-e2e' };

/** What beni-voice gives Gradium, so that the daemon, which waits 15 s, gets the audio in time. */
const GRADIUM_LIMITS: SpeechLimits = {
  firstSamplesLimitMs: 2_000,
  pieceGapLimitMs: 2_000,
  wholeLimitMs: 10_000,
};

interface RecordedRequest {
  /** The method and path, such as "POST /api/safety". */
  readonly route: string;
  readonly authorization: string | null;
  readonly body: unknown;
  /** When the proxy had the request, in milliseconds of the monotonic clock of performance.now(). */
  readonly receivedAt: number;
  /** When the proxy passed the answer back, on the same clock; null while the request waits. */
  answeredAt: number | null;
}

interface RecordingProxy {
  readonly url: string;
  readonly requests: RecordedRequest[];
  close(): Promise<void>;
}

interface RobotTurn {
  readonly shown: readonly TurnEvent[];
  readonly logs: string;
}

let config: Config;
let daemonUrl: string;
let daemonRunDir: string;
let daemonScriptEnv: Readonly<Record<string, string>>;
/** Between beni-voice and the daemon. */
let daemonProxy: RecordingProxy;
/** Between the daemon and beni-voice's TTS endpoint. */
let ttsProxy: RecordingProxy;
let ttsPort: number;

describe('the robot output, against the mock daemon', () => {
  beforeAll(async () => {
    config = await fetchTestConfig();
    const daemonPort = await findFreePort();
    do {
      ttsPort = await findFreePort();
    } while (ttsPort === daemonPort);
    daemonUrl = `http://127.0.0.1:${String(daemonPort)}`;
    daemonProxy = await startRecordingProxy(daemonUrl);
    ttsProxy = await startRecordingProxy(`http://127.0.0.1:${String(ttsPort)}`);
    daemonRunDir = makeTestTempDir();
    daemonScriptEnv = {
      BENI_DAEMON_RUN_DIR: daemonRunDir,
      BENI_DAEMON_URL: daemonUrl,
      BENI_TTS_PORT: new URL(ttsProxy.url).port,
    };
    runRobotDaemonScript('start');
  });

  afterAll(async () => {
    runRobotDaemonScript('stop');
    await Promise.all([daemonProxy.close(), ttsProxy.close()]);
    rmSync(daemonRunDir, { recursive: true, force: true });
  });

  it("guards the sway, shows the phases on the LEDs and speaks with beni-voice's audio", async () => {
    const before = await fetchDigest();
    clearRecordedRequests();

    const { shown, logs } = await runRobotTurn();

    const answers = textsOf(shown, 'answer');
    expect(answers).toHaveLength(1);
    const answer = answers[0] ?? '';
    for (const word of KEY_WORDS) {
      expect(answer.toLowerCase()).toContain(word);
    }
    expect(problemsOf(shown)).toEqual([]);
    expect(before).toMatchObject({ speech_body_sway: true });
    expect(daemonProxy.requests.map((request) => request.route)).toEqual(TURN_ROUTES);
    const [, , safety, release, say, idle, exit] = daemonProxy.requests.filter(({ route }) =>
      route.startsWith('POST'),
    );
    expect(safety?.body).toEqual({ speech_body_sway: false });
    expect(release?.body).toEqual({ preset: 'auto' });
    expect(say?.body).toEqual({ text: answer, provider: 'http' });
    expect([idle?.body, exit?.body]).toEqual([{ preset: 'off' }, { preset: 'off' }]);
    expect(ttsProxy.requests).toEqual([
      expect.objectContaining({
        route: 'POST /v1/audio/speech',
        authorization: null,
        body: { model: 'tts-1', voice: 'alloy', input: answer, response_format: 'wav' },
      }),
    ]);
    const timings = shown.find((event) => event.type === 'timings');
    expect(timings?.type === 'timings' && timings.timings.synthesis).toEqual([
      { voice: 'say', durationMs: expect.any(Number) as number, outcome: 'spoke' },
    ]);
    expect(timings?.type === 'timings' && timings.timings.firstAudioMs).toBeGreaterThan(0);
    expect(await fetchDigest()).toMatchObject({
      speech_body_sway: false,
      led_preset: 'off',
      led_locked: true,
    });
    expect(logs).toContain('"event":"tts_request"');
    expect(logs).not.toContain('leds_failed');
    expect(logs).not.toContain('speech_sway_request_failed');
    const daemonLog = readFileSync(join(daemonRunDir, 'daemon.log'), 'utf8');
    for (const word of KEY_WORDS) {
      expect(logs.toLowerCase()).not.toContain(word);
      expect(daemonLog.toLowerCase()).not.toContain(word);
    }
  });

  it('says that it reads the agenda before the answer, with the audio rendered at startup', async () => {
    clearRecordedRequests();

    const { shown, logs } = await runRobotTurn({ readsTheCalendar: true });

    const [answer] = textsOf(shown, 'answer');
    expect(textsOf(shown, 'acknowledgement')).toEqual(['Je regarde votre agenda.']);
    expect(problemsOf(shown)).toEqual([]);
    expect(withoutStateReads(daemonProxy.requests.map(({ route }) => route))).toEqual(
      READING_TURN_ROUTES,
    );
    const sayRequests = daemonProxy.requests.filter(({ route }) => route === 'POST /api/voice/say');
    expect(sayRequests.map(({ body }) => body)).toEqual([
      { text: 'Je regarde votre agenda.', provider: 'http' },
      { text: answer, provider: 'http' },
    ]);
    // Blue while listening, amber while thinking, then amber again after the phrase.
    const [listening, thinking, afterThePhrase] = daemonProxy.requests
      .filter(({ route }) => route === 'POST /api/led/pixels')
      .map(({ body }) => body);
    expect(afterThePhrase).toEqual(thinking);
    expect(afterThePhrase).not.toEqual(listening);
    expect(ttsProxy.requests.map(({ body }) => isRecord(body) && body.input)).toEqual([
      'Je regarde votre agenda.',
      answer,
    ]);
    const timings = shown.find((event) => event.type === 'timings');
    const { acknowledgementMs, firstAudioMs } =
      timings?.type === 'timings'
        ? timings.timings
        : { acknowledgementMs: null, firstAudioMs: null };
    expect(acknowledgementMs).toBeGreaterThan(0);
    expect(acknowledgementMs).toBeLessThan(firstAudioMs ?? 0);
    expect(logs).toContain(
      '"event":"acknowledgements_ready","calendar":"say","mail":"say","chat":"say"',
    );
    expect(logs).not.toContain('acknowledgement_failed');
  });

  it('cancels the speech when the presenter stops the turn, then turns the LEDs off', async () => {
    clearRecordedRequests();

    const { shown, logs } = await runRobotTurn({ stopsWhileSpeaking: true });

    const posts = daemonProxy.requests.filter(({ route }) => route.startsWith('POST'));
    expect(posts.slice(-4).map(({ route, body }) => ({ route, body }))).toEqual([
      {
        route: 'POST /api/voice/say',
        body: { text: textsOf(shown, 'answer')[0], provider: 'http' },
      },
      { route: 'POST /api/voice/cancel', body: null },
      { route: 'POST /api/led/preset', body: { preset: 'off' } },
      { route: 'POST /api/led/preset', body: { preset: 'off' } },
    ]);
    expect(problemsOf(shown)).toEqual([]);
    expect(shown.filter((event) => event.type === 'stopped')).toHaveLength(1);
    expect(shown.some((event) => event.type === 'timings')).toBe(false);
    expect(logs).toContain('"event":"turn_stopped","during":"speaking"');
    expect(logs).not.toContain('speech_cancel_failed');
    expect(await fetchDigest()).toMatchObject({ led_preset: 'off' });
  });

  it("plays Gradium's audio, whose WAV header leaves the sizes open", async () => {
    const gradiumKey = await fetchGradiumKey();
    clearRecordedRequests();

    const { shown } = await runRobotTurn({
      makeVoice: (signal) =>
        makeGradiumVoice({
          url: config.voices.gradiumUrl,
          apiKey: gradiumKey,
          voices: config.voices.gradium,
          limits: GRADIUM_LIMITS,
          signal,
        }),
    });

    expect(problemsOf(shown)).toEqual([]);
    expect(ttsProxy.requests).toHaveLength(1);
    const timings = shown.find((event) => event.type === 'timings');
    expect(timings?.type === 'timings' && timings.timings.synthesis).toEqual([
      { voice: 'gradium', durationMs: expect.any(Number) as number, outcome: 'spoke' },
    ]);
    expect(timings?.type === 'timings' && timings.timings.firstAudioMs).toBeGreaterThan(0);
  });

  it('keeps the LEDs of the paused robot red while it refuses to speak, then shows the phases once resumed', async () => {
    clearRecordedRequests();
    const paused = await runWhilePaused(async () => ({
      turn: await runRobotTurn(),
      digest: await fetchDigest(),
    }));
    const pausedRoutes = daemonProxy.requests.map((request) => request.route);
    const pausedTts = [...ttsProxy.requests];
    clearRecordedRequests();
    const resumed = await runRobotTurn();
    const afterTheResumedTurn = await fetchDigest();

    expect(problemsOf(paused.turn.shown)).toEqual([
      {
        stage: 'robot',
        message: 'the robot did not speak: Robot is PAUSED; resume required before speaking',
      },
    ]);
    // While the robot is paused, Beni also reads the body's mode to see it resumed.
    expect(withoutStateReads(pausedRoutes)).toEqual(withoutStateReads(PAUSED_TURN_ROUTES));
    expect(pausedTts).toEqual([]);
    expect(paused.digest).toMatchObject({ led_preset: 'alert_red' });
    expect(occurrences(paused.turn.logs, '"event":"leds_skipped"')).toBe(LED_CHANGES_PER_TURN);
    expect(occurrences(paused.turn.logs, '"mode":"PAUSED"')).toBe(LED_CHANGES_PER_TURN);
    expect(problemsOf(resumed.shown)).toEqual([]);
    expect(daemonProxy.requests.map((request) => request.route)).toEqual(TURN_ROUTES);
    expect(afterTheResumedTurn).toMatchObject({ led_preset: 'off', led_locked: true });
  });

  it('shows the idle LEDs again within two seconds of the resume, without another turn', async () => {
    clearRecordedRequests();
    let isTurnSkipped = false;
    let isIdleShown = false;

    const turn = await runWhilePaused(() =>
      runRobotTurn({
        beforeExit: async (logs) => {
          // The turn's last LED change may still be on its way once the turn has ended.
          isTurnSkipped = await waitUntil(
            () => occurrences(logs.text, '"event":"leds_skipped"') === LED_CHANGES_BEFORE_EXIT,
            LED_CHANGE_MS,
          );
          await postToDaemon('/api/resume', TEST_OPERATOR);
          isIdleShown = await waitUntil(
            async () => (await fetchDigest()).led_preset === 'off',
            RESUME_SHOWN_MS,
          );
        },
      }),
    );

    expect(isTurnSkipped).toBe(true);
    expect(isIdleShown).toBe(true);
    expect(occurrences(turn.logs, '"event":"leds_restored"')).toBe(1);
  });

  it('runs as a command that turns the LEDs off at startup and on exit', async () => {
    clearRecordedRequests();
    const beniVoice = startBeniVoiceOnTheRobot(daemonProxy.url);

    await beniVoice.until(() => beniVoice.stdout.includes('Press Enter to talk'));
    const atStartup = daemonProxy.requests.map(describeRequest);
    const ttsListeners = listListeningAddresses(ttsPort);
    beniVoice.interrupt();

    expect(await beniVoice.exited).toBe(0);
    expect(beniVoice.stdout).toContain(
      `Beni speaks through the robot, whose daemon is at ${daemonProxy.url}/.`,
    );
    expect(atStartup).toEqual(['GET /api/state null', 'POST /api/led/preset {"preset":"off"}']);
    expect(ttsListeners).toEqual([`127.0.0.1:${String(ttsPort)}`]);
    expect(daemonProxy.requests.map(describeRequest)).toEqual([
      'GET /api/state null',
      'POST /api/led/preset {"preset":"off"}',
      'GET /api/state null',
      'POST /api/led/preset {"preset":"off"}',
    ]);
    expect(listListeningAddresses(ttsPort)).toEqual([]);
  });

  it('runs as a command that leaves the LEDs of a paused robot red at startup and on exit', async () => {
    clearRecordedRequests();
    const paused = await runWhilePaused(async () => {
      const beniVoice = startBeniVoiceOnTheRobot(daemonProxy.url);
      await beniVoice.until(() => beniVoice.stdout.includes('Press Enter to talk'));
      beniVoice.interrupt();
      return {
        exitCode: await beniVoice.exited,
        logs: beniVoice.stderr,
        digest: await fetchDigest(),
      };
    });

    expect(paused.exitCode).toBe(0);
    // Only reads of the body's mode: at startup, on exit, and while waiting for the resume.
    expect(withoutStateReads(daemonProxy.requests.map(({ route }) => route))).toEqual([]);
    expect(paused.digest).toMatchObject({ led_preset: 'alert_red' });
    // The LEDs turned off at startup, then on exit.
    expect(occurrences(paused.logs, '"event":"leds_skipped"')).toBe(2);
    expect(occurrences(paused.logs, '"mode":"PAUSED"')).toBe(2);
  });

  it('refuses to start when the daemon is unreachable, and says how to start it', async () => {
    const unreachable = `http://127.0.0.1:${String(await findFreePort())}`;
    const beniVoice = startBeniVoiceOnTheRobot(unreachable);

    expect(await beniVoice.exited).toBe(1);
    expect(beniVoice.stderr).toContain(
      'The robot is not ready, as its LEDs could not be turned off: the body mode could not be ' +
        `read: the robot's daemon at ${unreachable}/ did not answer`,
    );
    expect(beniVoice.stderr).toContain('scripts/robot-daemon.sh start');
    expect(beniVoice.stdout).not.toContain('Beni is ready');
  });

  // The real wake word model and Silero VAD, with a replayed microphone that stays open: nobody
  // presses a key, and "Hé Beni" is said as the robot speaks.
  describe('interrupted with "Hé Beni"', () => {
    /** Why these tests cannot run on this machine, or null when they can. */
    let skipReason: string | null = null;
    let detectors: HandsFreeDetectors;

    beforeAll(async () => {
      const started = await startHandsFreeDetectors(config, 'the robot and the wake word');
      if (started.ok) {
        detectors = started;
      } else {
        skipReason = started.skipReason;
      }
    });

    it("cancels the robot's speech through the daemon, then answers the question that follows the wake phrase", async ({
      skip,
    }) => {
      if (skipReason !== null) {
        skip(skipReason);
      }
      clearRecordedRequests();

      const { shown, logs, requests } = await runHandsFreeRobotSession(
        detectors,
        ECHO_BRAIN,
        async (session) => {
          sayToBeni(session, session.sounds.laterQuestion);
          await waitForPhases(session.shown, PHASES_OF_AN_INTERRUPTED_SESSION);
        },
      );

      expect(problemsOf(shown)).toEqual([]);
      const [firstHeard = '', laterHeard = ''] = textsOf(shown, 'heard');
      for (const word of KEY_WORDS) {
        expect(firstHeard.toLowerCase(), `the first question's "${word}"`).toContain(word);
      }
      // The question that follows the wake phrase is made of what comes after it only.
      for (const word of LATER_KEY_WORDS) {
        expect(laterHeard.toLowerCase(), `the later question's "${word}"`).toContain(word);
      }
      for (const word of KEY_WORDS) {
        expect(laterHeard.toLowerCase()).not.toContain(word);
      }
      expect(laterHeard).not.toMatch(BENI_NAME);
      expect(laterHeard).not.toMatch(PRIMER_WORD);
      expect(textsOf(shown, 'answer')).toEqual([firstHeard, laterHeard]);
      expect(shown.filter((event) => event.type === 'stopped')).toHaveLength(1);
      // The daemon is asked to cancel the speech as soon as it was asked to say it, before the LEDs
      // change, which show that Beni listens again, and before the later question's answer.
      const routes = withoutStateReads(requests.map(({ route }) => route));
      const firstSay = routes.indexOf('POST /api/voice/say');
      expect(routes.slice(firstSay, firstSay + 3)).toEqual([
        'POST /api/voice/say',
        'POST /api/voice/cancel',
        'POST /api/led/pixels',
      ]);
      expect(routes.filter((route) => route === 'POST /api/voice/cancel')).toHaveLength(1);
      expect(requests.filter(({ route }) => route === 'POST /api/voice/say').map(sentText)).toEqual(
        [firstHeard, laterHeard],
      );
      expect(ttsProxy.requests.map(({ body }) => isRecord(body) && body.input)).toEqual([
        firstHeard,
        laterHeard,
      ]);
      const records = parseLogRecords(logs);
      expect(records.filter(({ event }) => event === 'wake_word')).toHaveLength(2);
      expect(records).toContainEqual(
        expect.objectContaining({ event: 'turn_stopped', during: 'speaking' }),
      );
      expect(logs).not.toContain('speech_cancel_failed');
      expect(logs).not.toContain('leds_failed');
    });

    it("does not cancel the robot's speech while it says Beni's name, and hears the wake phrase again once a second has gone by", async ({
      skip,
    }) => {
      if (skipReason !== null) {
        skip(skipReason);
      }
      clearRecordedRequests();

      const { shown, logs, requests } = await runHandsFreeRobotSession(
        detectors,
        makeBrainThatNamesBeniOnce(),
        async (session) => {
          sayToBeni(session, null);
          await waitForPhases(session.shown, PHASES_OF_A_NAMED_ANSWER);
          // The detector hears nothing for a second after the voice that said the name.
          await sleep(NAME_MARGIN_MS + MARGIN_AFTER_THE_NAME_MS);
          sayToBeni(session, session.sounds.laterQuestion);
          await waitForPhases(session.shown, PHASES_OF_A_NAMED_ANSWER_THEN_ANOTHER);
        },
      );

      expect(problemsOf(shown)).toEqual([]);
      const routes = withoutStateReads(requests.map(({ route }) => route));
      expect(routes.filter((route) => route === 'POST /api/voice/say')).toHaveLength(2);
      expect(routes).not.toContain('POST /api/voice/cancel');
      expect(shown.filter((event) => event.type === 'stopped')).toEqual([]);
      const [namedAnswer = '', laterAnswer = ''] = textsOf(shown, 'answer');
      expect(namedAnswer).toBe(NAMING_ANSWER);
      // The wake phrase said as the voice said the name did not wake Beni: the later question is
      // its own.
      expect(textsOf(shown, 'heard')).toHaveLength(2);
      expect(laterAnswer.toLowerCase()).toContain('temps');
      const records = parseLogRecords(logs);
      expect(records.filter(({ event }) => event === 'wake_word')).toHaveLength(2);
      expect(records.filter(({ event }) => event === 'turn_stopped')).toEqual([]);
    });
  });

  // The same real models and replayed microphone, with follow-ups on: once the robot has said an
  // answer to its end, and the margin has gone by, Beni listens for a follow-up with no phrase.
  // The mock daemon plays the audio paced, as a robot does, so another client that cancels the
  // speech cuts it, and the daemon answers the request to speak with `completed: false`: Beni then
  // listens for no follow-up.
  describe('listening for a follow-up', () => {
    /** Why these tests cannot run on this machine, or null when they can. */
    let skipReason: string | null = null;
    let detectors: HandsFreeDetectors;

    beforeAll(async () => {
      const started = await startHandsFreeDetectors(config, 'the robot and follow-ups');
      if (started.ok) {
        detectors = started;
      } else {
        skipReason = started.skipReason;
      }
    });

    it('leaves the LEDs to the daemon as the margin goes by, lights them blue for the window, and soft white once nobody speaks in it', async ({
      skip,
      annotate,
    }) => {
      if (skipReason !== null) {
        skip(skipReason);
      }
      clearRecordedRequests();

      const { shown, logs, requests } = await runHandsFreeRobotSession(
        detectors,
        ECHO_BRAIN,
        async (session) => {
          await waitForPhases(session.shown, PHASES_OF_AN_ANSWER_THEN_A_WINDOW);
          // Nobody speaks in the window: it is given up, and Beni waits for its phrase.
          session.microphone.say(makeSilentWav(SILENCE_THAT_ENDS_THE_WINDOW_MS));
          await waitForPhases(session.shown, [...PHASES_OF_AN_ANSWER_THEN_A_WINDOW, 'waiting']);
        },
        { ...config, followUps: true },
      );

      expect(problemsOf(shown)).toEqual([]);
      const commands = requests.filter(({ route }) => route.startsWith('POST'));
      expect(commands.map(({ route }) => route)).toEqual([
        'POST /api/led/pixels', // Waiting for the phrase: soft white.
        'POST /api/led/pixels', // Listening: blue.
        'POST /api/led/pixels', // Transcribing: amber.
        'POST /api/safety', // The guard of the sway, as the robot is about to speak.
        'POST /api/led/preset', // Speaking: the LEDs go back to the daemon.
        'POST /api/voice/say', // The request to speak: its answer begins the margin.
        'POST /api/led/pixels', // The window, a margin after that answer: blue.
        'POST /api/led/pixels', // The window given up: soft white.
        'POST /api/led/preset', // The exit: off.
      ]);
      // The window is blue as listening is, and soft white as waiting is, which no other phase is.
      const [softWhite, blue, amber, windowLit, givenUp] = requests.filter(
        ({ route }) => route === 'POST /api/led/pixels',
      );
      expect(windowLit?.body).toEqual(blue?.body);
      expect(givenUp?.body).toEqual(softWhite?.body);
      expect(
        new Set([softWhite, blue, amber].map((request) => JSON.stringify(request?.body))).size,
      ).toBe(3);
      const [release] = requests.filter(({ route }) => route === 'POST /api/led/preset');
      expect(release?.body).toEqual({ preset: 'auto' });
      // The daemon answers the request to speak once it has sent the robot the last of the audio,
      // paced as the robot plays it, so that the speech outlasts the margin, and the window opens a
      // margin after that answer, not after the start of the speech.
      const [say] = requests.filter(({ route }) => route === 'POST /api/voice/say');
      const speechMs = getAnsweredAt(say) - getReceivedAt(say);
      const marginMs = getReceivedAt(windowLit) - getAnsweredAt(say);
      expect(speechMs, 'how long the daemon took to answer').toBeGreaterThan(LEAST_SPEECH_MS);
      expect(marginMs, 'how long after the answer the window lit the LEDs').toBeGreaterThanOrEqual(
        NAME_MARGIN_MS - MARGIN_SLACK_MS,
      );
      const records = parseLogRecords(logs);
      expect(records.filter(({ event }) => event === 'follow_up_opened')).toHaveLength(1);
      expect(logs).not.toContain('leds_failed');
      await annotate(
        `the daemon answered the request to speak ${String(Math.round(speechMs))} ms after it ` +
          `came, and the window lit the LEDs ${String(Math.round(marginMs))} ms after that ` +
          `answer, for a margin of ${String(NAME_MARGIN_MS)} ms; load average ` +
          (loadavg()[0]?.toFixed(1) ?? 'unknown'),
      );
    });

    it('answers a follow-up said with no phrase through the robot, and its answer opens a new window', async ({
      skip,
    }) => {
      if (skipReason !== null) {
        skip(skipReason);
      }
      clearRecordedRequests();

      const { shown, logs, requests } = await runHandsFreeRobotSession(
        detectors,
        ECHO_BRAIN,
        async (session) => {
          await waitForPhases(session.shown, PHASES_OF_AN_ANSWER_THEN_A_WINDOW);
          // No phrase: the follow-up is said in the window, and ended by the silence after it.
          session.microphone.say(
            joinWavs([
              session.sounds.laterQuestion,
              makeSilentWav(config.question.silenceMs + MARGIN_OF_SILENCE_MS),
            ]),
          );
          await waitForPhases(session.shown, PHASES_OF_A_FOLLOW_UP_THAT_OPENS_ANOTHER_WINDOW);
        },
        { ...config, followUps: true },
      );

      expect(problemsOf(shown)).toEqual([]);
      const [firstHeard = '', followUpHeard = ''] = textsOf(shown, 'heard');
      for (const word of KEY_WORDS) {
        expect(firstHeard.toLowerCase(), `the first question's "${word}"`).toContain(word);
      }
      // The follow-up is the sentence said with no phrase: nothing of the phrase, or of the
      // question before it, is in it.
      for (const word of LATER_KEY_WORDS) {
        expect(followUpHeard.toLowerCase(), `the follow-up's "${word}"`).toContain(word);
      }
      for (const word of KEY_WORDS) {
        expect(followUpHeard.toLowerCase()).not.toContain(word);
      }
      expect(followUpHeard).not.toMatch(BENI_NAME);
      expect(followUpHeard).not.toMatch(PRIMER_WORD);
      expect(textsOf(shown, 'heard')).toHaveLength(2);
      expect(textsOf(shown, 'answer')).toEqual([firstHeard, followUpHeard]);
      // Both answers were said through the daemon, with beni-voice's audio.
      expect(requests.filter(({ route }) => route === 'POST /api/voice/say').map(sentText)).toEqual(
        [firstHeard, followUpHeard],
      );
      expect(ttsProxy.requests.map(({ body }) => isRecord(body) && body.input)).toEqual([
        firstHeard,
        followUpHeard,
      ]);
      // After the first answer: the window is blue, and so is the first speech in it, as Beni
      // listens to the follow-up, then amber, then the LEDs go back to the daemon as the second
      // answer is said, and the new window is blue again, until the exit.
      const commands = requests.filter(({ route }) => route.startsWith('POST'));
      const routes = commands.map(({ route }) => route);
      expect(routes.slice(routes.indexOf('POST /api/voice/say') + 1)).toEqual([
        'POST /api/led/pixels', // The window: blue.
        'POST /api/led/pixels', // The first speech in it: blue, as Beni listens.
        'POST /api/led/pixels', // Transcribing: amber.
        'POST /api/safety',
        'POST /api/led/preset', // Speaking: the LEDs go back to the daemon.
        'POST /api/voice/say',
        'POST /api/led/pixels', // The new window, a margin after the second answer: blue.
        'POST /api/led/preset', // The exit: off.
      ]);
      // The pixel requests of the session are the soft white of waiting, the blue of listening,
      // amber, the window, the follow-up that Beni listens to, amber again and the new window,
      // which is lit right after the second request to speak. The blues are all one.
      const pixels = commands.filter(({ route }) => route === 'POST /api/led/pixels');
      const [, listening, , windowLit, followUpLit, , newWindowLit] = pixels;
      expect(pixels).toHaveLength(7);
      const secondSay = commands.findLastIndex(({ route }) => route === 'POST /api/voice/say');
      expect(newWindowLit).toBe(commands[secondSay + 1]);
      expect(windowLit?.body).toEqual(listening?.body);
      expect(followUpLit?.body).toEqual(listening?.body);
      expect(newWindowLit?.body).toEqual(listening?.body);
      const records = parseLogRecords(logs);
      expect(records.filter(({ event }) => event === 'wake_word')).toHaveLength(1);
      expect(records.filter(({ event }) => event === 'follow_up_opened')).toHaveLength(2);
      expect(logs).not.toContain('leds_failed');
    });

    it('opens no window after a speech that another client cut, and shows the soft white of waiting for the phrase', async ({
      skip,
      annotate,
    }) => {
      if (skipReason !== null) {
        skip(skipReason);
      }
      clearRecordedRequests();
      let cutAt = 0;

      const { shown, logs, requests } = await runHandsFreeRobotSession(
        detectors,
        ECHO_BRAIN,
        async (session) => {
          cutAt = await cutTheSpeechAsAnotherClient();
          await waitForPhases(session.shown, PHASES_OF_AN_ANSWER_THAT_WAS_CUT);
          // A window would open a margin after the daemon's answer to the request to speak.
          await sleep(NAME_MARGIN_MS + MARGIN_AFTER_THE_NAME_MS);
          expect(phasesOf(session.shown), 'a window opened').toEqual(
            PHASES_OF_AN_ANSWER_THAT_WAS_CUT,
          );
        },
        { ...config, followUps: true },
      );

      // The daemon answered the request to speak that it did not complete, so the terminal shows
      // the problem. The timings stay: they count until the audio is handed to the daemon.
      expect(problemsOf(shown)).toEqual([{ stage: 'robot', message: SPEECH_CUT_BY_THE_DAEMON }]);
      const timings = shown.find((event) => event.type === 'timings');
      expect(timings?.type === 'timings' && timings.timings.synthesis).toEqual([
        { voice: 'say', durationMs: expect.any(Number) as number, outcome: 'spoke' },
      ]);
      expect(timings?.type === 'timings' && timings.timings.firstAudioMs).toBeGreaterThan(0);
      // The cut is no stop: nothing of the presenter's, and beni-voice cancels nothing. The other
      // client's cancel went straight to the daemon, so none is among beni-voice's requests.
      expect(shown.filter((event) => event.type === 'stopped')).toEqual([]);
      const commands = requests.filter(({ route }) => route.startsWith('POST'));
      expect(commands.map(({ route }) => route)).toEqual([
        'POST /api/led/pixels', // Waiting for the phrase: soft white.
        'POST /api/led/pixels', // Listening: blue.
        'POST /api/led/pixels', // Transcribing: amber.
        'POST /api/safety', // The guard of the sway, as the robot is about to speak.
        'POST /api/led/preset', // Speaking: the LEDs go back to the daemon.
        'POST /api/voice/say', // The request to speak, which the other client cut.
        'POST /api/led/pixels', // No window: waiting for the phrase, soft white.
        'POST /api/led/preset', // The exit: off.
      ]);
      // No blue after the answer: the LEDs are the soft white of waiting, as at first.
      const [softWhite, blue, , afterTheCut] = requests.filter(
        ({ route }) => route === 'POST /api/led/pixels',
      );
      expect(afterTheCut?.body).toEqual(softWhite?.body);
      expect(afterTheCut?.body).not.toEqual(blue?.body);
      // The cancel came while the request to speak was pending, and the daemon answered it after.
      const [say] = requests.filter(({ route }) => route === 'POST /api/voice/say');
      const speakingMs = cutAt - getAnsweredAt(ttsProxy.requests.at(0));
      const answerMs = getAnsweredAt(say) - cutAt;
      expect(answerMs, 'how long after the cancel the daemon answered').toBeGreaterThan(0);
      const records = parseLogRecords(logs);
      expect(records.filter(({ event }) => event === 'follow_up_opened')).toEqual([]);
      expect(records.filter(({ event }) => event === 'turn_stopped')).toEqual([]);
      expect(logs).not.toContain('speech_cancel_failed');
      expect(logs).not.toContain('leds_failed');
      for (const word of KEY_WORDS) {
        expect(logs.toLowerCase()).not.toContain(word);
      }
      await annotate(
        `the other client cut the speech ${String(Math.round(speakingMs))} ms after the daemon ` +
          `had the audio, and the daemon answered the request to speak ` +
          `${String(Math.round(answerMs))} ms after the cancel; load average ` +
          (loadavg()[0]?.toFixed(1) ?? 'unknown'),
      );
    });
  });
});

describe('the Mac output', () => {
  it('never contacts the robot daemon, even with its settings at hand', async () => {
    const recorder = await startRecordingProxy(null);
    const unusedTtsPort = await findFreePort();
    try {
      const beniVoice = new BeniVoiceProcess({
        BENI_OUTPUT: 'mac',
        BENI_DAEMON_URL: recorder.url,
        BENI_TTS_PORT: String(unusedTtsPort),
      });

      await beniVoice.until(() => beniVoice.stdout.includes('Press Enter to talk'));
      const ttsListeners = listListeningAddresses(unusedTtsPort);
      beniVoice.pressEnter();
      await beniVoice.until(() => beniVoice.stdout.includes('Listening'));
      await sleep(1_500);
      beniVoice.pressEnter();
      await beniVoice.until(() => occurrences(beniVoice.stdout, 'Press Enter to talk') === 2);
      beniVoice.interrupt();

      expect(await beniVoice.exited).toBe(0);
      expect(beniVoice.stdout).toContain("Beni speaks on the Mac's speaker.");
      expect(ttsListeners).toEqual([]);
      expect(recorder.requests).toEqual([]);
    } finally {
      await recorder.close();
    }
  });
});

interface RobotTurnOptions {
  /** The voice that speaks; say by default. */
  readonly makeVoice?: (signal: AbortSignal) => VoiceProvider;
  /**
   * Whether the brain reads the calendar, for which Beni says the phrase that it renders at
   * startup; by default, the brain says the question back without reading Twake.
   */
  readonly readsTheCalendar?: boolean;
  /** What the test does once the turn has ended, before Beni exits, given the turn's logs. */
  readonly beforeExit?: (logs: CapturedLogs) => Promise<void>;
  /** Whether the presenter presses the talk key once the daemon has fetched the answer's audio. */
  readonly stopsWhileSpeaking?: boolean;
}

/**
 * One turn with the presenter's question, through every real adapter but the microphone, then
 * the exit.
 */
function runRobotTurn(options: RobotTurnOptions = {}): Promise<RobotTurn> {
  return runInARobotSession(async (session) => {
    const said = await fetchSaidQuestion(session.say, QUESTION, 'fr');
    const readsTheCalendar = options.readsTheCalendar ?? false;
    const ports: RobotConversationPorts = {
      recorder: makeReplayRecorder([said]),
      voiceDetector: ALWAYS_SPEAKING,
      brain: readsTheCalendar ? CALENDAR_READING_BRAIN : ECHO_BRAIN,
      voices: [options.makeVoice?.(session.signal) ?? session.say],
    };
    await runWithTheRobotSpeaking(session, ports, async (conversation) => {
      if (readsTheCalendar) {
        await conversation.renderAcknowledgements();
      }
      await conversation.pushToTalk();
      const answering = conversation.pushToTalk();
      if (options.stopsWhileSpeaking === true) {
        if (!(await waitUntil(() => ttsProxy.requests.length > 0, SPEECH_FETCHED_MS))) {
          throw new Error('the daemon did not fetch the answer in time');
        }
        await sleep(SPEAKING_BEFORE_THE_STOP_MS);
        await conversation.pushToTalk();
      }
      await answering;
      await options.beforeExit?.(session.logs);
      // Exits as beni-voice does, which waits for the LED changes still in flight.
      await conversation.shutdown();
    });
    return { shown: session.shown, logs: session.logs.text };
  });
}

/** What the tests that have the robot speak through beni-voice share in a session. */
interface RobotSession {
  /** Aborted as the session ends, which cancels what is still under way. */
  readonly signal: AbortSignal;
  /** The voice that speaks, and also says the presenter's questions. */
  readonly say: VoiceProvider;
  /** What Beni shows, and what it logs, so far. */
  readonly shown: TurnEvent[];
  readonly logs: CapturedLogs;
  /**
   * What the conversation's settings come from: the test config, which turns follow-ups off, or the
   * config that the test gives the session, as the tests of follow-ups do.
   */
  readonly config: Config;
}

/** What a session sets up for the conversation: the microphone, the detectors, the brain and the voices. */
type RobotConversationPorts = Pick<
  ConversationPorts,
  'recorder' | 'voiceDetector' | 'wakeWord' | 'brain' | 'voices'
>;

/**
 * Runs the work in a session, through every real adapter but the microphone, and ends the session
 * with it, whether it succeeds or fails: the voice is say. The session has the test config, unless
 * the test gives a config of its own, to turn follow-ups on.
 */
async function runInARobotSession<T>(
  work: (session: RobotSession) => Promise<T>,
  sessionConfig: Config = config,
): Promise<T> {
  const abort = new AbortController();
  const tempDir = makeTestTempDir();
  try {
    const say = makeSayVoice({ voices: config.voices.say, tempDir, signal: abort.signal });
    return await work({
      signal: abort.signal,
      say,
      shown: [],
      logs: makeCapturedLogs(),
      config: sessionConfig,
    });
  } finally {
    abort.abort();
    rmSync(tempDir, { recursive: true, force: true });
  }
}

/**
 * Runs the work with a conversation that speaks through the robot's daemon, and the TTS endpoint
 * that serves the audio which the daemon fetches. The endpoint closes with the work.
 */
async function runWithTheRobotSpeaking(
  session: RobotSession,
  ports: RobotConversationPorts,
  work: (conversation: Conversation) => Promise<void>,
): Promise<void> {
  const { signal, shown, logs } = session;
  const conversation = new Conversation(
    {
      clock: SYSTEM_CLOCK,
      ...ports,
      transcriber: makeTranscriptionClient({ url: config.transcriptionUrl, signal }),
      output: {
        kind: 'robot',
        body: makeDaemonBody({ url: daemonProxy.url, signal, logger: logs.logger }),
      },
      display: {
        show: (event) => {
          shown.push(event);
        },
      },
      logger: logs.logger,
    },
    makeConversationSettings(session.config, 'fr'),
  );
  const tts = await startTtsEndpoint({
    port: ttsPort,
    renderSpeech: (text) => conversation.renderSpeech(text),
    logger: logs.logger,
  });
  if (!tts.ok) {
    throw new Error(`the TTS endpoint did not start: ${tts.error}`);
  }
  try {
    await work(conversation);
  } finally {
    await tts.endpoint.close();
  }
}

/** What the presenter says to Beni in a hands-free session, as the microphone records it. */
interface HandsFreeSounds {
  readonly wakePhrase: Uint8Array;
  readonly question: Uint8Array;
  readonly laterQuestion: Uint8Array;
}

/** What a test of a hands-free session does once the robot speaks, and what Beni showed so far. */
interface HandsFreeSession {
  readonly microphone: ReplayMicrophone;
  readonly sounds: HandsFreeSounds;
  readonly shown: readonly TurnEvent[];
}

interface HandsFreeRobotRun {
  readonly shown: readonly TurnEvent[];
  readonly logs: string;
  /** What the daemon was asked since the session began. */
  readonly requests: readonly RecordedRequest[];
}

/**
 * A session in which Beni waits for its wake word in a replayed microphone that stays open, and
 * speaks through the robot, through every real adapter but the microphone: the presenter says
 * "Hé Beni" and a first question, and once the daemon has fetched the audio of the answer, and the
 * robot has spoken a moment, the test has the presenter act. As in every robot session, follow-ups
 * are off, unless the test gives a config of its own that turns them on.
 */
function runHandsFreeRobotSession(
  { voiceDetector, wakeWord }: HandsFreeDetectors,
  brain: Brain,
  presenterActs: (session: HandsFreeSession) => Promise<void>,
  sessionConfig: Config = config,
): Promise<HandsFreeRobotRun> {
  return runInARobotSession(async (robot) => {
    const sounds: HandsFreeSounds = {
      wakePhrase: await fetchSaidQuestion(robot.say, WAKE_PHRASE, 'fr'),
      question: await fetchSaidQuestion(robot.say, QUESTION, 'fr'),
      laterQuestion: await fetchSaidQuestion(robot.say, LATER_QUESTION, 'fr'),
    };
    const microphone = makeReplayMicrophone([makeSilentWav(LEAD_IN_MS)]);
    const ports: RobotConversationPorts = {
      recorder: microphone,
      voiceDetector,
      wakeWord,
      brain,
      voices: [robot.say],
    };
    await runWithTheRobotSpeaking(robot, ports, async (conversation) => {
      const session: HandsFreeSession = { microphone, sounds, shown: robot.shown };
      await conversation.start();
      sayToBeni(session, sounds.question);
      // The endpoint logs a request once the daemon has the audio, which it then plays.
      const isAnswerFetched = (): boolean => robot.logs.text.includes('"event":"tts_request"');
      if (!(await waitUntil(isAnswerFetched, HANDS_FREE_LIMIT_MS))) {
        throw new Error('the daemon did not get the answer in time');
      }
      await sleep(SPEAKING_BEFORE_THE_STOP_MS);
      await presenterActs(session);
      await conversation.shutdown();
      expect(microphone.isOpen, 'the quit left the microphone open').toBe(false);
    });
    return { shown: robot.shown, logs: robot.logs.text, requests: [...daemonProxy.requests] };
  }, sessionConfig);
}

/**
 * The presenter says "Hé Beni", then, after a pause, the question and the silence that ends it,
 * when there is one.
 */
function sayToBeni({ microphone, sounds }: HandsFreeSession, question: Uint8Array | null): void {
  microphone.say(
    joinWavs([
      sounds.wakePhrase,
      ...(question === null
        ? []
        : [
            makeSilentWav(PAUSE_AFTER_PHRASE_MS),
            question,
            makeSilentWav(config.question.silenceMs + MARGIN_OF_SILENCE_MS),
          ]),
    ]),
  );
}

/** Waits until Beni has shown these phases, and only these, in this order. */
async function waitForPhases(shown: readonly TurnEvent[], phases: readonly Phase[]): Promise<void> {
  await vi.waitFor(
    () => {
      expect(phasesOf(shown)).toEqual(phases);
    },
    { timeout: HANDS_FREE_LIMIT_MS, interval: 100 },
  );
}

/**
 * Has another client of the daemon, which beni-voice is not, cancel the speech once the daemon has
 * the answer's audio and has not yet answered the request to speak: the robot is still saying it.
 * The mock daemon paces the audio as it plays it, so the cancel cuts the speech wherever it is, and
 * the daemon answers the request to speak that it did not complete it. The cancel goes straight to
 * the daemon, not through the recording proxy, which shows only what beni-voice sends. Gives when
 * it was sent, on the proxies' clock. It fails when the speech was over by then, which no wait
 * could undo, instead of passing without a cut.
 */
async function cutTheSpeechAsAnotherClient(): Promise<number> {
  const isAudioFetched = (): boolean => (ttsProxy.requests.at(0)?.answeredAt ?? null) !== null;
  if (!(await waitUntil(isAudioFetched, SPEECH_FETCHED_MS))) {
    throw new Error('the daemon did not fetch the answer in time');
  }
  const say = daemonProxy.requests.find(({ route }) => route === 'POST /api/voice/say');
  // The request waits for its answer, which only a request that was sent and not answered does.
  if (say?.answeredAt !== null) {
    throw new Error('the daemon had said the answer to its end before the cancel, so none was cut');
  }
  const sentAt = performance.now();
  await postToDaemon('/api/voice/cancel', {});
  return sentAt;
}

/** A brain that answers its first question with a text that names Beni, then says the questions back. */
function makeBrainThatNamesBeniOnce(): Brain {
  let answers = 0;
  return {
    answer: (question, history, options) => {
      answers += 1;
      return answers === 1
        ? Promise.resolve({
            ok: true,
            text: NAMING_ANSWER,
            leftOut: null,
            toolUses: [],
            modelCalls: [],
          })
        : ECHO_BRAIN.answer(question, history, options);
    },
  };
}

/** The text of a request to say something, which the daemon was sent. */
function sentText({ body }: RecordedRequest): string | null {
  return isRecord(body) && typeof body.text === 'string' ? body.text : null;
}

/** When the proxy had the request; the test fails when the daemon was not sent it. */
function getReceivedAt(request: RecordedRequest | undefined): number {
  if (request === undefined) {
    throw new Error('the daemon was not sent the request');
  }
  return request.receivedAt;
}

/**
 * When the proxy passed back the daemon's answer to the request; the test fails when the daemon was
 * not sent it, or had not answered it.
 */
function getAnsweredAt(request: RecordedRequest | undefined): number {
  const answeredAt = request?.answeredAt ?? null;
  if (answeredAt === null) {
    throw new Error('the daemon was not sent the request, or had not answered it');
  }
  return answeredAt;
}

/**
 * beni-voice as a command, speaking through the robot whose daemon it reaches at url: the daemon
 * backend, as nebi is the default one.
 */
function startBeniVoiceOnTheRobot(url: string): BeniVoiceProcess {
  return new BeniVoiceProcess({
    BENI_OUTPUT: 'robot',
    BENI_ROBOT_BACKEND: 'daemon',
    BENI_DAEMON_URL: url,
    BENI_TTS_PORT: String(ttsPort),
  });
}

/**
 * Pauses the mock robot as an operator would, runs the work, then resumes the robot, even when the
 * work fails, and returns what the work found.
 */
async function runWhilePaused<T extends object>(work: () => Promise<T>): Promise<T> {
  await postToDaemon('/api/estop', { ...TEST_OPERATOR, reason: 'the paused robot test' });
  try {
    return await work();
  } finally {
    await postToDaemon('/api/resume', TEST_OPERATOR);
  }
}

/** Runs the daemon script with the test's settings; a failure throws, failing the test. */
function runRobotDaemonScript(command: 'start' | 'stop'): void {
  const run = spawnSync(join(ROOT, 'scripts/robot-daemon.sh'), [command], {
    cwd: ROOT,
    env: { ...process.env, ...daemonScriptEnv },
    encoding: 'utf8',
  });
  if (run.status !== 0) {
    throw new Error(`scripts/robot-daemon.sh ${command} failed:\n${run.stdout}${run.stderr}`);
  }
}

/** Records each request, then forwards it to target and passes its answer back; null answers 503. */
async function startRecordingProxy(target: string | null): Promise<RecordingProxy> {
  const requests: RecordedRequest[] = [];
  const server = createServer((request, response) => {
    forward(request, response, target, requests).catch((error: unknown) => {
      response.writeHead(502).end(String(error));
    });
  });
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  if (address === null || typeof address === 'string') {
    throw new Error('the recording proxy has no port');
  }
  return {
    url: `http://127.0.0.1:${String(address.port)}`,
    requests,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => {
          resolve();
        });
        server.closeAllConnections();
      }),
  };
}

async function forward(
  request: IncomingMessage,
  response: ServerResponse,
  target: string | null,
  requests: RecordedRequest[],
): Promise<void> {
  const chunks: Buffer[] = [];
  for await (const chunk of request as AsyncIterable<Buffer>) {
    chunks.push(chunk);
  }
  const body = Buffer.concat(chunks).toString('utf8');
  const recorded: RecordedRequest = {
    route: `${request.method ?? '?'} ${request.url ?? '?'}`,
    authorization: request.headers.authorization ?? null,
    body: body === '' ? null : (JSON.parse(body) as unknown),
    receivedAt: performance.now(),
    answeredAt: null,
  };
  requests.push(recorded);
  if (target === null) {
    recorded.answeredAt = performance.now();
    response.writeHead(503).end();
    return;
  }
  const headers: Record<string, string> = {};
  if (request.headers['content-type'] !== undefined) {
    headers['Content-Type'] = request.headers['content-type'];
  }
  if (request.headers.authorization !== undefined) {
    headers.Authorization = request.headers.authorization;
  }
  const answer = await fetch(new URL(request.url ?? '/', target), {
    method: request.method ?? 'GET',
    headers,
    ...(body === '' ? {} : { body }),
  });
  const answerBody = Buffer.from(await answer.arrayBuffer());
  recorded.answeredAt = performance.now();
  response.writeHead(answer.status, {
    'Content-Type': answer.headers.get('content-type') ?? 'application/octet-stream',
  });
  response.end(answerBody);
}

/** Empties both proxies' records, which cannot fail, so there is nothing to return. */
function clearRecordedRequests(): void {
  daemonProxy.requests.length = 0;
  ttsProxy.requests.length = 0;
}

/** The daemon's digest of the robot's body state, read straight from the daemon. */
async function fetchDigest(): Promise<Readonly<Record<string, unknown>>> {
  const answer = await fetch(new URL('/api/state', daemonUrl));
  let value: unknown = await answer.json();
  for (const key of ['data', 'body_state', 'digest']) {
    value = isRecord(value) ? value[key] : null;
  }
  if (!isRecord(value)) {
    throw new Error('the mock daemon state has no body_state digest');
  }
  return value;
}

/** Sends a command straight to the mock daemon, as an operator would. */
async function postToDaemon(path: string, body: object): Promise<void> {
  const answer = await fetch(new URL(path, daemonUrl), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!answer.ok) {
    throw new Error(`the mock daemon answered ${path} with HTTP ${String(answer.status)}`);
  }
}

/** The routes, without the reads of the daemon's state. */
function withoutStateReads(routes: readonly string[]): string[] {
  return routes.filter((route) => route !== 'GET /api/state');
}

/** Waits until the condition holds, for at most this long, and says whether it held. */
async function waitUntil(
  condition: () => boolean | Promise<boolean>,
  timeoutMs: number,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (!(await condition())) {
    if (Date.now() >= deadline) {
      return false;
    }
    await sleep(100);
  }
  return true;
}

function describeRequest(request: RecordedRequest): string {
  return `${request.route} ${JSON.stringify(request.body)}`;
}

function problemsOf(shown: readonly TurnEvent[]): { stage: Stage; message: string }[] {
  return shown.flatMap((event) =>
    event.type === 'problem' ? [{ stage: event.stage, message: event.message }] : [],
  );
}

function listListeningAddresses(port: number): string[] {
  const found = spawnSync('lsof', ['-nP', `-iTCP:${String(port)}`, '-sTCP:LISTEN', '-Fn'], {
    encoding: 'utf8',
  });
  const addresses = found.stdout
    .split('\n')
    .filter((line) => line.startsWith('n'))
    .map((line) => line.slice(1));
  return [...new Set(addresses)].sort();
}
