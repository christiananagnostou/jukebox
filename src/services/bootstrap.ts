import type { Settings, SettingsSnapshot } from '~/App'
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

export async function loadSettings() {
  try {
    const { settings, warning } = await invoke<SettingsSnapshot>('get_settings')
    return { settings, warning: warning?.message || '' }
  } catch {
    return { settings: { ...DEFAULT_SETTINGS }, warning: SETTINGS_BOOTSTRAP_ERROR_MESSAGE }
  }
}
