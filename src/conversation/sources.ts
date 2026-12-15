/** The sources that Beni reads, in the order of its system message. */
export const SOURCE_NAMES = ['calendar', 'mail', 'chat'] as const;

/** What the brain reads with the tools of a server, such as the presenter's calendar. */
export type SourceName = (typeof SOURCE_NAMES)[number];
