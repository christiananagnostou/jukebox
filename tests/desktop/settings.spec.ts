import { expect, test } from '@playwright/test'
import { mockDesktop, recordedCalls } from './fixtures'

test('settings surfaces window behavior and goes directly to the relevant library sections', async ({ page }) => {
  await mockDesktop(page, { exposeSources: true, pausedLocal: true })
  await page.goto('/settings/')
  const navigation = page.getByRole('navigation', { name: 'Settings sections' })
  const quit = page.getByRole('switch', { name: 'Quit when the window closes' })
  await expect(quit).toBeEnabled()
  await quit.press('Space')
  await expect(quit).toBeChecked()
  await page.reload()
  await expect(quit).toBeChecked()
  await navigation.getByRole('link', { name: 'Jellyfin' }).click()
  await expect(page).toHaveURL(/settings\/jellyfin\/$/)
  await expect(page.getByRole('button', { name: 'Refresh Jellyfin index' })).toBeEnabled()
  await page.getByRole('link', { name: 'All settings' }).click()
  await navigation.getByRole('link', { name: 'Library', exact: true }).click()
  const watch = page.getByRole('switch', { name: 'Watch /music' })
  await expect(watch).toBeChecked()
  await watch.click()
  await expect(watch).not.toBeChecked()
  await expect(page.getByRole('button', { name: 'Refresh /music' })).toBeDisabled()
  await watch.press('Space')
  await expect(page.getByText('Watching for changes', { exact: true })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Clear library…' })).toHaveCount(0)
  await page.getByText('Reset local library').click()
  await page.getByRole('button', { name: 'Clear library…' }).click()
  await page.getByRole('button', { name: 'Cancel', exact: true }).click()
  expect((await recordedCalls(page)).some((c) => c.command === 'clear_library_songs')).toBe(false)
})

test('lists watched folders on a direct visit without opening any disclosure', async ({ page }) => {
  await mockDesktop(page, { pausedLocal: true })
  await page.goto('/settings/library/')
  const folders = page.getByRole('list', { name: 'Music folders' })
  await expect(folders.getByText('/music', { exact: true })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Add folder', exact: true })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Refresh /music' })).toBeEnabled()
  const collapse = page.getByRole('checkbox', { name: 'Collapse duplicate copies' })
  await expect(collapse).toBeEnabled()
  await expect(collapse).toBeChecked()
  await collapse.press('Space')
  await expect(collapse).not.toBeChecked()
  await expect
    .poll(async () => (await recordedCalls(page)).some((c) => c.command === 'set_settings' && c.done))
    .toBeTruthy()
  await page.reload()
  await expect(collapse).toBeEnabled()
  await expect(collapse).not.toBeChecked()
})

test('files import once and folders register for watching through distinct native pickers', async ({ page }) => {
  await mockDesktop(page)
  await page.goto('/import/')
  const calls = async () => (await recordedCalls(page)).map((c) => c.command)
  await page.getByRole('button', { name: 'Choose files' }).click()
  await expect(page.getByText(/1 file imported/)).toBeVisible()
  expect(await calls()).toContain('pick_import_files')
  expect(await calls()).not.toContain('add_library_root')
  await page.getByRole('button', { name: 'Choose folders' }).click()
  await expect(page.getByText(/1 folder added/)).toBeVisible()
  expect(await calls()).toContain('pick_import_directories')
  expect((await calls()).filter((c) => c === 'upsert_songs')).toHaveLength(1)
  expect((await calls()).filter((c) => c === 'add_library_root')).toHaveLength(1)
  await expect(page.getByRole('alert')).toHaveCount(0)
})

test('private listening shows only a usable address and supports keyboard control', async ({ page }) => {
  await mockDesktop(page, { pausedLocal: true })
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText: (text: string) => sessionStorage.setItem('copied', text) },
    })
  })
  await page.goto('/remote/')
  const start = page.getByRole('button', { name: 'Start private listening' })
  const player = page.getByRole('switch', { name: /local remote-listening/ })
  const copy = page.getByRole('button', { name: 'Copy address' })
  await expect(start).toBeEnabled()
  await player.press('Space')
  await expect(start).toBeDisabled()
  await player.press('Space')
  const qr = page.getByRole('img', { name: 'Scan to open Jukebox on your phone' })
  await expect(qr).toHaveCount(0)
  await start.click()
  await expect(qr).toBeVisible()
  await expect.poll(() => qr.evaluate((el) => el.clientWidth)).toBe(144)
  await expect(qr.locator('svg path')).toHaveCount(1)
  await expect(qr.locator('img')).toHaveAttribute('src', '/jukebox-icon.png')
  await expect.poll(() => qr.locator('img').evaluate((image: HTMLImageElement) => image.naturalWidth)).toBeGreaterThan(0)
  await copy.click()
  await expect(page.getByText('Address copied.')).toBeVisible()
  expect(await page.evaluate(() => sessionStorage.getItem('copied'))).toBe('https://music.example.test:8443')
  await player.click()
  await expect(copy).toHaveCount(0)
  await expect(qr).toHaveCount(0)
  await expect(page.getByText('Private listening is ready')).toHaveCount(0)
  await page.getByRole('button', { name: 'Stop private route' }).click()
  await expect(start).toBeDisabled()
})

