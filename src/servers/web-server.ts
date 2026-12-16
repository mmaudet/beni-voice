import { serveToolsWithSettings } from './serve-with-settings.ts';
import { Staan } from './staan.ts';
import { readWebSettings } from './web-settings.ts';
import { makeWebTool } from './web-tool.ts';

// The web source's MCP server over stdio, a script that beni-voice starts, not a module to import.
// It reads its API key, the language of the session and the limit of its calls from the
// environment, where beni-voice puts them.

serveToolsWithSettings(
  { name: 'beni-voice-web', version: '0.1.0' },
  readWebSettings(process.env),
  (settings) => [makeWebTool(new Staan(settings), settings.market, settings.deadlineMs)],
);
