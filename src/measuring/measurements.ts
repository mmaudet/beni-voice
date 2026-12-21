import type { SessionLanguage } from '../conversation/language.ts';
import type { VoiceMeter, WakeWordMeter } from './meters.ts';
import { PhraseEnd, WAKE_PHRASES } from './phrase-end.ts';
import type { TriesMeasurement } from './try-runner.ts';

/**
 * The measurements that the operator runs in tries, by the name that the command takes them by. A
 * new one is more than a name here: it is a `TriesMeasurement`, which says how a try of it goes and
 * which figures it gives, named here and made in `MAKERS`, which the compiler asks for. What it is
 * made from, beyond the detectors, goes in `MeasurementSettings`, which the session fills from its
 * `TriesOptions` and the command from the config (session.ts, measure.ts), and the test rig has
 * its defaults (test-rig.ts). The usage says what it measures (arguments.ts), and the end-to-end
 * tests read its lines with parsers of its own (e2e/measure-command.ts).
 *
 * The keys, the numbering and the cutting of the tries, the label and the line of each try are the
 * runner's, and come with it, and so are the median and the maximum of a figure (statistics.ts).
 * The summary line is shaped by the measurement: it counts the tries that gave figures out of those
 * that were made, in the measurement's own `words`, the wake-ups of one and the echoes of another,
 * and a try that gave none says so in them too, as `no wake-up` or `no echo`.
 */
export const MEASUREMENTS = ['phrase-end'] as const;

export type MeasurementName = (typeof MEASUREMENTS)[number];

/** What a measurement is made from: the detectors it reads, and the product's settings it goes by. */
export interface MeasurementSettings {
  readonly voice: VoiceMeter;
  readonly wakeWord: WakeWordMeter;
  /** The session's language, in which the operator says the wake phrase. */
  readonly language: SessionLanguage;
  /** How much silence ends a question, as the question's settings have it. */
  readonly questionSilenceMs: number;
}

const MAKERS: Readonly<
  Record<MeasurementName, (settings: MeasurementSettings) => TriesMeasurement>
> = {
  'phrase-end': (settings) =>
    new PhraseEnd({
      voice: settings.voice,
      phrase: WAKE_PHRASES[settings.language],
      silenceMs: settings.questionSilenceMs,
      debounceMs: settings.wakeWord.debounceMs,
    }),
};

export function makeMeasurement(
  name: MeasurementName,
  settings: MeasurementSettings,
): TriesMeasurement {
  return MAKERS[name](settings);
}
