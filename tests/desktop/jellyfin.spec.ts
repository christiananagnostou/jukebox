import { expect, test, type Locator } from '@playwright/test'
import { mockDesktop, recordedCalls } from './fixtures'

function albumGridGeometry(grid: Locator) {
  return grid.evaluate((element) => {
    const scroller = element.querySelector('.scroll') as HTMLElement
    const row = scroller.querySelector('.album-grid-row') as HTMLElement
    const firstCard = row.firstElementChild!.getBoundingClientRect()
    const secondCard = row.nextElementSibling!.firstElementChild!.getBoundingClientRect()
    return {
      rightGap: element.closest('.app-main')!.getBoundingClientRect().right - scroller.getBoundingClientRect().right,
      columns: getComputedStyle(row).gridTemplateColumns.split(' ').length,
      inset: firstCard.left - scroller.getBoundingClientRect().left,
      rowSpacing: secondCard.top - firstCard.top,
      rowGap: secondCard.top - firstCard.bottom,
    }
  })
}

test('uses the same edge-to-edge virtual album grid and restores covers on scroll return', async ({ page }) => {
  await mockDesktop(page)
  await page.route('**/favicon.svg?art=jf_aa10aa10aa10aa10_a1_ab01', (route) => route.fulfill({ status: 404 }))
  await page.goto('/albums/')
  await expect(page.getByRole('link', { name: 'Open album Local Album 1', exact: true })).toBeVisible()
  const grid = page.locator('.album-grid')
  const { rowGap: localRowGap, rowSpacing: localRowSpacing, ...local } = await albumGridGeometry(grid)
  expect(local.rightGap).toBeLessThanOrEqual(1)
  expect(local.columns).toBeGreaterThan(1)
  expect(localRowGap).toBeGreaterThanOrEqual(-1)

  await page.getByRole('link', { name: 'Jellyfin', exact: true }).click()
  const firstCover = page.getByRole('link', { name: 'Open album Album 1', exact: true })
  const firstImage = firstCover.locator('img')
  await expect.poll(() => firstImage.evaluate((image) => (image as HTMLImageElement).naturalWidth)).toBeGreaterThan(0)
  await expect(page.getByRole('link', { name: 'Open album Album 2', exact: true }).locator('img')).toBeHidden()
  const { rowGap: jellyfinRowGap, rowSpacing: jellyfinRowSpacing, ...jellyfin } = await albumGridGeometry(grid)
  expect(jellyfin).toEqual(local)
  // An 8px scrollbar can change the measured row spacing by 1.6px across five columns.
  expect(Math.abs(jellyfinRowSpacing - localRowSpacing)).toBeLessThanOrEqual(2)
  expect(jellyfinRowGap).toBeGreaterThanOrEqual(-1)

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
  const artist = page.getByRole('link', { name: 'Open artist Artist 1', exact: true })
  await artist.press('Enter')
  await expect(page.getByRole('heading', { name: 'Artist 1', exact: true })).toBeVisible()
  await expect(page).toHaveURL(/\/jellyfin\/artist\/#id=jf_aa10aa10aa10aa10_a1_ac00/)
  await page.getByRole('link', { name: 'Open album Album 1', exact: true }).click()
  await expect(page).toHaveURL(/\/jellyfin\/album\/#id=jf_aa10aa10aa10aa10_a1_ab00/)

  const table = page.getByRole('table', { name: 'Album 1 tracks' })
  await expect(table.getByRole('columnheader', { name: 'Track', exact: true })).toBeVisible()
  const track = page.getByRole('button', { name: 'Play Track 2 by Fixture artist', exact: true })
  const row = table.getByRole('row').filter({ has: track })
  await expect(row.getByRole('link', { name: 'Fixture artist', exact: true })).toHaveAttribute('href', '/jellyfin/artist/#id=jf_aa10aa10aa10aa10_a1_ac00')
  await expect(row.getByRole('link', { name: 'Album 1', exact: true })).toHaveAttribute('href', '/jellyfin/album/#id=jf_aa10aa10aa10aa10_a1_ab00')
  await track.click()
  const commands = async () =>
    (await recordedCalls(page))
      .filter((call) => call.command === 'dispatch_playback_command')
      .map((call) => (call.args.request as { command: { type: string } }).command)
  await expect.poll(commands).toContainEqual(expect.objectContaining({
    type: 'replaceContext', startIndex: 1, trackIds: expect.arrayContaining(['jf_aa10aa10aa10aa10_a1_1']),
  }))
  const nowPlaying = page.getByRole('region', { name: 'Now playing', exact: true })
  await expect(nowPlaying.getByRole('button', { name: 'Pause', exact: true })).toBeVisible()
  await expect(nowPlaying.getByRole('link', { name: 'Track 2', exact: true })).toBeVisible()
  await row.getByRole('button', { name: 'Queue Track 2', exact: true }).click()
  await expect.poll(commands).toContainEqual(expect.objectContaining({
    type: 'enqueue', entries: [expect.objectContaining({ trackId: 'jf_aa10aa10aa10aa10_a1_1' })],
  }))
  await page.getByRole('button', { name: 'Back', exact: true }).click()
  await expect(page.getByRole('heading', { name: 'Artist 1', exact: true })).toBeVisible()
  await page.getByRole('button', { name: 'Back', exact: true }).click()
  await expect(artist).toBeVisible()
})

test('the bottom search follows the active source and restores its filter after a detail visit', async ({ page }) => {
  await mockDesktop(page)
  await page.goto('/albums/')
  const search = page.getByRole('searchbox', { name: 'Search your music library' })
  const nav = page.getByRole('navigation', { name: 'Primary navigation' })
  await page.keyboard.press('/')
  await expect(search).toBeFocused()
  await search.fill('local term')
  await search.press('Enter')
  await nav.getByRole('link', { name: 'Jellyfin', exact: true }).click()
  await expect(search).toHaveValue('')
  await page.keyboard.press('/')
  await expect(search).toBeFocused()
  await search.fill('Live')
  const cover = page.getByRole('link', { name: 'Open album Live Album 1', exact: true })
  await expect(cover).toBeVisible()
  await expect(page.locator('.library-search-footer')).toContainText('3 albums')
  await cover.click()
  await expect(page.getByRole('heading', { name: 'Album 1', exact: true, level: 1 })).toBeVisible()
  await expect(search).toHaveValue('')
  await expect(search).toHaveAttribute('placeholder', 'Search this album')
  await search.fill('no result')
  await expect(page.getByRole('heading', { name: 'No matching music' })).toBeVisible()
  await expect(page).toHaveURL(/\/jellyfin\/album\/#id=/)
  await expect.poll(async () => (await recordedCalls(page)).some((call) =>
    call.command === 'jellyfin_query' &&
    (call.args.query as { album: string; search: string }).album === 'ab00' &&
    (call.args.query as { album: string; search: string }).search === 'no result'
  )).toBe(true)

  await page.getByRole('button', { name: 'Back', exact: true }).click()
  await expect(search).toHaveValue('Live')
  await expect(cover).toBeVisible()
  await nav.getByRole('link', { name: 'Albums', exact: true }).click()
  await expect(search).toHaveValue('local term')
  await nav.getByRole('link', { name: 'Settings', exact: true }).click()
  await expect(search).toHaveCount(0)
})

test('an album artist link opens the exact artist page on navigation and reload', async ({ page }) => {
  await mockDesktop(page)
  await page.goto('/jellyfin/')
  const credit = page.locator('.album-card').first().getByRole('link', { name: 'Fixture artist', exact: true })
  await credit.click()
  await expect(page.getByRole('heading', { name: 'Artist 1', exact: true, level: 1 })).toBeVisible()
  await expect(page.getByRole('searchbox')).toHaveValue('')
  await page.reload()
  await expect(page.getByRole('heading', { name: 'Artist 1', exact: true, level: 1 })).toBeVisible()
  await page.getByRole('button', { name: 'Songs', exact: true }).click()
  await expect(page.getByRole('table', { name: 'Artist 1 tracks' })).toBeVisible()
  await expect.poll(async () => (await recordedCalls(page)).some((call) =>
    call.command === 'jellyfin_query' && (call.args.query as { artist: string; kind: string }).artist === 'ac00' &&
    (call.args.query as { artist: string; kind: string }).kind === 'tracks'
  )).toBe(true)
})
