import { expect, test } from '@playwright/test'

import { companionAudio, desktopAudioState, mockDesktop, recordedCalls } from './fixtures'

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

test('the receiving device silently checks the stream, starts at the committed offset, then pauses at the decoded clock', async ({
  page,
}) => {
  await mockDesktop(page, { exposeSources: true, providerPlaylists: true, transcodedJellyfin: true })
  await page.goto('/songs/')
  await page.getByRole('button', { name: 'Play Track 1 by Fixture artist', exact: true }).click()
  await expect.poll(async () => (await desktopAudioState(page))?.time).toBeGreaterThan(0)
  const original = (await desktopAudioState(page))!
  expect(await companionAudio(page, 'preflight')).toBe(9500)
  expect((await desktopAudioState(page))!.src).toBe(original.src)
  expect((await desktopAudioState(page))!.paused).toBe(false)
  const received = await companionAudio(page, 'receive')
  expect(received).toBeGreaterThanOrEqual(11000)
  const player = page.getByRole('region', { name: 'Now playing', exact: true })
  await expect(player.getByRole('link', { name: 'Track 2', exact: true })).toBeVisible()
  await expect
    .poll(async () => (await desktopAudioState(page))?.time)
    .toBeGreaterThan((received! - 11000) / 1000 + 0.15)
  const released = await companionAudio(page, 'release')
  const final = (await desktopAudioState(page))!
  expect(new URL(final.src).searchParams.get('startMs')).toBe('11000')
  expect(final.paused).toBe(true)
  expect(released).toBeGreaterThan(received!)
  expect(Math.abs(released! - 11000 - final.time * 1000)).toBeLessThan(100)
})

test('a paused handoff waits for explicit play and accepts phone transport commands', async ({ page }) => {
  await mockDesktop(page, { exposeSources: true, providerPlaylists: true, transcodedJellyfin: true })
  await page.goto('/songs/')
  await expect(page.getByRole('button', { name: 'Play Track 1 by Fixture artist', exact: true })).toBeVisible()
  await page.evaluate(() => {
    sessionStorage.setItem('plays', '0')
    const play = HTMLMediaElement.prototype.play
    HTMLMediaElement.prototype.play = function () {
      sessionStorage.setItem('plays', String(Number(sessionStorage.getItem('plays')) + 1))
      return play.call(this)
    }
  })
  expect(await companionAudio(page, 'receive-paused')).toBe(11000)
  expect((await desktopAudioState(page))?.paused).toBe(true)
  expect(await page.evaluate(() => sessionStorage.getItem('plays'))).toBe('0')
  await companionAudio(page, 'remote-play')
  await expect.poll(async () => (await desktopAudioState(page))?.paused).toBe(false)
  await companionAudio(page, 'remote-next')
  const player = page.getByRole('region', { name: 'Now playing', exact: true })
  await expect(player.getByRole('link', { name: 'Track 1', exact: true })).toBeVisible()
  await companionAudio(page, 'remote-seek')
  await expect.poll(async () => (await desktopAudioState(page))?.src).toContain('startMs=12000')
})

test('the device picker switches output, player and queue together without starting a second decoder', async ({
  page,
}) => {
  await mockDesktop(page, { playbackPhone: true, pausedJellyfin: true, exposeSources: true, providerPlaylists: true })
  await page.goto('/songs/')
  const button = page.getByRole('button', { name: 'Playback devices', exact: true })
  const menu = page.getByRole('dialog', { name: 'Playback devices' })
  await button.press('Enter')
  await expect(menu.getByRole('button', { name: 'This computer' })).toHaveAttribute('aria-pressed', 'true')
  await page.keyboard.press('Escape')
  await expect(button).toBeFocused()
  await button.click()
  await menu.getByRole('button', { name: 'iPhone' }).click()
  const player = page.getByRole('region', { name: 'Now playing', exact: true })
  await expect(player.getByRole('link', { name: 'Track 2', exact: true })).toBeVisible()
  await expect(page.getByRole('slider', { name: 'Volume', exact: true })).toHaveCount(0)
  await expect(page.locator('.playback-upcoming-row')).toHaveCount(2)
  const slider = page.getByRole('slider', { name: 'Playback position' })
  await expect.poll(async () => Number(await slider.inputValue())).toBeGreaterThan(8.3)
  await page.getByRole('button', { name: 'Pause', exact: true }).click()
  await expect(page.getByRole('button', { name: 'Play', exact: true })).toBeVisible()
  await page.getByRole('button', { name: 'Next track', exact: true }).click()
  await page.getByRole('button', { name: 'Play Track 1 by Fixture artist', exact: true }).click()
  const actions = async () =>
    (await recordedCalls(page))
      .filter((c) => c.command === 'request_playback_device')
      .map((c) => (c.args.choice as { action: string }).action)
  await expect.poll(actions).toEqual([undefined, 'pause', 'next', 'playItems'])
  expect((await desktopAudioState(page))?.paused ?? true).toBe(true)
  await button.click()
  await menu.getByRole('button', { name: 'This computer' }).click()
  await expect(page.getByRole('slider', { name: 'Volume', exact: true })).toBeVisible()
  await expect(player.getByRole('link', { name: 'Track 1', exact: true })).toBeVisible()
})
