import { expect, test } from '@playwright/test'
import { mockDesktop, recordedCalls } from './fixtures'

test('settings surfaces window behavior and goes directly to the relevant library sections', async ({ page }) => {
  await mockDesktop(page, { exposeSources: true, pausedLocal: true })
  await page.goto('/settings/')
  const navigation = page.getByRole('navigation', { name: 'Settings sections' })
  await expect(page.getByRole('combobox', { name: 'Startup page' })).toHaveCount(0)
  await navigation.getByRole('link', { name: 'General' }).click()
  const quit = page.getByRole('switch', { name: 'Quit when the window closes' })
  await expect(quit).toBeEnabled()
  await quit.press('Space')
  await expect(quit).toBeChecked()
  await page.reload()
  await expect(quit).toBeChecked()
  await page.getByRole('link', { name: 'All settings' }).click()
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

test('private listening waits for explicit pairing and supports keyboard control', async ({ page }) => {
  await mockDesktop(page, { pausedLocal: true })
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText: (text: string) => sessionStorage.setItem('copied', text) },
    })
  })
  await page.goto('/remote/')
  const start = page.getByRole('button', { name: 'Start private listening' })
  const player = page.getByRole('switch', { name: 'Run local server' })
  const copy = page.getByRole('button', { name: 'Copy pairing link' })
  await expect(start).toBeEnabled()
  await expect(player).toBeHidden()
  await page.getByText('Connection details').click()
  await player.press('Space')
  await expect(player).not.toBeChecked()
  await expect(start).toBeEnabled()
  const qr = page.getByRole('img', { name: 'Scan to pair Jukebox for iPhone' })
  await expect(qr).toHaveCount(0)
  await start.press('Enter')
  const pair = page.getByRole('button', { name: 'Pair iPhone' })
  await expect(pair).toBeVisible()
  await expect(qr).toHaveCount(0)
  await pair.press('Enter')
  await expect(qr).toBeVisible()
  await expect(player).toBeChecked()
  const mutations = async () =>
    (await recordedCalls(page))
      .filter((call) =>
        ['set_remote_access_enabled', 'start_tailscale_serve', 'stop_tailscale_serve'].includes(call.command)
      )
      .map((call) => call.args.enabled ?? call.command)
  expect(await mutations()).toEqual([false, true, 'start_tailscale_serve'])
  await expect.poll(() => qr.evaluate((el) => el.clientWidth)).toBe(144)
  await expect(qr.locator('svg path')).toHaveCount(1)
  await copy.click()
  await expect(page.getByText('Pairing link copied.')).toBeVisible()
  expect(await page.evaluate(() => sessionStorage.getItem('copied'))).toMatch(/^jukebox:\/\/pair\?v=1&origin=/)
  await page.getByRole('button', { name: 'Stop private listening' }).click()
  await expect(player).not.toBeChecked()
  await expect(copy).toHaveCount(0)
  await expect(qr).toHaveCount(0)
  await expect(page.getByText('Private listening is ready')).toHaveCount(0)
  await expect(start).toBeEnabled()
  expect(await mutations()).toEqual([false, true, 'start_tailscale_serve', 'stop_tailscale_serve', false])
})

test('diagnostics actions are visible and clearing listening history requires a second action', async ({ page }) => {
  await mockDesktop(page)
  await page.goto('/settings/privacy/')
  await page.getByRole('button', { name: 'Copy summary' }).click()
  await expect(page.getByText('Diagnostics summary copied.')).toBeVisible()
  await page.getByRole('button', { name: 'Open diagnostics folder' }).click()
  await expect(page.getByText('/logs/jukebox')).toBeVisible()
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
    '/settings/general/',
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
        const edge = row.getBoundingClientRect().right - parseFloat(getComputedStyle(row).paddingRight)
        return !control || (control.left >= label.right && Math.abs(control.right - edge) < 1)
      })
    })
    expect(layout, route).toBe(true)
  }
})

