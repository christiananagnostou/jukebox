import { expect, test, type Locator } from '@playwright/test'
import { desktopAudioState, expireJellyfinOnNextRead, mockDesktop, publishCatalog, recordedCalls } from './fixtures'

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
  await mockDesktop(page, { exposeSources: true })
  await page.route('**/jukebox-icon.png?art=jf_aa10aa10aa10aa10_a1_ab01', (route) => route.fulfill({ status: 404 }))
  await page.goto('/albums/')
  await page.getByLabel('Sources, All sources', { exact: true }).press('Enter')
  const localOnly = page.getByRole('checkbox', { name: 'On this device' })
  await expect(page.getByRole('checkbox', { name: 'Fixture music' })).toBeVisible()
  await localOnly.press('Space')
  await localOnly.press('Escape')
  await expect(localOnly).toBeHidden()
  await expect(page.getByLabel('Sources, On this device', { exact: true })).toBeFocused()
  await expect(page.getByRole('link', { name: 'Open album Local Album 1', exact: true })).toBeVisible()
  const grid = page.locator('.album-grid')
  // The first cover can appear before the virtual grid measures its viewport.
  const secondCardInRow = grid.locator('.album-grid-row').first().getByRole('article').nth(1)
  await expect(secondCardInRow).toBeVisible()
  const { rowGap: localRowGap, rowSpacing: localRowSpacing, ...local } = await albumGridGeometry(grid)
  expect(local.rightGap).toBeLessThanOrEqual(1)
  expect(local.columns).toBeGreaterThan(1)
  expect(localRowGap).toBeGreaterThanOrEqual(-1)

  await page.getByLabel('Sources, On this device', { exact: true }).press('Enter')
  await page.getByRole('checkbox', { name: 'Fixture music' }).press('Space')
  const localSource = page.getByRole('checkbox', { name: 'On this device' })
  await expect(localSource).toBeEnabled()
  await localSource.press('Space')
  await expect(page.getByLabel('Sources, Fixture music', { exact: true })).toBeVisible()
  await page.keyboard.press('Escape')
  const firstCover = page.getByRole('link', { name: 'Open album Album 1', exact: true })
  const firstImage = firstCover.locator('img')
  await expect.poll(() => firstImage.evaluate((image) => (image as HTMLImageElement).naturalWidth)).toBeGreaterThan(0)
  await expect(page.getByRole('link', { name: 'Open album Album 2', exact: true }).locator('img')).toBeHidden()
  await expect(secondCardInRow).toBeVisible()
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
  await expect(page).toHaveURL(/\/artists\/view\/#id=jf_aa10aa10aa10aa10_a1_ac00/)
  await page.getByRole('link', { name: 'Open album Album 1', exact: true }).click()
  await expect(page).toHaveURL(/\/albums\/view\/#id=jf_aa10aa10aa10aa10_a1_ab00/)

  const albumDetails = page.getByLabel('Album details', { exact: true })
  await expect(albumDetails.getByRole('button', { name: 'Play album', exact: true })).toBeVisible()
  const table = page.getByRole('table', { name: 'Album 1 tracks' })
  await expect(table.getByRole('columnheader', { name: 'Title', exact: true })).toBeVisible()
  const track = page.getByRole('button', { name: 'Play Track 2 by Fixture artist', exact: true })
  const row = table.getByRole('row').filter({ has: track })
  await expect(row.getByRole('link', { name: 'Fixture artist', exact: true })).toHaveAttribute('href', '/artists/view/#id=jf_aa10aa10aa10aa10_a1_ac00')
  await expect(row.getByRole('link', { name: 'Album 1', exact: true })).toHaveAttribute('href', '/albums/view/#id=jf_aa10aa10aa10aa10_a1_ab00')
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
  await row.click({ button: 'right' })
  await page.getByRole('menuitem', { name: 'Add to queue' }).click()
  await expect.poll(commands).toContainEqual(expect.objectContaining({
    type: 'enqueue', entries: [expect.objectContaining({ trackId: 'jf_aa10aa10aa10aa10_a1_1' })],
  }))
  await page.getByRole('button', { name: 'Back', exact: true }).click()
  await expect(page.getByRole('heading', { name: 'Artist 1', exact: true })).toBeVisible()
  await page.getByRole('button', { name: 'Back', exact: true }).click()
  await expect(artist).toBeVisible()
})

