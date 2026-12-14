/**
 * The signal that aborts one request: the session's, which aborts them all on exit, joined with the
 * request's own when it has one, such as the cancellation of the turn that asked for it.
 */
export function makeRequestSignal(
  session: AbortSignal,
  request: AbortSignal | undefined,
): AbortSignal {
  return request === undefined ? session : AbortSignal.any([session, request]);
}
