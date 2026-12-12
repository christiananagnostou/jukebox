import { expect, test } from '@playwright/test'
import { mockDesktop, recordedCalls } from './fixtures'

test('a local artist link finds and plays albums through the local library', async ({ page }) => {
  await mockDesktop(page, { exposeSources: true, searchMetadata: true })
  await page.goto('/artists/view/#artist=Alina+Verdan')
  const region = page.getByRole('region', { name: 'Artist albums' })
  const first = region.getByRole('link', { name: 'Open album First Light', exact: true })
  const second = region.getByRole('link', { name: 'Open album Night Sky', exact: true })
  await expect(first).toBeVisible()
  await expect(second).toBeVisible()
  await expect(first).toHaveAttribute('href', '/albums/view/#artist=Alina+Verdan&album=First+Light')
  const search = page.getByRole('searchbox')
  await search.fill('missing')
  await expect(region.getByText('No albums match your search.')).toBeVisible()
  await search.fill('Night')
  await expect(first).toHaveCount(0)
  await expect(second).toBeVisible()
  await region.getByRole('button', { name: 'Play Night Sky by Alina Verdan' }).click()
  await expect(page.getByRole('region', { name: 'Now playing' }).getByRole('heading', { name: 'Drift' })).toBeVisible()
  const calls = await recordedCalls(page)
  const reads = calls.filter(({ command }) => command === 'query_albums')
  expect(reads.every(({ args }) => (args.query as { artist: string }).artist === 'Alina Verdan')).toBe(true)
  expect(reads.map(({ args }) => (args.query as { q: string }).q)).toEqual(['', 'missing', 'Night'])
  expect(calls.filter(({ command }) => command === 'jellyfin_query')).toHaveLength(0)
})

test('opens the only folder path and preserves lazy rows, keyboard navigation, and manual collapse', async ({ page }) => {
  await mockDesktop(page)
  await page.goto('/storage/')
  const tree = page.getByRole('tree', { name: 'Music folders' })
  const root = tree.getByRole('treeitem', { name: /^Fixture music/ })
  const recordings = tree.getByRole('treeitem', { name: /^Recordings/ })
  const requestCount = async () => (await recordedCalls(page)).filter((call) => call.command === 'query_storage').length
  await expect(root).toHaveAttribute('aria-expanded', 'true')
  await expect(recordings).toHaveAttribute('aria-level', '2')
  await expect(recordings).toHaveAttribute('aria-expanded', 'true')
  await tree.press('ArrowRight')
  await expect(recordings).toHaveAttribute('aria-selected', 'true')
  await tree.press('l')
  const firstTrack = tree.getByRole('treeitem', { name: 'Recording 1', exact: true })
  await expect(firstTrack).toHaveAttribute('aria-level', '3')
  await expect(firstTrack).toHaveAttribute('aria-selected', 'true')
  expect(await requestCount()).toBe(3)

  const scroller = tree.locator('.scroll')
  await scroller.evaluate((element) => {
    element.scrollTop = element.scrollHeight
  })
  await expect.poll(requestCount).toBe(4)
  expect(await tree.getByRole('treeitem').count()).toBeLessThan(50)
  await scroller.evaluate((element) => {
    element.scrollTop = 0
  })
  await root.click()
  await expect(recordings).toHaveCount(0)
  await root.click()
  await expect(recordings).toBeVisible()
  expect(await requestCount()).toBe(4)

  await root.click()
  await expect(root).toHaveAttribute('aria-expanded', 'false')
  await page.reload()
  await expect(root).toHaveAttribute('aria-expanded', 'false')
  await expect(recordings).toHaveCount(0)
  expect(await requestCount()).toBe(1)
})

test('library pages share a recessed canvas and built-in playlist rows fill their container', async ({ page }) => {
  await mockDesktop(page)
  await page.goto('/playlists/')
  const row = page.getByRole('button', { name: 'Recently Played', exact: true })
  await expect(row).toBeVisible()
  const proportions = await row.evaluate((element) => {
    const box = element.getBoundingClientRect()
    const group = element.closest('details')!.getBoundingClientRect()
    return { left: Math.abs(box.left - group.left), width: Math.abs(box.width - group.width) }
  })
  expect(proportions).toEqual({ left: 0, width: 0 })
  await row.click()
  await expect(row).toHaveAttribute('aria-current', 'page')
  await page.getByText('Built-in playlists', { exact: true }).click()
  await expect(row).not.toBeVisible()

  const main = page.getByRole('main')
  for (const name of ['Songs', 'Albums', 'Artists', 'Folders', 'Import music', 'Listen', 'Playlists']) {
    await page.getByRole('navigation', { name: 'Primary navigation' }).getByRole('link', { name, exact: true }).click()
    const toolbar = main.getByLabel(`${name} tools`, { exact: true })
    await expect(toolbar.getByRole('heading', { name, exact: true, level: 1 })).toBeVisible()
    await expect(main.getByRole('heading', { level: 1 })).toHaveCount(1)
    expect(Math.abs((await toolbar.boundingBox())!.y - (await main.boundingBox())!.y)).toBeLessThanOrEqual(1)
    await expect(page.locator('.app-main')).toHaveCSS('background-color', 'rgb(17, 17, 25)')
    await expect(page.locator('.app-navigation')).toHaveCSS('background-color', 'rgb(23, 23, 31)')
  }
})

