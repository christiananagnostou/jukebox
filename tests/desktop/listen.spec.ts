import { expect, test, type Page } from '@playwright/test'
import { finishSourceDiscovery, finishSourceQuery, mockDesktop, recordedCalls, setPairedListening, setPhoneHistory } from './fixtures'

async function commands(page: Page, type: string) {
  return (await recordedCalls(page)).flatMap((call) => {
    if (call.command !== 'dispatch_playback_command') return []
    const { command } = call.args.request as {
      command: { type: string; entries?: { trackId: string }[]; trackIds?: string[]; startIndex?: number }
    }
    return command.type === type ? [command] : []
  })
}

const remote = 'jf_aa10aa10aa10aa10_a1_0'
const day = (page: Page, key: number) => page.locator(`[data-listen-date="${key}"]`)
const errors = new WeakMap<Page, string[]>()
test.afterEach(async ({ page }) => {
  expect(errors.get(page)).toEqual([])
})
test.beforeEach(async ({ page }) => {
  errors.set(page, [])
  page.on('pageerror', (error) => errors.get(page)!.push(error.message))
  page.on('console', (msg) => {
    if (msg.type() === 'error' && msg.text().includes('QWIK ERROR')) errors.get(page)!.push(msg.text().slice(0, 180))
  })
  await page.clock.setFixedTime(new Date('2026-12-18T12:00:00'))
})

async function openHistory(page: Page) {
  await mockDesktop(page, { exposeSources: true })
  await page.goto('/')
  const main = page.getByRole('main')
  await expect(main.locator('.listening-legend [data-kind=remote]')).toBeVisible()
  return main
}

test('calendar groups by day, compares partial periods and drills down without starting playback', async ({ page }) => {
  const main = await openHistory(page)
  await expect(main.getByRole('heading', { name: 'December 2026' })).toBeVisible()
  await expect(main.locator('[data-listen-date]')).toHaveCount(31)
  await expect(day(page, 20261219)).toBeDisabled()
  await expect(day(page, 20261207).locator('i')).toHaveCount(2)
  await expect(main.getByRole('table', { name: /Listening time by weekday/ }).getByRole('cell')).toHaveCount(169)
  await day(page, 20261207).hover()
  await expect(main.locator('.listening-facts').first()).toContainText('December 7, 2026')
  await expect(main.locator('.listening-legend')).toContainText('12m')
  await main.getByRole('combobox', { name: 'Listening period' }).selectOption('Week')
  await expect(main.locator('[data-listen-date]')).toHaveCount(7)
  await expect(main.getByRole('button', { name: 'Next week' })).toBeDisabled()
  await main.getByRole('combobox', { name: 'Listening period' }).selectOption('Year')
  await expect(main.locator('[data-listen-date]')).toHaveCount(12)
  await page.keyboard.press('ArrowLeft')
  await expect(day(page, 20261201)).toBeFocused()
  await expect(main.getByRole('button', { name: 'Replay day' })).toHaveCount(0)
  await page.keyboard.press('h')
  await expect(day(page, 20261101)).toBeFocused()
  await page.keyboard.press('Enter')
  await expect(main.getByRole('heading', { name: 'November 2026' })).toBeVisible()
  await expect(main.locator('[data-listen-date]')).toHaveCount(30)
  await main.getByRole('button', { name: 'Today', exact: true }).click()
  await expect(day(page, 20261207)).toBeEnabled()
  await main.getByRole('combobox', { name: 'Listening period' }).selectOption('Year')
  await main.getByRole('button', { name: 'Previous year' }).click()
  await expect(main.getByText('No listening history for 2025.')).toBeVisible()
  await expect(main.locator('[data-listen-date]')).toHaveCount(0)
  expect(await commands(page, 'replaceContext')).toHaveLength(0)
})

