import { expect, test, type Page } from '@playwright/test'

import { finishCatalogRefresh, finishSourceDiscovery, finishSourceQuery, mockDesktop, publishCatalog, recordedCalls } from './fixtures'

test('aligns album headings and track cells for both local and Jellyfin albums', async ({ page }) => {
  await mockDesktop(page, { exposeSources: true })
  for (const [album, song] of [
    ['Local Album 1', 'Play Local Song 1 by Local Artist 1'],
    ['Album 1', 'Play Track 1 by Fixture artist'],
  ]) {
    await page.goto('/albums/')
    await page.getByRole('link', { name: `Open album ${album}`, exact: true }).click()
    const table = page.getByRole('table', { name: album, exact: true })
    await expect(table.getByRole('button', { name: song, exact: true })).toBeVisible()
    const geometry = await table.evaluate((element) => {
      const bounds = (selector: string) =>
        Array.from(element.querySelectorAll(selector), (cell) => {
          const { x, y, width } = cell.getBoundingClientRect()
          return { x, y, width }
        })
      return {
        headings: bounds('.songs-header .songs-column-heading'),
        cells: bounds('.songs-row:first-child [data-column]'),
      }
    })
    expect(geometry.headings).toHaveLength(5)
    expect(geometry.cells).toHaveLength(5)
    for (const columns of [geometry.headings, geometry.cells]) {
      for (let i = 0; i < columns.length; i += 1) {
        expect(columns[i].width).toBeGreaterThan(0)
        expect(columns[i].y).toBeCloseTo(columns[0].y, 0)
        if (i > 0) expect(columns[i].x).toBeGreaterThan(columns[i - 1].x)
      }
    }
    for (let i = 0; i < geometry.headings.length; i += 1) {
      expect(geometry.headings[i].x).toBe(geometry.cells[i].x)
      expect(geometry.headings[i].width).toBe(geometry.cells[i].width)
    }
  }
})

test('refreshes the Jellyfin catalog without replacing the visible artist list', async ({ page }) => {
  await mockDesktop(page, { exposeSources: true, holdCatalogRefresh: true })
  await page.goto('/artists/')
  const artist = page.getByRole('link', { name: 'Open artist Local Artist 1', exact: true })
  await expect(artist).toBeVisible()
  await expect(page.getByLabel('Artists tools').locator('.page-toolbar-count')).toContainText('artists')
  await expect(page.getByRole('button', { name: 'Refresh music' })).toHaveCount(0)
  const reads = async () => (await recordedCalls(page)).filter(({ command }) => command === 'query_grouped_catalog').length
  const initialReads = await reads()
  await publishCatalog(page)
  await expect(artist).toBeVisible()
  await expect.poll(reads).toBeGreaterThan(initialReads)
  await page.getByRole('link', { name: 'Settings', exact: true }).click()
  const settings = page.getByRole('navigation', { name: 'Settings sections' })
  await settings.getByRole('link', { name: 'Jellyfin', exact: true }).click()
  const refresh = page.getByRole('button', { name: 'Refresh Jellyfin index' })
  await refresh.click()
  await expect(refresh).toBeDisabled()
  await finishCatalogRefresh(page)
  await expect(refresh).toBeEnabled()
  expect((await recordedCalls(page)).filter(({ command }) => command === 'jellyfin_refresh_catalog')).toHaveLength(1)
})