test('diagnostics actions are visible and clearing listening history requires a second action', async ({ page }) => {
  await mockDesktop(page)
  await page.goto('/settings/privacy/')
  await page.getByRole('button', { name: 'Copy summary' }).click()
  await expect(page.getByText('Diagnostics summary copied.')).toBeVisible()
  await page.getByRole('button', { name: 'Open diagnostics folder' }).click()
  await expect(page.getByText('Diagnostics folder opened.')).toBeVisible()
  await page.getByRole('button', { name: 'Clear listening history…' }).click()
  expect((await recordedCalls(page)).some((c) => c.command === 'clear_play_history')).toBe(false)
  await page.getByRole('button', { name: 'Confirm clear history' }).click()
  await expect(page.getByText('Cleared 2 listening entries.')).toBeVisible()
})

test('settings tools leave the title and controls separate with both sidebars open', async ({ page }) => {
  await page.setViewportSize({ width: 800, height: 660 })
  await mockDesktop(page, { pausedLocal: true })
  for (const route of [
    '/remote/',
    '/import/',
    '/settings/library/',
    '/settings/privacy/',
    '/settings/jellyfin/',
    '/settings/playback/',
  ]) {
    await page.goto(route)
    await expect(page.getByRole('complementary', { name: 'Music player' })).toBeVisible()
    const toolbar = page.locator('.settings-page .page-toolbar')
    await expect(
      page.getByRole('navigation', { name: 'Settings navigation' }).getByRole('link', { name: 'All settings' })
    ).toBeVisible()
    await expect(toolbar.getByRole('link', { name: 'All settings' })).toHaveCount(0)
    const panel = page.locator('.settings-workspace')
    await expect.poll(() => panel.evaluate((el) => el.scrollWidth - el.clientWidth), { message: route }).toBe(0)
    const layout = await panel.evaluate((workspace) => {
      const nav = workspace.querySelector('.settings-return')!
      const back = nav.querySelector('a')!.getBoundingClientRect()
      const area = nav.getBoundingClientRect()
      const action = nav.querySelector(':scope > :nth-child(2)')?.getBoundingClientRect()
      if (back.left < area.left || back.right > area.right || (action && action.left < back.right)) return false
      return [...workspace.querySelectorAll('.settings-control-row')].every((row) => {
        const [label, control] = Array.from(row.children, (el) => el.getBoundingClientRect())
        return (
          !control || (control.left >= label.right && Math.abs(control.right - row.getBoundingClientRect().right) < 1)
        )
      })
    })
    expect(layout, route).toBe(true)
  }
})

test('opens the chosen startup page once, leaving explicit navigation, deep links and browser history alone', async ({
  page,
}) => {
  await mockDesktop(page)
  await page.goto('/settings/')
  await page.getByRole('combobox', { name: 'Startup page' }).selectOption('/albums/')
  await expect.poll(() => page.evaluate(() => localStorage.getItem('jukebox.startup'))).toBe('/albums/')
  await page.goto('/')
  await expect(page).toHaveURL(/\/albums\/$/)
  await page.getByRole('link', { name: 'Listen', exact: true }).click()
  await expect(page.getByRole('heading', { name: 'Listen', exact: true })).toBeVisible()
  await page.goto('/settings/library/')
  await expect(page.getByRole('heading', { name: 'Music folders' })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Disconnect' })).toHaveCount(0)
  await page.goto('/settings/library/#jellyfin-heading')
  await expect(page).toHaveURL(/\/settings\/jellyfin\/$/)
  await page.goto('/settings/library/#jellyfin-heading')
  await expect(page).toHaveURL(/\/settings\/jellyfin\/$/)
  await page.goto('/settings/')
  await expect(page.getByRole('combobox', { name: 'Startup page' })).toHaveValue('/albums/')
})

test('shares the live player controls and saves the compact layout and EQ across launches', async ({ page }) => {
  await mockDesktop(page, { pausedLocal: true })
  await page.goto('/settings/playback/')
  const panel = page.getByRole('region', { name: 'Playback preferences' })
  const player = page.getByRole('complementary', { name: 'Music player' })
  const compact = panel.getByRole('switch', { name: 'Compact player' })
  const eq = panel.getByRole('combobox', { name: 'Playback equalizer' })
  const preset = player.getByRole('combobox', { name: 'Equalizer preset' })
  await expect(player.getByRole('button', { name: 'Use compact player' })).toBeVisible()
  await compact.click()
  await expect(player.getByRole('button', { name: 'Expand artwork' })).toBeVisible()
  await eq.selectOption('bass-boost')
  await expect(preset).toHaveValue('bass-boost')
  await preset.selectOption('vocal-clarity')
  await expect(eq).toHaveValue('vocal-clarity')
  await panel.getByRole('switch', { name: 'Shuffle' }).click()
  await expect(player.getByRole('button', { name: 'Turn shuffle off' })).toBeVisible()
  await panel.getByRole('combobox', { name: 'Repeat' }).selectOption('one')
  await expect(player.getByRole('button', { name: /Repeat current track/ })).toBeVisible()
  await page.reload()
  await expect(compact).toBeChecked()
  await expect(eq).toHaveValue('vocal-clarity')
  await player.getByRole('button', { name: 'Expand artwork' }).click()
  await expect(compact).not.toBeChecked()
})

test('keeps copy available when a custom private address cannot fit in a QR code', async ({ page }) => {
  const serveUrl = 'https://music.example.test/' + 'x'.repeat(1274)
  await mockDesktop(page, { serveUrl })
  await page.goto('/remote/')
  await expect(page.getByText(serveUrl, { exact: true })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Copy address' })).toBeEnabled()
  await expect(page.getByText(/too long for a QR code/)).toBeVisible()
  await expect(page.getByRole('img', { name: 'Scan to open Jukebox on your phone' })).toHaveCount(0)
})
