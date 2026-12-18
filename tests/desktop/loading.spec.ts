import { expect, test, type Page } from '@playwright/test'
import { finishCollectionCheck, finishPlaybackLookup, finishRouteCheck, mockDesktop, publishCatalog, recordedCalls } from './fixtures'

function measureTab(page: Page, label: string, firstRow: string) {
  return page.evaluate(
    ({ label, firstRow }) =>
      new Promise<{ ms: number; showedLoading: boolean }>((resolve, reject) => {
        const workspace = document.querySelector('.jellyfin-workspace')!
        const button = [...workspace.querySelectorAll<HTMLButtonElement>('.jellyfin-tabs button')].find(
          (candidate) => candidate.textContent?.trim() === label
        )!
        const start = performance.now()
        let showedLoading = false
        const observer = new MutationObserver(() => {
          showedLoading ||= Boolean(workspace.querySelector('.jellyfin-content[aria-busy="true"]'))
          const row = workspace.querySelector('.album-card-title, .library-browse-row, .songs-title')
          if (!row?.textContent?.includes(firstRow) || button.getAttribute('aria-pressed') !== 'true') return
          observer.disconnect()
          clearTimeout(deadline)
          resolve({ ms: Math.round(performance.now() - start), showedLoading })
        })
        const deadline = setTimeout(() => {
          observer.disconnect()
          reject(new Error(`No results for ${label}`))
        }, 5000)
        observer.observe(workspace, { subtree: true, childList: true, attributes: true })
        button.click()
      }),
    { label, firstRow }
  )
}

