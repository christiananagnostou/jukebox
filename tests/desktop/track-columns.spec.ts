import { expect, test, type Locator } from '@playwright/test'

import { mockDesktop, recordedCalls } from './fixtures'

async function aligned(table: Locator) {
  await expect(table.locator('.songs-row [data-column="title"]').first()).toBeAttached()
  const geometry = await table.evaluate((element) => {
    const bounds = (cells: NodeListOf<Element>, attr: string) =>
      Array.from(cells, (cell) => {
        const { x, width } = cell.getBoundingClientRect()
        return [cell.getAttribute(attr), x, width]
      })
    const scroll = element.closest('.scroll')!
    const header = element.querySelector('.songs-header')!
    const tools = header.querySelector('.songs-column-tools')!
    const viewport = scroll.getBoundingClientRect()
    const row = element.querySelector('.songs-row:has([data-column="title"])')!
    return {
      headings: bounds(element.querySelectorAll('.songs-column-heading'), 'data-heading'),
      cells: bounds(row.querySelectorAll('[data-column]'), 'data-column'),
      headerTop: header.getBoundingClientRect().top - viewport.top,
      editorRight: tools.getBoundingClientRect().right - viewport.left - scroll.clientWidth,
    }
  })
  expect(geometry.cells).toEqual(geometry.headings)
  expect(Math.abs(geometry.headerTop)).toBeLessThanOrEqual(1)
  expect(Math.abs(geometry.editorRight)).toBeLessThanOrEqual(1)
}

test('one pinned header controls long virtual tables through drag, scroll, search and reload', async ({ page }) => {
  await page.setViewportSize({ width: 900, height: 650 })
  await mockDesktop(page, { exposeSources: true, pausedJellyfin: true })
  await page.goto('/songs/')
  const table = page.getByRole('table', { name: 'Music library' })
  const edit = table.getByRole('button', { name: 'Edit columns' })
  const handle = table.getByRole('separator', { name: 'Resize Title column', exact: true })
  const savedTitle = () =>
    page.evaluate(() => JSON.parse(localStorage.getItem('jukebox.song-columns.v1') || '{}').title?.width ?? null)
  const reads = async () =>
    (await recordedCalls(page)).filter(({ command }) => command === 'query_grouped_catalog').length
  await aligned(table)
  await expect(page.getByLabel('Songs tools').getByRole('button', { name: 'Edit columns' })).toHaveCount(0)
  const initialReads = await reads()
  const initialSaved = await savedTitle()
  const bound = (await handle.boundingBox())!
  const x = bound.x + bound.width / 2
  const y = bound.y + bound.height / 2
  await page.mouse.move(x, y)
  await page.mouse.down()
  await page.mouse.move(x + 62, y, { steps: 4 })
  await expect(handle).toHaveAttribute('aria-valuenow', '322')
  expect(await savedTitle()).toBe(initialSaved)
  await aligned(table)
  await page.mouse.up()
  await expect.poll(savedTitle).toBe(322)
  await handle.press('ArrowRight')
  await expect.poll(savedTitle).toBe(332)
  const scroller = page.locator('.songs-table .scroll')
  const offset = await scroller.evaluate((el) => {
    el.scrollTo({ left: el.scrollWidth, top: 1500 })
    return el.scrollLeft
  })
  expect(offset).toBeGreaterThan(0)
  await aligned(table)
  await edit.click()
  const options = table.getByRole('dialog', { name: 'Track columns' })
  await expect(options).toBeInViewport()
  await options.getByRole('checkbox', { name: 'Album', exact: true }).uncheck()
  await options.getByRole('checkbox', { name: 'Source', exact: true }).check()
  await page.keyboard.press('Escape')
  await expect(options).toBeHidden()
  await expect(edit).toBeFocused()
  await expect(table.getByRole('columnheader', { name: 'Album', exact: true })).toHaveCount(0)
  await expect(table.getByRole('columnheader', { name: 'Source', exact: true })).toHaveCount(1)
  await aligned(table)
  await scroller.evaluate((el) => el.scrollTo(0, 0))
  await expect(table.locator('.songs-row')).not.toHaveCount(0)
  // Paging may read more rows, but column operations must not reset the catalog.
  const firstPageReads = (await recordedCalls(page)).filter(
    ({ command, args }) => command === 'query_grouped_catalog' && (args.query as { offset: number }).offset === 0
  )
  expect(firstPageReads.length).toBeLessThanOrEqual(initialReads)
  await handle.press('/')
  const search = page.getByRole('searchbox', { name: 'Search your music library' })
  await expect(search).toBeFocused()
  await search.fill('Indigo')
  await expect(table.getByRole('button', { name: /Play Indigo Local Song 1 by/ }).first()).toBeAttached()
  await aligned(table)
  await page.reload()
  await expect(handle).toHaveAttribute('aria-valuenow', '332')
  await expect(table.getByRole('columnheader', { name: 'Album', exact: true })).toHaveCount(0)
  await handle.dblclick()
  await expect.poll(savedTitle).toBe(260)
  await aligned(table)
})

