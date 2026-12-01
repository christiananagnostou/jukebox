import { defineConfig } from '@playwright/test'

export default defineConfig({
  testDir: './tests/mobile',
  outputDir: './test-results/mobile',
  fullyParallel: false,
  workers: 1,
  timeout: 45000,
  use: { viewport: { width: 390, height: 844 }, trace: 'retain-on-failure' },
  projects: [
    { name: 'chromium', use: { browserName: 'chromium' } },
    { name: 'webkit', use: { browserName: 'webkit' } },
  ],
  webServer: {
    command: 'node scripts/mobile-preview.mjs --ephemeral-port',
    wait: { stdout: /^Mobile fixture: (?<jukebox_mobile_fixture_url>http:\/\/127\.0\.0\.1:\d+)\r?\n/m },
  },
})
