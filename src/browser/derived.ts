// What the trainer page derives from a participant, which the panel of the participant tells too.

const QUIET_AFTER = 15 * 60_000;
export const TAG_LENGTH = 2;

/** When a participant who has not changed since `lastChange` counts as quiet, unless they paused sharing. */
export const quietFrom = (lastChange: number) => lastChange + QUIET_AFTER;

/** The start of the ID, which tells apart people with one name. */
export const tagOf = (id: string, length = TAG_LENGTH) => id.slice(0, length);