test('opens the chosen startup page once, leaving explicit navigation, deep links and browser history alone', async ({
  page,
}) => {
  await mockDesktop(page)
  await page.goto('/settings/general/')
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
  await page.goto('/settings/general/')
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
  const level = panel.getByRole('slider', { name: 'Volume' })
  await level.press('ArrowLeft')
  await expect(player.getByRole('slider', { name: 'Volume' })).toHaveValue('99')
  await player.getByRole('button', { name: 'Reset volume to 100 percent' }).click()
  await expect(level).toHaveValue('100')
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

test('a custom path cannot issue a native pairing code', async ({ page }) => {
  const serveUrl = 'https://music.example.test/listen/'
  await mockDesktop(page, { serveUrl })
  await page.goto('/remote/')
  await expect(page.getByRole('alert')).toContainText('dedicated HTTPS address')
  await expect(page.getByRole('button', { name: 'Pair iPhone' })).toHaveCount(0)
  await expect(page.getByRole('img', { name: /Scan to pair/ })).toHaveCount(0)
})

test('library controls fill the row and collapsing the reset cancels confirmation', async ({ page }) => {
  await mockDesktop(page)
  await page.goto('/settings/library/')
  const reset = page.getByText('Reset local library', { exact: true })
  const clear = page.getByRole('button', { name: 'Clear library…' })
  const confirm = page.getByRole('button', { name: 'Confirm clear library' })
  const toggle = page.getByRole('region', { name: 'Collapse duplicate copies' })
  const label = toggle.locator('label')
  await expect(page.getByRole('checkbox', { name: 'Collapse duplicate copies' })).toBeEnabled()
  await reset.press('Enter')
  await clear.click()
  await expect(confirm).toBeVisible()
  for (const width of [800, 1000, 1440]) {
    await page.setViewportSize({ width, height: 850 })
    await label.hover()
    const section = (await toggle.boundingBox())!
    const row = (await label.boundingBox())!
    expect(row.x).toBe(section.x)
    expect(row.width).toBe(section.width)
    const summary = (await reset.boundingBox())!
    expect(summary.width).toBe(row.width)
    const text = (await page.getByText(/This turns off folder watching/).boundingBox())!
    const action = (await confirm.boundingBox())!
    expect(Math.max(action.x - text.x - text.width, action.y - text.y - text.height)).toBeGreaterThanOrEqual(15)
    expect(await page.locator('.settings-workspace').evaluate((el) => el.scrollWidth - el.clientWidth)).toBe(0)
  }
  await reset.click()
  await expect(confirm).toHaveCount(0)
  await reset.click()
  await expect(clear).toBeVisible()
  expect(
    (await recordedCalls(page)).some((c) => ['set_library_root_enabled', 'clear_library_songs'].includes(c.command))
  ).toBe(false)
  await clear.click()
  await confirm.click()
  await expect
    .poll(async () => (await recordedCalls(page)).filter((c) => c.command === 'clear_library_songs').length)
    .toBe(1)
})

test('a failed folder request shows the error instead of a success message', async ({ page }) => {
  await mockDesktop(page, { failOpenLogs: true })
  await page.goto('/settings/privacy/')
  await page.getByRole('button', { name: 'Open diagnostics folder' }).click()
  await expect(page.getByRole('alert')).toHaveText('Could not open the log folder.')
  await expect(page.getByText(/folder opened/i)).toHaveCount(0)
})

test('a failed private start rolls back only the server it started and never shows a QR', async ({ page }) => {
  await mockDesktop(page, { failServe: true })
  await page.goto('/remote/')
  const start = page.getByRole('button', { name: 'Start private listening' })
  await expect(start).toBeEnabled()
  await page.getByText('Connection details').click()
  const local = page.getByRole('switch', { name: 'Run local server' })
  await start.click()
  await expect(page.getByRole('alert')).toHaveText('Private route failed.')
  await expect(local).toBeChecked()
  await local.click()
  await expect(local).not.toBeChecked()
  await start.click()
  await expect(page.getByRole('alert')).toHaveText('Private route failed.')
  await expect(local).not.toBeChecked()
  expect(
    (await recordedCalls(page)).filter((c) => c.command === 'set_remote_access_enabled').map((c) => c.args.enabled)
  ).toEqual([false, true, false])
  await expect(page.getByRole('img', { name: /Scan to open/ })).toHaveCount(0)
})

test('shared Tailscale routes survive stopping and restarting private listening', async ({ page }) => {
  const serveUrl = 'https://music.example.test:9443/listen/'
  await mockDesktop(page, { serveUrl })
  await page.goto('/remote/')
  await page.getByText('Connection details').click()
  await page.getByRole('button', { name: 'Stop private listening' }).click()
  await expect(page.getByText(serveUrl)).toHaveCount(0)
  await page.getByRole('button', { name: 'Start private listening' }).click()
  await expect(page.getByRole('alert')).toContainText('dedicated HTTPS address')
  expect((await recordedCalls(page)).some((c) => /^(start|stop)_tailscale_serve$/.test(c.command))).toBe(false)
})

test('Jellyfin links to the one place to share and manage paired phones', async ({ page }) => {
  await mockDesktop(page, { serveUrl: 'https://music.example.test:8443' })
  await page.goto('/settings/jellyfin/')
  await expect(page.getByText('Private web player')).toHaveCount(0)
  await page.locator('#paired-iphones').getByRole('link', { name: 'Playback devices' }).click()
  await expect(page.getByRole('button', { name: 'Pair iPhone' })).toBeVisible()
  await expect(page.getByText(/Local files stay/)).toBeVisible()
  await expect(page.getByRole('switch', { name: 'Share Jellyfin playback' })).toHaveCount(0)
})

test('pairing grants the same account playback control and unpair revokes it', async ({ page }) => {
  await mockDesktop(page, { serveUrl: 'https://music.example.test:8443' })
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText: (text: string) => sessionStorage.setItem('copied', text) },
    })
  })
  await page.goto('/remote/')
  const pair = page.getByRole('button', { name: 'Pair iPhone' })
  const browser = page.getByRole('img', { name: 'Scan to open Jukebox on your phone' })
  const code = page.getByRole('img', { name: 'Scan to pair Jukebox for iPhone' })
  await expect(browser).toHaveCount(0)
  await expect(code).toHaveCount(0)
  expect((await recordedCalls(page)).some((call) => call.command === 'begin_companion_pairing')).toBe(false)
  await pair.press('Enter')
  await expect(code).toBeVisible()
  await expect(browser).toHaveCount(0)
  await page.getByRole('button', { name: 'Copy pairing link' }).click()
  expect(await page.evaluate(() => sessionStorage.getItem('copied'))).toBe(
    'jukebox://pair?v=1&origin=https%3A%2F%2Fexample.test#' + 'a'.repeat(64)
  )
  await expect(page.locator('body')).not.toContainText('jukebox://pair')
  await page.getByRole('button', { name: 'Cancel', exact: true }).press('Space')
  await expect(browser).toHaveCount(0)
  await expect(code).toHaveCount(0)
  await pair.click()
  await expect(code).toBeVisible()
  await page.evaluate(() => window.dispatchEvent(new Event('fixture-pair')))
  const revoke = page.getByRole('button', { name: 'Unpair iPhone' })
  await expect(revoke).toBeVisible()
  await expect(browser).toHaveCount(0)
  await expect(code).toHaveCount(0)
  await expect(page.getByText(/Can control Jellyfin playback/)).toBeVisible()
  await expect(page.getByRole('switch', { name: /Play Here/ })).toHaveCount(0)
  for (const width of [800, 1000, 1440]) {
    await page.setViewportSize({ width, height: 850 })
    await expect
      .poll(() => page.locator('.settings-workspace').evaluate((el) => el.scrollWidth - el.clientWidth))
      .toBe(0)
  }
  await revoke.click()
  await expect(revoke).toHaveCount(0)
  await expect(page.getByText('iPhone unpaired.')).toBeVisible()
  expect(
    (await recordedCalls(page))
      .filter((c) => ['revoke_companion', 'cancel_companion_pairing'].includes(c.command))
      .map((c) => c.command)
  ).toEqual(['cancel_companion_pairing', 'revoke_companion'])
})

