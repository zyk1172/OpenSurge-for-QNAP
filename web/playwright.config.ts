import { defineConfig, devices } from '@playwright/test'

const baseURL = 'http://127.0.0.1:4173'

export default defineConfig({
  testDir: './e2e',
  testMatch: '**/*.browser.ts',
  outputDir: '../output/playwright/test-results',
  forbidOnly: Boolean(process.env.CI),
  workers: 2,
  use: {
    ...devices[process.env.OPENSURGE_TEST_BROWSER === 'webkit' ? 'Desktop Safari' : 'Desktop Chrome'],
    baseURL,
    reducedMotion: 'reduce',
    screenshot: 'only-on-failure',
    trace: 'retain-on-failure',
  },
  webServer: {
    command: 'pnpm exec vite preview --host 127.0.0.1 --port 4173 --strictPort',
    url: baseURL,
  },
})
