import { defineConfig } from '@playwright/test'

const url = 'http://127.0.0.1:45325'

export default defineConfig({
  testDir: './tests/desktop',
  outputDir: './test-results/desktop',
  use: {
    baseURL: url,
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
    url,
    reuseExistingServer: false,
  },
})