test('revisits all Jellyfin tabs without showing loading or requesting their pages again', async ({ page }) => {
  await mockDesktop(page)
  await page.goto('/jellyfin/')
  await expect(page.getByRole('link', { name: 'Open album Album 1', exact: true })).toBeVisible()

  const cold = [await measureTab(page, 'Artists', 'Artist 1'), await measureTab(page, 'Songs', 'Track 1')]
  const warm = [
    await measureTab(page, 'Albums', 'Album 1'),
    await measureTab(page, 'Artists', 'Artist 1'),
    await measureTab(page, 'Songs', 'Track 1'),
  ]
  const calls = (await recordedCalls(page)).filter((call) => call.command.startsWith('jellyfin_'))
  console.log(
    JSON.stringify({
      cold,
      warm,
      items: calls.filter((call) => call.command === 'jellyfin_query').length,
      artwork: calls.filter((call) => call.command === 'jellyfin_artwork_urls').length,
      bytes: calls.reduce((sum, call) => sum + call.bytes, 0),
    })
  )
  expect(calls.filter((call) => call.command === 'jellyfin_query')).toHaveLength(3)
  expect(calls.filter((call) => call.command === 'jellyfin_artwork_urls')).toHaveLength(0)
  expect(warm.every((sample) => !sample.showedLoading)).toBe(true)

  await publishCatalog(page)
  await expect(page.getByRole('button', { name: 'Play Track 1 by Fixture artist', exact: true })).toBeVisible()
  await expect(page.locator('.jellyfin-content')).toHaveAttribute('aria-busy', 'false')
  await expect(page.getByRole('button', { name: 'Refresh music', exact: true })).toHaveCount(0)
  expect((await recordedCalls(page)).filter((call) => call.command === 'jellyfin_query')).toHaveLength(4)

  const localRequests = async () => (await recordedCalls(page)).filter((call) => call.command === 'query_tracks').length
  const initialRequests = await localRequests()
  await page.keyboard.press('/')
  const search = page.getByRole('searchbox', { name: 'Search your music library' })
  await expect(search).toBeFocused()
  await search.fill('Live')
  await expect(page.getByRole('button', { name: 'Play Live Track 1 by Fixture artist', exact: true })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Songs', exact: true })).toHaveAttribute('aria-pressed', 'true')
  expect(await localRequests()).toBe(initialRequests)
})

test('loads local status independently, reuses it on return and rechecks both on request', async ({ page }) => {
  await mockDesktop(page, { holdFirstRouteCheck: true })
  await page.goto('/remote/')
  await expect(page.getByRole('heading', { name: 'Checking connection…' })).toBeVisible()
  await page.getByText('Connection details').click()
  await expect(page.getByRole('switch', { name: 'Run local server' })).toBeChecked()
  await expect(page.getByText('Checking Tailscale…', { exact: true })).toBeVisible()
  await expect(page.getByText('Install Tailscale', { exact: false })).toHaveCount(0)
  const controls = page.getByRole('region', { name: 'Playback devices controls' })
  const before = await controls.boundingBox()
  await finishRouteCheck(page)
  await expect(page.getByRole('button', { name: 'Start private listening' })).toBeEnabled()

  expect(await controls.boundingBox()).toEqual(before)
  const statusCalls = async () =>
    (await recordedCalls(page)).filter((call) =>
      ['get_remote_access_status', 'get_tailscale_status'].includes(call.command)
    )
  await page.getByRole('link', { name: 'Songs', exact: true }).click()
  await expect(page.getByRole('heading', { name: 'Songs', exact: true })).toBeVisible()
  await page.getByRole('link', { name: 'Playback devices', exact: true }).click()
  await expect(page.getByRole('button', { name: 'Start private listening' })).toBeEnabled()
  expect(await statusCalls()).toHaveLength(2)
  await page.getByRole('button', { name: 'Check status', exact: true }).click()
  await expect(page.getByRole('button', { name: 'Check status', exact: true })).toBeEnabled()
  expect(await statusCalls()).toHaveLength(4)
})

test('opens prefetched Jellyfin album and artist links from Now playing without a loading state', async ({ page }) => {
  await mockDesktop(page, { pausedJellyfin: true })
  await page.goto('/albums/')
  const reads = async () => (await recordedCalls(page)).filter((call) =>
    ['jellyfin_collection', 'jellyfin_query'].includes(call.command)
  )
  await expect.poll(async () => (await reads()).filter((call) => call.done !== undefined).length).toBe(4)
  const loading = await page.evaluateHandle(() => {
    const state = { showedLoading: false }
    const monitor = new MutationObserver(() => {
      state.showedLoading ||= Boolean(document.querySelector('.jellyfin-content[aria-busy="true"]'))
    })
    monitor.observe(document.querySelector('main')!, { subtree: true, childList: true, attributes: true })
    return { state, monitor }
  })
  const drawer = page.getByRole('region', { name: 'Now playing', exact: true })
  const album = drawer.getByRole('link', { name: 'Album 1', exact: true })
  const artist = drawer.getByRole('link', { name: 'Artist 1', exact: true })
  const albumRows = page.getByRole('table', { name: 'Album 1 tracks', exact: true })
  await album.click()
  await expect(albumRows).toBeVisible()
  await expect(albumRows.getByRole('button', { name: 'Play Track 1 by Fixture artist', exact: true })).toBeVisible()
  await artist.click()
  await expect(page.getByRole('heading', { level: 1, name: 'Artist 1', exact: true })).toBeVisible()
  await expect(page.getByRole('main').getByRole('link', { name: 'Open album Album 1', exact: true })).toBeVisible()
  await page.getByRole('navigation', { name: 'Primary navigation' }).getByRole('link', { name: 'Albums', exact: true }).click()
  await expect(page.getByRole('link', { name: 'Open album Local Album 1', exact: true })).toBeVisible()
  await album.click()
  await expect(albumRows).toBeVisible()
  expect(await reads()).toHaveLength(4)
  expect(await loading.evaluate(({ state, monitor }) => {
    monitor.disconnect()
    return state.showedLoading
  })).toBe(false)
  await loading.dispose()
})

test('shows and plays cold Jellyfin album rows while exact metadata is still pending', async ({ page }) => {
  await mockDesktop(page, { holdFirstCollection: true, albumSize: 305 })
  await page.goto('/jellyfin/album/#id=jf_aa10aa10aa10aa10_a1_ab00')
  await expect.poll(async () => {
    const calls = await recordedCalls(page)
    return calls.some((call) => call.command === 'jellyfin_query' && call.done !== undefined) &&
      calls.some((call) => call.command === 'jellyfin_collection' && call.done === undefined)
  }).toBe(true)
  const track = page.getByRole('button', { name: 'Play Track 2 by Fixture artist', exact: true })
  await expect(track).toBeVisible()
  await expect(page.locator('.jellyfin-content')).toHaveAttribute('aria-busy', 'false')
  await track.click()
  await expect.poll(async () => (await recordedCalls(page)).find(({command, args}) =>
    command === 'dispatch_playback_command' && (args.request as {command:{type:string}}).command.type === 'replaceContext'
  )?.args.request).toMatchObject({command:{ startIndex: 1 }})
  const albumReads = (await recordedCalls(page)).filter(({command,args}) =>
    command === 'jellyfin_query' && (args.query as {album:string}).album === 'ab00')
  expect(albumReads.map(({args}) => (args.query as {offset:number}).offset)).toEqual([0])
  await finishCollectionCheck(page)
  await expect(page.getByRole('table', { name: 'Album 1 tracks', exact: true })).toBeVisible()
  await expect(page.locator('.jellyfin-content')).toHaveAttribute('aria-busy', 'false')
  expect((await recordedCalls(page)).filter((call) => call.command === 'jellyfin_libraries')).toHaveLength(1)
})

test('restores duplicate Jellyfin queue entries without blocking the local Albums page', async ({ page }) => {
  await mockDesktop(page, { pausedJellyfin: true, holdPlaybackLookup: true })
  await page.goto('/albums/')
  const nowPlaying = page.getByRole('region', { name: 'Now playing', exact: true })
  const queue = page.getByRole('region', { name: 'Queued tracks', exact: true })

  await expect(page.getByRole('link', { name: 'Open album Local Album 1', exact: true })).toBeVisible()
  await expect(nowPlaying.getByRole('heading', { name: 'Jellyfin track' })).toBeVisible()
  await expect(nowPlaying.getByRole('button', { name: 'Play', exact: true })).toBeEnabled()
  await expect(queue.getByRole('listitem')).toHaveCount(2)
  await expect(queue.getByText('Jellyfin track', { exact: true })).toHaveCount(2)

  const started = await recordedCalls(page)
  const remote = started.filter((call) => call.command === 'jellyfin_resolve_tracks')
  expect(remote).toHaveLength(1)
  expect(remote[0].args.trackIds).toHaveLength(1)
  expect(remote[0].done).toBeUndefined()
  expect(started.some((call) => call.command === 'resolve_playback_tracks')).toBe(false)

  await finishPlaybackLookup(page)
  await expect(nowPlaying.getByRole('link', { name: 'Track 1', exact: true })).toBeVisible()
  await expect(queue.getByText('Track 1', { exact: true })).toHaveCount(2)
  await expect(queue.getByRole('link', { name: 'Artist 1', exact: true })).toHaveCount(2)
  await expect(queue.getByText('Details load when played', { exact: true })).toHaveCount(0)
  await expect(queue.locator('img[src="/jukebox-icon.png"]')).toHaveCount(2)
  await expect(nowPlaying.getByRole('button', { name: 'Play', exact: true })).toBeVisible()
})