test('keeps one artist and album edition while offering a physical copy and a persistent setting', async ({ page }) => {
  await mockDesktop(page, { exposeSources: true, groupedCopies: true })
  await page.goto('/artists/')
  const main = page.getByRole('main')
  const artist = main.getByRole('link', { name: 'Open artist Local Artist 1', exact: true })
  await expect(artist).toHaveCount(1)
  await expect(artist.getByRole('img')).toHaveCount(0)
  await artist.click()
  const album = main.locator('article').filter({ has: page.getByRole('link', { name: 'Open album Local Album 1', exact: true }) })
  await expect(album).toHaveCount(1)
  await album.getByRole('button', { name: 'Copies Local Album 1' }).click()
  const copies = main.getByRole('dialog', { name: 'Copies Local Album 1' })
  await expect(copies.getByRole('link', { name: /On this device/ })).toBeVisible()
  await expect(copies.getByRole('link', { name: /Fixture music/ })).toBeVisible()
  await page.keyboard.press('Escape')
  await main.getByRole('button', { name: 'Tracks', exact: true }).click()
  await main.getByRole('button', { name: 'Play from… Local Song 1' }).click()
  await main.getByRole('dialog', { name: 'Play from… Local Song 1' }).getByRole('button', { name: /Fixture music/ }).click()
  const player = page.getByRole('region', { name: 'Now playing' })
  await expect(player.getByRole('img', { name: 'Jellyfin' })).toBeVisible()
  await expect.poll(async () => (await recordedCalls(page)).filter(({ command, args }) =>
    command === 'dispatch_playback_command' &&
    (args.request as { command: { type: string } }).command.type === 'replaceContext'
  ).map(({ args }) => (args.request as { command: { trackIds: string[] } }).command.trackIds[0]))
    .toContain('jf_aa10aa10aa10aa10_a1_0')
  await page.goto('/settings/library/')
  const collapse = page.getByRole('checkbox', { name: 'Collapse duplicate copies' })
  await expect(collapse).toBeChecked()
  await collapse.uncheck()
  await expect(collapse).not.toBeChecked()
  await expect.poll(async () => (await recordedCalls(page)).some(({ command, args, done }) =>
    command === 'set_settings' && done &&
    (args.settings as { collapseDuplicateCopies: boolean }).collapseDuplicateCopies === false
  )).toBe(true)
  await page.goto('/albums/')
  await expect(main.getByRole('link', { name: 'Open album Local Album 1', exact: true })).toHaveCount(2)
  await page.goto('/songs/')
  const table = main.getByRole('table', { name: 'Music library' })
  await table.getByRole('button', { name: 'Edit columns' }).click()
  await expect(table.getByRole('checkbox', { name: 'Source', exact: true })).not.toBeChecked()
  await expect(table.getByRole('columnheader', { name: 'Source', exact: true })).toHaveCount(0)
})

async function selectOnlySource(page: Page, source: 'On this device' | 'Fixture music') {
  await page.getByLabel('Sources, All sources', { exact: true }).press('Enter')
  const desired = page.getByRole('checkbox', { name: source, exact: true })
  await expect(page.getByRole('checkbox', { name: 'Fixture music' })).toBeVisible()
  await desired.press('Space')
  await expect(page.getByLabel(`Sources, ${source}`, { exact: true })).toBeVisible()
  await desired.press('Escape')
}

test('keeps local albums usable during remote loading and changes scope without changing playback', async ({ page }) => {
  await mockDesktop(page, { exposeSources: true, holdFirstSourceQuery: true })
  await page.goto('/albums/')
  const grid = page.getByRole('region', { name: 'Music albums' })
  const local = grid.locator('article').filter({ has: page.getByRole('link', { name: 'Open album Local Album 1', exact: true }) })
  const remote = grid.locator('article').filter({ has: page.getByRole('link', { name: 'Open album Album 1', exact: true }) })
  await expect(local).toBeVisible()
  await finishSourceDiscovery(page)

  const pendingRemote = async () => (await recordedCalls(page)).find((call) =>
    call.command === 'query_grouped_catalog' && (call.args.query as { sourceIds: string[] }).sourceIds.length === 2)
  await expect.poll(async () => Boolean(await pendingRemote())).toBe(true)
  expect((await pendingRemote())?.done).toBeUndefined()
  expect((await recordedCalls(page)).filter((call) => call.command === 'query_albums')).toHaveLength(0)
  expect((await recordedCalls(page)).filter((call) => call.command === 'query_tracks')).toHaveLength(0)

  await finishSourceQuery(page)
  await expect(remote.getByRole('img', { name: 'Jellyfin' })).toBeInViewport()
  await expect(grid.locator('.album-grid')).toHaveCount(1)
  await remote.getByRole('button', { name: /Play Album 1 by/ }).click()
  const player = page.getByRole('region', { name: 'Now playing' })
  await expect(player.getByRole('button', { name: 'Pause', exact: true })).toBeVisible()

  const trigger = page.getByLabel('Sources, All sources', { exact: true })
  await trigger.press('Enter')
  const jellyfin = page.getByRole('checkbox', { name: 'Fixture music' })
  const onDevice = page.getByRole('checkbox', { name: 'On this device' })
  await expect(jellyfin).toBeVisible()
  await onDevice.press('Space')
  await expect(local).toBeVisible()
  await expect(remote).toHaveCount(0)
  await expect(player.getByRole('button', { name: 'Pause', exact: true })).toBeVisible()
  await expect(player.getByRole('link', { name: 'Track 1', exact: true })).toBeVisible()

  await jellyfin.press('Space')
  const selected = page.getByLabel('Sources, 2 sources', { exact: true })
  await expect(selected).toBeVisible()
  await jellyfin.press('Escape')
  await expect(selected).toBeFocused()
  await expect(jellyfin).toBeHidden()
  await page.keyboard.press('/')
  const search = page.getByRole('searchbox', { name: 'Search your music library' })
  await expect(search).toBeFocused()
  await search.fill('Live')
  await expect(grid.getByRole('link', { name: 'Open album Live Album 1', exact: true })).toBeVisible()
  expect(page.url()).toContain('/albums/')
  await expect.poll(async () => (await recordedCalls(page)).some(
    ({ command, args }) => command === 'query_grouped_catalog' && (args.query as { q: string }).q === 'Live'
  )).toBe(true)

  await page.reload()
  await expect(local).toBeVisible()
  await finishSourceDiscovery(page)
  await expect(selected).toBeVisible()
  await expect.poll(async () => Boolean(await pendingRemote())).toBe(true)
  await finishSourceQuery(page)
  await expect(remote).toBeVisible()
})

