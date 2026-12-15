import { describe, expect, it } from 'vitest';

import { describeStartupChecks } from './startup.ts';

describe('what the startup says that it checks', () => {
  it('names the services of every active source, then the microphone', () => {
    const line = describeStartupChecks(['Twake Calendar', 'Twake Mail', 'Twake Chat'], 'mac');

    expect(line).toBe(
      'Checking ffmpeg, the voices, the transcription service, the language model, ' +
        'Twake Calendar, Twake Mail, Twake Chat and the microphone…',
    );
  });

  it('does not name the service of a source that is off', () => {
    const line = describeStartupChecks(['Twake Calendar', 'Twake Chat'], 'mac');

    expect(line).toBe(
      'Checking ffmpeg, the voices, the transcription service, the language model, ' +
        'Twake Calendar, Twake Chat and the microphone…',
    );
  });

  it('names no service when no source is active', () => {
    const line = describeStartupChecks([], 'mac');

    expect(line).toBe(
      'Checking ffmpeg, the voices, the transcription service, the language model and the ' +
        'microphone…',
    );
  });

  it("names the robot's daemon, before the microphone, for the robot", () => {
    const line = describeStartupChecks(['Twake Calendar'], 'robot');

    expect(line).toBe(
      'Checking ffmpeg, the voices, the transcription service, the language model, ' +
        "Twake Calendar, the robot's daemon and the microphone…",
    );
  });
});
