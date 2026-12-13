import { NAVIGATION_COMMANDS } from './app-commands'

export const STARTUP_KEY = 'jukebox.startup'
export const COMPACT_KEY = 'jukebox.player.compact'

export const startupPages = NAVIGATION_COMMANDS.filter(({ group }) => group === 'primary' || group === 'library')

export function startupPath(value: string | null) {
  return startupPages.find(({ href }) => href === value)?.href ?? '/'
}

export function readPreference(key: string) {
  try {
    return localStorage.getItem(key)
  } catch {
    return null
  }
}

export function writePreference(key: string, value: string) {
  try {
    localStorage.setItem(key, value)
    return true
  } catch {
    return false
  }
}

export function toggleCompactPlayer(store: { compactPlayer: boolean }) {
  store.compactPlayer = !store.compactPlayer
  return writePreference(COMPACT_KEY, String(store.compactPlayer))
}
