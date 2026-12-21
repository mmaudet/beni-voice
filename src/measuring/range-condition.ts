/**
 * The conditions that the range of "Hé Beni" is measured at: how far the presenter stands from the
 * robot, and the posture that the robot is in. The operator states the condition and sets the robot
 * and themselves as it says: the command never moves the robot or changes its posture, and reads
 * none, so that the posture is the operator's word.
 */
export const DISTANCES_M = [1, 3] as const;
export const POSTURES = ['seated', 'standing'] as const;

export type DistanceM = (typeof DISTANCES_M)[number];
export type Posture = (typeof POSTURES)[number];

export interface RangeCondition {
  readonly distanceM: DistanceM;
  readonly posture: Posture;
}

/** The distance that the largest gain is worked out from: the presenter 1 m from the robot. */
export const GAIN_DISTANCE_M: DistanceM = 1;

/** The name that the command takes a condition by, such as `1m-seated`, and prints no other way. */
export function nameRangeCondition({ distanceM, posture }: RangeCondition): string {
  return `${String(distanceM)}m-${posture}`;
}

/** Every condition, by the name that the command takes it by, in the order of the usage. */
export const RANGE_CONDITION_NAMES: readonly string[] = DISTANCES_M.flatMap((distanceM) =>
  POSTURES.map((posture) => nameRangeCondition({ distanceM, posture })),
);

/** The condition that a name stands for, such as `3m-standing`; null for a name that is none. */
export function parseRangeCondition(name: string): RangeCondition | null {
  for (const distanceM of DISTANCES_M) {
    for (const posture of POSTURES) {
      const condition = { distanceM, posture };
      if (nameRangeCondition(condition) === name) {
        return condition;
      }
    }
  }
  return null;
}

/** A condition as the lines say it: the distance, and the posture of the robot, as `1 m, robot seated`. */
export function describeRangeCondition({ distanceM, posture }: RangeCondition): string {
  return `${String(distanceM)} m, robot ${posture}`;
}