test('an exact local album keeps its own search filter and opens directly', async ({ page }) => {
  await mockDesktop(page)
  await page.goto('/albums/')
  const search = page.getByRole('searchbox', { name: 'Search your music library' })
  await search.fill('browse term')
  await page.getByRole('link', { name: 'Open album Local Album 1', exact: true }).click()
  await expect(page.getByRole('heading', { name: 'Local Album 1', exact: true })).toBeVisible()
  await expect(search).toHaveValue('')
  await expect(search).toHaveAttribute('placeholder', 'Search this album')
  await search.fill('detail term')
  await expect.poll(async () => (await recordedCalls(page)).some((call) =>
    call.command === 'query_grouped_catalog' && (call.args.query as { q: string }).q === 'detail term' &&
    (call.args.query as { collection?: { kind: string } }).collection?.kind === 'album'
  )).toBe(true)
  await page.goBack()
  await expect(search).toHaveValue('browse term')
  await page.goto('/albums/view/#artist=Local+artist&album=Local+Album+1')
  await expect(page.getByRole('heading', { name: 'Local Album 1', exact: true })).toBeVisible()
})


test('opens a local artist at albums and keeps the track view and Play all tracks available', async ({ page }) => {
  await mockDesktop(page, { exposeSources: true })
  await page.goto('/artists/')
  const artist = page.getByRole('link', { name: 'Open artist Local Artist 1', exact: true })
  await artist.click()
  const details = page.getByLabel('Artist details', { exact: true })
  const albums = details.getByRole('button', { name: 'Albums', exact: true })
  const tracks = details.getByRole('button', { name: 'Tracks', exact: true })
  await expect(albums).toHaveAttribute('aria-pressed', 'true')
  const firstAlbum = page.getByRole('main').getByRole('link', { name: 'Open album Local Album 1', exact: true })
  await expect(firstAlbum).toBeVisible()
  await expect.poll(async () => (await recordedCalls(page)).some(({ command, args }) =>
    command === 'query_grouped_catalog' && (args.query as { collection?: { kind: string } }).collection?.kind === 'artist'
  )).toBe(true)

  const playAll = details.getByRole('button', { name: 'Play all tracks', exact: true })
  const trackReads = async () => (await recordedCalls(page)).filter(({command,args}) => {
    const query = args.query as {view?: string; collection?: {kind: string}} | undefined
    return command === 'query_grouped_catalog' && query?.view === 'tracks' && query.collection?.kind === 'artist'
  }).length
  await playAll.focus()
  await expect.poll(trackReads).toBe(1)
  await playAll.press('Enter')
  const firstPlaying = page.getByRole('region', {name:'Now playing'}).getByRole('link', {name:'Local Song 1', exact:true})
  await expect(firstPlaying).toBeVisible()
  expect(await trackReads()).toBe(1)

  await tracks.click()
  await expect(tracks).toHaveAttribute('aria-pressed', 'true')
  await expect(page.getByRole('button', { name: 'Play Local Song 1 by Local Artist 1', exact: true })).toBeVisible()
  const loaded = await trackReads()
  await page.getByRole('button',{name:'Play Local Song 2 by Local Artist 1',exact:true}).click()
  await details.getByRole('button', { name: 'Play all tracks', exact: true }).click()
  await expect(page.getByRole('region', { name: 'Now playing' })
    .getByRole('link', { name: 'Local Song 1', exact: true })).toBeVisible()

  expect(await trackReads()).toBe(loaded)
  const commands = (await recordedCalls(page)).filter(({command})=>command==='dispatch_playback_command')
    .map(({args})=>(args.request as {command:{type:string; startIndex?:number}}).command)
  expect(commands.filter(c=>c.type==='replaceContext').at(-1)?.startIndex).toBe(0)

  await albums.click()
  await firstAlbum.click()
  await expect(page.getByLabel('Album details', { exact: true })
    .getByRole('button', { name: 'Play album', exact: true })).toBeVisible()
})
