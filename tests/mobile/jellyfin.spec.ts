import { test, expect } from '@playwright/test'

test.afterEach(async ({ request }) => {
  await request.post('/test/jellyfin-session?expired=0')
})
test('cross-source search shares the current page while each source loads independently', async ({ page }) => {
  let release!: () => void
  const holding = new Promise<void>((resolve) => {
    release = resolve
  })
  await page.route('**/api/jellyfin/libraries', async (route) => {
    await holding
    await route.continue()
  })
  await page.goto('/')
  try {
    await expect(page.locator('.album-item')).toHaveText(/Together/)
    await page.locator('[data-view="tracks"]').click()
    await page.keyboard.press('/')
    await expect(page.locator('#search')).toBeFocused()
    await expect(page.locator('#view-title')).toHaveText('Songs')
    await page.locator('#search').fill('song 2')
    await page.locator('#search').press('Enter')
    await expect(page.locator('[data-track-id]')).toHaveCount(1)
    await expect(page.locator('[data-track-id]')).toHaveText(/Song 2/)
    const remoteSearch = page.waitForRequest(
      (req) => req.url().includes('/api/jellyfin/items?') && new URL(req.url()).searchParams.get('search') === 'song 2'
    )
    release()
    await remoteSearch
    await expect(page.locator('[data-track-id]')).toHaveCount(2)
    await expect(page.locator('[data-track-id]').last()).toContainText('Server song 2')
    await page.locator('[data-view="albums"]').click()
    await expect(page.locator('#search')).toHaveValue('song 2')
    await expect(page.getByText('No matching albums.')).toHaveCount(2)
    await page.locator('#search').fill('')
    await expect(page.locator('.album-item')).toHaveCount(2)
    await expect(page.locator('#view-title')).toHaveText('Albums')
  } finally {
    release()
  }
})

test('keeps playback through scope changes and opens exact Jellyfin links from Now Playing', async ({
  page,
  request,
}) => {
  await page.goto('/')
  const local = page.getByRole('region', { name: 'On your computer' })
  const remote = page.getByRole('region', { name: 'Synthetic Jellyfin music' })
  const picker = page.locator('.source-trigger')
  await expect(local.locator('.album-item')).toContainText('Together')
  await expect(remote.locator('.album-item')).toContainText('Server album')
  await picker.click()
  await expect(page.getByRole('checkbox', { name: 'On your computer', exact: true })).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(picker).toBeFocused()
  await expect(page.locator('.source-picker')).not.toHaveAttribute('open')
  await remote.locator('.album-item').click()
  await expect(remote.locator('[data-track-id]')).toHaveCount(2)
  await remote.locator('[data-track-id]').first().click()
  await page.waitForFunction(
    () => !document.querySelector('audio')!.paused && document.querySelector('audio')!.currentTime > 0
  )
  await page.locator('#mini-player [data-transport="next"]').click()
  await expect(page.locator('#mini-title')).toHaveText('Server song 2')

  await page.getByRole('button', { name: 'Back', exact: true }).click()
  await picker.click()
  await page.getByRole('checkbox', { name: 'On your computer', exact: true }).check()
  await page.keyboard.press('Escape')
  await expect(remote).toHaveCount(0)
  await expect(local.locator('.album-item')).toContainText('Together')
  await expect(page.locator('#mini-title')).toHaveText('Server song 2')
  expect(await page.locator('audio').evaluate((audio) => !(audio as HTMLAudioElement).paused)).toBe(true)

  await page.locator('#open-player').click()
  await expect(page.locator('#save-offline')).toBeDisabled()
  await page.locator('#now-artist').click()
  await expect(page.locator('#context-label')).toHaveText('Server artist')
  await expect(remote.locator('.album-item')).toContainText('Server album')
  await page.getByRole('button', { name: 'Back', exact: true }).click()
  await expect(local.locator('.album-item')).toContainText('Together')
  await page.locator('#open-player').click()
  await page.locator('#now-playing-detail').click()
  await expect(page.locator('#context-label')).toHaveText('Server album')
  await expect(remote.locator('[data-track-id]')).toHaveCount(2)

  await request.post('/test/jellyfin-session?expired=1')
  await page.locator('#refresh-library').click()
  await expect(page.locator('#items')).toContainText('desktop Library settings')
  await expect(page.locator('#mini-title')).toHaveText('Jellyfin track')
  await expect(page.locator('[data-track-id]')).toHaveCount(0)
  expect(
    await page.evaluate(async () =>
      (
        await Promise.all(
          (await caches.keys()).map(async (name) => (await (await caches.open(name)).keys()).map((key) => key.url))
        )
      )
        .flat()
        .some((url) => url.includes('/api/jellyfin/'))
    )
  ).toBe(false)
  await page.setViewportSize({ width: 320, height: 568 })
  expect(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth)).toBe(false)
  await page.reload()
  await expect(picker).toHaveText('On your computer')
})

test('a mixed checkpoint survives catalog revision changes and mobile-sharing revocation', async ({
  page,
  request,
}) => {
  const sessionKey = 'jukebox.private-player.session'
  const remote = 'jf_1234567890abcdef_a1_a1'
  await page.addInitScript(
    ({ sessionKey, remote }) => {
      if (localStorage.getItem(sessionKey)) return
      localStorage.setItem(
        sessionKey,
        JSON.stringify({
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
        })
      )
    },
    { sessionKey, remote }
  )
  await page.goto('/')
  await expect(page.getByRole('region', { name: 'On your computer' }).locator('.album-item')).toContainText('Together')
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
  await expect
    .poll(() => page.evaluate((key) => JSON.parse(localStorage.getItem(key)!).currentIndex, sessionKey))
    .toBe(1)
  await request.post('/test/jellyfin-session?expired=1')
  await page.reload()
  await expect(page.locator('#mini-title')).toHaveText('Jellyfin track')
  await expect(page.locator('#mini-detail')).toContainText('Check Jellyfin access')
  expect(await page.locator('audio').getAttribute('src')).toBeNull()
  await page.locator('#mini-player [data-transport="next"]').click()
  await expect(page.locator('#mini-title')).toHaveText('Song 2')
  await page.waitForFunction(() => !document.querySelector('audio')!.paused)
})
