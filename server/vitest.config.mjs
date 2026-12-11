import { defineConfig } from 'vitest/config';
import { cloudflareTest } from '@cloudflare/vitest-plugin';

// Route tests run inside local workerd (Miniflare) against the real worker
// entry and a real local D1 - no Cloudflare credentials required.
//
// The fake Backloggd server runs in the node main process (globalSetup) and
// is shared by all test files, so files must not run in parallel.
export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: './wrangler.toml', environment: 'dev' },
    }),
  ],
  test: {
    include: ['test/routes/**/*.test.js'],
    setupFiles: ['test/routes/setup.js'],
    globalSetup: ['test/routes/global-setup.js'],
    fileParallelism: false,
    testTimeout: 30_000,
  },
});