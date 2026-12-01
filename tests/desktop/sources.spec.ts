import { expect, test } from '@playwright/test'

import { finishSourceAlbums, mockDesktop, recordedCalls } from './fixtures'

test('keeps local albums usable during remote loading and changes scope without changing playback', async ({ page }) => {
  await mockDesktop(page, { exposeSources: true, holdSourceAlbums: true })
  await page.goto('/albums/')
  const local = page.getByRole('region', { name: 'On this device' })
  const remote = page.getByRole('region', { name: 'Fixture music' })
  await expect(local.getByRole('link', { name: 'Open album Local Album 1', exact: true })).toBeVisible()

  const pendingRemote = async () => (await recordedCalls(page)).find((call) =>
    call.command === 'jellyfin_query' && Boolean((call.args.query as { sourceId?: string }).sourceId))
  await expect.poll(async () => Boolean(await pendingRemote())).toBe(true)
  expect((await pendingRemote())?.done).toBeUndefined()
  expect((await recordedCalls(page)).filter((call) => call.command === 'query_albums')).toHaveLength(1)

  await finishSourceAlbums(page)
  await expect(remote.getByRole('link', { name: 'Open album Album 1', exact: true })).toBeVisible()
  await expect(remote.getByRole('heading', { name: 'Fixture music', exact: true })).toBeInViewport()
  await remote.getByRole('button', { name: /Play Album 1 by/ }).click()
  const player = page.getByRole('region', { name: 'Now playing' })
  await expect(player.getByRole('button', { name: 'Pause', exact: true })).toBeVisible()

  const trigger = page.getByLabel('Sources, All sources', { exact: true })
  await trigger.press('Enter')
  const jellyfin = page.getByRole('checkbox', { name: 'Fixture music' })
  const onDevice = page.getByRole('checkbox', { name: 'On this device' })
  await expect(jellyfin).toBeVisible()
  await onDevice.press('Space')
  await expect(local.getByRole('link', { name: 'Open album Local Album 1', exact: true })).toBeVisible()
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
  await expect(remote.getByRole('link', { name: 'Open album Live Album 1', exact: true })).toBeVisible()
  expect(page.url()).toContain('/albums/')
  await expect.poll(async () => (await recordedCalls(page)).some(
    ({ command, args }) => command === 'query_albums' && (args.query as { q: string }).q === 'Live'
  )).toBe(true)

  await page.reload()
  await expect(selected).toBeVisible()
  await expect.poll(async () => Boolean(await pendingRemote())).toBe(true)
  await finishSourceAlbums(page)
  await expect(remote.getByRole('link', { name: 'Open album Album 1', exact: true })).toBeVisible()
})
