import { expect, test } from '@playwright/test'
import { mockDesktop, recordedCalls, setPhoneHistory } from './fixtures'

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

test('first pairing starts both parts on demand and the one switch closes them and the invitation', async ({
  page,
}) => {
  await mockDesktop(page, { pausedLocal: true, listenerEnabled: false })
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText: (text: string) => sessionStorage.setItem('copied', text) },
    })
  })
  await page.goto('/remote/')
  const access = page.getByRole('switch', { name: 'Allow connections' })
  const copy = page.getByRole('button', { name: 'Copy pairing link' })
  const pair = page.getByRole('button', { name: 'Pair iPhone' })
  const qr = page.getByRole('img', { name: 'Scan to pair Jukebox for iPhone' })
  await expect(pair).toBeEnabled()
  await expect(access).toHaveCount(0)
  await expect(qr).toHaveCount(0)
  expect(
    (await recordedCalls(page)).some((c) =>
      /^(start_tailscale_serve|set_remote_access_enabled|begin_companion_pairing)$/.test(c.command)
    )
  ).toBe(false)
  await pair.press('Enter')
  await expect(qr).toBeVisible()
  await expect(access).toBeChecked()
  const mutations = async () =>
    (await recordedCalls(page))
      .filter((call) =>
        ['set_remote_access_enabled', 'start_tailscale_serve', 'stop_tailscale_serve'].includes(call.command)
      )
      .map((call) => call.args.enabled ?? call.command)
  expect(await mutations()).toEqual([true, 'start_tailscale_serve'])
  await expect.poll(() => qr.evaluate((el) => el.clientWidth)).toBe(144)
  await expect(qr.locator('svg path')).toHaveCount(1)
  await copy.click()
  await expect(page.getByText('Pairing link copied.')).toBeVisible()
  expect(await page.evaluate(() => sessionStorage.getItem('copied'))).toMatch(/^jukebox:\/\/pair\?v=1&origin=/)
  await access.press('Space')
  await expect(copy).toHaveCount(0)
  await expect(qr).toHaveCount(0)
  await expect(pair).toBeEnabled()
  expect(await mutations()).toEqual([true, 'start_tailscale_serve', 'stop_tailscale_serve', false])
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

for (const listenerEnabled of [false, true]) {
  test(`a failed first pair leaves an initially ${listenerEnabled ? 'running' : 'stopped'} listener unchanged`, async ({
    page,
  }) => {
    await mockDesktop(page, { failServe: true, listenerEnabled })
    await page.goto('/remote/')
    await page.getByRole('button', { name: 'Pair iPhone' }).click()
    await expect(page.getByRole('alert')).toHaveText('Private route failed.')
    const calls = await recordedCalls(page)
    expect(calls.filter((c) => c.command === 'set_remote_access_enabled').map((c) => c.args.enabled)).toEqual(
      listenerEnabled ? [] : [true, false]
    )
    expect(calls.some((c) => c.command === 'begin_companion_pairing')).toBe(false)
    await expect(page.getByRole('img', { name: /Scan to pair/ })).toHaveCount(0)
  })
}

test('a remembered iPhone can come online and go offline without a new pairing', async ({ page }) => {
  await mockDesktop(page, { playbackPhone: true, listenerEnabled: false })
  await page.goto('/remote/')
  const access = page.getByRole('switch', { name: 'Allow connections' })
  const unpair = page.getByRole('button', { name: 'Unpair iPhone' })
  await expect(unpair).toBeEnabled()
  await expect(access).not.toBeChecked()
  await access.click()
  await expect(access).toBeChecked()
  await expect(page.getByRole('button', { name: 'Add device' })).toBeEnabled()
  await access.click()
  await expect(page.getByText('Offline. Your devices stay paired.')).toBeVisible()
  await expect(unpair).toBeEnabled()
  const session = (await recordedCalls(page))
    .filter((call) =>
      /^(set_remote_access_enabled|start_tailscale_serve|stop_tailscale_serve|revoke_companion|begin_companion_pairing|set_companion_rankings)$/.test(
        call.command
      )
    )
    .map((call) => call.args.enabled ?? call.command)
  expect(session).toEqual([true, 'start_tailscale_serve', 'stop_tailscale_serve', false])
  await unpair.press('Enter')
  await expect(unpair).toHaveCount(0)
  await expect(page.getByRole('button', { name: 'Pair iPhone' })).toBeEnabled()
  expect((await recordedCalls(page)).filter((call) => call.command === 'revoke_companion')).toHaveLength(1)
})

