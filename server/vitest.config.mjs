import { defineConfig } from 'vitest/config';
import { cloudflareTest } from '@cloudflare/vitest-plugin';

// Route tests run inside local workerd (Miniflare) against the real worker
// entry and a real local D1 - no Cloudflare credentials required.
export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: './wrangler.toml', environment: 'dev' },
    }),
  ],
  test: {
    include: ['test/routes/**/*.test.js'],
    setupFiles: ['test/routes/setup.js'],
  },
});