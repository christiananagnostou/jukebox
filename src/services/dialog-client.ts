import type { UnlistenFn } from '@tauri-apps/api/event'
import { getCurrentWebview } from '@tauri-apps/api/webview'

import { invoke } from '~/services/native-command'

interface MusicFolderPickerOptions {
  defaultPath?: string
  multiple: boolean
}

export function pickMusicFolders(options: MusicFolderPickerOptions): Promise<string[]> {
  return invoke('pick_import_directories', {
    defaultPath: options.defaultPath,
    multiple: options.multiple,
  })
}

export function pickMusicFiles(defaultPath?: string): Promise<string[]> {
  return invoke('pick_import_files', { defaultPath })
}

export function listenForMusicDrops(onDrop: (paths: string[]) => void, onError: (error: unknown) => void): UnlistenFn {
  let attached = true
  let unlisten: UnlistenFn | undefined
  void Promise.resolve()
    .then(() => {
      if (!attached) return
      return getCurrentWebview().onDragDropEvent(({ payload }) => {
        if (attached && payload.type === 'drop' && payload.paths.length) onDrop(payload.paths)
      })
    })
    .then((stop) => {
      if (attached) unlisten = stop
      else stop?.()
    })
    .catch((error: unknown) => {
      if (attached) onError(error)
    })
  return () => {
    attached = false
    unlisten?.()
    unlisten = undefined
  }
}
