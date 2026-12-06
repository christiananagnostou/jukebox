import { createContextId, type QRL } from '@builder.io/qwik'

export const TrackMenu =
  createContextId<QRL<(row: HTMLElement, x: number, y: number, queue: QRL<() => void>) => void>>('track-menu')