test('replay and queue a whole day in order with the same repeated Jellyfin track', async ({ page }) => {
  const main = await openHistory(page)
  await day(page, 20261207).click()
  await expect(main.getByText('3 listens · 18 min')).toBeVisible()
  const rows = main.getByRole('table')
  await expect(rows.getByRole('button', { name: 'Play Track 1 by Fixture artist', exact: true })).toHaveCount(2)
  await main.getByRole('button', { name: 'Add all to queue' }).click()
  await expect
    .poll(async () => (await commands(page, 'enqueue')).at(-1)?.entries?.map((e) => e.trackId))
    .toEqual([remote, 'local-0', remote])
  await main.getByRole('button', { name: 'Replay day' }).click()
  await expect
    .poll(async () => (await commands(page, 'replaceContext')).at(-1)?.trackIds)
    .toEqual([remote, 'local-0', remote])
  await page.keyboard.press('Escape')
  await expect(main.getByRole('heading', { name: 'Top songs' })).toBeVisible()
})

test('browse days, queue and play by keyboard, without stealing column resize or dialog navigation', async ({
  page,
}) => {
  const main = await openHistory(page)
  await page.keyboard.press('l')
  await expect(main.getByRole('button', { name: 'Replay day' })).toBeEnabled()
  await expect(main.getByRole('heading', { name: 'December 1, 2026' })).toBeVisible()
  // No settling time between moving and queueing, including on a cold load.
  await page.evaluate(() => {
    for (const key of ['j', 'q'])
      document.body.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }))
  })
  await expect.poll(async () => (await commands(page, 'enqueue')).at(-1)?.entries?.[0].trackId).toBe('local-0')
  await page.keyboard.press('Enter')
  await expect.poll(async () => (await commands(page, 'replaceContext')).at(-1)?.startIndex).toBe(1)
  await page.keyboard.press('ArrowRight')
  await expect(main.getByText('1 listen · 2 min')).toBeVisible()
  const handle = main.getByRole('separator', { name: 'Resize Title column' })
  await handle.press('ArrowRight')
  await expect(handle).toHaveAttribute('aria-valuenow', '270')
  await expect(main.getByText('1 listen · 2 min')).toBeVisible()
  await page.keyboard.press('Tab')
  await page.keyboard.press('?')
  await expect(page.getByRole('dialog', { name: 'Keyboard shortcuts' })).toContainText('Browse listening days')
  await page.keyboard.press('ArrowLeft')
  await expect(main.getByText('1 listen · 2 min')).toBeVisible()
})

test('top artists and albums navigate to groups and a top song plays the exact source', async ({ page }) => {
  const main = await openHistory(page)
  for (const type of ['artists', 'albums']) {
    const list = main.getByRole('region', { name: 'Top ' + type })
    await expect(list.getByRole('link').first()).toHaveAttribute('href', new RegExp('/' + type + '/view/'))
  }
  await main
    .getByRole('region', { name: 'Top songs' })
    .getByRole('button', { name: 'Play Track 1 by Fixture artist', exact: true })
    .click()
  await expect.poll(async () => (await commands(page, 'replaceContext')).at(-1)?.trackIds?.[1]).toBe(remote)
  expect((await commands(page, 'replaceContext')).at(-1)?.startIndex).toBe(1)
})

test('small window fits the overview and keeps the day controls and tracks visible', async ({ page }) => {
  await page.setViewportSize({ width: 800, height: 600 })
  const main = await openHistory(page)
  const body = main.locator('.listening-body')
  expect(await body.evaluate((el) => el.scrollWidth - el.clientWidth)).toBe(0)
  await day(page, 20261207).click()
  await expect(main.getByRole('button', { name: 'Replay day' })).toBeEnabled()
  await expect(main.getByRole('button', { name: 'Back to overview' })).toBeInViewport({ ratio: 1 })
  await expect(main.getByRole('table').getByRole('button', { name: /^Play Local Song/ })).toBeInViewport()
  expect(await body.evaluate((el) => el.scrollHeight - el.clientHeight)).toBe(0)
})

