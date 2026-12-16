import { expect, test, type Page } from '@playwright/test'

import { finishSourceQuery, mockDesktop } from './fixtures'

async function expectCentered(page: Page, message: string) {
  const panel = page.getByRole('main').locator('.library-empty-content')
  await expect(panel).toHaveRole('status')
  await expect(panel.getByText(message, { exact: true })).toBeVisible()
  await expect(page.getByRole('table').locator('.library-empty')).toHaveCount(0)
  await expect(panel.locator('pre[aria-hidden="true"]')).toBeVisible()
  const offset = await panel.evaluate((content) => {
    const viewport = content.closest('.scroll') ?? content.parentElement!.parentElement!
    const { left, top } = viewport.getBoundingClientRect()
    const start = viewport.querySelector('.songs-header')?.getBoundingClientRect().bottom ?? top
    const box = content.getBoundingClientRect()
    return {
      x: Math.abs(box.left + box.width / 2 - (left + viewport.clientWidth / 2)),
      y: Math.abs(box.top + box.height / 2 - (start + top + viewport.clientHeight) / 2),
    }
  })
  expect(offset.x).toBeLessThanOrEqual(1)
  expect(offset.y).toBeLessThanOrEqual(1)
}

test('an empty search stays centered under the same header, even when the columns scroll sideways', async ({ page }) => {
  await page.setViewportSize({ width: 900, height: 650 })
  await mockDesktop(page, { exposeSources: true, searchMetadata: true, pausedJellyfin: true })
  await page.goto('/songs/')
  const table = page.getByRole('table', { name: 'Music library' })
  const field = page.getByRole('searchbox')
  const header = table.locator('.songs-header')
  await expect(table).toHaveAttribute('aria-rowcount', '9')
  const before = await header.boundingBox()
  await field.fill('no such artist')
  await expectCentered(page, 'No songs match your search.')
  await expect(table.getByRole('row')).toHaveCount(1)
  expect(await header.boundingBox()).toEqual(before)
  const scroller = page.locator('.songs-table .scroll')
  expect(await scroller.evaluate((node) => {
    node.scrollLeft = node.scrollWidth
    return node.scrollLeft
  })).toBeGreaterThan(0)
  await expectCentered(page, 'No songs match your search.')
  await table.getByRole('button', { name: 'Edit columns' }).click()
  await expect(page.getByRole('dialog', { name: 'Track columns' })).toBeVisible()
  await page.keyboard.press('Escape')
  await field.press('Escape')
  await expect(table).toHaveAttribute('aria-rowcount', '9')
  await expect(page.locator('.library-empty')).toHaveCount(0)
})

test('the compact jukebox is mirrored and loops without moving the message', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'no-preference' })
  await mockDesktop(page, { exposeSources: true, searchMetadata: true })
  await page.goto('/songs/')
  await page.getByRole('searchbox').fill('no such artist')
  await expectCentered(page, 'No songs match your search.')
  const message = page.getByText('No songs match your search.', { exact: true })
  await expect(message).toHaveCSS('font-weight', '400')
  const art = page.locator('.library-empty-jukebox')
  const cabinet = (await art.boundingBox())!
  expect(cabinet.height).toBeLessThanOrEqual(112)
  expect(cabinet.width).toBeLessThan(cabinet.height * 0.85)
  const lines = (await art.innerText()).split('\n')
  const width = Math.max(...lines.map((line) => line.length))
  const mirror: Record<string, string> = { '/': '\\', '\\': '/', '(': ')', ')': '(', '[': ']', ']': '[' }
  for (const line of lines) {
    const padded = line.padEnd(width)
    expect([...padded].reverse().map(c => mirror[c] ?? c).join('')).toBe(padded)
  }
  const before = await message.boundingBox()
  const loops = await art.evaluate((node) => node.getAnimations({ subtree: true }).map((animation) => {
    const timing = animation.effect!.getTiming()
    animation.pause()
    animation.currentTime = Number(timing.duration) * 2.25
    return timing.iterations === Infinity && animation.effect!.getComputedTiming().currentIteration === 2
  }))
  expect(loops.length).toBeGreaterThan(1)
  expect(loops.every(Boolean)).toBe(true)
  await expectCentered(page, 'No songs match your search.')
  expect(await message.boundingBox()).toEqual(before)
})

