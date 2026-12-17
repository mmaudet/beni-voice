import { MetNorway } from './met-norway.ts';
import { serveToolsWithSettings } from './serve-with-settings.ts';
import { readWeatherSettings } from './weather-settings.ts';
import { makeWeatherTool } from './weather-tool.ts';

// The weather source's MCP server over stdio, a script that beni-voice starts, not a module to
// import. It reads the language of the session and the limit of its calls from the environment,
// where beni-voice puts them. MET Norway takes no key.

serveToolsWithSettings(
  { name: 'beni-voice-weather', version: '0.1.0' },
  readWeatherSettings(process.env),
  (settings) => [makeWeatherTool(new MetNorway(settings), settings)],
);