test('a shared HTTPS endpoint survives going offline and reconnecting with a paired phone', async ({ page }) => {
  const serveUrl = 'https://music.example.test:9443'
  await mockDesktop(page, { serveUrl, playbackPhone: true })
  await page.goto('/remote/')
  const access = page.getByRole('switch', { name: 'Allow connections' })
  const unpair = page.getByRole('button', { name: 'Unpair iPhone' })
  const add = page.getByRole('button', { name: 'Add device' })
  await expect(access).toBeChecked()
  await expect(add).toBeEnabled()
  await expect(page.getByText('Connected', { exact: true })).toBeVisible()
  await expect(page.getByText(/Another iPhone|Connection details|Check status|Tailscale|local server/i)).toHaveCount(0)
  const controls = page.getByRole('region', { name: 'Playback devices controls' })
  await expect(controls.getByRole('switch')).toHaveCount(1)
  const rankings = page.getByRole('switch', { name: 'Share rankings with iPhone' })
  await expect(rankings).not.toBeChecked()
  await access.press('Space')
  await expect(access).not.toBeChecked()
  await expect(unpair).toBeEnabled()
  await expect(add).toHaveCount(0)
  await expect(page.getByText('Offline. Your devices stay paired.')).toBeVisible()
  await expect(page.getByText(serveUrl)).toHaveCount(0)
  await access.press('Enter')
  await expect(access).toBeChecked()
  await expect(add).toBeEnabled()
  await expect(unpair).toBeEnabled()
  await expect(rankings).not.toBeChecked()
  const calls = await recordedCalls(page)
  expect(calls.filter((c) => c.command === 'set_remote_access_enabled').map((c) => c.args.enabled)).toEqual([
    false,
    true,
  ])
  expect(
    calls.some((c) =>
      /^(start_tailscale_serve|stop_tailscale_serve|revoke_companion|begin_companion_pairing|set_companion_rankings)$/.test(
        c.command
      )
    )
  ).toBe(false)
  await add.press('Enter')
  await expect(page.getByRole('img', { name: /Scan to pair/ })).toBeVisible()
  await expect(unpair).toBeEnabled()
  await page.evaluate(() => window.dispatchEvent(new Event('focus')))
  await expect
    .poll(async () => (await recordedCalls(page)).filter((c) => c.command === 'get_tailscale_status').length)
    .toBe(2)
  await expect(page.getByRole('img', { name: /Scan to pair/ })).toBeVisible()
  await access.click()
  await expect(page.getByRole('img', { name: /Scan to pair/ })).toHaveCount(0)
  await expect
    .poll(async () => (await recordedCalls(page)).filter((c) => c.command === 'cancel_companion_pairing').length)
    .toBe(1)
  await expect(unpair).toBeEnabled()
})

test('the installation link is opt-in and returning from Tailscale restores setup without starting anything', async ({
  page,
}) => {
  await mockDesktop(page, { noTailscale: true, listenerEnabled: false })
  await page.goto('/remote/')
  const get = page.getByRole('button', { name: 'Get Tailscale' })
  await expect(get).toBeEnabled()
  await expect(page.getByRole('button', { name: 'Pair iPhone' })).toHaveCount(0)
  await expect(page.getByRole('switch')).toHaveCount(0)
  expect((await recordedCalls(page)).some((c) => c.command === 'open_tailscale_download')).toBe(false)
  await get.press('Enter')
  await expect
    .poll(async () => (await recordedCalls(page)).filter((c) => c.command === 'open_tailscale_download').length)
    .toBe(1)
  await page.evaluate(() => {
    window.dispatchEvent(new Event('fixture-tailscale-installed'))
    window.dispatchEvent(new Event('focus'))
  })
  await expect(page.getByRole('button', { name: 'Pair iPhone' })).toBeEnabled()
  await expect(get).toHaveCount(0)
  expect(
    (await recordedCalls(page)).some((c) =>
      /^(set_remote_access_enabled|start_tailscale_serve|begin_companion_pairing)$/.test(c.command)
    )
  ).toBe(false)
})

