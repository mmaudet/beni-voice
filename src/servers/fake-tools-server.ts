import { writeFileSync } from 'node:fs';

import { serveTools } from './serve-tools.ts';

// A server of read-only tools over stdio for the tests of serveTools: a script, which the tests
// start, not a module to import.

serveTools({ name: 'fake-tools', version: '1.0.0' }, [
  {
    name: 'echo',
    description: 'Says its arguments back.',
    inputSchema: { type: 'object', properties: { text: { type: 'string' } } },
    run: (args) => Promise.resolve({ ok: true, text: JSON.stringify(args) }),
  },
  {
    name: 'reports_an_error',
    description: 'Reports an error that the model can read.',
    inputSchema: { type: 'object' },
    run: () => Promise.resolve({ ok: false, error: 'The place is unknown.' }),
  },
  {
    name: 'throws',
    description: 'Throws.',
    inputSchema: { type: 'object' },
    run: () => Promise.reject(new Error('boom')),
  },
  {
    name: 'waits_to_be_cancelled',
    description: 'Writes a file when the client gives up on its call.',
    inputSchema: { type: 'object', properties: { path: { type: 'string' } } },
    run: (args, signal) =>
      new Promise((resolve) => {
        signal.addEventListener('abort', () => {
          writeFileSync(typeof args.path === 'string' ? args.path : '', 'cancelled');
          resolve({ ok: false, error: 'The call was cancelled.' });
        });
      }),
  },
]);
