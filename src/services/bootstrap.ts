import { getIdentifier } from '@tauri-apps/api/app'
import { audioDir } from '@tauri-apps/api/path'

import type { PreferenceChanges, Settings, SettingsSnapshot, Store } from '~/App'
import { invoke } from '~/services/native-command'

export const SETTINGS_BOOTSTRAP_ERROR_MESSAGE =
  'Jukebox could not load settings. Defaults are active until you save them.'
export const SETTINGS_SAVE_ERROR_MESSAGE =
  'Jukebox could not save settings. Your previous settings are still available.'

export const DEFAULT_SETTINGS: Settings = {
  closeOnX: false,
  musicFolder: '',
  remoteAccessEnabled: false,
  collapseDuplicateCopies: true,
}

export async function defaultMusicFolder(): Promise<string> {
  // Separate builds start empty until a folder is explicitly chosen.
  try {
    return (await getIdentifier()) === 'com.jukebox.app' ? await audioDir() : ''
  } catch {
    return ''
  }
}

export async function loadSettings() {
  try {
    const { settings, warning } = await invoke<SettingsSnapshot>('get_settings')
    return { settings, warning: warning?.message || '' }
  } catch {
    return { settings: { ...DEFAULT_SETTINGS }, warning: SETTINGS_BOOTSTRAP_ERROR_MESSAGE }
  }
}

export async function savePreferences(store: Pick<Store, 'settings' | 'bootstrap'>, settings: PreferenceChanges) {
  const snapshot = await invoke<SettingsSnapshot>('set_settings', { settings })
  Object.assign(store.settings, settings)
  store.bootstrap.settingsWarning = snapshot.warning?.message || ''
}