test('leaving an active pairing screen invalidates its invitation', async ({ page }) => {
  await mockDesktop(page, { serveUrl: 'https://music.example.test' })
  await page.goto('/remote/')
  await page.getByRole('button', { name: 'Pair iPhone' }).click()
  await expect(page.getByRole('img', { name: 'Scan to pair Jukebox for iPhone' })).toBeVisible()
  await page.getByRole('link', { name: 'All settings' }).click()
  await expect
    .poll(
      async () =>
        (await recordedCalls(page)).filter((c) => c.command === 'cancel_companion_pairing' && c.args.id === 'invite')
          .length
    )
    .toBe(1)
})

test('pairing explains a pending sign-in and cannot issue an invitation before it resolves', async ({ page }) => {
  await mockDesktop(page, { serveUrl: 'https://music.example.test', firstDeviceStatus: 'pending' })
  await page.goto('/remote/')
  const pair = page.getByRole('button', { name: 'Pair iPhone' })
  await expect(page.getByRole('status').filter({ hasText: 'Checking your Jellyfin sign-in' })).toBeVisible()
  await expect(pair).toHaveCount(0)
  await expect(page.getByRole('link', { name: 'Jellyfin settings' })).toHaveCount(0)
  await page.evaluate(() => window.dispatchEvent(new Event('fixture-devices-ready')))
  await expect(pair).toBeEnabled()
  expect((await recordedCalls(page)).filter((c) => c.command === 'companion_status')).toHaveLength(1)
  expect((await recordedCalls(page)).some((c) => c.command === 'begin_companion_pairing')).toBe(false)
})

test('Check status recovers a failed device lookup without reloading or starting a second server', async ({ page }) => {
  await mockDesktop(page, { serveUrl: 'https://music.example.test', firstDeviceStatus: 'failed' })
  await page.goto('/remote/')
  const alert = page.getByRole('alert').filter({ hasText: 'Couldn’t check paired devices' })
  await expect(alert).toBeVisible()
  await expect(page.getByRole('button', { name: 'Pair iPhone' })).toHaveCount(0)
  await page.getByRole('button', { name: 'Check status' }).press('Enter')
  await expect(page.getByRole('button', { name: 'Pair iPhone' })).toBeEnabled()
  await expect(alert).toHaveCount(0)
  const calls = await recordedCalls(page)
  expect(calls.filter((c) => c.command === 'companion_status')).toHaveLength(2)
  expect(calls.some((c) => /^(start_tailscale_serve|begin_companion_pairing)$/.test(c.command))).toBe(false)
})
