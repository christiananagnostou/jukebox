import { getIdentifier } from '@tauri-apps/api/app'
import { audioDir } from '@tauri-apps/api/path'
import { expect, it, vi } from 'vitest'

import { DEFAULT_SETTINGS, defaultMusicFolder, loadSettings, SETTINGS_BOOTSTRAP_ERROR_MESSAGE } from './bootstrap'
import { invoke } from './native-command'

vi.mock('./native-command', () => ({ invoke: vi.fn() }))
vi.mock('@tauri-apps/api/app', () => ({ getIdentifier: vi.fn() }))
vi.mock('@tauri-apps/api/path', () => ({ audioDir: vi.fn() }))

it('does not discover a personal folder in previews or when the app identity is unknown', async () => {
  vi.mocked(getIdentifier)
    .mockResolvedValueOnce('com.jukebox.companion-preview.example')
    .mockRejectedValueOnce(new Error())
  expect(await defaultMusicFolder()).toBe('')
  expect(await defaultMusicFolder()).toBe('')
  expect(audioDir).not.toHaveBeenCalled()
})

it('preserves first-run folder discovery for the regular app', async () => {
  vi.mocked(getIdentifier).mockResolvedValueOnce('com.jukebox.app')
  vi.mocked(audioDir).mockResolvedValueOnce('/music/fixture')
  expect(await defaultMusicFolder()).toBe('/music/fixture')
})

it('loads saved settings independently of library queries', async () => {
  const settings = { ...DEFAULT_SETTINGS, musicFolder: '/Music', closeOnX: true }
  vi.mocked(invoke).mockResolvedValueOnce({ settings, warning: null })

  expect(await loadSettings()).toEqual({ settings, warning: '' })
  expect(invoke).toHaveBeenCalledExactlyOnceWith('get_settings')
})

it('uses the fixed native warning for malformed settings', async () => {
  const message =
    'Jukebox could not read settings because the file is invalid. Defaults are active until you save them.'
  vi.mocked(invoke).mockResolvedValueOnce({ settings: DEFAULT_SETTINGS, warning: { code: 'invalid_json', message } })

  expect(await loadSettings()).toEqual({ settings: DEFAULT_SETTINGS, warning: message })
})

it('does not expose a private path on settings failure', async () => {
  vi.mocked(invoke).mockRejectedValueOnce(new Error('Failed to read /private/music/settings.json'))

  const result = await loadSettings()
  expect(result).toEqual({ settings: DEFAULT_SETTINGS, warning: SETTINGS_BOOTSTRAP_ERROR_MESSAGE })
  expect(result.settings).not.toBe(DEFAULT_SETTINGS)
  expect(result.settings.remoteAccessEnabled).toBe(false)
})