test('sidebar actions share interaction tokens and Listen is centered between the rules', async ({ page }) => {
  const main = await openHistory(page)
  const primary = page.locator('.nav-index-primary')
  const gaps = await primary.evaluate((el) => {
    const a = el.getBoundingClientRect()
    const b = el.querySelector('a')!.getBoundingClientRect()
    return [b.top - a.top, a.bottom - b.bottom - parseFloat(getComputedStyle(el).borderBottomWidth)]
  })
  expect(gaps[0]).toBe(gaps[1])
  const styles = []
  for (const selector of [
    '.nav-source-picker summary',
    '.nav-index-primary a',
    '.nav-index-scroll section a',
    '.nav-index-footer a',
    '.nav-index-footer button.nav-index-link',
  ]) {
    const button = page.locator(selector).first()
    await button.hover()
    await button.evaluate(async (el) => {
      await Promise.all(el.getAnimations().map((a) => a.finished))
    })
    styles.push(
      await button.evaluate((el) => {
        const s = getComputedStyle(el)
        return [s.height, s.borderRadius, s.backgroundColor, s.color]
      })
    )
  }
  expect(styles[0][2]).not.toBe('rgba(0, 0, 0, 0)')
  for (const style of styles) expect(style).toEqual(styles[0])
  await expect(main.getByRole('combobox', { name: 'Listening period' })).toHaveValue('Month')
})

test('a late mixed overview cannot replace a new local-only selection', async ({ page }) => {
  await mockDesktop(page, { exposeSources: true, holdFirstSourceQuery: true })
  await page.goto('/')
  const main = page.getByRole('main')
  await expect(day(page, 20261207)).toBeEnabled()
  await finishSourceDiscovery(page)
  const mixed = async () =>
    (await recordedCalls(page)).find(
      ({ command, args }) =>
        command === 'query_grouped_catalog' && (args.query as { sourceIds: string[] }).sourceIds.length === 2
    )
  await expect.poll(async () => Boolean(await mixed())).toBe(true)
  await page.getByLabel('Sources, All sources', { exact: true }).press('Enter')
  await page.getByRole('checkbox', { name: 'On this device' }).press('Space')
  await page.keyboard.press('Escape')
  await finishSourceQuery(page)
  await expect.poll(async () => Boolean((await mixed())?.done)).toBe(true)
  await expect(day(page, 20261207).locator('i')).toHaveCount(1)
  await expect(main.locator('.listening-legend [data-kind=remote]')).toHaveCount(0)
  await day(page, 20261207).click()
  await expect(main.getByRole('table').getByRole('button', { name: /^Play Local Song 1/ })).toBeVisible()
})

test('an open Listen page reflects a first sync, revocation and a fresh pairing', async ({ page }) => {
  const main = await openHistory(page)
  const devices = main.getByRole('group', { name: 'Listening devices' })
  await setPairedListening(page, true)
  await devices.getByRole('button', { name: /iPhone/ }).click()
  await day(page, 20261207).click()
  await expect(main.getByText('Replay is available for listening on this computer.')).toBeVisible()
  await setPairedListening(page, false)
  await expect(devices).toHaveCount(0)
  await expect(main.getByRole('heading', { name: 'Top songs' })).toBeVisible()
  await setPairedListening(page, true)
  await expect(main.getByRole('button', { name: 'All devices' })).toHaveAttribute('aria-pressed', 'true')
  await expect(main.getByRole('button', { name: 'Replay day' })).toHaveCount(0)
})

test('Listen responds to the phone choice without losing the selected device or daily time', async ({ page }) => {
  await mockDesktop(page, { exposeSources: true, pairedListening: true, phoneManagedHistory: true, rankingSync: true })
  await page.goto('/')
  const main = page.getByRole('main')
  const phone = main.getByRole('button', { name: /iPhone/ })
  const songs = main.getByRole('region', { name: 'Top songs' })
  const total = main.locator('.listening-metric strong')
  await phone.click()
  await expect(songs).toContainText('Track 3')
  await expect(total).toHaveText('1h28m')
  await setPhoneHistory(page, false)
  await expect(main.getByRole('heading', { name: 'Top days' })).toBeVisible()
  await expect(songs).toHaveCount(0)
  await expect(main.getByText(/song history|share song rankings|sync status/i)).toHaveCount(0)
  await expect(phone).toHaveAttribute('aria-pressed', 'true')
  await expect(total).toHaveText('1h28m')
  await setPhoneHistory(page, true)
  await expect(songs).toContainText('Track 3')
  await expect(total).toHaveText('1h28m')
})

