import { type ServedTool, type ServerInfo, serveTools } from './serve-tools.ts';
import type { Reading } from './service-reading.ts';

/**
 * Serves the tools that these settings call for, or says why the server cannot start, on stderr
 * where beni-voice reads it, and exits. It is the whole of a server's script, which beni-voice
 * starts with the settings in its environment.
 */
export function serveToolsWithSettings<T>(
  info: ServerInfo,
  settings: Reading<T>,
  makeTools: (settings: T) => readonly ServedTool[],
): void {
  if (!settings.ok) {
    process.stderr.write(`${settings.error}\n`);
    process.exit(1);
  }
  serveTools(info, makeTools(settings.value));
}
