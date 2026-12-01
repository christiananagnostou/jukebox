import { test as base } from '@playwright/test'

export { expect } from '@playwright/test'

export const test = base.extend({
  baseURL: async ({}, use) => {
    const url = process.env.JUKEBOX_MOBILE_FIXTURE_URL
    if (!url) throw new Error('The mobile fixture did not report its listening address')
    await use(url)
  },
})
