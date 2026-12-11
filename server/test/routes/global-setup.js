// Vitest global setup (node main process): starts the plain-node fake
// Backloggd profile server used by all route tests. Teardown stops it.
import { createFakeBackloggdServer } from './fake-backloggd/server.js';
import { FAKE_PORT } from './fake-backloggd/config.js';

export function setup() {
  const { server } = createFakeBackloggdServer();
  server.listen(FAKE_PORT, '127.0.0.1');
  // Wait for the listen event so tests never race the binding.
  return new Promise((resolve) => {
    server.once('listening', () => {
      resolve(() =>
        new Promise((done) => {
          server.close(() => done());
        }),
      );
    });
  });
}