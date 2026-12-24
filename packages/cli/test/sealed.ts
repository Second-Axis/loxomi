/** A Seatbelt profile for tests of `pkill` and the like. Everything works as usual, except that macOS refuses a signal to any
 *  process that was not started inside. /bin/ps runs with root's rights, so it needs a rule to start at all. */
export const SEALED = `(version 1)
(allow default)
(deny signal)
(allow signal (target same-sandbox))
(allow process-exec (with no-sandbox) (literal "/bin/ps"))
`;
