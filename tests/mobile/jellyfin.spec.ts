import { test, expect } from '@playwright/test'

test.afterEach(async ({ request }) => { await request.post('/test/jellyfin-session?expired=0') })
test('Jellyfin browsing and playback reuse the player and never replace local music', async ({ page, request }) => {
  await page.goto('/')
  await expect(page.locator('.album-item')).toBeVisible()
  await page.getByLabel('Music source', { exact: true }).selectOption('jellyfin')
  await expect(page.locator('.album-item')).toContainText('Server album')
  await page.locator('.album-item').click()
  await expect(page.locator('[data-track-id]')).toHaveCount(2)
  await page.locator('[data-track-id]').first().click()
  await page.waitForFunction(() => !document.querySelector('audio')!.paused && document.querySelector('audio')!.currentTime > 0)
  await page.locator('#mini-player [data-transport="next"]').click()
  await expect(page.locator('#mini-title')).toHaveText('Server song 2')
  await page.locator('#open-player').click()
  await expect(page.locator('#save-offline')).toBeDisabled()
  await page.keyboard.press('Escape')
  await page.getByLabel('Music source', { exact: true }).selectOption('local')
  await expect(page.locator('.album-item')).toContainText('Together')
  await expect(page.locator('#mini-title')).toHaveText('Server song 2')
  await request.post('/test/jellyfin-session?expired=1')
  await page.getByLabel('Music source', { exact: true }).selectOption('jellyfin')
  await expect(page.locator('#status')).toContainText('Connect Jellyfin')
  await expect(page.locator('#mini-title')).toHaveText('Jellyfin track')
  await expect(page.locator('[data-track-id]')).toHaveCount(0)
  expect(await page.evaluate(async () => (await Promise.all((await caches.keys()).map(async name => (await (await caches.open(name)).keys()).map(key => key.url)))).flat().some(url => url.includes('/api/jellyfin/')))).toBe(false)
  await page.setViewportSize({width:320,height:568})
  expect(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth)).toBe(false)
})

test('a mixed checkpoint survives catalog revision changes and mobile-sharing revocation', async ({ page, request }) => {
  const sessionKey = 'jukebox.private-player.session'
  const remote = 'jf_1234567890abcdef_a1_a1'
  await page.addInitScript(({ sessionKey, remote }) => {
    if (localStorage.getItem(sessionKey)) return
    localStorage.setItem(sessionKey, JSON.stringify({
      version: 1,
      catalogRevision: '999',
      queue: [
        { id: '0', title: 'Song 1', file: '0.wav' },
        { id: remote, title: 'Unverified private title', file: '' },
        { id: '1', title: 'Song 2', file: '1.wav' },
      ],
      currentIndex: 0,
      positionMilliseconds: 4000,
      savedAtMilliseconds: Date.now(),
      paused: true,
    }))
  }, { sessionKey, remote })
  await page.goto('/')
  await expect(page.locator('.album-item')).toContainText('Together')
  await expect(page.locator('#mini-title')).toHaveText('Song 1')
  await page.waitForFunction(() => {
    const audio = document.querySelector('audio')!
    return audio.paused && Math.abs(audio.currentTime - 4) < 0.2
  })
  const checkpoint = await page.evaluate((key) => JSON.parse(localStorage.getItem(key)!), sessionKey)
  expect(checkpoint.version).toBe(2)
  expect(checkpoint.queue[1]).toEqual({ source: 'jellyfin', id: remote })

  await page.locator('#mini-player [data-transport="next"]').click()
  await expect(page.locator('#mini-title')).toHaveText('Server song 2')
  await page.waitForFunction(() => !document.querySelector('audio')!.paused)
  await expect.poll(() => page.evaluate((key) => JSON.parse(localStorage.getItem(key)!).currentIndex, sessionKey)).toBe(1)
  await request.post('/test/jellyfin-session?expired=1')
  await page.reload()
  await expect(page.locator('#mini-title')).toHaveText('Jellyfin track')
  await expect(page.locator('#mini-detail')).toContainText('Check Jellyfin access')
  expect(await page.locator('audio').getAttribute('src')).toBeNull()
  await page.locator('#mini-player [data-transport="next"]').click()
  await expect(page.locator('#mini-title')).toHaveText('Song 2')
  await page.waitForFunction(() => !document.querySelector('audio')!.paused)
})
