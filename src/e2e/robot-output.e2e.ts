import { rmSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { makeNebiBody } from '../adapters/nebi-body.ts';
import { makeNebiIntercom } from '../adapters/nebi-intercom.ts';
import { makeSayVoice } from '../adapters/say-voice.ts';
import { SYSTEM_CLOCK } from '../adapters/system-clock.ts';
import { makeTranscriptionClient } from '../adapters/transcription-client.ts';
import { waitUntil } from '../adapters/wait-until.ts';
import { INTERCOM_FRAME_MS } from '../audio/intercom-frames.ts';
import { type Config, makeConversationSettings } from '../config.ts';
import { Conversation, type ConversationPorts } from '../conversation/conversation.ts';
import { SPOKEN_MESSAGES } from '../conversation/messages.ts';
import { NAME_MARGIN_MS } from '../conversation/own-name.ts';
import type { Brain, Phase, Stage, TurnEvent, VoiceProvider } from '../conversation/ports.ts';
import { type Cockpit, countIntercomFrames, startCockpit } from './cockpit.ts';
import {
  type RecordedRequest,
  type RecordingProxy,
  startRecordingProxy,
} from './recording-proxy.ts';
import {
  ALWAYS_SPEAKING,
  BENI_NAME,
  BeniVoiceProcess,
  CALENDAR_READING_BRAIN,
  type CapturedLogs,
  describeLoad,
  ECHO_BRAIN,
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
  PAUSE_THAT_HAS_BENI_SAY_ITS_CUE_MS,
  phasesOf,
  PRIMER_WORD,
  type ReplayMicrophone,
  SILENCE_THAT_ENDS_THE_WINDOW_MS,
  startHandsFreeDetectors,
  textsOf,
} from './support.ts';

// End-to-end tests of the robot output against nebi-cockpit's simulator, which
// scripts/robot-cockpit.sh starts: the simulator plays the robot, and no real robot is contacted.
// A recording proxy sits between beni-voice and nebi-cockpit, for its HTTP requests and for the
// upgrade of its intercom's WebSocket, which the proxy passes on as a tunnel of bytes. What the
// robot got is read from nebi-cockpit itself.
//
// These tests do not cover a paused or faulted robot (nebi-robot.e2e.ts covers a fault and an
// emergency stop, which its tests press from nebi-cockpit's motion route, and the unit tests the
// rest), nor a speech that another client cuts, as only one client talks to the robot at a time.
//
// The simulated robot sits, folded, as startCockpit leaves it, so that Beni shows its colors, its
// soft white while it waits for "Hé Beni". One test stands the robot, from the test, through
// nebi-cockpit's motion route, as beni-voice never moves the robot: Beni then leaves the eyes to
// the robot in every phase, and asks no color.

const QUESTION = "Qu'est-ce que j'ai à l'agenda aujourd'hui ?";
const KEY_WORDS = ['agenda', 'aujourd'];

/** A request to nebi-cockpit, or what a test expects one to be: its route and its JSON body. */
interface ExpectedRequest {
  readonly route: string;
  readonly body: unknown;
}

/**
 * nebi-body.ts reads the robot's mode, and its posture, before each LED change, to leave the LEDs
 * of a stopped robot alone, and to light a color only on a robot that sits.
 */
const STATUS_READ: ExpectedRequest = { route: 'GET /api/status', body: null };

/** Beni's voice goes over a WebSocket, which opens as an upgrade of an HTTP request. */
const INTERCOM_UPGRADE: ExpectedRequest = { route: 'GET /ws/intercom', body: null };

/**
 * What nebi-cockpit is sent to show each state of the LEDs: the colors that nebi-body.ts gives
 * them, which the cockpit holds until it is told to release them (hold_sec is null) and sends the
 * robot 25 times a second (refresh_hz), off, held at nebi's own rate, and the hand-back of the LEDs
 * to the robot's own animations.
 */
const LED_REQUESTS = {
  softWhite: {
    route: 'POST /api/eyes/color',
    body: { r: 64, g: 43, b: 17, w: 45, hold_sec: null, refresh_hz: 25 },
  },
  blue: {
    route: 'POST /api/eyes/color',
    body: { r: 0, g: 60, b: 255, w: 0, hold_sec: null, refresh_hz: 25 },
  },
  amber: {
    route: 'POST /api/eyes/color',
    body: { r: 255, g: 110, b: 0, w: 0, hold_sec: null, refresh_hz: 25 },
  },
  off: { route: 'POST /api/eyes/color', body: { r: 0, g: 0, b: 0, w: 0, hold_sec: null } },
  released: { route: 'POST /api/eyes/release', body: {} },
} as const satisfies Record<string, ExpectedRequest>;

/** The requests of these LED changes, in order: each reads the robot's mode first. */
function ledChanges(...ledRequests: readonly ExpectedRequest[]): ExpectedRequest[] {
  return ledRequests.flatMap((ledRequest) => [STATUS_READ, ledRequest]);
}

/**
 * The last request of a session, which hands the eyes back to the robot as beni-voice ends. It
 * reads nothing first, whatever the robot is, as it is made even when the robot is stopped.
 */
const EXIT_REQUEST: ExpectedRequest = LED_REQUESTS.released;

/**
 * What nebi-cockpit is sent in one robot turn: blue while Beni listens, amber while it
 * transcribes, the LEDs released while it speaks, the intercom that carries its voice, then off at
 * idle, and the LEDs handed back to the robot at exit.
 */
const TURN_REQUESTS: readonly ExpectedRequest[] = [
  ...ledChanges(LED_REQUESTS.blue, LED_REQUESTS.amber, LED_REQUESTS.released),
  INTERCOM_UPGRADE,
  ...ledChanges(LED_REQUESTS.off),
  EXIT_REQUEST,
];

/**
 * What nebi-cockpit is sent in a turn in which the brain reads the calendar: Beni says the phrase
 * as it says an answer, the LEDs go back to amber, then the answer, which finds the intercom open.
 */
const READING_TURN_REQUESTS: readonly ExpectedRequest[] = [
  ...ledChanges(LED_REQUESTS.blue, LED_REQUESTS.amber, LED_REQUESTS.released),
  INTERCOM_UPGRADE,
  ...ledChanges(LED_REQUESTS.amber, LED_REQUESTS.released, LED_REQUESTS.off),
  EXIT_REQUEST,
];

/** The robot's own voice wake-up, paused once the startup checks pass. */
const WAKE_UP_PAUSED: ExpectedRequest = {
  route: 'POST /api/audio/voice_wakeup',
  body: { enabled: false },
};

/** The robot's own voice wake-up, resumed as the command exits. */
const WAKE_UP_RESUMED: ExpectedRequest = {
  route: 'POST /api/audio/voice_wakeup',
  body: { enabled: true },
};

/**
 * What beni-voice does to the robot as it starts: the LEDs off, a check of the intercom, and the
 * pause of the robot's own voice wake-up.
 */
const STARTUP_REQUESTS: readonly ExpectedRequest[] = [
  ...ledChanges(LED_REQUESTS.off),
  INTERCOM_UPGRADE,
  WAKE_UP_PAUSED,
];

/** How long the robot may take to start to talk once its turn is under way. */
const TALK_STARTED_MS = 10_000;

/**
 * How long nebi-cockpit may take to report that the talk is over once Beni stopped it: Beni sends
 * the end of the talk at once, so this is far sooner than the end of an answer left to go on.
 */
const TALK_STOPPED_MS = 1_000;

/** How long an answer's talk may last. */
const TALK_ENDED_MS = 15_000;

/** How often the tests ask nebi-cockpit whether the robot talks, which times the end of a talk. */
const TALK_POLL_MS = 10;

/** How long the robot talks before the presenter stops it. */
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

/**
 * The phases of a session in which "Hé Beni" is followed by the cue, once its window is open, 100
 * ms after the end of the cue, where Beni listens for the question.
 */
const PHASES_OF_THE_WINDOW_AFTER_THE_CUE: readonly Phase[] = [
  'opening',
  'waiting',
  'listening',
  'cueing',
  'following-up',
];

/** The phases of a session in which "Hé Beni" is followed by the cue, then by a question. */
const PHASES_OF_A_QUESTION_AFTER_THE_CUE: readonly Phase[] = [
  ...PHASES_OF_THE_WINDOW_AFTER_THE_CUE,
  'listening',
  'transcribing',
  'thinking',
  'speaking',
  'waiting',
];

/** An answer that names Beni, as the persona lets Beni do when it says who it is. */
const NAMING_ANSWER = 'Je suis Beni, votre assistant vocal.';

/** How much longer than the own-name guard's margin the test waits for it to be over. */
const MARGIN_AFTER_THE_NAME_MS = 500;

/** The phases of a session in which the first answer is heard to its end, and Beni waits again. */
const PHASES_OF_AN_ANSWER_HEARD_TO_ITS_END: readonly Phase[] = [
  'opening',
  'waiting',
  'listening',
  'transcribing',
  'thinking',
  'speaking',
  'waiting',
];

/**
 * The phases of such a session, when the answer names Beni, once the wake phrase, said a second
 * after the answer, wakes Beni again.
 */
const PHASES_OF_A_NAMED_ANSWER_THEN_ANOTHER: readonly Phase[] = [
  ...PHASES_OF_AN_ANSWER_HEARD_TO_ITS_END,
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
 * The margin between the end of an answer's talk and the window of a follow-up (#187). Beni's own
 * name keeps the wake word detector deaf for a second (NAME_MARGIN_MS) after the talk that says it,
 * which is not this margin.
 */
const FOLLOW_UP_MARGIN_MS = 300;

/**
 * How much sooner than the margin the window may open, as measured: the end of the talk is read
 * from nebi-cockpit by a poll, which sees it up to a tick late and takes a moment to answer, and
 * the timers and clocks have a slack of their own.
 */
const MARGIN_SLACK_MS = 100;

/**
 * How long after the end of the talk the window may open before the test fails: 900 ms, which is
 * the second that the margin was until #187, less MARGIN_SLACK_MS, so that a margin put back to a
 * second is caught. It is no bound for any load: the margin was read at 294 ms at a load average of
 * 44.8, and no heavier load was tried.
 */
const MOST_MARGIN_MS = 900;

/**
 * The least that the robot must speak for, for a test to tell a margin that counts from the end of
 * the talk from one that counts from its start: the speech must outlast the margin.
 */
const LEAST_SPEECH_MS = FOLLOW_UP_MARGIN_MS;

/** What Beni's voices rendered for the body to send to the robot. */
interface RenderedSpeech {
  readonly text: string;
  /** How many frames of the intercom the audio makes, which the body sends one by one. */
  readonly frameCount: number;
}

/**
 * What a session of the robot output came to: what Beni showed and logged, what its voices
 * rendered for the body, and how many frames of audio the robot was sent.
 */
interface RobotSessionOutcome {
  readonly shown: readonly TurnEvent[];
  readonly logs: string;
  readonly rendered: readonly RenderedSpeech[];
  /** How many frames of audio nebi-cockpit sent to the robot during the session. */
  readonly framesSent: number;
}

interface RobotTurn extends RobotSessionOutcome {
  /** Whether the cockpit reported the talk over after the presenter's stop, if there was one. */
  readonly isTalkStopped: boolean | null;
}

let config: Config;
/** nebi-cockpit's simulator, which the tests read the simulated robot from. */
let cockpit: Cockpit;
/** Between beni-voice and nebi-cockpit: what the robot's body is given as the cockpit's address. */
let cockpitProxy: RecordingProxy;

describe("the robot output, against nebi-cockpit's simulator", () => {
  beforeAll(async () => {
    config = await fetchTestConfig();
    cockpit = await startCockpit();
    cockpitProxy = await startRecordingProxy(cockpit.url);
  }, 120_000);

  afterAll(async () => {
    try {
      cockpit.stop();
    } finally {
      await cockpitProxy.close();
    }
  });

  it("shows the phases on the LEDs and speaks with beni-voice's audio over the intercom", async () => {
    clearRecordedRequests();

    const { shown, logs, rendered, framesSent } = await runRobotTurn();

    const answers = textsOf(shown, 'answer');
    expect(answers).toHaveLength(1);
    const answer = answers[0] ?? '';
    for (const word of KEY_WORDS) {
      expect(answer.toLowerCase()).toContain(word);
    }
    expect(problemsOf(shown)).toEqual([]);
    expect(toExpectedRequests(cockpitProxy.requests)).toEqual(TURN_REQUESTS);
    // The cockpit answered every request, the upgrade of the intercom included.
    expect(cockpitProxy.requests.filter(({ answeredAt }) => answeredAt === null)).toEqual([]);
    // The robot was sent all of the audio that beni-voice rendered for the answer.
    expect(rendered.map(({ text }) => text)).toEqual([answer]);
    expect(framesSent).toBeGreaterThan(0);
    expect(framesSent).toBe(rendered[0]?.frameCount);
    const timings = shown.find((event) => event.type === 'timings');
    expect(timings?.type === 'timings' && timings.timings.synthesis).toEqual([
      { voice: 'say', durationMs: expect.any(Number) as number, outcome: 'spoke' },
    ]);
    expect(timings?.type === 'timings' && timings.timings.firstAudioMs).toBeGreaterThan(0);
    // The session's exit handed the eyes back to the robot, so nebi-cockpit holds no color.
    expect(await cockpit.fetchEyes()).toMatchObject({ mode: 'firmware' });
    expect(logs).not.toContain('leds_failed');
    expect(logs).not.toContain('speech_cancel_failed');
    // Nothing of the question or the answer goes to nebi-cockpit but as audio, nor into a log.
    const cockpitLog = cockpit.readLog();
    const sentToTheCockpit = JSON.stringify(cockpitProxy.requests);
    for (const word of KEY_WORDS) {
      expect(logs.toLowerCase()).not.toContain(word);
      expect(cockpitLog.toLowerCase()).not.toContain(word);
      expect(sentToTheCockpit.toLowerCase()).not.toContain(word);
    }
  });

  it('says that it reads the agenda before the answer, with the audio rendered at startup', async () => {
    clearRecordedRequests();

    const { shown, logs, rendered, framesSent } = await runRobotTurn({ readsTheCalendar: true });

    const [answer] = textsOf(shown, 'answer');
    expect(textsOf(shown, 'acknowledgement')).toEqual(['Je regarde votre agenda.']);
    expect(
      shown.flatMap(({ type }) => (type === 'acknowledgement' || type === 'answer' ? [type] : [])),
    ).toEqual(['acknowledgement', 'answer']);
    expect(problemsOf(shown)).toEqual([]);
    // Blue while listening, amber while thinking, the phrase, amber again, then the answer.
    expect(toExpectedRequests(cockpitProxy.requests)).toEqual(READING_TURN_REQUESTS);
    // The robot was sent the audio of both, one after the other.
    expect(rendered.map(({ text }) => text)).toEqual(['Je regarde votre agenda.', answer]);
    expect(framesSent).toBe(sumFrames(rendered));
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

  it('stops the talk when the presenter stops the turn, then turns the LEDs off, and hands the eyes back at exit', async ({
    annotate,
  }) => {
    clearRecordedRequests();

    const { shown, logs, rendered, framesSent, isTalkStopped } = await runRobotTurn({
      stopsWhileSpeaking: true,
    });

    // The robot was sent a few frames of an answer that lasts for many.
    const answerFrames = rendered[0]?.frameCount ?? 0;
    expect(isTalkStopped).toBe(true);
    expect(framesSent).toBeGreaterThan(0);
    expect(framesSent).toBeLessThan(answerFrames / 2);
    await annotate(
      `the robot was sent ${String(framesSent)} of the ${String(answerFrames)} frames of the ` +
        `answer, which the presenter stopped ${String(SPEAKING_BEFORE_THE_STOP_MS)} ms after it ` +
        `began to talk; ${describeLoad()}`,
    );
    expect(problemsOf(shown)).toEqual([]);
    expect(shown.filter((event) => event.type === 'stopped')).toHaveLength(1);
    expect(shown.some((event) => event.type === 'timings')).toBe(false);
    expect(toExpectedRequests(cockpitProxy.requests)).toEqual(TURN_REQUESTS);
    expect(logs).toContain('"event":"turn_stopped","during":"speaking"');
    expect(logs).not.toContain('speech_cancel_failed');
    // The session's exit handed the eyes back to the robot, so nebi-cockpit holds no color.
    expect(await cockpit.fetchEyes()).toMatchObject({ mode: 'firmware' });
  });

  it.each([
    {
      how: 'Ctrl-C',
      quit: (beniVoice: BeniVoiceProcess): void => {
        beniVoice.interrupt();
      },
    },
    {
      how: 'SIGTERM',
      quit: (beniVoice: BeniVoiceProcess): void => {
        beniVoice.quitWith('SIGTERM');
      },
    },
    {
      how: 'SIGHUP, as the closing of the terminal sends it',
      quit: (beniVoice: BeniVoiceProcess): void => {
        beniVoice.quitWith('SIGHUP');
      },
    },
  ])(
    "runs as a command that turns the LEDs off at startup, checks the intercom, pauses the robot's own voice wake-up until it exits, and hands the eyes back to the robot on exit, quit with $how",
    async ({ quit }) => {
      clearRecordedRequests();
      const beniVoice = startBeniVoiceOnTheRobot(cockpitProxy.url);

      await beniVoice.until(() => beniVoice.stdout.includes('Press Enter to talk'));
      const atStartup = toExpectedRequests(cockpitProxy.requests);
      quit(beniVoice);

      expect(await beniVoice.exited, `its output:\n${beniVoice.output}`).toBe(0);
      expect(beniVoice.stdout).toContain(
        `Beni speaks through the robot, driven by nebi-cockpit at ${cockpitProxy.url}/.`,
      );
      expect(atStartup).toEqual(STARTUP_REQUESTS);
      expect(toExpectedRequests(cockpitProxy.requests)).toEqual([
        ...STARTUP_REQUESTS,
        EXIT_REQUEST,
        WAKE_UP_RESUMED,
      ]);
      // nebi-cockpit holds no color once beni-voice has gone.
      expect(await cockpit.fetchEyes()).toMatchObject({ mode: 'firmware' });
    },
  );

  it('hands the eyes back to the robot when it quits during the startup checks, after they turned the LEDs off', async () => {
    clearRecordedRequests();
    const beniVoice = startBeniVoiceOnTheRobot(cockpitProxy.url);

    // The checks turn the LEDs off, then check the intercom and the microphone, which lasts a
    // moment longer: the quit comes while the checks run, and cancels what they wait for.
    await beniVoice.until(() => hasRecorded(LED_REQUESTS.off));
    beniVoice.interrupt();

    expect(await beniVoice.exited, `its output:\n${beniVoice.output}`).toBe(0);
    expect(beniVoice.stdout).not.toContain('Beni is ready');
    expect(findEyesRequests(cockpitProxy.requests)).toEqual([
      LED_REQUESTS.off,
      LED_REQUESTS.released,
    ]);
    // The robot's own voice wake-up was not paused, as the checks did not pass, so none comes back.
    expect(toExpectedRequests(cockpitProxy.requests)).not.toContainEqual(WAKE_UP_RESUMED);
    expect(await cockpit.fetchEyes()).toMatchObject({ mode: 'firmware' });
  });

  it('hands the eyes back to the robot when it refuses to start after the startup checks turned them off', async () => {
    clearRecordedRequests();
    const unreachable = `http://127.0.0.1:${String(await findFreePort())}`;
    const beniVoice = startBeniVoiceOnTheRobot(cockpitProxy.url, {
      BENI_TRANSCRIPTION_URL: unreachable,
    });

    expect(await beniVoice.exited, `its output:\n${beniVoice.output}`).toBe(1);
    expect(beniVoice.stderr).toContain(
      `The transcription service is not reachable at ${unreachable}`,
    );
    expect(beniVoice.stdout).not.toContain('Beni is ready');
    expect(toExpectedRequests(cockpitProxy.requests)).toEqual([
      ...ledChanges(LED_REQUESTS.off),
      INTERCOM_UPGRADE,
      EXIT_REQUEST,
    ]);
    expect(await cockpit.fetchEyes()).toMatchObject({ mode: 'firmware' });
  });

  it('refuses to start when nebi-cockpit is unreachable, and says how to start it', async () => {
    const unreachable = `http://127.0.0.1:${String(await findFreePort())}`;
    const beniVoice = startBeniVoiceOnTheRobot(unreachable);

    expect(await beniVoice.exited).toBe(1);
    expect(beniVoice.stderr).toContain(
      'The robot is not ready, as its LEDs could not be turned off: ' +
        `nebi-cockpit at ${unreachable}/ did not answer`,
    );
    expect(beniVoice.stderr).toContain('scripts/robot-cockpit.sh start');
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

    it("stops the robot's talk, then answers the question that follows the wake phrase", async ({
      skip,
      annotate,
    }) => {
      if (skipReason !== null) {
        skip(skipReason);
      }
      clearRecordedRequests();

      const { shown, logs, requests, rendered, framesSent } = await runHandsFreeRobotSession(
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
      // The LEDs show that Beni listens again, in blue, once the first answer was released to the
      // robot, and the later question's answer follows. The intercom opens for the talks. The exit
      // hands the eyes back to the robot.
      expect(withoutUpgrades(toExpectedRequests(requests))).toEqual([
        ...ledChanges(
          LED_REQUESTS.softWhite,
          LED_REQUESTS.blue,
          LED_REQUESTS.amber,
          LED_REQUESTS.released,
          LED_REQUESTS.blue,
          LED_REQUESTS.amber,
          LED_REQUESTS.released,
          LED_REQUESTS.softWhite,
        ),
        EXIT_REQUEST,
      ]);
      expectTheIntercomToOpenAtMostOncePerTalk(requests, 2);
      // The robot was sent the later answer whole, and only the start of the first, which the
      // wake phrase cut: its talk stopped.
      expect(rendered.map(({ text }) => text)).toEqual([firstHeard, laterHeard]);
      const [firstFrames = 0, laterFrames = 0] = rendered.map(({ frameCount }) => frameCount);
      const cutFrames = framesSent - laterFrames;
      expect(cutFrames, 'the frames of the first answer that were sent').toBeGreaterThan(0);
      expect(cutFrames, 'the frames of the first answer that were sent').toBeLessThan(firstFrames);
      await annotate(
        `the robot was sent ${String(cutFrames)} of the ${String(firstFrames)} frames of the ` +
          `first answer before the wake phrase stopped it; ${describeLoad()}`,
      );
      const records = parseLogRecords(logs);
      expect(records.filter(({ event }) => event === 'wake_word')).toHaveLength(2);
      expect(records).toContainEqual(
        expect.objectContaining({ event: 'turn_stopped', during: 'speaking' }),
      );
      expect(logs).not.toContain('speech_cancel_failed');
      expect(logs).not.toContain('leds_failed');
    });

    it("does not stop the robot's talk while it says Beni's name, and hears the wake phrase again once a second has gone by", async ({
      skip,
    }) => {
      if (skipReason !== null) {
        skip(skipReason);
      }
      clearRecordedRequests();

      const { shown, logs, requests, rendered, framesSent } = await runHandsFreeRobotSession(
        detectors,
        makeBrainThatNamesBeniOnce(),
        async (session) => {
          sayToBeni(session, null);
          await waitForPhases(session.shown, PHASES_OF_AN_ANSWER_HEARD_TO_ITS_END);
          // The detector hears nothing for a second after the voice that said the name.
          await sleep(NAME_MARGIN_MS + MARGIN_AFTER_THE_NAME_MS);
          sayToBeni(session, session.sounds.laterQuestion);
          await waitForPhases(session.shown, PHASES_OF_A_NAMED_ANSWER_THEN_ANOTHER);
        },
      );

      expect(problemsOf(shown)).toEqual([]);
      expect(shown.filter((event) => event.type === 'stopped')).toEqual([]);
      const [namedAnswer = '', laterAnswer = ''] = textsOf(shown, 'answer');
      expect(namedAnswer).toBe(NAMING_ANSWER);
      // The wake phrase said as the voice said the name did not wake Beni: the later question is
      // its own.
      expect(textsOf(shown, 'heard')).toHaveLength(2);
      expect(laterAnswer.toLowerCase()).toContain('temps');
      // Both talks went to their end: the robot was sent all the frames of both answers.
      expect(rendered.map(({ text }) => text)).toEqual([namedAnswer, laterAnswer]);
      expect(framesSent).toBe(sumFrames(rendered));
      expectTheIntercomToOpenAtMostOncePerTalk(requests, 2);
      const records = parseLogRecords(logs);
      expect(records.filter(({ event }) => event === 'wake_word')).toHaveLength(2);
      expect(records.filter(({ event }) => event === 'turn_stopped')).toEqual([]);
      expect(logs).not.toContain('speech_cancel_failed');
    });
  });

  // The same real models and replayed microphone, with follow-ups on: once the robot has said an
  // answer to its end, and the margin has gone by, Beni listens for a follow-up with no phrase.
  // The body answers the request to speak once the robot has played the audio, which it paces as
  // the robot plays it: the talk ends when the speech does, and the margin counts from there.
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

    it('leaves the LEDs to the robot as the margin goes by, lights them blue for the window, and soft white once nobody speaks in it', async ({
      skip,
      annotate,
    }) => {
      if (skipReason !== null) {
        skip(skipReason);
      }
      clearRecordedRequests();
      let talkEndedAt = 0;

      const { shown, logs, requests, rendered, framesSent } = await runHandsFreeRobotSession(
        detectors,
        ECHO_BRAIN,
        async (session) => {
          talkEndedAt = await waitForTheTalkToEnd();
          await waitForPhases(session.shown, PHASES_OF_AN_ANSWER_THEN_A_WINDOW);
          // Nobody speaks in the window: it is given up, and Beni waits for its phrase.
          session.microphone.say(makeSilentWav(SILENCE_THAT_ENDS_THE_WINDOW_MS));
          await waitForPhases(session.shown, [...PHASES_OF_AN_ANSWER_THEN_A_WINDOW, 'waiting']);
        },
        { config: { ...config, followUps: true } },
      );

      expect(problemsOf(shown)).toEqual([]);
      // Waiting for the phrase: soft white. Listening: blue. Transcribing: amber. Speaking: the
      // LEDs go back to the robot, and none is lit until the window, a margin after the end of the
      // talk: blue. The window given up: soft white. The exit: the eyes go back to the robot.
      expect(toExpectedRequests(requests)).toEqual([
        ...ledChanges(
          LED_REQUESTS.softWhite,
          LED_REQUESTS.blue,
          LED_REQUESTS.amber,
          LED_REQUESTS.released,
        ),
        INTERCOM_UPGRADE,
        ...ledChanges(LED_REQUESTS.blue, LED_REQUESTS.softWhite),
        EXIT_REQUEST,
      ]);
      // The talk outlasted the margin, and the window opened a margin after its end, not after its
      // start: the robot's speech is paced as it plays, so the end of the talk is the end of the
      // request to speak. The window is the first LED change after the LEDs went to the robot.
      const released = requests.findIndex(({ route }) => route === LED_REQUESTS.released.route);
      const windowLit = requests
        .slice(released)
        .find(({ route }) => route === LED_REQUESTS.blue.route);
      const speechMs = (rendered[0]?.frameCount ?? 0) * INTERCOM_FRAME_MS;
      const marginMs = getReceivedAt(windowLit) - talkEndedAt;
      expect(framesSent).toBe(rendered[0]?.frameCount);
      expect(speechMs, 'how long the answer lasts').toBeGreaterThan(LEAST_SPEECH_MS);
      expect(marginMs, 'how long after the talk the window lit the LEDs').toBeGreaterThanOrEqual(
        FOLLOW_UP_MARGIN_MS - MARGIN_SLACK_MS,
      );
      expect(marginMs, 'how long after the talk the window lit the LEDs').toBeLessThan(
        MOST_MARGIN_MS,
      );
      const records = parseLogRecords(logs);
      expect(records.filter(({ event }) => event === 'follow_up_opened')).toHaveLength(1);
      expect(logs).not.toContain('leds_failed');
      await annotate(
        `the robot talked for ${String(Math.round(speechMs))} ms, and the window lit the LEDs ` +
          `${String(Math.round(marginMs))} ms after the end of the talk, for a margin of ` +
          `${String(FOLLOW_UP_MARGIN_MS)} ms; ${describeLoad()}`,
      );
    });

    it('answers a follow-up said with no phrase through the robot, and its answer opens a new window', async ({
      skip,
    }) => {
      if (skipReason !== null) {
        skip(skipReason);
      }
      clearRecordedRequests();

      const { shown, logs, requests, rendered, framesSent } = await runHandsFreeRobotSession(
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
        { config: { ...config, followUps: true } },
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
      // Both answers were said through the robot, with beni-voice's audio, to their end.
      expect(rendered.map(({ text }) => text)).toEqual([firstHeard, followUpHeard]);
      expect(framesSent).toBe(sumFrames(rendered));
      // The LEDs: waiting for the phrase, soft white. Listening, blue. Transcribing, amber. The
      // first answer: the LEDs go to the robot, and the window follows, blue. The first speech in
      // it: blue as well, as Beni listens, then amber, then the LEDs go back to the robot as the
      // second answer is said, and the new window is blue again, until the exit hands the eyes
      // back to the robot.
      expect(withoutUpgrades(toExpectedRequests(requests))).toEqual([
        ...ledChanges(
          LED_REQUESTS.softWhite,
          LED_REQUESTS.blue,
          LED_REQUESTS.amber,
          LED_REQUESTS.released,
          LED_REQUESTS.blue,
          LED_REQUESTS.blue,
          LED_REQUESTS.amber,
          LED_REQUESTS.released,
          LED_REQUESTS.blue,
        ),
        EXIT_REQUEST,
      ]);
      expectTheIntercomToOpenAtMostOncePerTalk(requests, 2);
      const records = parseLogRecords(logs);
      expect(records.filter(({ event }) => event === 'wake_word')).toHaveLength(1);
      expect(records.filter(({ event }) => event === 'follow_up_opened')).toHaveLength(2);
      expect(logs).not.toContain('leds_failed');
    });
  });

  // The same real models and replayed microphone, with the listening cue on: nobody presses a key,
  // and once nobody has spoken after "Hé Beni", Beni says its cue through the robot. Beni listens
  // through the replayed microphone, which is the Mac's here (the test config's output is the Mac's,
  // so `listensThroughTheRobot` is false), not through the robot's: the window that follows the cue
  // through the robot's microphone, which holds what the microphone hears over the cue, is covered
  // by the unit tests alone.
  describe('saying the listening cue', () => {
    /** Why these tests cannot run on this machine, or null when they can. */
    let skipReason: string | null = null;
    let detectors: HandsFreeDetectors;
    /**
     * The cockpit and the proxy of the file, which the tests that follow go on with, while these
     * tests run against ones of their own; null while they are the file's.
     */
    let fileCockpit: { readonly cockpit: Cockpit; readonly proxy: RecordingProxy } | null = null;

    beforeAll(async () => {
      const started = await startHandsFreeDetectors(config, 'the robot and the listening cue');
      if (!started.ok) {
        skipReason = started.skipReason;
        return;
      }
      detectors = started;
      // nebi's simulator plays back what the robot says, 360 ms later, which the real robot did not
      // do for the cue (#172, comment of 2026-12-21): this one runs without it (#199). That echo
      // would come back through the robot's microphone, which Beni does not listen through here, so
      // it would not reach Beni in this test either way: the cockpit is kept as the robot is.
      const quietCockpit = await startCockpit({ intercomEcho: false });
      try {
        const quietProxy = await startRecordingProxy(quietCockpit.url);
        fileCockpit = { cockpit, proxy: cockpitProxy };
        cockpit = quietCockpit;
        cockpitProxy = quietProxy;
      } catch (error: unknown) {
        quietCockpit.stop();
        throw error;
      }
    }, 120_000);

    afterAll(async () => {
      if (fileCockpit === null) {
        return;
      }
      const quietCockpit = cockpit;
      const quietProxy = cockpitProxy;
      ({ cockpit, proxy: cockpitProxy } = fileCockpit);
      fileCockpit = null;
      quietCockpit.stop();
      await quietProxy.close();
    });

    it('says the cue after "Hé Beni" with the LEDs blue, which it does not release, then answers the question that follows', async ({
      skip,
    }) => {
      if (skipReason !== null) {
        skip(skipReason);
      }
      clearRecordedRequests();

      // The brain reads no source, so the startup renders no phrase of one, only the cue. Once the
      // robot has said the cue, and the window that follows it has opened, 100 ms later, the
      // presenter asks a question.
      const {
        shown,
        logs,
        requests,
        rendered,
        framesSent,
        acted: atTheEndOfTheCue,
      } = await runHandsFreeRobotSession(
        detectors,
        ECHO_BRAIN,
        async (session) => {
          // The replayed microphone is the Mac's, which hears the cue as the robot says it, Beni's
          // own voice: the window that follows the cue leaves out what it hands out until then.
          const { echoOfTheCue } = session.sounds;
          if (echoOfTheCue === null) {
            throw new Error('the session rendered no echo of the cue');
          }
          session.microphone.say(echoOfTheCue);
          await waitForTheTalkToEnd();
          const endOfTheCue = {
            requests: toExpectedRequests(cockpitProxy.requests),
            eyes: await cockpit.fetchEyes(),
            framesSent: await session.fetchFramesSent(),
          };

          await waitForPhases(session.shown, PHASES_OF_THE_WINDOW_AFTER_THE_CUE);
          session.microphone.say(
            joinWavs([
              session.sounds.question,
              makeSilentWav(config.question.silenceMs + MARGIN_OF_SILENCE_MS),
            ]),
          );
          await waitForPhases(session.shown, PHASES_OF_A_QUESTION_AFTER_THE_CUE);
          return endOfTheCue;
        },
        {
          config: { ...config, listeningCue: true, sources: [] },
          // "Hé Beni" and nothing after it.
          opens: ({ microphone, sounds }) => {
            microphone.say(
              joinWavs([sounds.wakePhrase, makeSilentWav(PAUSE_THAT_HAS_BENI_SAY_ITS_CUE_MS)]),
            );
          },
        },
      );

      expect(problemsOf(shown)).toEqual([]);
      const [heard = ''] = textsOf(shown, 'heard');
      // The robot was sent the cue whole, then the answer: the cue is not part of the question.
      expect(rendered.map(({ text }) => text)).toEqual([SPOKEN_MESSAGES.fr.listeningCue, heard]);
      expect(atTheEndOfTheCue.framesSent).toBeGreaterThan(0);
      expect(atTheEndOfTheCue.framesSent).toBe(rendered[0]?.frameCount);
      // As the cue ended, the LEDs were blue: the soft white of waiting, then the blue of the
      // wake-up, and nothing released them to the robot's own animations. The window that follows
      // the cue lights them blue again 100 ms later, which the test may have read, or not.
      expect([
        ledChanges(LED_REQUESTS.softWhite, LED_REQUESTS.blue),
        ledChanges(LED_REQUESTS.softWhite, LED_REQUESTS.blue, LED_REQUESTS.blue),
      ]).toContainEqual(withoutUpgrades(atTheEndOfTheCue.requests));
      expect(atTheEndOfTheCue.eyes).toMatchObject({ mode: 'color', rgbw: [0, 60, 255, 0] });
      // The question that follows the cue is answered as any is, and holds nothing of the cue.
      for (const word of KEY_WORDS) {
        expect(heard.toLowerCase(), `the question's "${word}"`).toContain(word);
      }
      expect(heard).not.toMatch(/[eé]coute/i);
      expect(heard).not.toMatch(BENI_NAME);
      expect(heard).not.toMatch(PRIMER_WORD);
      expect(textsOf(shown, 'heard')).toHaveLength(1);
      expect(textsOf(shown, 'answer')).toEqual([heard]);
      // Blue again as the window opens, once the cue and the 100 ms are over, and as the first
      // speech in it makes it a question. The exit hands the eyes back to the robot.
      expect(withoutUpgrades(toExpectedRequests(requests))).toEqual([
        ...ledChanges(
          LED_REQUESTS.softWhite,
          LED_REQUESTS.blue,
          LED_REQUESTS.blue,
          LED_REQUESTS.blue,
          LED_REQUESTS.amber,
          LED_REQUESTS.released,
          LED_REQUESTS.softWhite,
        ),
        EXIT_REQUEST,
      ]);
      expectTheIntercomToOpenAtMostOncePerTalk(requests, 2);
      expect(framesSent).toBe(sumFrames(rendered));
      const records = parseLogRecords(logs);
      expect(records.filter(({ event }) => event === 'listening_cue')).toEqual([
        expect.objectContaining({ level: 'info', outcome: 'said' }),
      ]);
      expect(records.filter(({ event }) => event === 'wake_word')).toHaveLength(1);
      // The window that follows the cue says so as it opens and as its first speech ends it.
      expect(records.filter(({ event }) => event === 'follow_up_opened')).toEqual([
        expect.objectContaining({ level: 'info', after: 'cue' }),
      ]);
      expect(records.filter(({ event }) => event === 'follow_up_ended')).toEqual([
        expect.objectContaining({ level: 'info', after: 'cue', how: 'question' }),
      ]);
      expect(logs).not.toContain('leds_failed');
      expect(logs).not.toContain(SPOKEN_MESSAGES.fr.listeningCue);
    });
  });

  // The same real models and replayed microphone, with the simulated robot standing, which the
  // test has nebi-cockpit do: a color held on the eyes of a robot that stands flickers over the
  // robot's own eye animation, so Beni leaves them to the robot in every phase (ADR 0003).
  describe('with the robot standing', () => {
    /** Why these tests cannot run on this machine, or null when they can. */
    let skipReason: string | null = null;
    let detectors: HandsFreeDetectors;

    beforeAll(async () => {
      const started = await startHandsFreeDetectors(config, 'the robot standing and the wake word');
      if (started.ok) {
        detectors = started;
      } else {
        skipReason = started.skipReason;
      }
    });

    it('asks for no color in any phase, the wake-up, the answer and the muted wait included, and hands the eyes back at exit', async ({
      skip,
    }) => {
      if (skipReason !== null) {
        skip(skipReason);
      }
      clearRecordedRequests();

      // The robot is folded again whatever comes of this test, even when it never stood.
      try {
        await cockpit.stand();
        const { shown, logs, requests } = await runHandsFreeRobotSession(
          detectors,
          ECHO_BRAIN,
          async (session) => {
            await waitForPhases(session.shown, PHASES_OF_AN_ANSWER_HEARD_TO_ITS_END);
            await session.muteOrUnmute();
            await waitForPhases(session.shown, [...PHASES_OF_AN_ANSWER_HEARD_TO_ITS_END, 'idle']);
          },
        );

        expect(problemsOf(shown)).toEqual([]);
        // Waiting for the phrase, listening, transcribing, speaking, waiting again and muted: each
        // hands the eyes to the robot, as it stands, and none asks for a color, black included.
        // The exit hands them back as well.
        expect(withoutUpgrades(toExpectedRequests(requests))).toEqual([
          ...ledChanges(
            LED_REQUESTS.released,
            LED_REQUESTS.released,
            LED_REQUESTS.released,
            LED_REQUESTS.released,
            LED_REQUESTS.released,
            LED_REQUESTS.released,
          ),
          EXIT_REQUEST,
        ]);
        // Every color and black go to the same route, which a standing robot is never sent.
        expect(requests.filter(({ route }) => route === 'POST /api/eyes/color')).toEqual([]);
        expect(logs).not.toContain('leds_failed');
      } finally {
        await cockpit.sit();
      }
    });
  });
});

describe('the Mac output', () => {
  it('never contacts nebi-cockpit, even with its address at hand', async () => {
    const recorder = await startRecordingProxy(null);
    try {
      const beniVoice = new BeniVoiceProcess({
        BENI_OUTPUT: 'mac',
        BENI_COCKPIT_URL: recorder.url,
      });

      await beniVoice.until(() => beniVoice.stdout.includes('Press Enter to talk'));
      beniVoice.pressEnter();
      await beniVoice.until(() => beniVoice.stdout.includes('Listening'));
      await sleep(1_500);
      beniVoice.pressEnter();
      await beniVoice.until(() => occurrences(beniVoice.stdout, 'Press Enter to talk') === 2);
      beniVoice.interrupt();

      expect(await beniVoice.exited).toBe(0);
      expect(beniVoice.stdout).toContain("Beni speaks on the Mac's speaker.");
      expect(recorder.requests).toEqual([]);
    } finally {
      await recorder.close();
    }
  });
});

interface RobotTurnOptions {
  /**
   * Whether the brain reads the calendar, for which Beni says the phrase that it renders at
   * startup; by default, the brain says the question back without reading Twake.
   */
  readonly readsTheCalendar?: boolean;
  /** Whether the presenter presses the talk key once the robot talks. */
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
    const conversation = makeRobotConversation(session, {
      recorder: makeReplayRecorder([said]),
      voiceDetector: ALWAYS_SPEAKING,
      brain: readsTheCalendar ? CALENDAR_READING_BRAIN : ECHO_BRAIN,
      voices: [session.say],
    });
    if (readsTheCalendar) {
      await conversation.renderAcknowledgements();
    }
    await conversation.pushToTalk();
    const answering = conversation.pushToTalk();
    let isTalkStopped: boolean | null = null;
    if (options.stopsWhileSpeaking === true) {
      if (!(await waitUntil(() => cockpit.fetchIsTalking(), TALK_STARTED_MS))) {
        throw new Error(
          `the robot did not start to talk in time; Beni went through: ${phasesOf(session.shown).join(', ')}`,
        );
      }
      await sleep(SPEAKING_BEFORE_THE_STOP_MS);
      await conversation.pushToTalk();
      isTalkStopped = await waitUntil(
        async () => !(await cockpit.fetchIsTalking()),
        TALK_STOPPED_MS,
      );
    }
    await answering;
    // Exits as beni-voice does, which waits for the LED changes still in flight.
    await conversation.shutdown();
    return {
      shown: session.shown,
      logs: session.logs.text,
      rendered: session.rendered,
      framesSent: await session.fetchFramesSent(),
      isTalkStopped,
    };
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
  /** What the robot's body was given to say so far, in order, as the body asked to render it. */
  readonly rendered: RenderedSpeech[];
  /** How many frames of audio nebi-cockpit has sent to the robot since the session began. */
  fetchFramesSent(): Promise<number>;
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
    const sentBefore = await cockpit.fetchFramesSent();
    return await work({
      signal: abort.signal,
      say,
      shown: [],
      logs: makeCapturedLogs(),
      config: sessionConfig,
      rendered: [],
      fetchFramesSent: async () => (await cockpit.fetchFramesSent()) - sentBefore,
    });
  } finally {
    abort.abort();
    rmSync(tempDir, { recursive: true, force: true });
  }
}

/**
 * A conversation that speaks through the robot's body, whose requests go through the recording
 * proxy to nebi-cockpit. The body renders what it says through the conversation, as main.ts has it
 * do, and the session keeps what it rendered.
 */
function makeRobotConversation(session: RobotSession, ports: RobotConversationPorts): Conversation {
  const { signal, shown, logs, rendered } = session;
  const body = makeNebiBody({
    url: cockpitProxy.url,
    signal,
    logger: logs.logger,
    clock: SYSTEM_CLOCK,
    intercom: makeNebiIntercom({ url: cockpitProxy.url, signal, clock: SYSTEM_CLOCK }),
    renderSpeech: async (text) => {
      const speech = await conversation.renderSpeech(text);
      rendered.push({ text, frameCount: speech.ok ? countIntercomFrames(speech.wav) : 0 });
      return speech;
    },
  });
  const conversation = new Conversation(
    {
      clock: SYSTEM_CLOCK,
      ...ports,
      transcriber: makeTranscriptionClient({ url: config.transcriptionUrl, signal }),
      output: { kind: 'robot', body },
      display: {
        show: (event) => {
          shown.push(event);
        },
      },
      logger: logs.logger,
    },
    makeConversationSettings(session.config, 'fr'),
  );
  return conversation;
}

/** How many frames of the intercom all that was rendered makes. */
function sumFrames(rendered: readonly RenderedSpeech[]): number {
  return rendered.reduce((sum, { frameCount }) => sum + frameCount, 0);
}

/** What the presenter says to Beni in a hands-free session, as the microphone records it. */
interface HandsFreeSounds {
  readonly wakePhrase: Uint8Array;
  readonly question: Uint8Array;
  readonly laterQuestion: Uint8Array;
  /**
   * What the robot's microphone hears of the cue as the robot says it, which is Beni's own voice;
   * null in a session whose config has no cue.
   */
  readonly echoOfTheCue: Uint8Array | null;
}

/** What a test of a hands-free session does once the robot speaks, and what Beni showed so far. */
interface HandsFreeSession {
  readonly microphone: ReplayMicrophone;
  readonly sounds: HandsFreeSounds;
  readonly shown: readonly TurnEvent[];
  /** How many frames of audio nebi-cockpit has sent to the robot since the session began. */
  fetchFramesSent(): Promise<number>;
  /** The presenter presses M: hands-free listening is muted, or turned back on. */
  muteOrUnmute(): Promise<void>;
}

interface HandsFreeRobotRun<Acted> extends RobotSessionOutcome {
  /** What nebi-cockpit was sent since the session began, as the proxy saw it. */
  readonly requests: readonly RecordedRequest[];
  /** What the presenter's actions came to, which the test reads as the actions ended. */
  readonly acted: Acted;
}

interface HandsFreeRobotOptions {
  /**
   * The config of the session: the test config, which turns follow-ups and the cue off, unless the
   * test gives a config of its own that turns one on. With the cue on, the startup renders it.
   */
  readonly config?: Config;
  /**
   * What the presenter says to begin with, once Beni waits for its wake word: "Hé Beni" and a first
   * question, after a pause, unless the test says otherwise.
   */
  readonly opens?: (session: HandsFreeSession) => void;
}

/**
 * A session in which Beni waits for its wake word in a replayed microphone that stays open, and
 * speaks through the robot, through every real adapter but the microphone: the presenter says
 * "Hé Beni" and a first question, and once the robot talks, and has talked a moment, the test has
 * the presenter act.
 */
function runHandsFreeRobotSession<Acted = undefined>(
  { voiceDetector, wakeWord }: HandsFreeDetectors,
  brain: Brain,
  presenterActs: (session: HandsFreeSession) => Promise<Acted>,
  options: HandsFreeRobotOptions = {},
): Promise<HandsFreeRobotRun<Acted>> {
  const sessionConfig = options.config ?? config;
  const opens =
    options.opens ??
    ((session: HandsFreeSession): void => {
      sayToBeni(session, session.sounds.question);
    });
  return runInARobotSession(async (robot) => {
    const sounds: HandsFreeSounds = {
      wakePhrase: await fetchSaidQuestion(robot.say, WAKE_PHRASE, 'fr'),
      question: await fetchSaidQuestion(robot.say, QUESTION, 'fr'),
      laterQuestion: await fetchSaidQuestion(robot.say, LATER_QUESTION, 'fr'),
      echoOfTheCue: sessionConfig.listeningCue
        ? await fetchSaidQuestion(robot.say, SPOKEN_MESSAGES.fr.listeningCue, 'fr')
        : null,
    };
    const microphone = makeReplayMicrophone([makeSilentWav(LEAD_IN_MS)]);
    const conversation = makeRobotConversation(robot, {
      recorder: microphone,
      voiceDetector,
      wakeWord,
      brain,
      voices: [robot.say],
    });
    const session: HandsFreeSession = {
      microphone,
      sounds,
      shown: robot.shown,
      fetchFramesSent: () => robot.fetchFramesSent(),
      muteOrUnmute: () => conversation.muteOrUnmute(),
    };
    if (sessionConfig.listeningCue) {
      await conversation.renderAcknowledgements();
    }
    await conversation.start();
    opens(session);
    if (!(await waitUntil(() => cockpit.fetchIsTalking(), HANDS_FREE_LIMIT_MS))) {
      throw new Error(
        `the robot did not start to talk in time; Beni went through: ${phasesOf(robot.shown).join(', ')}`,
      );
    }
    await sleep(SPEAKING_BEFORE_THE_STOP_MS);
    const acted = await presenterActs(session);
    await conversation.shutdown();
    expect(microphone.isOpen, 'the quit left the microphone open').toBe(false);
    return {
      shown: robot.shown,
      logs: robot.logs.text,
      requests: [...cockpitProxy.requests],
      rendered: robot.rendered,
      framesSent: await robot.fetchFramesSent(),
      acted,
    };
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
 * Waits until nebi-cockpit has no talk under way, which it is asked every TALK_POLL_MS, and gives
 * when the poll that found none began, on the clock of performance.now(). The talk ended after the
 * poll before it, which still found one, and before the cockpit answered this one, so the time is
 * within a tick and a round trip of the end.
 */
async function waitForTheTalkToEnd(): Promise<number> {
  const deadline = performance.now() + TALK_ENDED_MS;
  for (;;) {
    const polledAt = performance.now();
    if (!(await cockpit.fetchIsTalking())) {
      return polledAt;
    }
    if (polledAt > deadline) {
      throw new Error('the robot was still talking at the limit');
    }
    await sleep(TALK_POLL_MS);
  }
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

/** When the proxy had the request; the test fails when nebi-cockpit was not sent it. */
function getReceivedAt(request: RecordedRequest | undefined): number {
  if (request === undefined) {
    throw new Error('nebi-cockpit was not sent the request');
  }
  return request.receivedAt;
}

/**
 * beni-voice as a command, speaking through the robot that the nebi-cockpit at the URL drives, and
 * listening through the Mac's microphone, as these tests are about the robot's output. The
 * settings that the test gives are added to its environment.
 */
function startBeniVoiceOnTheRobot(
  url: string,
  settings: Readonly<Record<string, string>> = {},
): BeniVoiceProcess {
  return new BeniVoiceProcess({
    BENI_OUTPUT: 'robot',
    BENI_COCKPIT_URL: url,
    BENI_INPUT: 'mac',
    ...settings,
  });
}

/** Empties the proxy's records, which cannot fail, so there is nothing to return. */
function clearRecordedRequests(): void {
  cockpitProxy.requests.length = 0;
}

/**
 * What the proxy recorded, as a test expects it: the route and the body of each request, but for
 * the checks of the robot's posture. While a color, or black, is the newest change that Beni asked
 * for, which is so in every phase but while the robot speaks, it follows the posture, which the
 * body reads every half second, as many times as the phase lasts. The read of an LED change is the
 * one that the request of the change follows. The hand-back as beni-voice ends, the last that the
 * robot is sent, reads nothing, so the read before it, if a check made one, is left out as well.
 */
function toExpectedRequests(requests: readonly RecordedRequest[]): ExpectedRequest[] {
  const recorded = requests.map(({ route, body }) => ({ route, body }));
  const exit = recorded.findLastIndex(({ route }) => route === EXIT_REQUEST.route);
  return recorded.filter(
    ({ route }, index) =>
      route !== STATUS_READ.route ||
      (index + 1 !== exit && (recorded[index + 1]?.route.startsWith('POST /api/eyes/') ?? false)),
  );
}

/** Whether nebi-cockpit has been sent the request, as the proxy saw it. */
function hasRecorded(request: ExpectedRequest): boolean {
  return cockpitProxy.requests.some(
    ({ route, body }) =>
      route === request.route && JSON.stringify(body) === JSON.stringify(request.body),
  );
}

/** What the proxy recorded of the LEDs: the colors, black and the hand-backs, and no read. */
function findEyesRequests(requests: readonly RecordedRequest[]): ExpectedRequest[] {
  return requests
    .filter(({ route }) => route.startsWith('POST /api/eyes/'))
    .map(({ route, body }) => ({ route, body }));
}

/** The requests, but for the upgrades of the intercom. */
function withoutUpgrades(requests: readonly ExpectedRequest[]): ExpectedRequest[] {
  return requests.filter(({ route }) => route !== INTERCOM_UPGRADE.route);
}

/**
 * Checks that the session opened the intercom at least once, and at most once for each talk: it
 * stays open for a linger of 3 s after a talk, so a talk that comes soon enough finds it open.
 */
function expectTheIntercomToOpenAtMostOncePerTalk(
  requests: readonly RecordedRequest[],
  talks: number,
): void {
  const upgrades = requests.filter(({ route }) => route === INTERCOM_UPGRADE.route).length;
  expect(upgrades, 'how many times the intercom opened').toBeGreaterThanOrEqual(1);
  expect(upgrades, 'how many times the intercom opened').toBeLessThanOrEqual(talks);
}

function problemsOf(shown: readonly TurnEvent[]): { stage: Stage; message: string }[] {
  return shown.flatMap((event) =>
    event.type === 'problem' ? [{ stage: event.stage, message: event.message }] : [],
  );
}
