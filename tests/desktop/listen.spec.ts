import { expect, test, type Page } from '@playwright/test'
import { finishSourceDiscovery, finishSourceQuery, mockDesktop, recordedCalls } from './fixtures'

async function commands(page: Page, type: string) {
  return (await recordedCalls(page)).flatMap((call) => {
    if (call.command !== 'dispatch_playback_command') return []
    const { command } = call.args.request as {
      command: { type: string; entries?: { trackId: string }[]; trackIds?: string[]; startIndex?: number }
    }
    return command.type === type ? [command] : []
  })
}

test('browse records, select a track and queue or play using only the keyboard', async ({ page }) => {
  await mockDesktop(page, { exposeSources: true })
  await page.goto('/')
  const main = page.getByRole('main')
  const table = main.getByRole('table')
  await expect(table.getByRole('button', { name: 'Play Track 1 by Fixture artist', exact: true })).toBeVisible()
  await expect(main.getByRole('group', { name: 'Record shelf' }).locator(':scope > :is(button,a)')).toHaveCount(15)
  const active = main.locator('.listen-cover')
  await expect(active).toHaveAttribute('aria-label', 'Album 4 by Fixture artist')
  await page.keyboard.press('ArrowRight')
  await expect(table.getByRole('button', { name: 'Play Local Song 1 by Local Artist 1', exact: true })).toBeVisible()
  await expect(active).toHaveAttribute('aria-label', 'Local Album 5 by Local artist')
  await page.keyboard.press('h')
  await expect(table.getByRole('button', { name: 'Play Track 1 by Fixture artist', exact: true })).toBeVisible()
  await page.keyboard.press('j')
  await page.keyboard.press('q')
  await expect
    .poll(async () => (await commands(page, 'enqueue')).at(-1)?.entries?.[0].trackId)
    .toBe('jf_aa10aa10aa10aa10_a1_1')
  await page.keyboard.press('Enter')
  await expect.poll(async () => (await commands(page, 'replaceContext')).at(-1)?.startIndex).toBe(1)
  await page.keyboard.press('l')
  await expect(main.getByRole('button', { name: 'Play album' })).toBeEnabled()
  await expect(table.getByRole('button', { name: 'Play Local Song 1 by Local Artist 1', exact: true })).toBeVisible()
  await page.keyboard.press('Enter')
  await expect.poll(async () => (await commands(page, 'replaceContext')).at(-1)?.trackIds?.[0]).toBe('local-0')
  expect((await commands(page, 'replaceContext')).at(-1)?.startIndex).toBe(0)
})

test('a collapsed sleeve opens the group and both exact copies remain accessible', async ({ page }) => {
  await mockDesktop(page, { exposeSources: true, groupedCopies: true })
  await page.goto('/')
  const main = page.getByRole('main')
  await main.getByRole('button', { name: 'Local Album 1 by Local artist', exact: true }).click()
  const cover = main.getByRole('link', { name: 'Local Album 1 by Local artist', exact: true })
  await expect(cover).toHaveAttribute('href', /albums\/view/)
  await main.getByRole('button', { name: 'Copies Local Album 1' }).click()
  const copies = page.getByRole('dialog', { name: 'Copies Local Album 1' })
  await expect(copies.getByRole('link', { name: /On this device/ })).toHaveAttribute('href', /local-album-0/)
  await expect(copies.getByRole('link', { name: /Fixture music/ })).toHaveAttribute('href', /jf_/)
  await page.keyboard.press('ArrowRight')
  await page.keyboard.press('Escape')
  await expect(cover).toBeVisible()
  await cover.press('Enter')
  await expect(page).toHaveURL(/albums\/view/)
})

test('Listen shortcuts never steal arrows from resizing, selectors or the shortcuts dialog', async ({ page }) => {
  await mockDesktop(page, { exposeSources: true })
  await page.goto('/')
  const main = page.getByRole('main')
  const handle = main.getByRole('separator', { name: 'Resize Title column' })
  await expect(handle).toBeVisible()
  const active = main.locator('.listen-cover')
  const name = 'Album 4 by Fixture artist'
  await expect(active).toHaveAttribute('aria-label', name)
  await handle.press('ArrowRight')
  await expect(handle).toHaveAttribute('aria-valuenow', '270')
  await expect(active).toHaveAttribute('aria-label', name)
  await main.getByRole('combobox').selectOption('barelyPlayed')
  await expect
    .poll(async () =>
      (await recordedCalls(page)).some(
        ({ args }) => (args.query as { listen?: { shelf: string } })?.listen?.shelf === 'barelyPlayed'
      )
    )
    .toBe(true)
  await expect(active).toHaveAttribute('aria-label', name)
  await page.keyboard.press('Tab')
  await page.keyboard.press('?')
  await expect(page.getByRole('dialog', { name: 'Keyboard shortcuts' })).toContainText('Browse records')
  await page.keyboard.press('ArrowLeft')
  await expect(active).toHaveAttribute('aria-label', name)
})

