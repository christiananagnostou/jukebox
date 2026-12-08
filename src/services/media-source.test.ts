import { beforeEach, describe, expect, it, vi } from 'vitest'

const invokeMock = vi.hoisted(() => vi.fn())

vi.mock('@tauri-apps/api/core', () => ({ invoke: invokeMock }))

import { authorizePlaybackSource, remotePlaybackFailure } from './media-source'

it.each([
  ['item_missing', 'missing'],
  ['access_denied', 'denied'],
])('keeps %s scoped to the failed stream', async (code, reason) => {
  invokeMock.mockReset().mockResolvedValue(code)
  expect(await remotePlaybackFailure('stream-2')).toBe(reason)
  expect(invokeMock.mock.calls).toEqual([['take_playback_stream_error', { streamId: 'stream-2' }]])
})

describe('authorizePlaybackSource', () => {
  beforeEach(() => {
    invokeMock.mockReset()
  })

  it('returns only the opaque URL from exact-track native authorization', async () => {
    invokeMock.mockResolvedValue('http://127.0.0.1:49152/media/token/track-one')

    await expect(authorizePlaybackSource({ id: 'track-one' })).resolves.toBe(
      'http://127.0.0.1:49152/media/token/track-one'
    )
    expect(invokeMock).toHaveBeenCalledWith('authorize_playback_asset', { trackId: 'track-one' })
  })

  it('does not convert a path when native authorization fails', async () => {
    invokeMock.mockRejectedValue(new Error('unavailable'))

    await expect(authorizePlaybackSource({ id: 'track-one' })).rejects.toThrow('unavailable')
  })

  it.each([
    ['folder_access', 'folder'],
    ['file_missing', 'file'],
  ])('classifies %s without exposing a path', async (code, reason) => {
    invokeMock.mockRejectedValue(code)

    await expect(authorizePlaybackSource({ id: 'track-one' })).rejects.toMatchObject({ reason })
  })
})