test('paired time matches iPhone and filtering never replays phone-only listening', async ({ page }) => {
  await mockDesktop(page, { exposeSources: true, pairedListening: true, phoneManagedHistory: true })
  await page.goto('/')
  const main = page.getByRole('main')
  const controls = main.getByRole('group', { name: 'Listening devices' })
  const all = main.getByRole('button', { name: 'All devices' })
  const phone = controls.getByRole('button', { name: /iPhone/ })
  const mac = controls.getByRole('button', { name: /Mac/ })
  const total = main.locator('.listening-metric strong')
  await expect(all).toHaveAttribute('aria-pressed', 'true')
  await expect(total).toHaveText('4h5m')
  await expect(main.getByText(/song history|share song rankings|sync status/i)).toHaveCount(0)
  await expect(mac).toContainText('2h 37m')
  await expect(phone).toContainText('1h 28m')
  await expect(main.locator('.listening-breakdown')).toContainText('2h 22m from local files')
  await day(page, 20261207).hover()
  await expect(mac).toContainText('12m')
  await expect(phone).toContainText('9m')
  await expect(day(page, 20261207)).toHaveAccessibleName(/21 min/)
  await page.mouse.move(0, 0)
  const requests = async () => (await recordedCalls(page)).filter((c) => c.command === 'query_grouped_catalog').length
  const before = await requests()
  await phone.press('Enter')
  await expect(total).toHaveText('1h28m')
  await expect(main.getByText(/song history|share song rankings|sync status/i)).toHaveCount(0)
  await expect(main.getByRole('heading', { name: 'Top songs' })).toHaveCount(0)
  await day(page, 20261207).click()
  await expect(main.getByText('Replay is available for listening on this computer.')).toBeVisible()
  await expect(main.getByRole('button', { name: 'Replay day' })).toHaveCount(0)
  await page.keyboard.press('Escape')
  await mac.click()
  await expect(total).toHaveText('2h37m')
  await expect(main.getByRole('heading', { name: 'Top songs' })).toBeVisible()
  expect(await requests()).toBe(before)
  await all.click()
  await day(page, 20261207).click()
  await expect(main.getByText('Mac · 2 listens · 12 min')).toBeVisible()
  await expect(main.getByRole('table').getByRole('button', { name: /^Play Local Song/ })).toHaveCount(0)
  await expect(
    main.getByRole('table').getByRole('button', { name: 'Play Track 1 by Fixture artist', exact: true })
  ).toHaveCount(2)
  await expect(main.getByRole('button', { name: 'Replay day' })).toBeEnabled()
  expect(await commands(page, 'replaceContext')).toHaveLength(0)
  await main.getByRole('button', { name: 'Replay day' }).click()
  await expect.poll(async () => (await commands(page, 'replaceContext')).at(-1)?.trackIds).toEqual([remote, remote])
  await mac.click()
  await day(page, 20261207).click()
  await expect(main.getByText('Mac · 2 listens · 12 min')).toBeVisible()
  await page.keyboard.press('Escape')
  await main.getByRole('button', { name: /from local files/ }).click()
  await expect(total).toHaveText('2h22m')
  await day(page, 20261207).click()
  await expect(main.getByText('Mac · 1 listen · 6 min')).toBeVisible()
  await expect(main.getByRole('table').getByRole('button', { name: /Play Local Song 1 by/ })).toBeVisible()
})

