import { DISTANCES_M, type DistanceM } from './range-condition.ts';

/**
 * What the presenter does in the tries of the wake word over Beni's own voice, which they name after
 * the measurement: nobody speaks while Beni says its answers, or they say the wake phrase over each
 * answer, a given distance from the robot, and press Enter as each phrase ends. The distances are the
 * range's, 1 m and 3 m. The robot's posture, the room and the volume are the presenter's to note:
 * the command neither sets nor reads them.
 */
export type OwnVoiceCondition =
  { readonly kind: 'nobody' } | { readonly kind: 'phrase'; readonly distanceM: DistanceM };

const NOBODY = 'nobody';

/** The name that the command takes a condition by, such as `nobody` or `3m`, and prints no other way. */
export function nameOwnVoiceCondition(condition: OwnVoiceCondition): string {
  return condition.kind === 'nobody' ? NOBODY : `${String(condition.distanceM)}m`;
}

/** Every condition, by the name that the command takes it by, in the order of the usage. */
export const OWN_VOICE_CONDITION_NAMES: readonly string[] = [
  NOBODY,
  ...DISTANCES_M.map((distanceM) => nameOwnVoiceCondition({ kind: 'phrase', distanceM })),
];

/** The condition that a name stands for, such as `1m`; null for a name that is none. */
export function parseOwnVoiceCondition(name: string): OwnVoiceCondition | null {
  if (name === NOBODY) {
    return { kind: 'nobody' };
  }
  const distanceM = DISTANCES_M.find((known) => `${String(known)}m` === name);
  return distanceM === undefined ? null : { kind: 'phrase', distanceM };
}

/** A condition as the operator is told it, with the phrase of the session's language. */
export function describeOwnVoiceCondition(condition: OwnVoiceCondition, phrase: string): string {
  return condition.kind === 'nobody'
    ? 'nobody speaks'
    : `you say "${phrase}" over each answer, ${String(condition.distanceM)} m from the robot`;
}

/** A condition as the label of its lines says it, short, as `nobody speaking`. */
export function labelOwnVoiceCondition(condition: OwnVoiceCondition, phrase: string): string {
  return condition.kind === 'nobody'
    ? 'nobody speaking'
    : `"${phrase}" at ${String(condition.distanceM)} m`;
}

/** What the presenter is asked to do in a try of the condition, as the line that opens the run says it. */
export function askOwnVoiceCondition(condition: OwnVoiceCondition, phrase: string): string {
  return condition.kind === 'nobody'
    ? 'stay silent while Beni says its answer'
    : `say "${phrase}" over Beni's answer, and press Enter as each phrase ends`;
}

/** What the presenter is told as a try of the condition is about to begin. */
export function announceOwnVoiceTry(condition: OwnVoiceCondition, phrase: string): string {
  return (
    'Beni says one of its long answers in a second: ' +
    (condition.kind === 'nobody'
      ? 'stay silent.'
      : `say "${phrase}" over it, and press Enter as each phrase ends.`)
  );
}

/** Whether the presenter says the phrase in the condition, and marks where each ends with Enter. */
export function marksPhrases(condition: OwnVoiceCondition): boolean {
  return condition.kind === 'phrase';
}
