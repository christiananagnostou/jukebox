import { expect, test } from '@playwright/test'

import { mockDesktop, recordedCalls } from './fixtures'

test('one history toolbar restores pages and playlist selections, survives reload and discards abandoned forward entries', async ({
  page,
}) => {
  await mockDesktop(page, { exposeSources: true, mixedPlaylists: true, providerPlaylists: true })
  await page.goto('/songs/')
  const nav = page.getByRole('navigation', { name: 'Primary navigation' })
  const eveningMix = page.getByRole('heading', { name: 'Evening mix', exact: true })
  const back = nav.getByRole('button', { name: 'Back', exact: true })
  const forward = nav.getByRole('button', { name: 'Forward', exact: true })
  await expect(back).toBeDisabled()
  await expect(forward).toBeDisabled()
  await expect(nav.getByText('Jukebox', { exact: true })).toHaveCount(0)
  const source = nav.getByLabel('Sources, All sources', { exact: true })
  const listen = nav.getByRole('link', { name: 'Listen', exact: true })
  const before = (await listen.boundingBox())!.y
  await source.press('Enter')
  await expect(nav.getByRole('checkbox', { name: 'On this device' })).toBeVisible()
  expect((await listen.boundingBox())!.y).toBeGreaterThan(before)
  await source.press('Escape')
  await expect(source).toBeFocused()
  await expect(nav.getByRole('checkbox', { name: 'On this device' })).toBeHidden()
  await nav.getByRole('link', { name: 'Playlists', exact: true }).click()
  await page.getByRole('button', { name: 'Evening mix', exact: true }).click()
  await expect(eveningMix).toBeVisible()
  await page.getByRole('button', { name: 'Favorites', exact: true }).click()
  await expect(page.getByRole('heading', { name: 'Favorites' })).toBeVisible()
  await back.click()
  await expect(eveningMix).toBeVisible()
  await forward.click()
  await expect(page.getByRole('heading', { name: 'Favorites' })).toBeVisible()
  await back.click()
  await expect(eveningMix).toBeVisible()
  await expect(forward).toBeEnabled()
  await page.reload()
  await expect(eveningMix).toBeVisible()
  await expect(forward).toBeEnabled()
  await nav.getByRole('link', { name: 'Albums', exact: true }).click()
  await expect(page).toHaveURL(/\/albums\/$/)
  await expect(forward).toBeDisabled()
  await back.click()
  await expect(eveningMix).toBeVisible()
})

