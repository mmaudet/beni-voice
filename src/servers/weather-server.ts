import { OpenMeteo } from './open-meteo.ts';
import { serveTools } from './serve-tools.ts';
import { readWeatherSettings } from './weather-settings.ts';
import { makeWeatherTool } from './weather-tool.ts';

// The weather source's MCP server over stdio, a script that beni-voice starts, not a module to
// import. It reads its API key and the limit of its calls from the environment, where beni-voice
// puts them.

const settings = readWeatherSettings(process.env);
if (!settings.ok) {
  process.stderr.write(`${settings.error}\n`);
  process.exit(1);
}

serveTools({ name: 'beni-voice-weather', version: '0.1.0' }, [
  makeWeatherTool(new OpenMeteo(settings.value), settings.value.deadlineMs),
]);
