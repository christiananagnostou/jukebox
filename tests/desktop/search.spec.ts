import { expect, test } from '@playwright/test'

import { finishCatalogRefresh, finishSourceQuery, mockDesktop, recordedCalls } from './fixtures'

test('refreshes the Jellyfin index from Jellyfin settings', async ({ page }) => {
  await mockDesktop(page, { exposeSources: true, holdCatalogRefresh: true })
  await page.goto('/settings/jellyfin/')
  const refresh = page.getByRole('button', { name: 'Refresh Jellyfin index', exact: true })
  await expect(refresh).toHaveCount(1)
  await refresh.click()
  await expect(refresh).toBeDisabled()
  await expect(page.getByText('Refreshing the Jellyfin search index…')).toBeVisible()
  await finishCatalogRefresh(page)
  await expect(page.getByText('Jellyfin search index ready.')).toBeVisible()
  await expect(refresh).toBeEnabled()
  expect((await recordedCalls(page)).filter(({ command }) => command === 'jellyfin_refresh_catalog')).toHaveLength(1)
  await page.getByRole('navigation', { name: 'Primary navigation' }).getByRole('link', { name: 'Albums', exact: true }).click()
  await expect(refresh).toHaveCount(0)
})

test('a spaced artist prefix finds songs, albums and artists from both sources', async ({ page }) => {
  await mockDesktop(page, { exposeSources: true, searchMetadata: true })
  await page.goto('/songs/')
  const nav = page.getByRole('navigation', { name: 'Primary navigation' })
  const main = page.getByRole('main')
  const search = page.getByRole('searchbox', { name: 'Search your music library' })
  const table = main.getByRole('table', { name: 'Music library' })
  const headerCount = (title: string) => main.getByLabel(`${title} tools`, { exact: true }).locator('.page-toolbar-count')
  await expect(table).toHaveAttribute('aria-rowcount', '9')
  await expect(headerCount('Songs')).toHaveText('8 songs')

  const rawTerm = '  Alina   V  '
  await page.keyboard.press('/')
  await expect(search).toBeFocused()
  await search.fill(rawTerm)
  await expect(table).toHaveAttribute('aria-rowcount', '7')
  await expect(headerCount('Songs')).toHaveText('6 songs')
  for (const title of ['Forest Echo', 'Amber Light', 'Drift', 'Harbor Light', 'Slow Tide']) {
    await expect(table.getByRole('button', { name: `Play ${title} by Alina Verdan` })).toBeVisible()
  }
  await expect(table.getByRole('button', { name: 'Play Alina Verse by Guest Ensemble' })).toBeVisible()
  for (const unrelated of ['Parking Lot', 'River Stones']) {
    await expect(table.getByRole('button', { name: new RegExp(unrelated) })).toHaveCount(0)
  }
  await expect.poll(async () => {
    const calls = await recordedCalls(page)
    return calls.filter(({ command, args }) => {
      const query = args.query as { q?: string; sourceIds: string[] } | undefined
      return command === 'query_grouped_catalog' && query?.q === 'Alina V' && query.sourceIds.length === 2
    }).length
  }).toBe(1)

  await nav.getByRole('link', { name: 'Albums', exact: true }).click()
  await expect(search).toHaveValue(rawTerm)
  await expect(headerCount('Albums')).toHaveText('3 albums')
  for (const title of ['First Light', 'Night Sky', 'Coast']) {
    await expect(main.getByRole('link', { name: `Open album ${title}`, exact: true })).toBeVisible()
  }
  await expect(main.getByRole('link', { name: 'Open album Ocean', exact: true })).toHaveCount(0)

  await nav.getByRole('link', { name: 'Artists', exact: true }).click()
  await expect(search).toHaveValue(rawTerm)
  await expect(headerCount('Artists')).toHaveText('2 artists')
  const artist = main.getByRole('link', { name: 'Open artist Alina Verdan', exact: true })
  await expect(artist).toHaveCount(2)
  // These credits share a name. The fixture has no shared edition to corroborate a match.
  await expect(artist.getByRole('img')).toHaveCount(0)

  await nav.getByRole('link', { name: 'Songs', exact: true }).click()
  await search.fill('alina verdan')
  await expect(table).toHaveAttribute('aria-rowcount', '6')
  await expect(table.getByRole('button', { name: 'Play Harbor Light by Alina Verdan' })).toBeVisible()
  await expect(table.getByRole('button', { name: 'Play Alina Verse by Guest Ensemble' })).toHaveCount(0)
  await search.fill('no such artist')
  await expect(table).toHaveAttribute('aria-rowcount', '1')
  await expect(headerCount('Songs')).toHaveText('0 songs')
  await expect(main.getByText('No songs match your search.')).toBeVisible()
  await search.press('Escape')
  await expect(table).toHaveAttribute('aria-rowcount', '9')
  await expect(headerCount('Songs')).toHaveText('8 songs')
})