test('scrolling a virtual row out of view dismisses its queue action', async ({ page }) => {
  await mockDesktop(page, { exposeSources: true })
  await page.goto('/songs/')
  const table = page.getByRole('table', { name: 'Music library' })
  const song = table.getByRole('button', { name: /Play Local Song 1 by/ }).first()
  await song.click({ button: 'right' })
  const action = page.getByRole('menuitem', { name: 'Add to queue' })
  await expect(action).toBeFocused()
  await page.getByRole('heading', { name: 'Songs', exact: true }).click()
  await expect(action).toBeHidden()
  await song.press('Shift+F10')
  await expect(action).toBeFocused()
  await page.locator('.songs-table .scroll').evaluate((el) => el.scrollTo(0, 1650))
  await expect(action).toBeHidden()
  await expect(table.getByRole('button', { name: /Play Local Song 1 by/ })).toHaveCount(0)
  expect(
    (await recordedCalls(page)).filter(
      ({ command, args }) =>
        command === 'dispatch_playback_command' &&
        (args.request as { command: { type: string } }).command.type === 'enqueue'
    )
  ).toHaveLength(0)
})

test('applies one layout to albums, artist tracks, Jellyfin, every playlist type and simultaneous Listen tables', async ({
  page,
}) => {
  await mockDesktop(page, {
    exposeSources: true,
    mixedPlaylists: true,
    mixedCollections: true,
    providerPlaylists: true,
    editableProviderPlaylist: true,
    smartPlaylist: true,
  })
  await page.goto('/songs/')
  const nav = page.getByRole('navigation', { name: 'Primary navigation' })
  const main = page.getByRole('main')
  const browse = (name: string) => nav.getByRole('link', { name, exact: true }).click()
  const table = main.getByRole('table')
  const edit = (list: Locator) => list.getByRole('button', { name: 'Edit columns', exact: true })
  async function check(list: Locator) {
    await expect(list.getByRole('columnheader', { name: 'Album', exact: true })).toHaveCount(0)
    await expect(list.getByRole('columnheader', { name: 'Source', exact: true })).toHaveCount(1)
    await expect(list.getByRole('separator', { name: 'Resize Title column', exact: true })).toHaveAttribute(
      'aria-valuenow',
      '300'
    )
    await expect(edit(list)).toBeInViewport()
    await aligned(list)
  }
  await table.getByRole('separator', { name: 'Resize Title column', exact: true }).press('Shift+ArrowRight')
  await edit(table).click()
  const options = table.getByRole('dialog', { name: 'Track columns' })
  await options.getByRole('checkbox', { name: 'Album', exact: true }).uncheck()
  await options.getByRole('checkbox', { name: 'Source', exact: true }).check()
  await page.keyboard.press('Escape')
  await browse('Albums')
  await main.getByRole('link', { name: 'Open album Local Album 1', exact: true }).click()
  await check(table)
  await browse('Artists')
  await main.getByRole('link', { name: 'Open artist Local Artist 1', exact: true }).click()
  await main.getByRole('button', { name: 'Tracks', exact: true }).click()
  await check(table)
  await page.goto('/jellyfin/')
  await main
    .getByRole('navigation', { name: 'Browse Jellyfin music' })
    .getByRole('button', { name: 'Songs', exact: true })
    .click()
  await check(table)
  await browse('Playlists')
  const index = page.getByRole('complementary', { name: 'Playlists' })
  for (const name of [
    'Late shift 3',
    'Evening mix',
    'Favorites',
    'Recently Played',
    'Never Played',
    'Practice rotation',
  ]) {
    await index.getByRole('button', { name, exact: true }).click()
    const playlist = main.getByRole('table', { name: name === 'Late shift 3' ? 'Late shift' : name, exact: true })
    await check(playlist)
    if (name === 'Late shift 3') {
      await edit(playlist).click()
      await playlist.getByRole('checkbox', { name: 'Sample rate' }).check()
      await page.keyboard.press('Escape')
      await expect(
        playlist.getByRole('row').filter({ hasText: 'Local Song 1' }).locator('[data-column="hertz"]')
      ).toHaveText('44100')
      await aligned(playlist)
    }
    if (name === 'Practice rotation' || name === 'Recently Played') {
      await expect(table.getByRole('separator', { name: 'Resize Play history column' })).toBeAttached()
    } else {
      await expect(table.getByRole('columnheader', { name: 'Play history' })).toHaveCount(0)
    }
    if (name === 'Evening mix') {
      await main.getByRole('button', { name: 'Edit playlist', exact: true }).click()
      const manage = table.getByRole('separator', { name: 'Resize Manage column' })
      await expect(manage).toBeAttached()
      await manage.press('ArrowRight')
      await expect(manage).toHaveAttribute('aria-valuenow', '118')
      await aligned(table)
      await main.getByRole('button', { name: 'Done editing', exact: true }).click()
      await expect(manage).toHaveCount(0)
    }
  }
  await browse('Listen')
  const recent = main.getByRole('table', { name: 'Recently Played', exact: true })
  const most = main.getByRole('table', { name: 'Most Played', exact: true })
  const never = main.getByRole('table', { name: 'Never Played', exact: true })
  await check(recent)
  await expect(recent.getByRole('columnheader', { name: 'Play history' })).toHaveCount(1)
  await expect(most.getByRole('columnheader', { name: 'Play history' })).toHaveCount(1)
  await expect(never.getByRole('columnheader', { name: 'Play history' })).toHaveCount(0)
  await edit(recent).click()
  await recent.getByRole('checkbox', { name: 'Album', exact: true }).check()
  await page.keyboard.press('Escape')
  await expect(most.getByRole('columnheader', { name: 'Album', exact: true })).toHaveCount(1)
  await aligned(most)
})
