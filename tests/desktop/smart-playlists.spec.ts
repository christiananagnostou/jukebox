import { expect, test, type Page } from '@playwright/test'

import { mockDesktop, recordedCalls } from './fixtures'

async function openPlaylists(page: Page) {
  await mockDesktop(page, { exposeSources: true, mixedPlaylists: true, smartPlaylist: true })
  await page.goto('/playlists/')
  return page.getByRole('complementary', { name: 'Playlists' })
}

const commandCount = async (page: Page, name: string) =>
  (await recordedCalls(page)).filter(({ command }) => command === name).length

async function setArtistRule(page: Page, artist: string) {
  await page.getByLabel('Rule 1 field').selectOption('artist')
  const value = page.getByLabel('Rule 1 value').and(page.getByPlaceholder('Artist', { exact: true }))
  await expect(value).toHaveValue('')
  await value.fill(artist)
}

test('previews new rules in the shared track list and creates only on submit', async ({ page }) => {
  const index = await openPlaylists(page)
  await index.getByRole('button', { name: 'New smart playlist' }).click()
  const matches = page.getByRole('table', { name: 'Matching tracks' })
  const rows = matches.locator('[data-catalog-item]')
  await expect(rows).toHaveCount(3)
  await expect(matches.getByRole('button', { name: 'Edit columns' })).toBeVisible()
  const previewCalls = await commandCount(page, 'preview_smart_playlist')
  await page.getByLabel('Playlist name', { exact: true }).fill('After hours')
  await page.getByRole('button', { name: 'Add rule' }).click()
  await expect(page.getByLabel('Rule 2 field')).toBeFocused()
  await expect(page.getByText('Enter a value for rule 2.')).toBeVisible()
  await expect(rows).toHaveCount(0)
  const save = page.getByRole('button', { name: 'Create smart playlist', exact: true })
  await expect(save).toBeDisabled()
  expect(await commandCount(page, 'preview_smart_playlist')).toBe(previewCalls)
  const value = page.getByLabel('Rule 2 value')
  await value.fill('Northline')
  await expect(rows).toHaveCount(2)
  await expect(matches.getByRole('button', { name: 'Play Night Crossing by Northline' })).toBeVisible()
  await value.fill('Absent')
  await expect(page.getByRole('status').getByText('No tracks match these rules.')).toBeVisible()
  await expect(matches.getByRole('button', { name: 'Edit columns' })).toBeVisible()
  await page.getByRole('combobox', { name: 'Match rules', exact: true }).selectOption('any')
  await expect(rows).toHaveCount(3)
  await page.getByText('Order and limit', { exact: false }).click()
  await page.getByLabel('Sort by').selectOption('title')
  await page.getByLabel('Direction').selectOption('desc')
  await page.getByLabel('Track limit').fill('1')
  await expect(rows).toHaveCount(1)
  await expect(rows.first()).toContainText('Night Crossing')
  expect(await commandCount(page, 'create_smart_playlist')).toBe(0)
  expect(await commandCount(page, 'update_smart_playlist')).toBe(0)
  await save.click()
  const saved = page.getByRole('table', { name: 'After hours', exact: true })
  await expect(saved.locator('[data-catalog-item]')).toHaveCount(1)
  await expect(saved.getByRole('button', { name: 'Play Night Crossing by Northline' })).toBeVisible()
  await expect(index.getByRole('button', { name: 'After hours', exact: true })).toBeVisible()
  expect(await commandCount(page, 'create_smart_playlist')).toBe(1)
})