test('commits the same search to both sources and ignores a late unfiltered result', async ({ page }, testInfo) => {
  await mockDesktop(page, { exposeSources: true, holdFirstSourceQuery: true })
  await page.goto('/songs/')
  const table = page.getByRole('table', { name: 'Music library', exact: true })
  const search = page.getByRole('searchbox', { name: 'Search your music library' })
  const unfiltered = async () => (await recordedCalls(page)).find(({ command, args }) =>
    command === 'query_grouped_catalog' && (args.query as { q: string; sourceIds: string[] }).q === '' &&
    (args.query as { sourceIds: string[] }).sourceIds.length === 2)
  await expect(table.getByRole('button', { name: 'Play Local Song 1 by Local Artist 1', exact: true })).toBeVisible()
  await finishSourceDiscovery(page)
  await expect.poll(async () => Boolean(await unfiltered())).toBe(true)
  expect((await unfiltered())?.done).toBeUndefined()

  await page.keyboard.press('/')
  await expect(search).toBeFocused()
  await search.fill(' Live ')
  const liveTrack = table.getByRole('button', { name: 'Play Live Track 1 by Fixture artist', exact: true })
  await expect(liveTrack).toBeVisible()
  await expect(table.getByRole('button', { name: 'Play Live Local Song 1 by Local Artist 1', exact: true })).toBeVisible()
  expect((await unfiltered())?.done).toBeUndefined()
  await finishSourceQuery(page)
  await expect.poll(async () => Boolean((await unfiltered())?.done)).toBe(true)
  await expect(liveTrack).toBeVisible()
  await expect(table.getByRole('button', { name: 'Play Track 1 by Fixture artist', exact: true })).toHaveCount(0)

  const reads = (await recordedCalls(page)).filter(({ command, args }) =>
    command === 'query_grouped_catalog' && Boolean(args.query)
  )
  const elapsed = reads.map(({ command, args, started, done }) => ({ command, query: args.query, elapsedMs: Math.round((done ?? started) - started) }))
  await testInfo.attach('source-search-requests', { body: JSON.stringify(elapsed, null, 2), contentType: 'application/json' })

  await page.getByRole('navigation', { name: 'Primary navigation' }).getByRole('link', { name: 'Artists', exact: true }).click()
  await expect(search).toHaveValue(' Live ')
  const artists = page.getByRole('region', { name: 'Music artists' })
  const artist = artists.getByRole('link', { name: 'Open artist Live Artist 1', exact: true })
  await expect(artist.getByRole('img', { name: 'Jellyfin' })).toHaveCount(0)
  await expect(artists.getByRole('link', { name: 'Open artist Live Local Artist 1', exact: true })).toBeVisible()
  await artist.press('Enter')
  await expect(page).toHaveURL(/\/artists\/view\/#group=artist_/)
  await expect(search).toHaveValue('')
  await page.getByRole('button', { name: 'Back', exact: true }).click()
  await expect(search).toHaveValue(' Live ')
  await expect(artist).toBeFocused()
})

test('pages remote songs without a hidden local cursor and keeps folders local', async ({ page }) => {
  await mockDesktop(page, { exposeSources: true })
  await page.goto('/songs/')
  await selectOnlySource(page, 'Fixture music')
  const table = page.getByRole('table', { name: 'Music library', exact: true })
  await expect(table).toHaveAttribute('aria-rowcount', '8001')
  await expect(table.getByRole('button', { name: 'Play Track 1 by Fixture artist', exact: true })).toBeVisible()
  expect(await table.getByRole('row').count()).toBeLessThan(60)
  await page.locator('.songs-table .scroll').evaluate((element) => { element.scrollTop = 540 * 30 })
  const song = table.getByRole('button', { name: 'Play Track 541 by Fixture artist', exact: true })
  await expect(song).toBeInViewport()
  await song.click()
  const nowPlaying = page.getByRole('region', { name: 'Now playing', exact: true })
  await expect(nowPlaying.getByRole('link', { name: 'Track 541', exact: true })).toBeVisible()
  const album = table.getByRole('row').filter({ has: page.getByRole('button', { name: 'Play Track 541 by Fixture artist', exact: true }) }).getByRole('link', { name: 'Album 1', exact: true })
  await album.press('Enter')
  await expect(page).toHaveURL(/\/albums\/view\/#group=album_/)
  const sourcePicker = page.getByLabel('Sources, Fixture music', { exact: true })
  await sourcePicker.press('Enter')
  const local = page.getByRole('checkbox', { name: 'On this device' })
  await local.press('Space')
  await local.press('Escape')
  await page.getByRole('button', { name: 'Back', exact: true }).click()
  await expect(sourcePicker).toBeVisible()
  await expect(album).toBeFocused()
  await expect(song).toBeInViewport()
  const nav = page.getByRole('navigation', { name: 'Primary navigation' })
  await nav.getByRole('link', { name: 'Folders', exact: true }).click()
  await expect(page.getByText('Folders shows music on this device.')).toBeVisible()
  await expect(page.getByRole('searchbox')).toHaveCount(0)
  expect((await recordedCalls(page)).filter(({ command }) => command === 'query_storage')).toHaveLength(0)
  await page.getByRole('link', { name: 'Browse albums', exact: true }).click()
  await expect(page.getByRole('heading', { name: 'Albums', level: 1 })).toBeVisible()
  await expect(nowPlaying.getByRole('link', { name: 'Track 541', exact: true })).toBeVisible()
  await page.goto('/storage/')
  await expect(page.getByText('Folders shows music on this device.')).toBeVisible()
  expect((await recordedCalls(page)).filter(({ command }) => command === 'query_storage')).toHaveLength(0)
})

for (const kind of ['local', 'Jellyfin'] as const) {
  test(`continues the chosen ${kind} order past the seed page after leaving Songs`, async ({ page }) => {
    await mockDesktop(page, { exposeSources: true })
    await page.goto('/songs/')
    const remote = kind === 'Jellyfin'
    const source = remote ? 'Fixture music' : 'On this device'
    const title = remote ? 'Track' : 'Local Song'
    const artist = remote ? 'Fixture artist' : 'Local Artist 1'
    await selectOnlySource(page, source)
    const table = page.getByRole('table', { name: 'Music library', exact: true })
    await expect(table).toHaveAttribute('aria-rowcount', remote ? '8001' : '601')
    await page.locator('.songs-table .scroll').evaluate((element) => { element.scrollTop = 99 * 30 })
    await table.getByRole('button', { name: `Play ${title} 100 by ${artist}`, exact: true }).click()
    const player = page.getByRole('region', { name: 'Now playing' })
    await expect(player.getByRole('link', { name: `${title} 100`, exact: true })).toBeVisible()
    await page.getByRole('navigation', { name: 'Primary navigation' }).getByRole('link', { name: 'Albums' }).click()
    await page.getByRole('searchbox').fill('different browse term')
    await player.getByRole('button', { name: 'Next track', exact: true }).click()
    await expect(player.getByRole('link', { name: `${title} 101`, exact: true })).toBeVisible()

    const calls = await recordedCalls(page)
    const nextPage = calls.filter(({ command, args }) => command === 'query_grouped_catalog' &&
      (args.query as { offset: number; limit: number }).offset === 100 && (args.query as { limit: number }).limit === 99)
    expect(nextPage).toHaveLength(1)
    expect(nextPage[0].args.query).toMatchObject({ q: '', view: 'tracks', sourceIds: [remote ? 'jf_aa10aa10aa10aa10_a1' : 'local'] })
    const extendsOrder = calls.filter(({ command, args }) => command === 'dispatch_playback_command' &&
      (args.request as { command: { type: string } }).command.type === 'extendContext')
    expect(extendsOrder).toHaveLength(1)
  })
}


test('combines both song catalogs in one full-height virtual table and plays in view order', async ({ page }) => {
  await mockDesktop(page, { exposeSources: true })
  await page.goto('/songs/')
  const table = page.getByRole('table', { name: 'Music library', exact: true })
  const local = page.getByRole('button', { name: 'Play Local Song 1 by Local Artist 1', exact: true })
  const remote = page.getByRole('button', { name: 'Play Track 1 by Fixture artist', exact: true })
  await expect(table.getByRole('columnheader', { name: 'Source' })).toHaveCount(0)
  await expect(local).toBeVisible()
  await expect(remote).toBeVisible()
  await table.getByRole('button', { name: 'Edit columns', exact: true }).click()
  await page.getByRole('checkbox', { name: 'Source', exact: true }).check()
  await expect(table.getByRole('columnheader', { name: 'Source' })).toHaveCount(1)
  await expect(table.getByRole('row').filter({ has: local }).getByRole('img', { name: 'On this device' })).toBeVisible()
  await expect(table.getByRole('row').filter({ has: remote }).getByRole('img', { name: 'Jellyfin' })).toBeVisible()
  await table.getByRole('button', { name: 'Edit columns', exact: true }).click()
  await expect(table).toHaveAttribute('aria-rowcount', '8601')
  await expect(page.getByRole('main').getByRole('table')).toHaveCount(1)
  const scroller = page.locator('.songs-table .scroll')
  const bottomGap = await scroller.evaluate((element) => {
    const footer = document.querySelector('.library-search-footer')!
    return footer.getBoundingClientRect().top - element.getBoundingClientRect().bottom
  })
  expect(bottomGap).toBeLessThanOrEqual(9)
  expect(await table.getByRole('row').count()).toBeLessThan(60)

  await local.click()
  const player = page.getByRole('region', { name: 'Now playing', exact: true })
  await expect(player.getByRole('link', { name: 'Local Song 1', exact: true })).toBeVisible()
  const next = player.getByRole('button', { name: 'Next track', exact: true })
  await next.click()
  await expect(player.getByRole('link', { name: 'Track 1', exact: true })).toBeVisible()
  await expect(player.getByRole('img', { name: 'Jellyfin' })).toBeVisible()
  await next.click()
  await expect(player.getByRole('link', { name: 'Local Song 2', exact: true })).toBeVisible()

  await page.keyboard.press('G')
  const selected = table.locator('[data-selected="true"]')
  await expect(selected.getByRole('button', { name: 'Play Track 8000 by Fixture artist', exact: true })).toBeInViewport()
  await page.keyboard.press('k')
  const title = selected.getByRole('button', { name: 'Play Track 7999 by Fixture artist', exact: true })
  await expect(title).toBeInViewport()
  const selection = await selected.evaluate(row => getComputedStyle(row).backgroundColor)
  const other = table.getByRole('row').filter({ has: page.getByRole('button', { name: 'Play Track 8000 by Fixture artist' }) })
  await expect(other).not.toHaveCSS('background-color', selection)
  await title.focus()
  await expect(title).toBeFocused()
  await expect(title).not.toHaveCSS('outline-style', 'none')
  await expect(selected).toHaveCSS('background-color', selection)
})
