import { expect, test } from '@playwright/test'

import { finishCatalogRefresh, mockDesktop, recordedCalls } from './fixtures'

test('refreshes the Jellyfin index from Library settings', async ({ page }) => {
  await mockDesktop(page, { exposeSources: true, holdCatalogRefresh: true })
  await page.goto('/settings/library/')
  const refresh = page.getByRole('button', { name: 'Refresh Jellyfin index', exact: true })
  await expect(refresh).toHaveCount(1)
  await refresh.click()
  await expect(refresh).toBeDisabled()
  await expect(page.getByText('Refreshing the Jellyfin search index…')).toBeVisible()
  await finishCatalogRefresh(page)
  await expect(page.getByText('Jellyfin search index ready.')).toBeVisible()
  await expect(refresh).toBeEnabled()
  expect((await recordedCalls(page)).filter(({ command }) => command === 'jellyfin_refresh_catalog')).toHaveLength(1)
  await page.getByRole('link', { name: 'Browse albums', exact: true }).click()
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
