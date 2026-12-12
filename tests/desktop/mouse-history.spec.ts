import { expect, test, type Page } from '@playwright/test'

import { mockDesktop } from './fixtures'

// Reproduce Wry's cancelable release and native fallback on macOS and Linux.
async function sideButton(page: Page, button: 3 | 4) {
  const handled = await page.getByRole('main').evaluate((target, button) => {
    const options = { button, bubbles: true, cancelable: true }
    target.dispatchEvent(new MouseEvent('mousedown', { ...options, buttons: button === 3 ? 8 : 16 }))
    const released = new MouseEvent('mouseup', options)
    if (target.dispatchEvent(released)) history[button === 3 ? 'back' : 'forward']()
    return released.defaultPrevented
  }, button)
  expect(handled).toBe(true)
}

test('side buttons restore each search, stop at the toolbar boundaries and discard abandoned routes', async ({ page }) => {
  await mockDesktop(page, { exposeSources: true, searchMetadata: true })
  await page.goto('/songs/')
  const nav = page.getByRole('navigation', { name: 'Primary navigation' })
  const search = page.getByRole('searchbox', { name: 'Search your music library' })
  const count = page.getByRole('main').locator('.page-toolbar-count')
  await search.fill('Alina V')
  await expect(count).toHaveText('6 songs')
  await nav.getByRole('link', { name: 'Albums', exact: true }).click()
  await expect(count).toHaveText('3 albums')
  await expect(search).toHaveValue('Alina V')
  await search.fill('Coast')
  await expect(count).toHaveText('1 album')
  await expect(page.getByRole('link', { name: 'Open album Coast' })).toBeVisible()
  await sideButton(page, 3)
  await expect(page).toHaveURL(/\/songs\/$/)
  await expect(count).toHaveText('6 songs')
  await expect(search).toHaveValue('Alina V')
  await expect(nav.getByRole('button', { name: 'Back', exact: true })).toBeDisabled()
  await sideButton(page, 3)
  await sideButton(page, 4)
  await expect(page).toHaveURL(/\/albums\/$/)
  await expect(count).toHaveText('1 album')
  await expect(search).toHaveValue('Coast')
  await nav.getByRole('button', { name: 'Back', exact: true }).click()
  await expect(search).toHaveValue('Alina V')
  await nav.getByRole('link', { name: 'Artists', exact: true }).click()
  await expect(page).toHaveURL(/\/artists\/$/)
  await expect(nav.getByRole('button', { name: 'Forward', exact: true })).toBeDisabled()
  await sideButton(page, 4)
  await expect(page).toHaveURL(/\/artists\/$/)
})

test('mouse navigation moves exactly one playlist entry per click', async ({ browserName, page }) => {
  await mockDesktop(page, { exposeSources: true, mixedPlaylists: true, providerPlaylists: true })
  await page.goto('/playlists/')
  for (const name of ['Evening mix', 'Favorites', 'Most Played']) {
    await page.getByRole('button', { name, exact: true }).click()
    await expect(page.getByRole('heading', { name, exact: true })).toBeVisible()
  }
  const session = browserName === 'chromium' ? await page.context().newCDPSession(page) : undefined
  for (const button of ['back', 'forward'] as const) {
    if (session) {
      const position = { button, x: 500, y: 350, clickCount: 1 }
      await session.send('Input.dispatchMouseEvent', { ...position, type: 'mousePressed', buttons: button === 'back' ? 8 : 16 })
      await session.send('Input.dispatchMouseEvent', { ...position, type: 'mouseReleased', buttons: 0 })
    } else {
      await sideButton(page, button === 'back' ? 3 : 4)
    }
    const name = button === 'back' ? 'Favorites' : 'Most Played'
    await expect(page.getByRole('heading', { name, exact: true })).toBeVisible()
  }
})