test('radio tunes silently, queues the visible mix in one edit, and handles an empty station', async ({ page }) => {
  await mockDesktop(page, { exposeSources: true })
  await page.goto('/#radio')
  const main = page.getByRole('main')
  const tuner = main.getByRole('slider', { name: 'Radio station' })
  await expect(tuner).toHaveValue('2')
  expect(
    (await recordedCalls(page)).some(
      ({ args }) => (args.query as { listen?: { kind: string } })?.listen?.kind === 'crate'
    )
  ).toBe(false)
  await tuner.press('ArrowRight')
  await expect(tuner).toHaveValue('3')
  await expect(main.getByRole('heading', { name: 'Deep cuts' })).toBeVisible()
  await expect(main.getByRole('button', { name: 'Play Track 1 by Fixture artist', exact: true })).toBeVisible()
  await expect(main.getByRole('button', { name: 'Play mix' })).toBeEnabled()
  expect(await commands(page, 'replaceContext')).toHaveLength(0)
  await main.getByRole('button', { name: 'Add all to queue' }).click()
  await expect.poll(async () => (await commands(page, 'enqueue')).length).toBe(1)
  const entries = (await commands(page, 'enqueue'))[0].entries!
  expect(entries).toHaveLength(20)
  expect(entries.slice(0, 2).map((e) => e.trackId)).toEqual(['local-0', 'jf_aa10aa10aa10aa10_a1_0'])
  await main.getByRole('button', { name: 'Favorites', exact: true }).click()
  await expect(main.getByText('Star a track to start a favorites mix.')).toBeVisible()
  await expect(main.getByRole('button', { name: 'Play mix' })).toBeDisabled()
})

test('rewind keeps repeat occurrences and changes sessions with the keyboard', async ({ page }) => {
  await mockDesktop(page, { exposeSources: true })
  await page.goto('/#rewind')
  const main = page.getByRole('main')
  await expect(main.getByText('3 tracks · 8 min listened')).toBeVisible()
  await main.getByRole('button', { name: 'Replay', exact: true }).click()
  const remote = 'jf_aa10aa10aa10aa10_a1_0'
  await expect
    .poll(async () => (await commands(page, 'replaceContext')).at(-1)?.trackIds)
    .toEqual([remote, 'local-0', remote])
  await page.keyboard.press('ArrowLeft')
  await expect(main.getByText('1 track · 2 min listened')).toBeVisible()
  await expect(main.getByRole('table').getByRole('button', { name: /^Play Track 1 by/ })).toHaveCount(0)
  await expect(main.getByRole('table').getByRole('button', { name: /^Play Local Song 1 by/ })).toBeVisible()
})

test('Listen views fit a small window and support keyboard navigation and history', async ({ page }) => {
  await page.setViewportSize({ width: 800, height: 600 })
  await mockDesktop(page, { exposeSources: true })
  await page.goto('/songs/')
  await expect(page.getByRole('main').getByRole('table')).toBeVisible()
  await page.keyboard.press('Shift+h')
  const main = page.getByRole('main')
  await expect(main.locator('.listen-cover')).toBeInViewport()
  await main.getByRole('link', { name: 'Radio' }).press('Enter')
  const dial = main.getByRole('slider', { name: 'Radio station' })
  await expect(dial).toHaveValue('2')
  await expect(main.getByRole('button', { name: 'Play mix' })).toBeEnabled()
  await page.keyboard.press('ArrowRight')
  await expect(dial).toHaveValue('3')
  await main.getByRole('link', { name: 'Rewind' }).press('Enter')
  await expect(main.getByRole('button', { name: 'Replay', exact: true })).toBeInViewport()
  await expect(page).toHaveURL(/#rewind$/)
  await page.goBack()
  await expect(dial).toBeInViewport()
  await page.goBack()
  await expect(main.locator('.listen-cover')).toBeInViewport()
  expect(await commands(page, 'replaceContext')).toHaveLength(0)
})

test('a late mixed shelf cannot replace a new local-only selection', async ({ page }) => {
  await mockDesktop(page, { exposeSources: true, holdFirstSourceQuery: true })
  await page.goto('/')
  const main = page.getByRole('main')
  await expect(main.locator('.listen-cover')).toHaveAttribute('aria-label', /^Local Album/)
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
  await expect(main.locator('.listen-cover')).toHaveAttribute('aria-label', /^Local Album/)
  await expect(main.getByRole('table').getByRole('button', { name: /^Play Local Song 1 by/ })).toBeVisible()
  await main.getByRole('button', { name: 'Next record' }).press('ArrowRight')
  await expect(main.locator('.listen-cover')).toHaveAttribute('aria-label', 'Local Album 9 by Local artist')
  await page.keyboard.press('Enter')
  await expect.poll(async () => (await commands(page, 'replaceContext')).at(-1)?.trackIds?.[0]).toBe('local-0')
})
