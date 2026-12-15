import { defineConfig, devices } from '@playwright/test'

// Static export (`out/`) served by scripts/serve-out.mjs, Chromium only (ported from pair).
export default defineConfig({
  testMatch: '**/*.e2e.test.ts',
  retries: 1,
  use: { baseURL: 'http://localhost:3123' },
  webServer: {
    command: 'pnpm build && node scripts/serve-out.mjs 3123',
    port: 3123,
    timeout: 180_000,
    reuseExistingServer: !process.env.CI,
  },
  projects: [{ name: 'chromium', use: devices['Desktop Chrome'] }],
})
