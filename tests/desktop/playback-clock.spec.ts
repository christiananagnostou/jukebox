import { expect, test } from '@playwright/test'

import { desktopAudioState, mockDesktop } from './fixtures'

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
