import { expect, test, type Locator } from '@playwright/test'
import { mockDesktop, recordedCalls } from './fixtures'

function albumGridGeometry(grid: Locator) {
  return grid.evaluate((element) => {
    const scroller = element.querySelector('.scroll') as HTMLElement
    const row = scroller.querySelector('.album-grid-row') as HTMLElement
    const firstCard = row.firstElementChild!
    const secondRow = row.nextElementSibling!
    return {
      rightGap: element.closest('.app-main')!.getBoundingClientRect().right - scroller.getBoundingClientRect().right,
      columns: getComputedStyle(row).gridTemplateColumns.split(' ').length,
      inset: firstCard.getBoundingClientRect().left - scroller.getBoundingClientRect().left,
      rowGap: secondRow.firstElementChild!.getBoundingClientRect().top - firstCard.getBoundingClientRect().bottom,
    }
  })
}

test('uses the same edge-to-edge virtual album grid and restores covers on scroll return', async ({ page }) => {
  await mockDesktop(page)
  await page.route('**/favicon.svg?art=jf_aa10aa10aa10aa10_a1_1', (route) => route.fulfill({ status: 404 }))
  await page.goto('/albums/')
  await expect(page.getByRole('link', { name: 'Open album Local Album 1', exact: true })).toBeVisible()
  const grid = page.locator('.album-grid')
  const local = await albumGridGeometry(grid)
  expect(local.rightGap).toBeLessThanOrEqual(1)
  expect(local.columns).toBeGreaterThan(1)
  expect(local.rowGap).toBeGreaterThanOrEqual(-1)

  await page.getByRole('link', { name: 'Jellyfin', exact: true }).click()
  const firstCover = page.getByRole('button', { name: 'Open album Album 1', exact: true })
  const firstImage = firstCover.locator('img')
  await expect.poll(() => firstImage.evaluate((image) => (image as HTMLImageElement).naturalWidth)).toBeGreaterThan(0)
  await expect(page.getByRole('button', { name: 'Open album Album 2', exact: true }).locator('img')).toBeHidden()
  expect(await albumGridGeometry(grid)).toEqual(local)

  const scroll = grid.locator('.scroll')
  await scroll.evaluate((element) => { element.scrollTop = 2500 })
  await expect(firstCover).toHaveCount(0)
  expect(await grid.locator('article').count()).toBeLessThan(50)
  await scroll.evaluate((element) => { element.scrollTop = 0 })
  await expect.poll(() => firstImage.evaluate((image) => (image as HTMLImageElement).naturalWidth)).toBeGreaterThan(0)

  await page.setViewportSize({ width: 1000, height: 730 })
  await expect.poll(async () => (await albumGridGeometry(grid)).columns).toBeLessThan(local.columns)
  const narrow = await albumGridGeometry(grid)
  expect(narrow.rightGap).toBeLessThanOrEqual(1)
  expect(narrow.inset).toBe(local.inset)
})

test('shared Jellyfin rows provide metadata links, album playback, queue actions and back navigation', async ({ page }) => {
  await mockDesktop(page)
  await page.goto('/jellyfin/')
  const browse = page.getByRole('navigation', { name: 'Browse Jellyfin music' })
  await browse.getByRole('button', { name: 'Artists', exact: true }).click()
  const artist = page.getByRole('button', { name: 'Open artist Artist 1', exact: true })
  await artist.press('Enter')
  await expect(page.getByRole('heading', { name: 'Artist 1', exact: true })).toBeVisible()
  await page.getByRole('button', { name: 'Open album Album 1', exact: true }).click()

  const table = page.getByRole('table', { name: 'Album 1 tracks' })
  await expect(table.getByRole('columnheader', { name: 'Track', exact: true })).toBeVisible()
  const track = page.getByRole('button', { name: 'Play Track 2 by Fixture artist', exact: true })
  const row = table.getByRole('row').filter({ has: track })
  await expect(row.getByRole('link', { name: 'Fixture artist', exact: true })).toHaveAttribute('href', /view=artists/)
  await expect(row.getByRole('link', { name: 'Album 1', exact: true })).toHaveAttribute('href', /view=albums/)
  await track.click()
  const commands = async () =>
    (await recordedCalls(page))
      .filter((call) => call.command === 'dispatch_playback_command')
      .map((call) => (call.args.request as { command: { type: string } }).command)
  await expect.poll(commands).toContainEqual(expect.objectContaining({
    type: 'replaceContext', startIndex: 1, trackIds: expect.arrayContaining(['jf_aa10aa10aa10aa10_a1_1']),
  }))
  await row.getByRole('button', { name: 'Queue Track 2', exact: true }).click()
  await expect.poll(commands).toContainEqual(expect.objectContaining({
    type: 'enqueue', entries: [expect.objectContaining({ trackId: 'jf_aa10aa10aa10aa10_a1_1' })],
  }))
  await page.getByRole('button', { name: 'Back to albums', exact: true }).click()
  await expect(page.getByRole('heading', { name: 'Artist 1', exact: true })).toBeVisible()
  await page.getByRole('button', { name: 'Back to artists', exact: true }).click()
  await expect(artist).toBeVisible()
})