test('playlist tools stay in the sidebar, search stays below the rows, and keyboard queue actions retain focus', async ({
  page,
}) => {
  await mockDesktop(page, { exposeSources: true, mixedPlaylists: true, providerPlaylists: true })
  await page.goto('/playlists/')
  const side = page.getByRole('complementary', { name: 'Playlists' })
  await expect(side.getByText('New playlist', { exact: true })).toHaveCount(1)
  await expect(side.getByRole('button', { name: 'New smart playlist' })).toBeVisible()
  await expect(side.getByRole('button', { name: 'Import M3U playlist' })).toBeVisible()
  await side.getByRole('button', { name: 'Evening mix', exact: true }).click()
  const detail = page.getByRole('region', { name: 'Evening mix', exact: true })
  const table = detail.getByRole('table')
  const title = table.getByRole('button', { name: 'Play Track 1 by Artist 1', exact: true }).first()
  await expect(title).toBeVisible()
  await expect(table.getByRole('columnheader', { name: 'Queue' })).toHaveCount(0)
  await title.press('Shift+F10')
  const add = page.getByRole('menuitem', { name: 'Add to queue' })
  await expect(add).toBeFocused()
  await add.press('Escape')
  await expect(title).toBeFocused()
  await title.press('Shift+F10')
  await add.press('Enter')
  await expect
    .poll(
      async () =>
        (await recordedCalls(page)).filter(
          (c) =>
            c.command === 'dispatch_playback_command' &&
            (c.args.request as { command: { type: string } }).command.type === 'enqueue'
        ).length
    )
    .toBe(1)
  await page.keyboard.press('/')
  const search = detail.getByRole('searchbox')
  await expect(search).toBeFocused()
  const box = await search.boundingBox()
  const rows = await table.boundingBox()
  expect(box!.y).toBeGreaterThanOrEqual(rows!.y + rows!.height - 1)
  await search.fill('track 2')
  await expect(table.getByRole('button', { name: /^Play / })).toHaveCount(1)
  await search.press('Escape')
  await expect(search).toHaveValue('')
  const refresh = side.getByRole('button', { name: 'Refresh playlists', exact: true })
  await page.evaluate(() => {
    const runtime = window as unknown as {
      __TAURI_INTERNALS__: { invoke: (command: string, ...args: unknown[]) => Promise<unknown> }
      finishPlaylistRefresh?: (ok: boolean) => void
    }
    const original = runtime.__TAURI_INTERNALS__.invoke
    runtime.__TAURI_INTERNALS__.invoke = async (command, ...args) => {
      if (command === 'get_jellyfin_playlist_page')
        await new Promise<void>((resolve, reject) => {
          runtime.finishPlaylistRefresh = (ok) => {
            if (ok) resolve()
            else reject({ code: 'unavailable' })
          }
        })
      return original(command, ...args)
    }
  })
  const finish = async (ok: boolean) => {
    await page.waitForFunction(() => !!(window as Window & { finishPlaylistRefresh?: unknown }).finishPlaylistRefresh)
    await page.evaluate((ok) => {
      const runtime = window as Window & { finishPlaylistRefresh?: (ok: boolean) => void }
      runtime.finishPlaylistRefresh?.(ok)
      delete runtime.finishPlaylistRefresh
    }, ok)
  }
  await refresh.click()
  await expect(refresh).toHaveAttribute('aria-busy', 'true')
  await expect(page.getByText('Refreshing playlists…', { exact: true })).toBeVisible()
  await expect(title).toBeVisible()
  await finish(true)
  await expect(page.getByText('Playlists refreshed', { exact: true })).toBeVisible()
  await expect
    .poll(async () => (await recordedCalls(page)).filter((c) => c.command === 'get_jellyfin_playlist_page').length)
    .toBe(2)
  await refresh.click()
  await finish(false)
  await expect(page.getByRole('alert').first()).toBeVisible()
  await expect(page.getByText('Playlists refreshed', { exact: true })).toHaveCount(0)
})

