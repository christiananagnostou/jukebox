import { readdir } from 'node:fs/promises'
import { test, expect } from '@playwright/test'

test.afterEach(async ({ request }) => {
  await request.post('/test/network?offline=0')
  await request.post('/test/large-library?enabled=0')
})
test('keeps Now Playing reachable by keyboard at narrow, phone and desktop widths', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await page.goto('/')
  await page.locator('.album-item').filter({ hasText: 'Together' }).click()
  await page.locator('[data-track-id="0"]').click()
  const opener = page.locator('#open-player')
  const sheet = page.locator('#now-playing-panel')
  await expect(page.locator('html')).toHaveCSS('scroll-behavior', 'auto')
  await expect(sheet).toHaveCSS('scroll-behavior', 'auto')
  for (const [width, height] of [[320, 568], [390, 844], [1440, 900]]) {
    await page.setViewportSize({ width, height })
    await expect(opener).toBeInViewport()
    await opener.focus()
    await page.keyboard.press('Enter')
    await expect(sheet).toBeVisible()
    expect(await sheet.evaluate((element) => {
      const rect = element.getBoundingClientRect()
      return rect.left >= 0 && rect.right <= innerWidth + 1 && element.scrollWidth <= element.clientWidth + 1
    })).toBe(true)
    await expect(sheet.locator('[data-transport="toggle"]')).toBeInViewport()
    expect(await sheet.locator('#seek').evaluate((control) => control.getBoundingClientRect().height)).toBeGreaterThanOrEqual(54)
    await page.keyboard.press('Escape')
    await expect(sheet).toBeHidden()
    await expect(opener).toBeFocused()
  }
})

test('Qwik resumes under strict CSP, navigates without replacing audio, and retains controls', async ({ page }) => {
  const errors: string[] = []
  page.on('pageerror', (error) => errors.push(error.message))
  page.on('console', (message) => {
    if (message.type() === 'error') errors.push(message.text())
  })
  await page.goto('/')
  await expect(page.locator('.album-item').filter({ hasText: 'Together' })).toBeVisible()
  await expect(page.locator('#view-title')).toHaveText('Albums')
  await page.locator('.album-item').filter({ hasText: 'Together' }).click()
  await expect(page.locator('[data-track-id]')).toHaveCount(6)
  await page.locator('[data-track-id="0"]').click()
  await page.waitForFunction(() => {
    const audio = document.querySelector('audio')!
    return !audio.paused && audio.currentTime > 0
  })
  const audio = await page.locator('audio').elementHandle()
  await page.locator('[data-view="artists"]').click()
  const firstArtist = page.locator('.artist-item')
    .filter({ hasText: 'First artist' })
  await expect(firstArtist).toBeVisible()
  await firstArtist.click()
  await expect(page.locator('.album-item').filter({ hasText: 'Together' })).toBeVisible()
  expect(await audio!.evaluate((element) => element === document.querySelector('audio') && !element.paused)).toBe(true)
  await page.locator('#mini-player [data-transport="next"]').click()
  await expect(page.locator('#mini-title')).toHaveText('Song 2')
  await page.locator('#open-player').click()
  await page.waitForFunction(
    () => document.querySelector('dialog')!.open && document.querySelector('dialog')!.getAnimations().length === 0
  )
  await expect(page.locator('#now-playing')).toHaveText('Song 2')
  const seek = await page.locator('#seek').boundingBox()
  expect(seek!.height).toBeGreaterThanOrEqual(54)
  const playerControls = page.locator('dialog .icon-button, dialog .transport button')
  await expect(playerControls).toHaveCount(5)
  for (const control of await playerControls.all()) {
    await expect(control).toHaveAccessibleName(/\S/)
    const target = await control.boundingBox()
    expect(Math.min(target!.height, target!.width)).toBeGreaterThanOrEqual(44)
  }
  await page.mouse.move(seek!.x + seek!.width * 0.4, seek!.y + 6)
  await page.mouse.down()
  await page.mouse.move(seek!.x + seek!.width * 0.6, seek!.y + 6, { steps: 4 })
  await page.mouse.up()
  await page.waitForFunction(() => document.querySelector('audio')!.currentTime > 16)
  await page.locator('.transport [data-transport="previous"]').click()
  await expect(page.locator('#now-playing')).toHaveText('Song 2')
  await page.locator('.transport [data-transport="toggle"]').click()
  await expect(page.locator('.transport [data-transport="toggle"]')).toHaveAttribute('aria-label', 'Play')
  await expect(page.locator('#player-heading')).toHaveText('Now playing')
  await expect(page.locator('#playback-actions button')).toHaveCount(0)
  await page.locator('#show-queue').click()
  await page.locator('.queue-track').nth(1).click()
  await expect(page.locator('#now-playing')).toHaveText('Song 3')
  await page.waitForFunction(() => {
    const audio = document.querySelector('audio')!
    return !audio.paused && audio.currentTime > 0.1 && Number.isFinite(audio.duration)
  })
  await page.locator('audio').evaluate((element) => {
    element.currentTime = element.duration - 0.15
  })
  await expect(page.locator('#now-playing')).toHaveText('Song 4')
  await page.waitForFunction(() => document.querySelector('audio')!.currentTime > 0.3)
  await expect(page.locator('#now-playing')).toHaveText('Song 4')
  await page.keyboard.press('Escape')
  await expect(page.locator('dialog')).not.toBeVisible()
  await page.setViewportSize({ width: 320, height: 568 })
  expect(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth)).toBe(false)
  expect(errors).toEqual([])
})