test('device controls remain reachable with little room and disappear for a local-only scope', async ({ page }) => {
  await page.setViewportSize({ width: 900, height: 650 })
  await mockDesktop(page, { exposeSources: true, pairedListening: true })
  await page.goto('/')
  const main = page.getByRole('main')
  const controls = main.getByRole('group', { name: 'Listening devices' })
  await expect(controls).toBeVisible()
  await controls.getByRole('button', { name: /iPhone/ }).click()
  await main.getByRole('button', { name: 'Previous month' }).click()
  await expect(main.getByText('No listening time for this selection.')).toBeVisible()
  await main.getByRole('button', { name: 'All devices' }).click()
  await expect(main.locator('.listening-plot')).toBeVisible()
  expect(await controls.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBeTruthy()
  await page.getByLabel('Sources, All sources', { exact: true }).press('Enter')
  await page.getByRole('checkbox', { name: 'On this device' }).press('Space')
  await page.keyboard.press('Escape')
  await expect(controls).toHaveCount(0)
  await expect(main.locator('.listening-legend [data-kind=local]')).toBeVisible()
})

test('device cards toggle the same chart scale, ranked songs, discoveries, and recap without querying again', async ({
  page,
}) => {
  await mockDesktop(page, { exposeSources: true, pairedListening: true, rankingSync: true })
  await page.goto('/')
  const main = page.getByRole('main')
  const phone = main.getByRole('button', { name: /iPhone/ })
  const firstSong = main.getByRole('region', { name: 'Top songs' }).getByRole('button').first()
  await expect(main.getByText('Synced now')).toBeVisible()
  await expect(main.getByText('Jellyfin rankings')).toBeVisible()
  await expect(main.getByRole('region', { name: 'New artists' }).getByRole('link')).toBeVisible()
  await expect(main.getByRole('region', { name: 'Rediscovered albums' })).toContainText('38 days away')
  await expect(main.getByRole('region', { name: 'Monthly recap' })).toContainText('December on repeat')
  await expect(main.getByText('Best day · past year')).toBeVisible()
  await expect(main.getByText('+23%', { exact: true })).toBeVisible()
  await expect(main.getByText('16 days', { exact: true })).toBeVisible()
  await expect(firstSong).toContainText('Track 1')
  const scale = await main.locator('.listening-axis').innerText()
  const before = (await recordedCalls(page)).filter((c) => c.command === 'query_grouped_catalog').length
  await phone.click()
  await expect(phone).toHaveAttribute('aria-pressed', 'true')
  await expect(firstSong).toContainText('Track 3')
  await expect(main.locator('.listening-axis')).toHaveText(scale.replaceAll('\n', ''))
  await expect(main.getByRole('table', { name: /Listening time by weekday/ })).toHaveCount(0)
  await firstSong.click()
  await expect.poll(async () => (await commands(page, 'replaceContext')).at(-1)?.trackIds?.[0]).toMatch(/_2$/)
  await phone.click()
  await expect(phone).toHaveAttribute('aria-pressed', 'false')
  await expect(firstSong).toContainText('Track 1')
  expect((await recordedCalls(page)).filter((c) => c.command === 'query_grouped_catalog')).toHaveLength(before)
})

test('scrubbing previews a day without changing the headline or loading intermediate track lists', async ({ page }) => {
  await mockDesktop(page, { exposeSources: true, pairedListening: true, rankingSync: true })
  await page.goto('/')
  await expect(page.getByText('Jellyfin rankings')).toBeVisible()
  const point = async (key: number) => {
    const box = (await day(page, key).boundingBox())!
    return { x: box.x + box.width / 2, y: box.y + box.height * 0.75 }
  }
  const a = await point(20261203)
  const b = await point(20261207)
  const total = page.locator('.listening-metric strong')
  const dayCalls = async () =>
    (await recordedCalls(page)).filter(
      (c) =>
        c.command === 'query_grouped_catalog' && (c.args.query as { listen?: { kind: string } }).listen?.kind === 'day'
    )
  await page.mouse.move(a.x, a.y)
  await expect(page.locator('.listening-facts')).toContainText('December 3')
  await page.mouse.down()
  await page.mouse.move(b.x, b.y, { steps: 10 })
  await expect(page.locator('.listening-facts')).toContainText('December 7')
  await expect(total).toHaveText('4h5m')
  await expect(page.getByRole('button', { name: /iPhone/ })).toContainText('43%')
  expect(await dayCalls()).toHaveLength(0)
  await page.mouse.up()
  await expect(page.getByRole('button', { name: 'Replay day' })).toBeEnabled()
  await expect(page.getByRole('heading', { name: 'December 7, 2026' })).toBeVisible()
  expect(await dayCalls()).toHaveLength(1)
  expect(await commands(page, 'replaceContext')).toHaveLength(0)
  await page.keyboard.press('Escape')
  await expect(page.getByText('Jellyfin rankings')).toBeVisible()
})