test('cancels unsaved edits, then saves and reopens the exact preview', async ({ page }) => {
  const index = await openPlaylists(page)
  await index.getByRole('button', { name: 'Practice rotation', exact: true }).click()
  const saved = page.getByRole('table', { name: 'Practice rotation', exact: true })
  await expect(saved.locator('[data-catalog-item]')).toHaveCount(1)
  const edit = page.getByRole('button', { name: 'Edit rules', exact: true })
  await edit.click()
  const preview = page.getByRole('table', { name: 'Matching tracks' })
  await expect(preview.getByRole('button', { name: 'Play Local Song 1 by Northline' })).toBeVisible()
  await setArtistRule(page, 'Paper City')
  await expect(preview.getByRole('button', { name: 'Play Blue Hour by Paper City' })).toBeVisible()
  await page.getByRole('button', { name: 'Cancel', exact: true }).click()
  await expect(saved.getByRole('button', { name: 'Play Local Song 1 by Northline' })).toBeVisible()
  expect(await commandCount(page, 'update_smart_playlist')).toBe(0)
  await edit.click()
  await expect(page.getByLabel('Rule 1 field')).toHaveValue('text')
  const value = page.getByLabel('Rule 1 value')
  await expect(value).toHaveValue('Local Song 1')
  await value.fill('Blue Hour')
  await expect(preview.getByRole('button', { name: 'Play Blue Hour by Paper City' })).toBeVisible()
  await page.getByRole('button', { name: 'Save changes' }).click()
  await expect(saved.getByRole('button', { name: 'Play Blue Hour by Paper City' })).toBeVisible()
  await edit.click()
  await expect(value).toHaveValue('Blue Hour')
  expect(await commandCount(page, 'update_smart_playlist')).toBe(1)
})

test('plays the filtered draft and cancels creation without writing a playlist', async ({ page }) => {
  const index = await openPlaylists(page)
  await index.getByRole('button', { name: 'Practice rotation', exact: true }).click()
  await index.getByRole('button', { name: 'New smart playlist' }).click()
  await setArtistRule(page, 'Northline')
  const matches = page.getByRole('table', { name: 'Matching tracks' })
  const selected = matches.getByRole('button', { name: 'Play Night Crossing by Northline' })
  await selected.press('Enter')
  await expect
    .poll(async () => {
      const calls = await recordedCalls(page)
      return calls.findLast(
        ({ command, args }) =>
          command === 'dispatch_playback_command' &&
          (args.request as { command: { type: string } }).command.type === 'replaceContext'
      )?.args.request
    })
    .toMatchObject({ command: { trackIds: ['local-0', 'local-2'], startIndex: 1 } })
  await selected.press('Shift+F10')
  await page.getByRole('menuitem', { name: 'Add to queue' }).click()
  await expect
    .poll(
      async () =>
        (await recordedCalls(page)).filter(
          ({ command, args }) =>
            command === 'dispatch_playback_command' &&
            (args.request as { command: { type: string } }).command.type === 'enqueue'
        ).length
    )
    .toBe(1)
  await page.getByRole('button', { name: 'Cancel', exact: true }).click()
  await expect(page.getByRole('table', { name: 'Practice rotation', exact: true })).toBeVisible()
  expect(await commandCount(page, 'create_smart_playlist')).toBe(0)
})

for (const destination of ['Recently Played', 'New smart playlist']) {
  test('keeps an early click on ' + destination + ' while feature scripts load', async ({ page }) => {
    await mockDesktop(page, { mixedPlaylists: true, smartPlaylist: true })
    let release!: () => void
    const waiting = new Promise<void>((resolve) => {
      release = resolve
    })
    await page.route('**/build/*.js', async (route) => {
      await waiting
      await route.continue()
    })
    try {
      await page.goto('/playlists/', { waitUntil: 'commit' })
      await page.getByRole('button', { name: destination, exact: true }).click()
    } finally {
      release()
    }
    await expect(page.getByRole('button', { name: destination, exact: true })).toHaveAttribute('aria-current', 'page')
    await expect(page.getByRole('heading', { name: destination, exact: true })).toBeVisible()
    if (destination === 'New smart playlist') {
      const matches = page.getByRole('table', { name: 'Matching tracks', exact: true })
      await expect(matches.locator('[data-catalog-item]')).toHaveCount(3)
    }
  })
}