test('the production shell binds its Qwik handlers and caches every lazy chunk', async ({ page }) => {
  await page.goto('/')
  await page.waitForFunction(() => Boolean(navigator.serviceWorker.controller))
  const shell = await page.evaluate(async () => {
    const instance = document.documentElement.getAttribute('q:instance')
    const handlers = Reflect.get(document, `qFuncs_${instance}`)
    const names = (await caches.keys()).filter((key) => key.startsWith('jukebox-shell-'))
    const cache = await caches.open(names[0])
    return {
      instance,
      bound: Array.isArray(handlers) && handlers.some((handler) => typeof handler === 'function'),
      names,
      paths: (await cache.keys()).map(({ url }) => new URL(url).pathname),
    }
  })
  expect(shell.instance).toBe('mobile')
  expect(shell.bound).toBe(true)
  expect(shell.names).toEqual([expect.stringMatching(/^jukebox-shell-[a-f0-9]{16}$/)])
  for (const dir of ['build', 'assets']) {
    const files = await readdir(`.mobile-dist/${dir}`, { recursive: true })
    const chunks = files.filter((file) => /\.(?:m?js|css|json)$/.test(file))
    expect(chunks.length).toBeGreaterThan(0)
    expect(shell.paths).toEqual(expect.arrayContaining(chunks.map((file) => `/${dir}/${file.replaceAll('\\', '/')}`)))
  }
})

test('saved audio and all Qwik screens work after an unavailable-host reload', async ({
  page,
  context,
  request,
  browserName,
}) => {
  await page.goto('/')
  await expect(page.locator('.album-item').filter({ hasText: 'Together' })).toBeVisible()
  await page.evaluate(() => navigator.serviceWorker.ready)
  await page.waitForFunction(() => Boolean(navigator.serviceWorker.controller))
  await expect(page.locator('.album-item')).toHaveCount(2)
  const refreshed = page.waitForResponse((response) =>
    response.url().endsWith('/api/catalog/groups') && response.request().postDataJSON()?.view === 'albums')
  await page.locator('#refresh-library').click()
  await refreshed
  await page.locator('[data-view="artists"]').click()
  await expect(page.getByRole('button', { name: /First artist/ })).toBeVisible()
  await page.locator('[data-view="tracks"]').click()
  await page.locator('[data-track-id="0"]').click()
  await page.locator('#open-player').click()
  await page.locator('#save-offline').click()
  await expect(page.locator('#save-offline')).toHaveText('Remove offline copy')
  await expect.poll(() => page.evaluate(async () => {
    const cache = await caches.open('jukebox-library-v1')
    const paths = (await cache.keys()).map(({ url }) => new URL(url))
    return ['albums', 'artists', 'tracks'].every((view) =>
      paths.some((url) => url.pathname === '/api/catalog/groups/local' && url.searchParams.get('view') === view))
  })).toBe(true)
  if (browserName === 'chromium') await context.setOffline(true)
  else await request.post('/test/network?offline=1')
  await page.reload()
  await expect(page.locator('.album-item').filter({ hasText: 'Together' })).toBeVisible()
  await expect(page.locator('#status')).toContainText('Offline')
  await page.locator('[data-view="artists"]').click()
  await expect(page.getByRole('region', { name: 'On your computer' }).getByRole('button', { name: /First artist/ })).toBeVisible()
  await page.locator('#open-player').click()
  await expect(page.locator('#now-playing')).toHaveText('Song 1')
  await page.locator('.transport [data-transport="toggle"]').click()
  await page.waitForFunction(() => !document.querySelector('audio')!.paused)
  const range = await page.evaluate(async () => {
    const response = await fetch('/api/tracks/0/stream', { headers: { Range: 'bytes=100-199' } })
    return { status: response.status, size: (await response.arrayBuffer()).byteLength }
  })
  expect(range).toEqual({ status: 206, size: 100 })
  await context.setOffline(false)
})

test('virtualizes Songs past 500 and starts playback from the exact tapped result', async ({ page, request }) => {
  await request.post('/test/large-library?enabled=1')
  await page.emulateMedia({ reducedMotion: 'no-preference' })
  await page.goto('/')
  await expect(page.locator('html')).toHaveCSS('scroll-behavior', 'smooth')
  await expect(page.locator('#now-playing-panel')).toHaveCSS('scroll-behavior', 'smooth')
  const picker = page.locator('.source-trigger')
  await picker.click()
  await page.getByRole('checkbox', { name: 'On your computer', exact: true }).check()
  await page.keyboard.press('Escape')
  await page.locator('[data-view="tracks"]').click()
  await expect(page.locator('[data-track-id="0"]')).toBeVisible()
  for (let cursor = 50; cursor <= 550; cursor += 50) {
    const response = page.waitForResponse(
      (response) =>
        response.url().includes('/api/catalog/groups/local?') && new URL(response.url()).searchParams.get('offset') === String(cursor)
    )
    await page.locator('.load-more').scrollIntoViewIfNeeded()
    await response
    await expect(page.locator('.load-more')).toBeEnabled()
  }
  const rows = page.locator('.song-rows')
  await rows.evaluate((element) => {
    const height = parseFloat(getComputedStyle(element).getPropertyValue('--song-row-height'))
    window.scrollTo(0, window.scrollY + element.getBoundingClientRect().top + 520 * height - 160)
  })
  await expect(page.locator('[data-track-id="520"]')).toBeInViewport()
  expect(await page.locator('[data-track-id]').count()).toBeLessThanOrEqual(27)
  await page.locator('[data-track-id="520"]').click()
  await expect(page.locator('#mini-title')).toHaveText('Song 521')
  await page.waitForFunction(() => !document.querySelector('audio')!.paused)
  await page.locator('#mini-player [data-transport="next"]').click()
  await expect(page.locator('#mini-title')).toHaveText('Song 522')
})
