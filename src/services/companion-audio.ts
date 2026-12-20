import { listen } from '@tauri-apps/api/event'

import { invoke } from './native-command'
import type { PlaybackCommand } from './playback-client'

type Control = { type: 'control'; generation: number } & (
  | { action: 'next' | 'previous' | 'play' }
  | { action: 'seek'; positionMs: number }
  | { action: 'playEntry'; steps: number }
)

export function playbackCommand(control: Control): PlaybackCommand {
  switch (control.action) {
    case 'playEntry':
      return { type: 'skipTo', generation: control.generation, steps: control.steps }
    case 'seek':
      return { type: 'seek', positionMs: control.positionMs }
    default:
      return { type: control.action }
  }
}

export type CompanionAudio =
  | Control
  | { type: 'preload'; trackId: string; positionMs: number }
  | { type: 'releaseTransfer'; trackId: string; generation: number }
  | Extract<PlaybackCommand, { type: 'receiveTransfer' | 'deviceQueue' }>

export function bindCompanionAudio(run: (action: CompanionAudio, signal: AbortSignal) => Promise<number>) {
  const active = new Map<string, AbortController>()
  let disposed = false
  const cancel = listen<string>('companion://cancel', ({ payload }) => active.get(payload)?.abort())
  const commands = listen<string>('companion://audio', async ({ payload: ticket }) => {
    if (disposed || active.has(ticket)) return
    const request = new AbortController()
    active.set(ticket, request)
    let positionMs: number | null = null
    try {
      const action = await invoke<CompanionAudio | null>('take_companion_audio', { ticket })
      if (action && !request.signal.aborted) positionMs = await run(action, request.signal)
    } catch {
      // A failed transfer stays failed. The sender decides what to do next.
    } finally {
      active.delete(ticket)
      await invoke('finish_companion_audio', { ticket, positionMs: request.signal.aborted ? null : positionMs }).catch(
        () => undefined
      )
    }
  })
  return () => {
    if (disposed) return
    disposed = true
    for (const request of active.values()) request.abort()
    for (const subscription of [cancel, commands]) void subscription.then((off) => off()).catch(() => undefined)
  }
}

// Decode enough of a private stream to prove this WebView can play it, without
// disturbing the current audio element, its equalizer, or the committed queue.
export async function preflightAudio(url: string, positionMs: number, signal: AbortSignal) {
  signal.throwIfAborted()
  const element = new Audio()
  element.crossOrigin = 'anonymous'
  element.muted = true
  element.preload = 'auto'
  const source = new URL(url)
  if (positionMs) source.searchParams.set('startMs', String(positionMs))
  source.searchParams.set('streamId', crypto.randomUUID())
  const abort = () => element.dispatchEvent(new Event('error'))
  try {
    await new Promise<void>((resolve, reject) => {
      element.oncanplay = () => resolve()
      element.onerror = () => reject(new Error('Cannot prepare audio'))
      signal.addEventListener('abort', abort, { once: true })
      element.src = source.href
      element.load()
    })
  } finally {
    signal.removeEventListener('abort', abort)
    element.oncanplay = element.onerror = null
    element.removeAttribute('src')
    element.load()
  }
}
