import { describe, expect, it } from 'vitest';

import { isNameSaid } from './own-name.ts';
import { findActiveSources, SOURCES } from './sources.ts';

describe('the acknowledgements that Beni says while it reads a source', () => {
  it('say no name, as nothing keeps the wake word detector from hearing them on the Mac', () => {
    const acknowledgements = Object.values(SOURCES).flatMap((source) =>
      Object.values(source.acknowledgements),
    );

    expect(acknowledgements.length).toBeGreaterThan(0);
    expect(acknowledgements.filter((text) => isNameSaid(text))).toEqual([]);
  });
});

describe('the active sources of some servers', () => {
  it('are those whose tools the servers run, in the order of the servers', () => {
    const servers = [{ name: 'twake-chat' }, { name: 'twake-dav' }];

    expect(findActiveSources(servers)).toEqual(['chat', 'calendar']);
  });

  it('leave out a server that no source uses', () => {
    const servers = [{ name: 'twake-mail' }, { name: 'another-server' }];

    expect(findActiveSources(servers)).toEqual(['mail']);
  });

  it('are none without a server, as when no source started', () => {
    expect(findActiveSources([])).toEqual([]);
  });
});
