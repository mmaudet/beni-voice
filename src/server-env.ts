// What beni-voice puts in the environment of the servers that it runs itself, such as the weather
// server. Each is a process of its own, which reads it as it starts.

/** The variable that holds a server's API key, which beni-voice reads from the Keychain. */
export const API_KEY_ENV = 'BENI_VOICE_API_KEY';

/**
 * The variable that holds how long beni-voice waits for a call of a tool of the server, in
 * milliseconds, so that the server answers before the wait is over.
 */
export const TOOL_TIMEOUT_ENV = 'BENI_VOICE_TOOL_TIMEOUT_MS';

/**
 * The variable that holds the language of the session, fr or en, for a server whose tools depend on
 * it. The language is the same for the whole run, so a server reads it as it starts, and the model
 * has no say in it.
 */
export const LANGUAGE_ENV = 'BENI_VOICE_LANGUAGE';
