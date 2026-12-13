import { expect, test } from '@playwright/test'

import { finishPlaybackLookup, mockDesktop, recordedCalls } from './fixtures'

const remote = 'jf_aa10aa10aa10aa10_a1_0'

test('mixed playlists keep authored order across searches, source changes, exports, and reloads', async ({ page }) => {
  await mockDesktop(page, { exposeSources: true, mixedPlaylists: true, pausedJellyfin: true })
  await page.goto('/playlists/')
  await page.getByRole('button', { name: 'Late shift 3', exact: true }).click()
  const remoteTrack = page.getByRole('button', { name: 'Play Track 1 by Artist 1', exact: true })
  await expect(remoteTrack).toHaveCount(2)
  await expect(page.getByRole('button', { name: 'Play Local Song 1 by Local Artist 1', exact: true })).toBeVisible()
  const exactArtist = page.getByRole('link', { name: 'Artist 1', exact: true }).first()
  await expect(exactArtist).toHaveAttribute('href', '/artists/view/#id=jf_aa10aa10aa10aa10_a1_ac00')

  await page.getByText('Actions', { exact: true }).click()
  await page.getByRole('button', { name: 'Add current track', exact: true }).click()
  await expect(remoteTrack).toHaveCount(3)
  const searchTracks = page.getByRole('searchbox', { name: 'Search tracks in this playlist' })
  await searchTracks.fill('track 1')
  await expect(page.getByText('3 matches', { exact: true })).toBeVisible()
  await remoteTrack.nth(1).click()
  await expect.poll(async () => (await recordedCalls(page)).findLast(({ command, args }) =>
      command === 'dispatch_playback_command' &&
      (args.request as { command: { type: string } }).command.type === 'replaceContext'
    )?.args.request).toMatchObject({ command: {
    trackIds: [remote, 'local-0', remote, remote],
    startIndex: 2,
  } })

  await searchTracks.fill('')
  const names = page.getByRole('searchbox', { name: 'Search playlists and their tracks' })
  await names.fill('late')
  await expect(page.getByRole('button', { name: 'Local only 1', exact: true })).toHaveCount(0)
  await names.fill('')
  const sources = page.getByLabel('Sources, All sources')
  await sources.press('Enter')
  await page.getByRole('checkbox', { name: 'Fixture music' }).press('Space')
  await page.getByRole('checkbox', { name: 'Fixture music' }).press('Escape')
  await expect(page.getByRole('button', { name: 'Late shift 4', exact: true })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Empty playlist 0', exact: true })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Local only 1', exact: true })).toHaveCount(0)
  await expect(page.getByRole('button', { name: 'Play Local Song 1 by Local Artist 1', exact: true })).toBeVisible()

  if (!(await page.getByRole('button', { name: 'Export M3U8' }).isVisible())) {
    await page.getByText('Actions', { exact: true }).click()
  }
  await page.getByRole('button', { name: 'Export M3U8', exact: true }).click()
  const preview = page.getByRole('group', { name: 'M3U8 export summary' })
  await expect(preview).toContainText('1 local track will be exported')
  await expect(preview).toContainText('3 entries will be omitted')
  await expect(preview).toBeFocused()
  expect((await recordedCalls(page)).some((call) => call.command === 'pick_m3u_export')).toBe(false)
  await preview.getByRole('button', { name: 'Cancel', exact: true }).click()
  await page.reload()
  await page.getByRole('button', { name: 'Late shift 4', exact: true }).click()
  await expect(remoteTrack).toHaveCount(3)
})

test('local playlist tracks start while Jellyfin metadata waits and remain usable after disconnect', async ({ page }) => {
  await mockDesktop(page, { exposeSources: true, mixedPlaylists: true, holdPlaylistTracks: true })
  await page.goto('/playlists/')
  await page.getByRole('button', { name: 'Late shift 3', exact: true }).click()
  const local = page.getByRole('button', { name: 'Play Local Song 1 by Local Artist 1', exact: true })
  await expect(local).toBeVisible()
  const pending = async () => (await recordedCalls(page)).find(({ command }) => command === 'jellyfin_resolve_tracks')
  await expect.poll(async () => Boolean(await pending())).toBe(true)
  expect((await pending())?.done).toBeUndefined()
  await local.click()
  await expect(page.getByRole('region', { name: 'Now playing' }).getByRole('link', { name: 'Local Song 1' })).toBeVisible()
  expect((await pending())?.done).toBeUndefined()
  await finishPlaybackLookup(page)

  await page.goto('/settings/library/')
  await page.getByRole('button', { name: 'Disconnect', exact: true }).click()
  await expect(page.getByRole('button', { name: 'Disconnect', exact: true })).toHaveCount(0)
  await page.getByRole('navigation', { name: 'Primary navigation' }).getByRole('link', { name: 'Playlists' }).click()
  await page.getByRole('button', { name: 'Late shift 3', exact: true }).click()
  await expect(page.getByRole('link', { name: 'Reconnect', exact: true })).toHaveCount(2)
  await expect(page.getByRole('button', { name: 'Jellyfin track', exact: true })).toHaveCount(2)
  await expect(local).toBeVisible()
  await local.click()
  await expect(page.getByRole('region', { name: 'Now playing' }).getByRole('link', { name: 'Local Song 1' })).toBeVisible()

  await page.getByRole('link', { name: 'Reconnect', exact: true }).first().click()
  await page.getByRole('textbox', { name: 'Server URL' }).fill('https://music.example.com')
  await page.getByRole('textbox', { name: 'Username' }).fill('fixture')
  await page.getByRole('button', { name: 'Sign in', exact: true }).click()
  await expect(page.getByRole('button', { name: 'Disconnect', exact: true })).toBeVisible()
  await page.getByRole('navigation', { name: 'Primary navigation' }).getByRole('link', { name: 'Playlists' }).click()
  await page.getByRole('button', { name: 'Late shift 3', exact: true }).click()
  await expect(page.getByRole('button', { name: 'Play Track 1 by Artist 1', exact: true })).toHaveCount(2)

})

test('only manual selections offer entry editing and changing screens discards transient actions', async ({ page }) => {
  await mockDesktop(page, { mixedPlaylists: true, smartPlaylist: true })
  await page.goto('/playlists/')
  const manual = page.getByRole('button', { name: 'Local only 1', exact: true })
  const edit = page.getByRole('button', { name: 'Edit entries', exact: true })
  await expect(manual).toBeVisible()
  await expect(edit).toHaveCount(0)
  await manual.click()
  await expect(edit).toBeVisible()
  const menu = page.getByText('Actions', { exact: true })
  await menu.click()
  await page.getByRole('button', { name: 'Rename', exact: true }).click()
  const name = page.getByRole('textbox', { name: 'Playlist name', exact: true })
  await expect(name).toHaveValue('Local only')
  await page.getByRole('button', { name: 'Duplicate', exact: true }).click()
  await expect(name).toHaveCount(0)
  const copy = page.getByRole('textbox', { name: 'Duplicate playlist name', exact: true })
  await expect(copy).toHaveValue('Local only copy')
  await page.getByRole('button', { name: 'Delete', exact: true }).click()
  await expect(copy).toHaveCount(0)
  const confirmation = page.getByText('Delete this playlist and its entries?')
  await expect(confirmation).toBeVisible()
  await page.getByRole('button', { name: /Practice rotation/ }).click()
  await expect(edit).toHaveCount(0)
  await expect(confirmation).toHaveCount(0)
  await page.goBack()
  await expect(edit).toBeVisible()
  await expect(confirmation).toHaveCount(0)
  await page.goForward()
  await expect(edit).toHaveCount(0)
})