test('Jellyfin links to the one place to share and manage paired phones', async ({ page }) => {
  await mockDesktop(page, { serveUrl: 'https://music.example.test:8443' })
  await page.goto('/settings/jellyfin/')
  await expect(page.getByText('Private web player')).toHaveCount(0)
  await page.locator('#paired-iphones').getByRole('link', { name: 'Playback devices' }).click()
  await expect(page.getByRole('button', { name: 'Pair iPhone' })).toBeVisible()
  await expect(page.getByText(/Local files stay/)).toBeVisible()
  await expect(page.getByText(/share daily listening time/)).toBeVisible()
  await expect(page.getByRole('switch', { name: 'Share Jellyfin playback' })).toHaveCount(0)
})

test('pairing grants same-account playback and respects a daily-only choice without a second prompt', async ({ page }) => {
  await mockDesktop(page, { serveUrl: 'https://music.example.test:8443', phoneManagedHistory: true })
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
  await expect(page.getByText(/Daily Jellyfin totals sync automatically/)).toContainText('include song history on iPhone')
  await expect(browser).toHaveCount(0)
  await page.getByRole('button', { name: 'Copy pairing link' }).click()
  await expect(page.getByText('Pairing link copied.')).toBeVisible()
  expect(await page.evaluate(() => sessionStorage.getItem('copied'))).toBe(
    'jukebox://pair?v=1&origin=https%3A%2F%2Fmusic.example.test%3A8443#' + 'a'.repeat(64)
  )
  const host = page.getByText('music.example.test:8443', { exact: true })
  await expect(host).toBeVisible()
  await expect(page.locator('body')).not.toContainText('jukebox://pair')
  await expect(page.locator('body')).not.toContainText('a'.repeat(64))
  await page.getByRole('button', { name: 'Cancel', exact: true }).press('Space')
  await expect(browser).toHaveCount(0)
  await expect(code).toHaveCount(0)
  await expect(host).toHaveCount(0)
  await pair.click()
  await expect(code).toBeVisible()
  await page.evaluate(() => window.dispatchEvent(new Event('fixture-pair')))
  const revoke = page.getByRole('button', { name: 'Unpair iPhone' })
  await expect(revoke).toBeVisible()
  await expect(browser).toHaveCount(0)
  await expect(code).toHaveCount(0)
  await expect(page.getByText(/can control Jellyfin playback/)).toBeVisible()
  const devices = page.getByRole('region', { name: 'Paired devices' })
  await expect(devices.getByText('Connected · Daily totals only')).toBeVisible()
  await expect(devices.getByText(/Playback devices → Include song history/)).toBeVisible()
  await expect(devices.getByRole('switch')).toHaveCount(0)
  await expect(page.getByRole('switch', { name: /Play Here/ })).toHaveCount(0)
  for (const width of [800, 1000, 1440]) {
    await page.setViewportSize({ width, height: 850 })
    await expect
      .poll(() => page.locator('.settings-workspace').evaluate((el) => el.scrollWidth - el.clientWidth))
      .toBe(0)
  }
  await revoke.click()
  await expect(revoke).toHaveCount(0)
  await expect(devices).toHaveCount(0)
  await expect(page.getByText('iPhone unpaired.')).toBeVisible()
  expect(
    (await recordedCalls(page))
      .filter((c) => ['revoke_companion', 'cancel_companion_pairing'].includes(c.command))
      .map((c) => c.command)
  ).toEqual(['cancel_companion_pairing', 'revoke_companion'])
})

test('an address change cancels the invitation before showing a mismatched host or QR', async ({ page }) => {
  await mockDesktop(page, { serveUrl: 'https://music.example.test:8443', pairingUrl: 'https://other.example.test:8443' })
  await page.goto('/remote/')
  await page.getByRole('button', { name: 'Pair iPhone' }).click()
  await expect(page.getByRole('alert')).toContainText('private address changed')
  await expect(page.getByRole('img', { name: /Scan to pair/ })).toHaveCount(0)
  await expect(page.getByRole('button', { name: 'Copy pairing link' })).toHaveCount(0)
  await expect(page.locator('body')).not.toContainText('other.example.test')
  expect((await recordedCalls(page)).filter((c) => c.command === 'cancel_companion_pairing')).toHaveLength(1)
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
  await expect
    .poll(async () => (await recordedCalls(page)).filter((c) => c.command === 'companion_status').length)
    .toBe(1)
  await page.evaluate(() => window.dispatchEvent(new Event('fixture-devices-ready')))
  await expect(pair).toBeEnabled()
  expect((await recordedCalls(page)).filter((c) => c.command === 'companion_status')).toHaveLength(1)
  expect((await recordedCalls(page)).some((c) => c.command === 'begin_companion_pairing')).toBe(false)
})

