import { setTimeout as sleep } from 'node:timers/promises';

import { runProcess } from './adapters/processes.ts';
import { hasSayVoice, SAY_VOICES } from './adapters/say-voice.ts';
import { fetchTranscriptionHealth } from './adapters/transcription-client.ts';
import { isDigitalSilence } from './audio/wav.ts';
import type { Config } from './config.ts';
import type { Recorder } from './conversation/ports.ts';

const MICROPHONE_PROBE_MS = 500;

const MICROPHONE_PERMISSION_HINT =
  'Allow your terminal app in System Settings > Privacy & Security > Microphone, then restart beni-voice.';

export interface StartupDependencies {
  readonly config: Config;
  readonly recorder: Recorder;
  readonly signal: AbortSignal;
}

/** Returns what keeps beni-voice from starting, each with how to fix it; empty when ready. */
export async function findStartupProblems(dependencies: StartupDependencies): Promise<string[]> {
  const { config, recorder, signal } = dependencies;
  const problems: string[] = [];

  const audioTools = await Promise.all(
    ['ffmpeg', 'ffplay'].map((tool) => runProcess(tool, ['-version'], { signal })),
  );
  const audioToolErrors = audioTools.flatMap((tool) => (tool.ok ? [] : [tool.error]));
  const hasAudioTools = audioToolErrors.length === 0;
  if (!hasAudioTools) {
    problems.push(
      `${audioToolErrors.join('; ')}. beni-voice records and plays audio with ffmpeg and ffplay. ` +
        'Install them with: brew install ffmpeg',
    );
  }

  const voice = SAY_VOICES[config.language];
  if (!(await hasSayVoice(voice, signal))) {
    problems.push(
      `The macOS voice ${voice} is not installed. Add it in System Settings > Accessibility > ` +
        'Spoken Content > System voice > Manage Voices.',
    );
  }

  const health = await fetchTranscriptionHealth(config.transcriptionUrl);
  if (!health.ok) {
    problems.push(
      `The transcription service is not reachable at ${config.transcriptionUrl} (${health.error}). ` +
        'Start it with: uv run --project transcription beni-transcription serve',
    );
  }

  if (hasAudioTools) {
    const microphone = await findMicrophoneProblem(recorder);
    if (microphone !== null) {
      problems.push(microphone);
    }
  }
  return problems;
}

/**
 * Records half a second and drops it. Digital silence means the presenter cannot be heard: a muted
 * input sends it, and so, presumably, does macOS to a terminal without microphone permission
 * (not checked: the Mac this was built on had the permission).
 */
async function findMicrophoneProblem(recorder: Recorder): Promise<string | null> {
  const started = await recorder.start();
  if (!started.ok) {
    return `The microphone did not start: ${started.error}. ${MICROPHONE_PERMISSION_HINT}`;
  }
  await sleep(MICROPHONE_PROBE_MS);
  const audio = await started.recording.stop();
  if (!audio.ok) {
    return `The microphone stopped unexpectedly: ${audio.error}. ${MICROPHONE_PERMISSION_HINT}`;
  }
  if (isDigitalSilence(audio.wav)) {
    return (
      `The microphone sends only silence. ${MICROPHONE_PERMISSION_HINT} ` +
      'If it is allowed, check the input device and its level in System Settings > Sound.'
    );
  }
  return null;
}