test('routes a folder timeout to the affected folder and supports retry from Settings or the sidebar', async ({ page }) => {
  await mockDesktop(page, { folderTimeout: true, exposeSources: true })
  await page.goto('/songs/')
  const nav = page.getByRole('navigation', { name: 'Primary navigation' })
  const alert = nav.getByRole('link', { name: 'Library needs attention' })
  await expect(alert).toBeVisible()
  const footer = page.locator('.library-search-footer')
  await expect(footer.getByRole('searchbox')).toBeVisible()
  await expect(footer.locator(':scope > *')).toHaveCount(1)
  await expect(page.getByText(/timed out waiting for the music folder/)).toHaveCount(0)
  await alert.click()
  await expect(page).toHaveURL(/settings\/library\/#music-folders-heading/)
  const folder = page.getByRole('list', { name: 'Music folders' }).getByRole('listitem')
  await expect(folder.getByRole('alert')).toContainText('timed out')
  await folder.getByRole('button', { name: 'Retry scan for /music' }).click()
  await expect(alert).toHaveCount(0)
  await expect(folder).toContainText('Library is up to date.')
  await page.goto('/albums/')
  await nav.getByRole('button', { name: 'Retry folder scan' }).click()
  await expect(alert).toHaveCount(0)
  await expect(page.getByRole('heading', { name: 'Albums', level: 1 })).toBeVisible()
  const retries = (await recordedCalls(page)).filter(({ command }) => command === 'start_library_refresh')
  expect(retries.map(({ args }) => args)).toEqual([{ rootId: 1 }])
})

test('creates manual playlists in the detail pane and restores the prior selection on cancel or Back', async ({ page }) => {
  await mockDesktop(page, { mixedPlaylists: true })
  await page.goto('/playlists/')
  const side = page.getByRole('complementary', { name: 'Playlists' })
  const toolbar = page.getByLabel('Playlists tools', { exact: true })
  const start = side.getByRole('button', { name: 'New playlist', exact: true })
  await expect(toolbar.locator('.page-toolbar-count')).toHaveText('3 playlists')
  await expect(toolbar.getByRole('button', { name: 'Refresh playlists' })).toHaveCount(0)
  await side.getByRole('button', { name: 'Late shift 3' }).click()
  await start.click()
  const form = page.getByRole('form', { name: 'Create playlist', exact: true })
  const name = form.getByRole('textbox', { name: 'Playlist name' })
  await expect(name).toBeFocused()
  await expect(side.getByRole('textbox')).toHaveCount(0)
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await expect(form.getByRole('button', { name: 'Create playlist' })).toBeDisabled()
  await form.getByRole('button', { name: 'Cancel' }).click()
  await expect(page.getByRole('heading', { name: 'Late shift', exact: true })).toBeVisible()
  await start.click()
  await name.fill('Late shift')
  await name.press('Enter')
  await expect(form.getByRole('alert')).toHaveText('A playlist with this name already exists.')
  const longName = 'Night drive through the mountains and back along the coast'
  await name.fill(`  ${longName}  `)
  await name.press('Enter')
  await expect(page.getByRole('heading', { name: longName, exact: true })).toBeVisible()
  const row = side.getByRole('button', { name: `${longName} 0`, exact: true })
  const label = row.getByTitle(longName, { exact: true })
  await expect(label).toHaveCSS('white-space', 'nowrap')
  await expect(label).toHaveCSS('text-overflow', 'ellipsis')
  expect(await label.evaluate((element) => element.scrollWidth > element.clientWidth)).toBe(true)
  await expect(row.getByTitle('0 tracks')).toBeVisible()
  await expect(toolbar.locator('.page-toolbar-count')).toHaveText('4 playlists')
  await expect(page.getByLabel(`${longName} tools`).locator('.page-toolbar-count')).toHaveText('0 entries')
  await expect(side.locator('.library-search-footer > .library-search-field:only-child')).toHaveCount(1)
  await expect(page.getByRole('searchbox', { name: 'Search tracks in this playlist' })).toHaveCount(1)
  await page.getByRole('button', { name: 'Back', exact: true }).click()
  await expect(page.getByRole('heading', { name: 'Late shift', exact: true })).toBeVisible()
})

test('keyboard shortcuts contain focus, keep content clicks open and restore focus', async ({page})=>{
  await mockDesktop(page,{exposeSources:true})
  await page.goto('/songs/')
  const trigger = page.getByRole('button',{name:'Shortcuts',exact:true})
  const modal = page.getByRole('dialog',{name:'Keyboard shortcuts'})
  await trigger.press('Enter')
  await expect(modal).toBeVisible()
  await expect(modal.getByRole('button',{name:'Close'})).toBeFocused()
  for (const direction of ['Tab', 'Shift+Tab']) {
    await page.keyboard.press(direction)
    expect(await modal.evaluate(panel => panel.matches(':modal') &&
      (document.activeElement === document.body || panel.contains(document.activeElement)))).toBe(true)
  }
  await page.keyboard.press('/')
  await expect(page.getByRole('searchbox')).not.toBeFocused()
  await modal.getByText('Show or hide shortcuts').click()
  await expect(modal).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(modal).toBeHidden()
  await expect(trigger).toBeFocused()
  await expect(trigger).toHaveAttribute('aria-expanded', 'false')
  await page.keyboard.press('?')
  await expect(modal).toBeVisible()
  await page.keyboard.press('?')
  await expect(modal).toBeHidden()
  await expect(trigger).toHaveAttribute('aria-expanded', 'false')
  await trigger.press('Enter')
  await expect(modal).toBeVisible()
  await page.mouse.click(2, 2)
  await expect(modal).toBeHidden()
  await expect(trigger).toBeFocused()
})
