import type { SessionLanguage } from '../conversation/language.ts';
import type { VoiceProvider } from '../conversation/ports.ts';

/** What the audio that the command says is rendered from: the voices of the session, and its language. */
export interface RenderOptions {
  /** The voice chain, as beni-voice speaks with it: those that are left, in the order of the settings. */
  readonly voices: readonly VoiceProvider[];
  /** How to bring back each voice of the order that is off, as the startup of the chain says it. */
  readonly remedies: readonly string[];
  readonly language: SessionLanguage;
}

/**
 * Why `what`, as `the listening cue`, cannot be rendered when the chain has no voice left, and how
 * to bring one back: the voices of the order that are off, each with the way that the startup of the
 * chain gives, or "say" added to the order.
 */
export function describeNoVoiceLeft(what: string, remedies: readonly string[]): string {
  const how = 'Bring one back, or add "say" to voices.order in beni-voice.config.json';
  return (
    `No voice is left to render ${what} with. ${how}` +
    (remedies.length === 0 ? '.' : `:\n${remedies.map((remedy) => `- ${remedy}`).join('\n')}`)
  );
}
