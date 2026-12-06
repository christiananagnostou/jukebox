import { expect, test } from '@playwright/test'

import { mockDesktop, recordedCalls } from './fixtures'

test('one history toolbar restores pages and playlist selections, survives reload and discards abandoned forward entries', async ({
  page,
}) => {
  await mockDesktop(page, { exposeSources: true, mixedPlaylists: true, providerPlaylists: true })
  await page.goto('/songs/')
  const nav = page.getByRole('navigation', { name: 'Primary navigation' })
  const back = nav.getByRole('button', { name: 'Back', exact: true })
  const forward = nav.getByRole('button', { name: 'Forward', exact: true })
  await expect(back).toBeDisabled()
  await expect(forward).toBeDisabled()
  await expect(nav.locator('.nav-index-brand-mark')).toHaveJSProperty('naturalWidth', 64)
  const source = nav.getByLabel('Sources, All sources', { exact: true })
  expect(
    await source.evaluate((el) => el.clientWidth - el.children[0].clientWidth - el.children[1].clientWidth)
  ).toBeLessThan(20)
  await nav.getByRole('link', { name: 'Playlists', exact: true }).click()
  await page.getByRole('button', { name: 'Evening mix', exact: true }).click()
  await expect(page.getByRole('heading', { name: 'Evening mix' })).toBeVisible()
  await page.getByRole('button', { name: 'Favorites', exact: true }).click()
  await expect(page.getByRole('heading', { name: 'Favorites' })).toBeVisible()
  await back.click()
  await expect(page.getByRole('heading', { name: 'Evening mix' })).toBeVisible()
  await forward.click()
  await expect(page.getByRole('heading', { name: 'Favorites' })).toBeVisible()
  await back.click()
  await page.reload()
  await expect(page.getByRole('heading', { name: 'Evening mix' })).toBeVisible()
  await expect(forward).toBeEnabled()
  await nav.getByRole('link', { name: 'Albums', exact: true }).click()
  await expect(page).toHaveURL(/\/albums\/$/)
  await expect(forward).toBeDisabled()
  await back.click()
  await expect(page.getByRole('heading', { name: 'Evening mix' })).toBeVisible()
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
  const refresh = page.getByRole('button', { name: 'Refresh playlists', exact: true })
  await page.evaluate(() => {
    const runtime = window as unknown as {
      __TAURI_INTERNALS__: { invoke: (command: string, ...args: unknown[]) => Promise<unknown> }
      finishPlaylistRefresh?: (ok: boolean) => void
    }
    const original = runtime.__TAURI_INTERNALS__.invoke
    runtime.__TAURI_INTERNALS__.invoke = async (command, ...args) => {
      if (command === 'get_jellyfin_playlist')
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
    .poll(async () => (await recordedCalls(page)).filter((c) => c.command === 'get_jellyfin_playlist').length)
    .toBe(2)
  await refresh.click()
  await finish(false)
  await expect(page.getByRole('alert').first()).toBeVisible()
  await expect(page.getByText('Playlists refreshed', { exact: true })).toHaveCount(0)
})
