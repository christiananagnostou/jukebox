import { PhysicalPosition } from '@tauri-apps/api/dpi'
import type { Event } from '@tauri-apps/api/event'
import type { DragDropEvent } from '@tauri-apps/api/webview'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { listenForMusicDrops, pickMusicFiles, pickMusicFolders } from './dialog-client'

const invokeMock = vi.hoisted(() => vi.fn())
vi.mock('@tauri-apps/api/core', () => ({ invoke: invokeMock }))

const nativeListen = vi.hoisted(() => vi.fn())
vi.mock('@tauri-apps/api/webview', () => ({
  getCurrentWebview: () => ({ onDragDropEvent: nativeListen }),
}))

describe('native music drops', () => {
  it.each([true, false])(
    'unsubscribes exactly once whether registration settles before disposal (%s)',
    async (early) => {
      let receive!: (event: Event<DragDropEvent>) => void
      let registered!: () => void
      const stop = vi.fn()
      nativeListen.mockImplementation((handler: typeof receive) => {
        receive = handler
        return new Promise((resolve) => (registered = () => resolve(stop)))
      })
      const importPaths = vi.fn()
      const onError = vi.fn()
      const dispose = listenForMusicDrops(importPaths, onError)
      await vi.waitFor(() => expect(registered).toBeDefined())
      const position = new PhysicalPosition(0, 0)
      const paths = ['/fixture/music']
      const send = (payload: DragDropEvent) => receive({ event: 'tauri://drag-drop', id: 1, payload })

      send({ type: 'enter', paths, position })
      send({ type: 'over', position })
      send({ type: 'drop', paths: [], position })
      send({ type: 'drop', paths, position })
      if (early) {
        registered()
        await Promise.resolve()
        await Promise.resolve()
      }
      dispose()
      if (!early) registered()
      send({ type: 'drop', paths, position })
      dispose()
      await vi.waitFor(() => expect(stop).toHaveBeenCalledTimes(1))
      expect(importPaths.mock.calls).toEqual([[paths]])
      expect(onError).not.toHaveBeenCalled()
    }
  )
})

describe('pickMusicFolders', () => {
  beforeEach(() => invokeMock.mockReset())

  it('uses the bounded native picker instead of the scope-expanding dialog guest', async () => {
    invokeMock.mockResolvedValue(['/music/one', '/music/two'])

    await expect(pickMusicFolders({ defaultPath: '/music', multiple: true })).resolves.toEqual([
      '/music/one',
      '/music/two',
    ])
    expect(invokeMock).toHaveBeenCalledWith('pick_import_directories', {
      defaultPath: '/music',
      multiple: true,
    })
  })
})

it('uses the bounded native audio file picker and handles cancellation', async () => {
  invokeMock.mockResolvedValueOnce([])
  expect(await pickMusicFiles('/music')).toEqual([])
  expect(invokeMock).toHaveBeenLastCalledWith('pick_import_files', { defaultPath: '/music' })
})
