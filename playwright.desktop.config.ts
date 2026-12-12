import { defineConfig } from '@playwright/test'

export default defineConfig({
  testDir: './tests/desktop',
  outputDir: './test-results/desktop',
  use: {
    viewport: { width: 1280, height: 800 },
    serviceWorkers: 'block',
    trace: 'retain-on-failure',
  },
  projects: [
    { name: 'chromium', use: { browserName: 'chromium' } },
    { name: 'webkit', use: { browserName: 'webkit' } },
  ],
  webServer: {
    command: 'node tests/desktop/serve.mjs',
    wait: { stdout: /^Desktop fixture: (?<playwright_test_base_url>http:\/\/127\.0\.0\.1:\d+)\r?\n/m },
  },
})