test('library terms survive drill-down, Back, folders and playlist discovery; a playlist filter stays inside the playlist', async ({
  page,
}) => {
  await mockDesktop(page, { exposeSources: true, searchMetadata: true, providerPlaylists: true, mixedPlaylists: true })
  await page.goto('/artists/')
  const nav = page.getByRole('navigation', { name: 'Primary navigation' })
  const library = page.getByRole('searchbox', { name: 'Search your music library' })
  await library.fill('Alina V')
  const artist = page.getByRole('link', { name: 'Open artist Alina Verdan', exact: true }).first()
  await artist.click()
  await expect(library).toHaveValue('')
  await page.getByRole('button', { name: 'Back', exact: true }).click()
  await expect(library).toHaveValue('Alina V')
  await expect(artist).toBeFocused()
  await nav.getByRole('link', { name: 'Folders', exact: true }).click()
  await expect(library).toHaveValue('Alina V')
  await library.fill('Harbor Light')
  await expect(page.getByText('No tracks on this device match “Harbor Light”.')).toBeVisible()
  await page.getByRole('link', { name: 'View songs', exact: true }).click()
  await expect(page.getByRole('button', { name: 'Play Harbor Light by Alina Verdan' })).toBeVisible()
  await library.fill('Artist 1')
  await nav.getByRole('link', { name: 'Playlists', exact: true }).click()
  const list = page.getByRole('searchbox', { name: 'Search playlists and their tracks' })
  await expect(list).toHaveValue('Artist 1')
  const evening = page.getByRole('button', { name: 'Evening mix 3 matching tracks', exact: true })
  await expect(evening.locator('.playlist-row-name')).toHaveAttribute('title', 'Evening mix')
  await expect(evening.getByTitle('3 matching tracks')).toBeVisible()
  await expect(evening.locator('.playlist-row-count [aria-hidden="true"]').last()).toHaveText('3')
  await expect(evening.locator('[data-source="jellyfin"]')).toBeVisible()
  await expect(page.getByRole('button', { name: /Late shift .*matching tracks/ })).toBeVisible()
  await expect(page.getByRole('button', { name: /Favorites .*matching tracks/ })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Most Played', exact: true })).toHaveCount(0)
  await expect(page.getByLabel('Playlists tools', { exact: true }).locator('.page-toolbar-count')).toHaveText('3 playlists')
  await evening.click()
  const detail = page.getByRole('region', { name: 'Evening mix', exact: true })
  const within = detail.getByRole('searchbox')
  await expect(within).toHaveValue('')
  await expect(detail.getByText('5 entries', { exact: true })).toBeVisible()
  await detail.getByRole('button', { name: 'Find “Artist 1” in this playlist' }).click()
  await expect(detail.getByText('3 matches', { exact: true })).toBeVisible()
  await page.keyboard.press('/')
  await expect(within).toBeFocused()
  await within.press('Escape')
  await expect(detail.getByText('5 entries', { exact: true })).toBeVisible()
  await within.fill('Artist 1')
  await expect(detail.getByText('3 matches', { exact: true })).toBeVisible()
  await page.getByRole('button', { name: 'Back', exact: true }).click()
  await expect(list).toHaveValue('Artist 1')
  await expect(evening).toBeFocused()
  await page.getByRole('button', { name: 'Forward', exact: true }).click()
  await expect(within).toHaveValue('Artist 1')
  await expect(detail.getByText('3 matches', { exact: true })).toBeVisible()
  await nav.getByRole('link', { name: 'Albums', exact: true }).click()
  await expect(library).toHaveValue('Artist 1')
})

test('revisiting a library search revalidates grouped pages and reuses Jellyfin playlist discovery and matches', async ({
  page,
}) => {
  await mockDesktop(page, { exposeSources: true, searchMetadata: true, providerPlaylists: true, mixedPlaylists: true })
  await page.goto('/songs/')
  const nav = page.getByRole('navigation', { name: 'Primary navigation' })
  const main = page.getByRole('main')
  const counts = { Songs: '6 songs', Albums: '3 albums', Artists: '2 artists', Playlists: '0 playlists' } as const
  const library = main.getByRole('searchbox').first()
  await expect(main.locator('.page-toolbar-count')).toHaveText('8 songs')
  await library.fill('Alina V')
  await expect(main.locator('.page-toolbar-count')).toHaveText(counts.Songs)
  for (const name of ['Albums', 'Artists', 'Playlists', 'Songs', 'Albums', 'Artists', 'Playlists'] as const) {
    await nav.getByRole('link', { name, exact: true }).click()
    await expect(main.locator('.page-toolbar-count')).toHaveText(counts[name])
    await expect(library).toHaveAttribute('aria-busy', 'false')
    await expect(library).toHaveValue('Alina V')
  }
  const calls = await recordedCalls(page)
  const windows = calls.filter(
    ({ command, args }) => command === 'query_grouped_catalog' && (args.query as { q: string }).q === 'Alina V'
  )
  expect(windows.map(({ args }) => args.knownRevision !== undefined)).toEqual([false, false, false, true, true, true])
  expect(windows.slice(3).map(({ bytes }) => bytes)).toEqual([4, 4, 4])
  for (const command of ['list_jellyfin_playlists', 'search_jellyfin_playlist_contents']) {
    expect(calls.filter((call) => call.command === command)).toHaveLength(1)
  }
})

test('slow search uses the fixed magnifier slot, publishes current local matches and ignores an older reply', async ({
  page,
}) => {
  await mockDesktop(page, { exposeSources: true, searchMetadata: true, holdSearchTerm: 'Alina V' })
  await page.goto('/songs/')
  const main = page.getByRole('main')
  const field = main.getByRole('searchbox')
  await expect(main.locator('.page-toolbar-count')).toHaveText('8 songs')
  await expect(field).toHaveAttribute('aria-busy', 'false')
  const icon = main.locator('.library-search-field > svg')
  await field.fill('Harbor Light')
  await expect(main.locator('.page-toolbar-count')).toHaveText('1 song')
  const before = await Promise.all([icon.boundingBox(), field.boundingBox()])
  await field.fill('Alina V')
  await expect(icon.locator('.search-spinner')).toBeVisible()
  await expect(field).toHaveAttribute('aria-busy', 'true')
  await expect(main.getByRole('button', { name: 'Play Forest Echo by Alina Verdan' })).toBeVisible()
  await expect(main.getByRole('button', { name: 'Play Harbor Light by Alina Verdan' })).toHaveCount(0)
  expect(await Promise.all([icon.boundingBox(), field.boundingBox()])).toEqual(before)
  await expect(main.getByRole('button', { name: 'Clear library search' })).toBeEnabled()
  await field.fill('River Stones')
  await expect(main.getByRole('button', { name: /Play River Stones/ })).toBeVisible()
  await finishSourceQuery(page)
  await expect(field).toHaveAttribute('aria-busy', 'false')
  await expect(icon.locator('.search-spinner')).toBeHidden()
  await expect(main.locator('.page-toolbar-count')).toHaveText('1 song')
  await expect(main.getByRole('button', { name: /Play Forest Echo/ })).toHaveCount(0)
  expect(await Promise.all([icon.boundingBox(), field.boundingBox()])).toEqual(before)
})