test('A targeted retry recovers a failed device lookup without reloading or starting a second server', async ({
  page,
}) => {
  await mockDesktop(page, { serveUrl: 'https://music.example.test', firstDeviceStatus: 'failed' })
  await page.goto('/remote/')
  const alert = page.getByRole('alert').filter({ hasText: 'Couldn’t check paired devices' })
  await expect(alert).toBeVisible()
  await expect(page.getByRole('button', { name: 'Pair iPhone' })).toHaveCount(0)
  await page.getByRole('button', { name: 'Try again' }).press('Enter')
  await expect(page.getByRole('button', { name: 'Pair iPhone' })).toBeEnabled()
  await expect(alert).toHaveCount(0)
  const calls = await recordedCalls(page)
  expect(calls.filter((c) => c.command === 'companion_status')).toHaveLength(2)
  expect(calls.some((c) => /^(start_tailscale_serve|begin_companion_pairing)$/.test(c.command))).toBe(false)
})

test('phone-managed song history updates live without desktop writes or re-pairing', async ({ page }) => {
  await mockDesktop(page, {
    playbackPhone: true,
    serveUrl: 'https://music.example.test:8443',
    phoneManagedHistory: true,
    rankingSync: true,
  })
  await page.goto('/remote/')
  const devices = page.getByRole('region', { name: 'Paired devices' })
  const shared = devices.getByText('Connected · Daily totals and song history')
  await expect(shared).toBeVisible()
  await expect(devices.getByRole('switch')).toHaveCount(0)
  await setPhoneHistory(page, false)
  await expect(devices.getByText('Connected · Daily totals only')).toBeVisible()
  await setPhoneHistory(page, true)
  await expect(shared).toBeVisible()
  await expect(page.getByRole('button', { name: 'Unpair iPhone' })).toBeEnabled()
  const actions = (await recordedCalls(page)).map((c) => c.command)
  expect(actions).not.toContain('set_companion_rankings')
  expect(actions).not.toContain('revoke_companion')
  expect(actions).not.toContain('begin_companion_pairing')
})

test('a newly paired iPhone leaves an earlier phone and its permission untouched', async ({ page }) => {
  await mockDesktop(page, { playbackPhone: true, serveUrl: 'https://music.example.test:8443' })
  await page.goto('/remote/')
  const devices = page.getByRole('region', { name: 'Paired devices' })
  const toggle = devices.getByRole('switch', { name: 'Share rankings with iPhone' })
  await expect(toggle).not.toBeChecked()
  await page.getByRole('button', { name: 'Add device' }).click()
  await expect(page.getByRole('img', { name: /Scan to pair/ })).toBeVisible()
  await page.evaluate(() =>
    window.dispatchEvent(
      new CustomEvent('fixture-pair', {
        detail: { id: 'second', name: 'New phone', rankingsManagedByPhone: true, rankingsEnabled: true },
      })
    )
  )
  await expect(devices.getByText('Connected · Daily totals and song history')).toBeVisible()
  await expect(devices.getByRole('switch')).toHaveCount(1)
  await expect(toggle).not.toBeChecked()
  await devices.getByRole('button', { name: 'Unpair New phone' }).click()
  await expect(devices.getByText('New phone')).toHaveCount(0)
  await expect(toggle).not.toBeChecked()
  expect((await recordedCalls(page)).some((c) => c.command === 'set_companion_rankings')).toBe(false)
})

test('earlier pairings keep separate desktop permission without losing playback', async ({ page }) => {
  await mockDesktop(page, { playbackPhone: true })
  await page.goto('/remote/')
  const toggle = page.getByRole('switch', { name: 'Share rankings with iPhone' })
  await expect(toggle).not.toBeChecked()
  await toggle.click()
  await expect(toggle).toBeChecked()
  await expect(page.getByText(/Playback devices → Include song history/)).toBeVisible()
  await toggle.press('Space')
  await expect(toggle).not.toBeChecked()
  await expect(page.getByRole('button', { name: 'Unpair iPhone' })).toBeEnabled()
  const calls = await recordedCalls(page)
  expect(calls.filter((c) => c.command === 'set_companion_rankings').map((c) => c.args)).toEqual([
    { id: 'phone', enabled: true },
    { id: 'phone', enabled: false },
  ])
  expect(calls.some((c) => c.command === 'revoke_companion')).toBe(false)
})
