import { beforeEach, describe, expect, it, vi } from 'vitest'

const invokeMock = vi.hoisted(() => vi.fn())

vi.mock('@tauri-apps/api/core', () => ({ invoke: invokeMock }))

import { clearPlayHistory } from './history-client'

describe('native listening-history client', () => {
  beforeEach(() => invokeMock.mockReset())

  it('sends an explicit clear command', async () => {
    invokeMock.mockResolvedValue({ affected: 0, items: [], total: 0 })
    await clearPlayHistory()

    expect(invokeMock).toHaveBeenNthCalledWith(1, 'clear_play_history')
  })
})
