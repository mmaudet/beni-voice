import { describe, expect, it } from 'vitest';

import { describeFailedExit } from './processes.ts';

describe('why a command failed', () => {
  it('is what its stderr says, without the terminal control output', () => {
    expect(describeFailedExit('ffplay', '⠙\r\nCould not open the device.\n⠹\n', 1, null)).toBe(
      'Could not open the device.',
    );
  });

  it('is the signal that stopped it when its stderr says nothing readable', () => {
    expect(describeFailedExit('ffplay', '⠙\n', null, 'SIGKILL')).toBe(
      'ffplay stopped with SIGKILL',
    );
  });

  it('is its exit code when nothing else says why', () => {
    expect(describeFailedExit('ffplay', '', 3, null)).toBe('ffplay stopped with exit code 3');
  });
});
