import { expect, test } from '@playwright/test'

import { finishProviderPlaylists, finishQueueRestore, finishSourceDiscovery, mockDesktop, recordedCalls } from './fixtures'

const first = 'jf_aa10aa10aa10aa10_a1_0'
const second = 'jf_aa10aa10aa10aa10_a1_1'

test('Jellyfin playlists load independently and play and copy the same authorized occurrence order', async ({ page }) => {
  await mockDesktop(page, { exposeSources: true, mixedPlaylists: true, providerPlaylists: true, holdProviderPlaylists: true })
  await page.goto('/playlists/')
  await expect.poll(async () => (await recordedCalls(page)).some(
    ({ command, done }) => command === 'list_jellyfin_playlists' && done === undefined
  )).toBe(true)
  const index = page.getByRole('region', { name: 'Your playlists', exact: true })
  const local = index.getByRole('button', { name: 'Local only 1', exact: true })
  await local.press('Enter')
  await expect(page.getByRole('heading', { name: 'Local only', exact: true })).toBeVisible()
  await expect(page.getByText(/Loading Jellyfin playlists/)).toHaveCount(0)
  await finishProviderPlaylists(page)

  const evening = page.getByRole('button', { name: 'Evening mix', exact: true })
  const search = page.getByRole('searchbox', { name: 'Search playlists and their tracks', exact: true })
  await expect(page.getByRole('button', { name: 'Restricted mix', exact: true })).toBeVisible()
  await expect(index.getByRole('button', { name: 'Evening mix', exact: true })).toBeVisible()
  await expect(local).toBeFocused()
  await expect(local).toHaveAttribute('aria-current', 'page')
  await search.fill('evening')
  await expect(evening).toBeEnabled()
  await expect(page.getByRole('button', { name: 'Restricted mix', exact: true })).toHaveCount(0)
  await expect(page.getByRole('button', { name: 'Local only 1', exact: true })).toHaveCount(0)
  await search.fill('')
  await evening.press('Enter')
  const detail = page.getByRole('region', { name: 'Evening mix', exact: true })
  const repeated = detail.getByRole('button', { name: 'Play Track 1 by Artist 1', exact: true })
  await expect(repeated).toHaveCount(2)
  await expect(detail.getByText('Non-audio item', { exact: true })).toBeVisible()
  await expect(detail.getByText('Unavailable track', { exact: true })).toBeVisible()
  await expect(detail.getByRole('link', { name: 'Album 1', exact: true }).first())
    .toHaveAttribute('href', '/albums/view/#id=jf_aa10aa10aa10aa10_a1_ab00')

  const findTracks = detail.getByRole('searchbox', { name: 'Search tracks in this playlist' })
  await findTracks.fill('2 tra')
  await expect(detail.getByText('1 match', { exact: true })).toBeVisible()
  await expect(detail.getByRole('button', { name: 'Play Track 2 by Artist 1', exact: true })).toBeVisible()
  await findTracks.fill('Track 1')
  // Both titles start with "Track", and each entry credits "Artist 1".
  await expect(detail.getByText('3 matches', { exact: true })).toBeVisible()
  await repeated.nth(1).press('Enter')
  await expect.poll(async () => (await recordedCalls(page)).findLast(({ command, args }) =>
    command === 'dispatch_playback_command' &&
    (args.request as { command: { type: string } }).command.type === 'replaceContext'
  )?.args.request).toMatchObject({ command: { trackIds: [first, second, first], startIndex: 2 } })

  await expect(page.getByRole('region', { name: 'Now playing', exact: true }).getByRole('button', { name: 'Pause', exact: true })).toBeVisible()
  const active = detail.getByRole('row').filter({has: page.getByRole('img', {name: 'Now playing'})})
  await expect(active).toHaveCount(1)
  await expect(active).toContainText('Track 1')
  await expect(detail.getByRole('row').filter({has: page.getByRole('button', {name: 'Play Track 1 by Artist 1'})}).last()).toHaveAttribute('data-playing', 'true')
  const copy = detail.getByRole('button', { name: 'Make a local copy', exact: true })
  await copy.click()
  const form = detail.getByRole('form', { name: 'Copy playlist to Jukebox' })
  await expect(form.getByText('Copy 3 tracks in playlist order and skip 2 unavailable or non-audio items.')).toBeVisible()
  const name = form.getByRole('textbox', { name: 'Playlist name', exact: true })
  await expect(name).toBeFocused()
  await form.getByRole('button', { name: 'Cancel', exact: true }).press('Enter')
  await expect(copy).toBeFocused()
  await expect(form).toHaveCount(0)
  await copy.press('Enter')
  await name.fill('Evening copy')
  await form.getByRole('button', { name: 'Create copy', exact: true }).click()
  await expect(page.getByRole('heading', { name: 'Evening copy', exact: true })).toBeVisible()
  await expect(page.getByText('Copied 3 tracks from Jellyfin.', { exact: true })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Play Track 1 by Artist 1', exact: true })).toHaveCount(2)
  const calls = await recordedCalls(page)
  expect(calls.filter(({ command }) => command === 'get_jellyfin_playlist_page')).toHaveLength(1)
  expect(calls.filter(({ command }) => command === 'get_jellyfin_playlist')).toHaveLength(0)
  expect(calls.filter(({ command }) => command === 'copy_jellyfin_playlist').map(({ args }) => args)).toEqual([{
    id: 'jfp_aa10aa10aa10aa10_e1', name: 'Evening copy', revision: 'fixture-playlist-revision',
  }])
})

test('denial leaves Jellyfin connected and a changed copy can be reviewed again', async ({ page }) => {
  await mockDesktop(page, { exposeSources: true, mixedPlaylists: true, providerPlaylists: true, changeProviderPlaylistOnCopy: true })
  await page.goto('/playlists/')
  await page.getByRole('button', { name: 'Restricted mix', exact: true }).click()
  await expect(page.getByRole('alert').filter({ hasText: 'Your Jellyfin account cannot access this playlist.' })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Local only 1', exact: true })).toBeEnabled()

  await page.getByRole('button', { name: 'Evening mix', exact: true }).click()
  await page.getByRole('button', { name: 'Make a local copy', exact: true }).click()
  const form = page.getByRole('form', { name: 'Copy playlist to Jukebox' })
  await form.getByRole('textbox', { name: 'Playlist name' }).fill('Conflicting copy')
  await form.getByRole('button', { name: 'Create copy', exact: true }).click()
  await expect(form.getByRole('alert')).toHaveText('The Jellyfin playlist changed. Reload it before copying.')
  await expect(page.getByRole('button', { name: 'Conflicting copy 3', exact: true })).toHaveCount(0)
  expect((await recordedCalls(page)).filter(({ command }) => command === 'jellyfin_disconnect')).toHaveLength(0)
  await page.getByRole('button', { name: 'Refresh playlists', exact: true }).click()
  await expect(form).toHaveCount(0)
  await expect(page.getByRole('button', { name: 'Make a local copy', exact: true })).toBeEnabled()
  await expect(page.getByText('Jellyfin · Read-only', { exact: true })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Edit playlist', exact: true })).toHaveCount(0)
})

test('an empty account settles once across visits and explicit refresh reads it again', async ({ page }) => {
  await mockDesktop(page, { exposeSources: true, holdProviderPlaylists: true })
  await page.goto('/playlists/')
  const index = page.getByRole('region', { name: 'Your playlists', exact: true })
  const empty = index.getByText('Create a playlist to collect tracks for later.')
  await expect(index.getByRole('status')).toHaveText('Loading playlists…')
  await expect(empty).toHaveCount(0)
  await expect(page.getByText(/Loading Jellyfin playlists/)).toHaveCount(0)
  await finishProviderPlaylists(page)
  await expect(empty).toBeVisible()
  const nav = page.getByRole('navigation', { name: 'Primary navigation' })
  await nav.getByRole('link', { name: 'Albums', exact: true }).click()
  await expect(index).toHaveCount(0)
  await nav.getByRole('link', { name: 'Playlists', exact: true }).click()
  await expect(empty).toBeVisible()
  const reads = async () =>
    (await recordedCalls(page)).filter(({ command }) => command === 'list_jellyfin_playlists').length
  expect(await reads()).toBe(1)
  await page.getByRole('button', { name: 'Refresh playlists', exact: true }).click()
  await expect.poll(reads).toBe(2)
  const directories = (await recordedCalls(page)).filter(({ command }) => command === 'list_jellyfin_playlists')
  expect(directories.map(({ args }) => args.query)).toEqual([{}, { refresh: true }])
  await expect(empty).toBeVisible()
})

test('a slow account restore identifies the connection wait and resumes without another click', async ({ page }) => {
  await mockDesktop(page, { exposeSources: true, holdFirstSourceQuery: true, mixedPlaylists: true, providerPlaylists: true })
  await page.goto('/playlists/')
  const index = page.getByRole('region', { name: 'Your playlists', exact: true })
  await expect(index.getByRole('button', { name: 'Local only 1' })).toBeEnabled()
  await expect(index.getByRole('link', { name: 'Connection settings' })).toHaveAttribute('href', '/settings/library/#jellyfin-heading')
  await expect(index.getByRole('status')).toContainText('Check for a system sign-in prompt')
  await index.getByRole('button', { name: 'Refresh playlists' }).click()
  await expect(index.getByText('Playlists refreshed')).toHaveCount(0)
  expect((await recordedCalls(page)).filter(({ command }) => command === 'list_jellyfin_playlists')).toHaveLength(0)
  await finishSourceDiscovery(page)
  await expect(index.getByRole('button', { name: 'Evening mix' })).toBeVisible()
  await expect(index.getByRole('link', { name: 'Connection settings' })).toHaveCount(0)
})

test('refresh joins a pending discovery and verified rows stay usable until a retry finishes', async ({ page }) => {
  await mockDesktop(page, { exposeSources: true, providerPlaylists: true, holdProviderPlaylists: true, partialProviderListOnce: true })
  await page.goto('/playlists/')
  const index = page.getByRole('region', { name: 'Your playlists', exact: true })
  const refresh = index.getByRole('button', { name: 'Refresh playlists', exact: true })
  const reads = async () => (await recordedCalls(page)).filter(({ command }) => command === 'list_jellyfin_playlists').length
  await expect(index.getByRole('status')).toHaveText('Loading playlists…')
  await refresh.click()
  await expect(refresh).toBeDisabled()
  await expect(index.getByText('Refreshing playlists…')).toBeVisible()
  await expect(index.getByText('Loading playlists…')).toHaveCount(0)
  await finishProviderPlaylists(page)
  await expect(refresh).toBeEnabled()
  await expect(index.getByRole('alert')).toHaveText('Some Jellyfin playlists could not be checked. Try again.')
  await expect(index.getByRole('button', { name: 'Evening mix', exact: true })).toBeEnabled()
  expect(await reads()).toBe(1)
  await index.getByRole('button', { name: 'Retry Jellyfin' }).click()
  await expect(index.getByRole('button', { name: 'Restricted mix', exact: true })).toBeVisible()
  await expect(index.getByRole('alert')).toHaveCount(0)
  expect(await reads()).toBe(2)
})

test('a slow earlier search cannot replace a newer playlist result and a failed source can retry', async ({ page }) => {
  await mockDesktop(page, {
    exposeSources: true,
    providerPlaylists: true,
    mixedPlaylists: true,
    holdProviderPlaylists: true,
    failProviderListOnce: true,
  })
  await page.goto('/playlists/')
  const index = page.getByRole('region', { name: 'Your playlists', exact: true })
  await expect(index.getByRole('button', { name: 'Local only 1' })).toBeVisible()
  await page.getByRole('searchbox', { name: 'Search playlists and their tracks' }).fill('evening')
  await expect.poll(async () => (await recordedCalls(page)).some(
    ({ command, args }) => command === 'list_playlists' && (args.query as { q?: string }).q === 'evening'
  )).toBe(true)
  await finishProviderPlaylists(page)
  await expect(index.getByRole('alert')).toContainText('Jellyfin playlists are unavailable.')
  await index.getByRole('button', { name: 'Retry Jellyfin' }).click()
  await expect(index.getByRole('button', { name: 'Evening mix', exact: true })).toBeVisible()
  await expect
    .poll(
      async () =>
        (await recordedCalls(page)).filter(({ command }) => command === 'list_jellyfin_playlists').length
    )
    .toBe(2)
  await expect(index.getByRole('button', { name: 'Restricted mix', exact: true })).toHaveCount(0)
  await expect(index.getByRole('button', { name: 'Your playlists', exact: true })).toBeVisible()
  await expect(page.getByLabel('Playlists tools').getByText('1 playlist', { exact: true })).toBeVisible()
})

test('only the latest playlist selection starts when queue restoration finishes', async ({ page }) => {
  await mockDesktop(page, {
    exposeSources: true, mixedPlaylists: true, providerPlaylists: true, holdQueueRestore: true,
  })
  await page.goto('/playlists/')
  await page.getByRole('button', { name: 'Evening mix', exact: true }).press('Enter')
  const detail = page.getByRole('region', { name: 'Evening mix', exact: true })
  const waiting = async () => (await recordedCalls(page)).filter(
    ({ command, args }) => command === 'record_playback_client_event' && args.event === 'controller_unavailable'
  ).length
  await detail.getByRole('button', { name: 'Play Track 1 by Artist 1' }).first().press('Enter')
  await expect.poll(waiting).toBe(1)
  await detail.getByRole('button', { name: 'Play Track 2 by Artist 1' }).press('Enter')
  await expect.poll(waiting).toBe(2)
  await finishQueueRestore(page)
  await expect(detail.locator('[data-playing="true"]')).toContainText('Track 2')
  const plays = (await recordedCalls(page)).filter(({ command, args }) =>
    command === 'dispatch_playback_command' &&
    (args.request as { command: { type: string } }).command.type === 'replaceContext'
  )
  expect(plays).toHaveLength(1)
})

test('edits an original in place and preserves the selected occurrence and authored order', async ({ page }) => {
  await mockDesktop(page, {
    exposeSources: true,
    mixedPlaylists: true,
    providerPlaylists: true,
    editableProviderPlaylist: true,
  })
  await page.goto('/playlists/')
  await page.getByRole('button', { name: 'Evening mix', exact: true }).press('Enter')
  const detail = page.getByRole('region', { name: 'Evening mix', exact: true })
  await detail.getByRole('button', { name: 'Play Track 2 by Artist 1', exact: true }).press('Enter')
  await expect(detail.locator('[data-playing="true"]')).toContainText('Track 2')
  await detail.getByRole('button', { name: 'Edit playlist', exact: true }).press('Enter')
  const add = detail.getByRole('button', { name: 'Add current track' })
  await expect(add).toBeDisabled()
  await expect(add).toHaveAttribute('title', 'This track is already in the playlist.')
  await detail.getByRole('button', { name: 'Move Track 1 up', exact: true }).last().press('Enter')
  await expect(detail.getByRole('status')).toHaveText('Saved on Jellyfin.')
  const remove = detail.getByRole('button', { name: 'Remove Track 2 from Evening mix', exact: true })
  await expect(remove).toBeEnabled()
  await remove.press('Enter')
  await expect(detail.getByRole('button', { name: 'Play Track 2 by Artist 1', exact: true })).toHaveCount(0)
  await expect(add).toBeEnabled()
  await add.press('Enter')
  await expect(detail.getByRole('button', { name: 'Play Track 2 by Artist 1', exact: true })).toBeVisible()
  const rename = detail.getByRole('form', { name: 'Rename Jellyfin playlist' })
  await rename.getByRole('textbox', { name: 'Playlist name' }).fill('Evening original')
  await rename.getByRole('button', { name: 'Save name' }).press('Enter')
  await expect(page.getByRole('heading', { name: 'Evening original', exact: true })).toBeVisible()
  await expect(
    page
      .getByRole('region', { name: 'Your playlists', exact: true })
      .getByRole('button', { name: 'Evening original', exact: true })
  ).toHaveAttribute('aria-current', 'page')
  const calls = await recordedCalls(page)
  expect(calls.filter(({ command }) => command === 'edit_jellyfin_playlist').map(({ args }) => args.edit)).toEqual([
    { kind: 'move', entryId: '104', direction: 'up' },
    { kind: 'remove', entryId: '103' },
    { kind: 'add', trackId: second },
    { kind: 'rename', name: 'Evening original', previousName: 'Evening mix' },
  ])
  expect(calls.filter(({ command }) => command === 'copy_jellyfin_playlist')).toHaveLength(0)
})

test('a lost edit acknowledgement requires a reload and never repeats a removal', async ({ page }) => {
  await mockDesktop(page, {
    exposeSources: true,
    providerPlaylists: true,
    editableProviderPlaylist: true,
    loseProviderEditResponseOnce: true,
  })
  await page.goto('/playlists/')
  await page.getByRole('button', { name: 'Evening mix', exact: true }).click()
  const detail = page.getByRole('region', { name: 'Evening mix', exact: true })
  const edit = detail.getByRole('button', { name: 'Edit playlist', exact: true })
  await edit.click()
  const remove = detail.getByRole('button', { name: 'Remove Track 2 from Evening mix' })
  await remove.click()
  await expect(detail.getByRole('alert')).toContainText('Reload the playlist')
  await expect(remove).toBeDisabled()
  await page.getByRole('button', { name: 'Refresh playlists' }).click()
  await expect(edit).toBeEnabled()
  await expect(detail.getByRole('button', { name: 'Play Track 2 by Artist 1' })).toHaveCount(0)
  const writes = (await recordedCalls(page)).filter(({ command }) => command === 'edit_jellyfin_playlist')
  expect(writes).toHaveLength(1)
})

test('large playlists open and revisit by viewport, then search the entire order on demand', async ({ page }) => {
  await mockDesktop(page, { exposeSources: true, providerPlaylists: true, providerPlaylistSize: 1024 })
  await page.goto('/playlists/')
  const open = page.getByRole('button', { name: 'Evening mix', exact: true })
  const detail = page.getByRole('region', { name: 'Evening mix', exact: true })
  const table = detail.getByRole('table')
  const windows = async () => (await recordedCalls(page)).filter(({ command }) => command === 'get_jellyfin_playlist_page')
  const snapshots = async () => (await recordedCalls(page)).filter(({ command }) => command === 'get_jellyfin_playlist')
  await open.click()
  await expect(detail.getByText('1,024 entries', { exact: true })).toBeVisible()
  await expect(table.getByRole('button', { name: 'Play Entry 1 by Artist 1', exact: true })).toBeVisible()
  expect((await windows()).every(({ args }) => args.limit === 32 && Number(args.offset) < 64)).toBe(true)
  expect(await snapshots()).toHaveLength(0)
  await expect(detail.getByText('Jellyfin · Read-only', { exact: true })).toBeVisible()
  await expect(detail.getByRole('button', { name: 'Check editing access' })).toHaveCount(0)
  await table.getByRole('button', { name: 'Play Entry 7 by Artist 1', exact: true }).click()
  const context = async () => (await recordedCalls(page)).findLast(({command,args}) =>
    command === 'dispatch_playback_command' && (args.request as {command:{type:string}}).command.type === 'replaceContext'
  )?.args.request
  await expect.poll(context).toMatchObject({ command: { startIndex: 6 } })
  expect(((await context()) as {command:{trackIds:string[]}}).command.trackIds).toHaveLength(1024)
  expect(await snapshots()).toHaveLength(0)
  await detail.locator('.songs-table .scroll').evaluate((el) => { el.scrollTop = el.scrollHeight })
  const lastTrack = table.getByRole('button', { name: 'Play Entry 1024 by Artist 1', exact: true })
  await expect(lastTrack).toBeInViewport()
  expect(await table.getByRole('row').count()).toBeLessThan(100)
  const trackReads = async () => (await recordedCalls(page)).filter(({ command }) => command === 'get_jellyfin_playlist_tracks')
  const readsAtEnd = await trackReads()
  expect(readsAtEnd.length).toBeGreaterThan(0)
  expect(readsAtEnd.every(({ args }) => (args.trackIds as string[]).length <= 32)).toBe(true)
  expect(await windows()).toHaveLength(1)
  await lastTrack.click()
  await expect.poll(context).toMatchObject({ command: { startIndex: 1023 } })
  expect(await snapshots()).toHaveLength(0)
  await detail.locator('.songs-table .scroll').evaluate((el) => { el.scrollTop = 0 })
  await expect(table.getByRole('button', { name: 'Play Entry 1 by Artist 1', exact: true })).toBeVisible()
  await detail.locator('.songs-table .scroll').evaluate((el) => { el.scrollTop = el.scrollHeight })
  await expect(lastTrack).toBeInViewport()
  expect(await trackReads()).toHaveLength(readsAtEnd.length)
  await page.getByRole('button', { name: 'Favorites', exact: true }).click()
  const beforeReturn = (await windows()).length
  await open.click()
  await expect(table.getByRole('button', { name: 'Play Entry 1 by Artist 1', exact: true })).toBeVisible()
  expect(await windows()).toHaveLength(beforeReturn)
  expect(await snapshots()).toHaveLength(0)
  const search = detail.getByRole('searchbox')
  await search.fill('Entry 617')
  await expect(table.getByRole('button', { name: 'Play Entry 617 by Artist 1', exact: true })).toBeVisible()
  await expect(detail.getByText('1 match', { exact: true })).toBeVisible()
  await search.fill('Entry 618')
  const match = table.getByRole('button', { name: 'Play Entry 618 by Artist 1', exact: true })
  await match.click()
  await expect.poll(context).toMatchObject({ command: { startIndex: 617 } })
  expect(await snapshots()).toHaveLength(0)
  const lookups = (await recordedCalls(page)).filter(({ command }) => command === 'search_jellyfin_playlist_contents')
  expect(lookups.map(({ args }) => args.q)).toEqual(['Entry 617', 'Entry 618'])
  expect(
    (await trackReads()).slice(readsAtEnd.length).every(({ args }) => (args.trackIds as string[]).length <= 32)
  ).toBe(true)
})

test('a cold playlist search includes its loaded rows and expands the result when the index is ready', async ({ page }) => {
  await mockDesktop(page, { exposeSources: true, providerPlaylists: true, providerPlaylistSize: 1024, partialPlaylistSearchOnce: true })
  await page.goto('/playlists/')
  await page.getByRole('button', { name: 'Evening mix', exact: true }).click()
  const detail = page.getByRole('region', { name: 'Evening mix', exact: true })
  await expect(detail.getByRole('button', { name: 'Play Entry 1 by Artist 1', exact: true })).toBeVisible()
  await detail.getByRole('searchbox').fill('Artist 1')
  await expect(detail.getByRole('alert')).toContainText('Some playlist tracks could not be searched.')
  await expect(detail.getByRole('button', { name: 'Play Entry 1 by Artist 1', exact: true })).toBeVisible()
  await detail.getByRole('button', { name: 'Retry search' }).click()
  await expect(detail.getByText('1,024 matches', { exact: true })).toBeVisible()
  await expect(detail.getByRole('alert')).toHaveCount(0)
  expect((await recordedCalls(page)).filter(({ command }) => command === 'get_jellyfin_playlist')).toHaveLength(0)
})

test('a failed window offers a scoped retry and leaves the loaded playlist usable', async ({ page }) => {
  await mockDesktop(page, { exposeSources: true, providerPlaylists: true, providerPlaylistSize: 1024, failPlaylistTrackLookupOnce: true })
  await page.goto('/playlists/')
  await page.getByRole('button', { name: 'Evening mix', exact: true }).click()
  const detail = page.getByRole('region', { name: 'Evening mix', exact: true })
  const table = detail.getByRole('table')
  await expect(table.getByRole('button', { name: 'Play Entry 1 by Artist 1', exact: true })).toBeVisible()
  await detail.locator('.songs-table .scroll').evaluate(el => { el.scrollTop = el.scrollHeight })
  await expect(detail.getByRole('alert')).toContainText('load these tracks')
  await detail.getByRole('button', { name: 'Retry tracks' }).click()
  const lastTrack = table.getByRole('button', { name: 'Play Entry 1024 by Artist 1', exact: true })
  await expect(lastTrack).toBeInViewport()
  expect(await table.getByRole('row').count()).toBeLessThan(100)
  await expect(detail.getByRole('alert')).toHaveCount(0)
  expect((await recordedCalls(page)).filter(({command}) => command === 'get_jellyfin_playlist_page')).toHaveLength(1)
})

test('a permission failure can retry independently of tracks and playback', async ({ page }) => {
  await mockDesktop(page, {exposeSources: true, providerPlaylists: true, providerPlaylistSize: 1024, editableProviderPlaylist: true, failPlaylistPermissionOnce: true})
  await page.goto('/playlists/')
  await page.getByRole('button', { name: 'Evening mix', exact: true }).click()
  const detail = page.getByRole('region', { name: 'Evening mix', exact: true })
  await expect(detail.getByRole('button', { name: 'Play Entry 1 by Artist 1', exact: true })).toBeEnabled()
  await detail.getByRole('button', { name: 'Retry permissions' }).click()
  await expect(detail.getByRole('button', { name: 'Edit playlist', exact: true })).toBeEnabled()
  const calls = await recordedCalls(page)
  expect(calls.filter(({command}) => command === 'get_jellyfin_playlist_edit_access')).toHaveLength(2)
  expect(calls.filter(({command}) => command === 'get_jellyfin_playlist_page')).toHaveLength(1)
  expect(calls.filter(({command}) => command === 'get_jellyfin_playlist')).toHaveLength(0)
})
