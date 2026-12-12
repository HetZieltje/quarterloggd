// Shared config for the fake Backloggd profile server. Imported by both the
// node-side global setup / server and the workerd-side tests.
export const FAKE_PORT = 8791;
export const FAKE_BASE_URL = `http://127.0.0.1:${FAKE_PORT}`;
export const FAKE_ADMIN = `${FAKE_BASE_URL}/__admin`;

// Test env overrides for the worker under test: point the profile fetcher at
// the fake server and make retries/fast timeouts so the ladder tests run fast.
export const TEST_ENV_OVERRIDES = {
  QS_BACKLOGGD_BASE_URL: FAKE_BASE_URL,
  QS_FETCH_RETRY_BASE_MS: '2',
  QS_FETCH_ATTEMPTS: '3',
  QS_FETCH_TIMEOUT_MS: '3000',
  QS_CORS_ORIGINS: 'chrome-extension://testextension',
};