test('the bottom search shares a browse term and restores it after an exact detail visit', async ({ page }) => {
  await mockDesktop(page)
  await page.goto('/jellyfin/')
  const search = page.getByRole('searchbox', { name: 'Search your music library' })
  const nav = page.getByRole('navigation', { name: 'Primary navigation' })
  await expect(search).toHaveValue('')
  await page.keyboard.press('/')
  await expect(search).toBeFocused()
  await search.fill('Live')
  const cover = page.getByRole('link', { name: 'Open album Live Album 1', exact: true })
  await expect(cover).toBeVisible()
  await expect(page.getByLabel('Jellyfin tools', { exact: true }).locator('.page-toolbar-count')).toHaveText('3 albums')
  await cover.click()
  await expect(page.getByRole('heading', { name: 'Album 1', exact: true, level: 1 })).toBeVisible()
  await expect(search).toHaveValue('')
  await expect(search).toHaveAttribute('placeholder', 'Search this album')
  await search.fill('no result')
  const emptyTable = page.getByRole('table', { name: 'Album 1 tracks' })
  await expect(page.getByRole('status').getByText('No matching music', { exact: true })).toBeVisible()
  await expect(emptyTable.getByRole('columnheader', { name: 'Title', exact: true })).toBeVisible()
  await expect(page).toHaveURL(/\/albums\/view\/#id=/)
  await expect.poll(async () => (await recordedCalls(page)).some((call) =>
    call.command === 'jellyfin_query' &&
    (call.args.query as { album: string; search: string }).album === 'ab00' &&
    (call.args.query as { album: string; search: string }).search === 'no result'
  )).toBe(true)

  await page.getByRole('button', { name: 'Back', exact: true }).click()
  await expect(search).toHaveValue('Live')
  await expect(cover).toBeVisible()
  await nav.getByRole('link', { name: 'Albums', exact: true }).click()
  await expect(search).toHaveValue('Live')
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
  const details = page.getByLabel('Artist details', { exact: true })
  await expect(details.getByRole('button', { name: 'Albums', exact: true })).toHaveAttribute('aria-pressed', 'true')
  await expect(page.getByRole('link', { name: 'Open album Album 1', exact: true })).toBeVisible()
  await details.getByRole('button', { name: 'Tracks', exact: true }).click()
  await expect(page.getByRole('table', { name: 'Artist 1 tracks' })).toBeVisible()
  await expect.poll(async () => (await recordedCalls(page)).some((call) =>
    call.command === 'jellyfin_query' && (call.args.query as { artist: string; kind: string }).artist === 'ac00' &&
    (call.args.query as { artist: string; kind: string }).kind === 'tracks'
  )).toBe(true)
})


test('an expired Jellyfin session drops the open collection and leaves local browsing usable', async ({ page }) => {
  await mockDesktop(page, { exposeSources: true })
  await page.goto('/albums/view/#id=jf_aa10aa10aa10aa10_a1_ab00')
  await expect(page.getByRole('table', { name: 'Album 1 tracks' })).toBeVisible()
  await expireJellyfinOnNextRead(page)
  await publishCatalog(page)
  await expect(page.getByRole('link', { name: 'Connect Jellyfin', exact: true })).toBeVisible()
  await expect(page.getByRole('table', { name: 'Album 1 tracks' })).toHaveCount(0)
  await page.getByRole('navigation', { name: 'Primary navigation' }).getByRole('link', { name: 'Songs', exact: true }).click()
  await expect(page.getByRole('button', { name: 'Play Local Song 1 by Local Artist 1', exact: true })).toBeVisible()
})


test('seeks a converted Jellyfin track while playing and within its buffered tail while paused', async ({ page }) => {
  await mockDesktop(page, { exposeSources: true, transcodedJellyfin: true })
  await page.goto('/songs/')
  await page.getByRole('button', { name: 'Play Track 1 by Fixture artist', exact: true }).click()
  const player = page.getByRole('region', { name: 'Now playing', exact: true })
  const pause = player.getByRole('button', { name: 'Pause', exact: true })
  await expect(pause).toBeVisible()
  const slider = player.getByRole('slider', { name: 'Playback position' })
  await expect(slider).toHaveAttribute('max', '30')
  const setPosition = (seconds: number, event: 'input' | 'change') => slider.evaluate((element, data) => {
    ;(element as HTMLInputElement).value = String(data.seconds)
    element.dispatchEvent(new Event(data.event, { bubbles: true }))
  }, { seconds, event })
  await setPosition(12.5, 'input')
  await expect.poll(async () => (await desktopAudioState(page))?.src).not.toContain('startMs')
  await setPosition(12.5, 'change')
  await expect.poll(async () => (await desktopAudioState(page))?.src).toContain('startMs=12500')
  await expect.poll(async () => (await desktopAudioState(page))?.time ?? 0).toBeGreaterThan(0.15)
  await pause.click()
  await expect(player.getByRole('button', { name: 'Play', exact: true })).toBeVisible()
  await setPosition(28.2, 'input')
  await setPosition(28.2, 'change')
  await expect.poll(async () => (await desktopAudioState(page))?.src).toContain('startMs=25000')
  await expect.poll(async () => (await desktopAudioState(page))?.time ?? -1).toBeCloseTo(3.2, 1)
  await expect.poll(async () => (await desktopAudioState(page))?.paused).toBe(true)
  await expect(slider).toHaveValue('28.2')
})


test('recovers a truncated Jellyfin stream at its checkpoint and preserves it if recovery is interrupted', async ({ page }) => {
  await mockDesktop(page, { exposeSources: true, transcodedJellyfin: true, truncatedJellyfinLoads: 2 })
  await page.goto('/songs/')
  await page.getByRole('button', { name: 'Play Track 1 by Fixture artist', exact: true }).click()
  const player = page.getByRole('region', { name: 'Now playing', exact: true })
  const play = player.getByRole('button', { name: 'Play', exact: true })
  const slider = player.getByRole('slider', { name: 'Playback position' })
  await expect(player.getByRole('button', { name: 'Pause', exact: true })).toBeVisible()
  await expect(slider).toHaveAttribute('max', '30')
  await expect.poll(async () => (await desktopAudioState(page))?.src).toContain('startMs=2000')
  await expect(player.getByText('Jellyfin playback interrupted')).toBeVisible()
  await expect(play).toBeVisible()
  await expect(slider).toHaveValue('4')
  await expect(slider).toHaveAttribute('max', '30')
  await expect(player.getByRole('link', { name: 'Track 1', exact: true })).toBeVisible()

  await play.click()
  await expect.poll(async () => (await desktopAudioState(page))?.src).toContain('startMs=4000')
  await expect.poll(async () => Number(await slider.inputValue())).toBeGreaterThan(4.4)
  const calls = await recordedCalls(page)
  expect(calls.filter(({ command, args }) => command === 'dispatch_playback_command' &&
    (args.request as { command: { type: string } }).command.type === 'ended')).toHaveLength(0)
})

test('finishes an overlong Jellyfin stream at the catalog duration', async ({ page }) => {
  await mockDesktop(page, { exposeSources: true, transcodedJellyfin: true, jellyfinDurationMs: 1500 })
  await page.goto('/songs/')
  await page.getByRole('button', { name: 'Play Track 1 by Fixture artist', exact: true }).click()
  const slider = page.getByRole('slider', { name: 'Playback position' })
  await expect(slider).toHaveAttribute('max', '1.5')
  const completions = async () => (await recordedCalls(page)).filter(({ command, args }) =>
    command === 'dispatch_playback_command' && (args.request as { command: { type: string } }).command.type === 'ended'
  ).length
  await expect.poll(completions, { timeout: 8000 }).toBe(1)
})
