import type {
  Display,
  ModelCall,
  Phase,
  Stage,
  SynthesisAttempt,
  ToolUse,
  TurnEvent,
  TurnTimings,
} from '../conversation/ports.ts';

const PHASE_LINES: Readonly<Record<Phase, string>> = {
  idle: 'Press Enter to talk to Beni, Ctrl-C to quit.',
  opening: 'Opening the microphone…',
  waiting: 'Waiting for "Hé Beni". Press Enter to talk instead, M to mute, Ctrl-C to quit.',
  'following-up':
    'Listening for a follow-up, no need to say "Hé Beni". Press Enter to talk, M to mute.',
  listening: 'Listening. Stop speaking, or press Enter, when you are done.',
  cueing: 'Saying that it listens. Press Enter to talk at once, M to mute.',
  transcribing: 'Transcribing…',
  thinking: 'Thinking…',
  speaking: 'Speaking…',
};

const STAGE_NAMES: Readonly<Record<Stage, string>> = {
  recording: 'recording',
  'wake word detection': 'wake word detection',
  'voice detection': 'voice detection',
  transcription: 'transcription',
  thinking: 'the language model',
  synthesis: 'synthesis',
  playback: 'playback',
  robot: 'the robot',
};

/** Shows each turn to the presenter: phases, what Beni heard and said, and stage timings. */
export function makeTerminalDisplay(output: NodeJS.WritableStream): Display {
  return {
    show: (event: TurnEvent) => {
      output.write(`${renderEvent(event)}\n`);
    },
  };
}

function renderEvent(event: TurnEvent): string {
  switch (event.type) {
    case 'phase':
      return event.phase === 'idle' ? `\n${PHASE_LINES.idle}` : PHASE_LINES[event.phase];
    case 'heard':
      return `You:  ${event.text === '' ? '(nothing understood)' : event.text}`;
    case 'acknowledgement':
    case 'answer':
      return `Beni: ${event.text}`;
    case 'stopped':
      return 'Stopped.';
    case 'hands-free':
      return event.muted
        ? 'Hands-free listening is muted. Press M to turn it back on.'
        : 'Hands-free listening is on.';
    case 'timings':
      return renderTimings(event.timings);
    case 'problem':
      return `Problem with ${STAGE_NAMES[event.stage]}: ${event.message}`;
  }
}

function renderTimings(timings: TurnTimings): string {
  return [
    `recording ${formatSeconds(timings.recordingMs)}`,
    `transcription ${formatSeconds(timings.transcriptionMs)}`,
    `thinking ${formatSeconds(timings.thinkingMs)}`,
    ...(timings.modelCalls.length === 0 ? [] : [`model ${renderModelCalls(timings.modelCalls)}`]),
    ...(timings.tools.length === 0 ? [] : [`tools ${renderTools(timings.tools)}`]),
    `synthesis ${renderSynthesis(timings.synthesis)}`,
    ...(timings.acknowledgementMs === null
      ? []
      : [`acknowledgement ${formatSeconds(timings.acknowledgementMs)}`]),
    `first audio ${formatSeconds(timings.firstAudioMs)}`,
  ].join(' · ');
}

/** The time of each call to the language model, in order, such as "0.62 s, 1.10 s". */
function renderModelCalls(calls: readonly ModelCall[]): string {
  return calls.map(({ durationMs }) => formatSeconds(durationMs)).join(', ');
}

/** Each tool called, in order, such as "twake-dav__create_event refused", which ran nothing. */
function renderTools(uses: readonly ToolUse[]): string {
  return uses
    .map(({ tool, durationMs, outcome }) => {
      switch (outcome) {
        case 'succeeded':
          return `${tool} ${formatSeconds(durationMs)}`;
        case 'failed':
          return `${tool} failed ${formatSeconds(durationMs)}`;
        case 'refused':
          return `${tool} refused`;
      }
    })
    .join(', ');
}

/**
 * Each voice asked, in order, such as "gradium failed 2.00 s, say 0.31 s", where say spoke, or
 * "gradium cut 4.20 s", where Gradium failed after Beni began to speak with it.
 */
function renderSynthesis(attempts: readonly SynthesisAttempt[]): string {
  if (attempts.length === 0) {
    return 'n/a';
  }
  return attempts
    .map(({ voice, durationMs, outcome }) => {
      switch (outcome) {
        case 'spoke':
          return `${voice} ${formatSeconds(durationMs)}`;
        case 'failed':
          return `${voice} failed ${formatSeconds(durationMs)}`;
        case 'cut':
          return `${voice} cut ${formatSeconds(durationMs)}`;
      }
    })
    .join(', ');
}

function formatSeconds(ms: number | null): string {
  return ms === null ? 'n/a' : `${(ms / 1000).toFixed(2)} s`;
}
