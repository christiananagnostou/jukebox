import { expect, test } from '@playwright/test'

import { companionAudio, desktopAudioState, mockDesktop } from './fixtures'

test('selecting another Jellyfin track after a suffix seek opens a fresh stream at zero', async ({ page }) => {
  await mockDesktop(page, { exposeSources: true, transcodedJellyfin: true })
  await page.goto('/songs/')
  await page.getByRole('button', { name: 'Play Track 1 by Fixture artist', exact: true }).click()
  const slider = page.getByRole('slider', { name: 'Playback position' })
  await expect(slider).toHaveAttribute('max', '30')
  await slider.evaluate((el) => {
    ;(el as HTMLInputElement).value = '12'
    for (const type of ['input', 'change']) el.dispatchEvent(new Event(type, { bubbles: true }))
  })
  await expect.poll(async () => (await desktopAudioState(page))?.src).toContain('startMs=12000')
  const previous = (await desktopAudioState(page))!.src
  await page.getByRole('button', { name: 'Play Track 2 by Fixture artist', exact: true }).click()
  const player = page.getByRole('region', { name: 'Now playing', exact: true })
  await expect(player.getByRole('link', { name: 'Track 2', exact: true })).toBeVisible()
  const media = (await desktopAudioState(page))!
  expect(media.src).not.toBe(previous)
  expect(new URL(media.src).searchParams.has('startMs')).toBe(false)
  expect(media.time).toBeLessThan(2)
  expect(Number(await slider.inputValue())).toBeLessThan(2)
})

test('Play Here silently checks the stream, starts at the committed offset, then pauses at the decoded clock',async ({page})=>{
  await mockDesktop(page,{exposeSources:true,providerPlaylists:true,transcodedJellyfin:true})
  await page.goto('/songs/')
  await page.getByRole('button',{name:'Play Track 1 by Fixture artist',exact:true}).click()
  await expect.poll(async()=> (await desktopAudioState(page))?.time).toBeGreaterThan(0)
  const original=(await desktopAudioState(page))!
  expect(await companionAudio(page,'preflight')).toBe(9500)
  expect((await desktopAudioState(page))!.src).toBe(original.src)
  expect((await desktopAudioState(page))!.paused).toBe(false)
  const received=await companionAudio(page,'receive')
  expect(received).toBeGreaterThanOrEqual(11000)
  const player = page.getByRole('region', {name:'Now playing',exact:true})
  await expect(player.getByRole('link',{name:'Track 2',exact:true})).toBeVisible()
  await expect.poll(async()=> (await desktopAudioState(page))?.time).toBeGreaterThan((received!-11000)/1000 + 0.15)
  const released=await companionAudio(page,'release')
  const final=(await desktopAudioState(page))!
  expect(new URL(final.src).searchParams.get('startMs')).toBe('11000')
  expect(final.paused).toBe(true)
  expect(released).toBeGreaterThan(received!)
  expect(Math.abs(released!-11000-final.time*1000)).toBeLessThan(100)
})