test('a library search carries one empty state through every browse view and respects reduced motion', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await mockDesktop(page, { exposeSources: true, searchMetadata: true, providerPlaylists: true, mixedPlaylists: true })
  await page.goto('/albums/')
  const nav = page.getByRole('navigation', { name: 'Primary navigation' })
  await page.getByRole('searchbox').fill('no such artist')
  await expectCentered(page, 'No albums match your search.')
  const art = page.locator('.library-empty-jukebox')
  expect(await art.evaluate((node) => node.getAnimations({ subtree: true }).length)).toBe(0)
  for (const [name, message] of [
    ['Artists', 'No artists match your search.'],
    ['Songs', 'No songs match your search.'],
    ['Folders', 'No tracks on this device match “no such artist”.'],
    ['Playlists', 'No playlists match your search.'],
  ]) {
    await nav.getByRole('link', { name, exact: true }).click()
    await expectCentered(page, message)
  }
  await expect(page.getByText('Select a playlist')).toHaveCount(0)
  await expect(page.getByText('No saved playlists match.')).toHaveCount(0)
  await page.getByRole('searchbox').press('Escape')
  await expect(page.getByRole('button', { name: 'Evening mix', exact: true })).toBeVisible()
  await expectCentered(page, 'Select a playlist')
})

test('playlist filters keep their own header, hints and results across sources', async ({ page }) => {
  await mockDesktop(page, { exposeSources: true, mixedPlaylists: true, smartPlaylist: true, providerPlaylists: true })
  await page.goto('/playlists/')
  const index = page.getByRole('complementary', { name: 'Playlists' })
  const search = page.getByRole('searchbox', { name: 'Search tracks in this playlist' })
  for (const [label, name] of [
    ['Late shift 3', 'Late shift'],
    ['Evening mix', 'Evening mix'],
    ['Practice rotation', 'Practice rotation'],
  ]) {
    await index.getByRole('button', { name: label, exact: true }).click()
    const table = page.getByRole('table', { name, exact: true })
    await expect(table.locator('.songs-row').first()).toBeVisible()
    await search.fill('no such track')
    await expectCentered(page, 'No matching tracks in this playlist.')
    await expect(table.getByRole('row')).toHaveCount(1)
    await search.press('Escape')
    await expect(table.locator('.songs-row').first()).toBeVisible()
    await expect(page.locator('.library-empty')).toHaveCount(0)
  }
  await index.getByRole('button', { name: 'Empty playlist 0' }).click()
  await expectCentered(page, 'This playlist is empty.')
  await expect(page.getByRole('status').getByText(/Add current track/)).toBeVisible()
  await index.getByRole('button', { name: 'Favorites', exact: true }).click()
  await expect(page.getByRole('status').getByText(/Use the star/)).toBeVisible()
  await expectCentered(page, 'This playlist is empty.')
})

test('a local miss waits for the matching Jellyfin song before reporting results', async ({ page }) => {
  await mockDesktop(page, { exposeSources: true, searchMetadata: true, holdSearchTerm: 'Harbor Light' })
  await page.goto('/songs/')
  const field = page.getByRole('searchbox')
  await field.fill('no such song')
  await expectCentered(page, 'No songs match your search.')
  await field.fill('Harbor Light')
  await expect(page.locator('.search-spinner')).toBeVisible()
  await expect(page.locator('.library-empty')).toHaveCount(0)
  await finishSourceQuery(page)
  await expect(page.getByRole('button', { name: 'Play Harbor Light by Alina Verdan' })).toBeVisible()
  await expect(page.locator('.library-empty')).toHaveCount(0)
})

test('an incomplete playlist search offers retry before showing a genuine miss', async ({ page }) => {
  await mockDesktop(page, {
    exposeSources: true, providerPlaylists: true, providerPlaylistSize: 1024, partialPlaylistSearchOnce: true,
  })
  await page.goto('/playlists/')
  await page.getByRole('button', { name: 'Evening mix', exact: true }).click()
  const detail = page.getByRole('region', { name: 'Evening mix', exact: true })
  await detail.getByRole('searchbox').fill('no such track')
  await expect(detail.getByRole('alert')).toContainText('Some playlist tracks could not be searched.')
  await expect(detail.locator('.library-empty')).toHaveCount(0)
  await detail.getByRole('button', { name: 'Retry search' }).click()
  await expectCentered(page, 'No matching tracks in this playlist.')
  await expect(detail.getByRole('alert')).toHaveCount(0)
})
