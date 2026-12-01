import { expect, test } from '@playwright/test'

import { finishProviderPlaylists, mockDesktop, recordedCalls } from './fixtures'

const first = 'jf_aa10aa10aa10aa10_a1_0'
const second = 'jf_aa10aa10aa10aa10_a1_1'

test('Jellyfin playlists load independently and play and copy the same authorized occurrence order', async ({ page }) => {
  await mockDesktop(page, { exposeSources: true, mixedPlaylists: true, providerPlaylists: true, holdProviderPlaylists: true })
  await page.goto('/playlists/')
  await expect.poll(async () => (await recordedCalls(page)).some(
    ({ command, done }) => command === 'list_jellyfin_playlists' && done === undefined
  )).toBe(true)
  await expect(page.getByRole('button', { name: 'Local only 1', exact: true })).toBeEnabled()
  await finishProviderPlaylists(page)

  const evening = page.getByRole('button', { name: 'Evening mix', exact: true })
  const search = page.getByRole('searchbox', { name: 'Search playlist names', exact: true })
  await expect(page.getByRole('button', { name: 'Restricted mix', exact: true })).toBeVisible()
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

  await detail.getByRole('searchbox', { name: 'Search tracks in this playlist' }).fill('Track 1')
  await expect(detail.getByText('2 matches', { exact: true })).toBeVisible()
  await repeated.nth(1).press('Enter')
  await expect.poll(async () => (await recordedCalls(page)).findLast(({ command, args }) =>
    command === 'dispatch_playback_command' &&
    (args.request as { command: { type: string } }).command.type === 'replaceContext'
  )?.args.request).toMatchObject({ command: { trackIds: [first, second, first], startIndex: 2 } })

  await expect(page.getByRole('region', { name: 'Now playing', exact: true }).getByRole('button', { name: 'Pause', exact: true })).toBeVisible()
  const copy = detail.getByRole('button', { name: 'Copy to Jukebox', exact: true })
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
  expect(calls.filter(({ command }) => command === 'get_jellyfin_playlist')).toHaveLength(1)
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
  await page.getByRole('button', { name: 'Copy to Jukebox', exact: true }).click()
  const form = page.getByRole('form', { name: 'Copy playlist to Jukebox' })
  await form.getByRole('textbox', { name: 'Playlist name' }).fill('Conflicting copy')
  await form.getByRole('button', { name: 'Create copy', exact: true }).click()
  await expect(form.getByRole('alert')).toHaveText('The Jellyfin playlist changed. Reload it before copying.')
  await expect(page.getByRole('button', { name: 'Conflicting copy 3', exact: true })).toHaveCount(0)
  expect((await recordedCalls(page)).filter(({ command }) => command === 'jellyfin_disconnect')).toHaveLength(0)
  await page.getByRole('button', { name: 'Reload playlist', exact: true }).click()
  await expect(form).toHaveCount(0)
  await expect(page.getByRole('button', { name: 'Copy to Jukebox', exact: true })).toBeEnabled()
})
