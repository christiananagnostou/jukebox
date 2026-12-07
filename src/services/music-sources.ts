import type { JellyfinLibrary } from '~/jellyfin/model'

export const MUSIC_SCOPE_STORAGE_KEY = 'jukebox.music-scope.v1'
export const LOCAL_SOURCE = { kind: 'local', id: 'local', label: 'On this device' } as const
const JELLYFIN_SOURCE_ID = /^jf_[a-f0-9]{16}(?:[a-f0-9]{16})?_[a-fA-F0-9-]{1,64}$/

export interface JellyfinMusicSource {
  kind: 'jellyfin'
  id: string
  libraryId: string
  label: string
}

export type MusicSource = typeof LOCAL_SOURCE | JellyfinMusicSource
export type MusicScope = { kind: 'all' } | { kind: 'selected'; sourceIds: [string, ...string[]] }

type RemoteState = { generation: number } & (
  | { state: 'checking' }
  | { state: 'ready'; sources: JellyfinMusicSource[] }
  | { state: 'disconnected' }
  | { state: 'unavailable'; message: string }
)

export interface MusicSourcesState {
  preference: { state: 'restoring' } | { state: 'ready'; scope: MusicScope }
  jellyfin: RemoteState
}

type RemoteResult =
  | { state: 'ready'; libraries: JellyfinLibrary[] }
  | { state: 'disconnected' }
  | { state: 'unavailable'; message: string }

type SourceAction =
  | { type: 'restorePreference'; scope: MusicScope }
  | { type: 'selectScope'; scope: MusicScope }
  | { type: 'checkJellyfin'; generation: number }
  | { type: 'finishJellyfin'; generation: number; result: RemoteResult }

export function createMusicSources(): MusicSourcesState {
  return { preference: { state: 'restoring' }, jellyfin: { state: 'checking', generation: 0 } }
}

export function reduceMusicSources(current: MusicSourcesState, action: SourceAction): MusicSourcesState {
  switch (action.type) {
    case 'restorePreference':
      return current.preference.state === 'restoring'
        ? { ...current, preference: { state: 'ready', scope: action.scope } }
        : current
    case 'selectScope':
      return { ...current, preference: { state: 'ready', scope: action.scope } }
    case 'checkJellyfin':
      return action.generation > current.jellyfin.generation
        ? { ...current, jellyfin: { state: 'checking', generation: action.generation } }
        : current
    case 'finishJellyfin': {
      if (current.jellyfin.state !== 'checking' || current.jellyfin.generation !== action.generation) return current
      const { result, generation } = action
      const jellyfin: RemoteState =
        result.state === 'ready'
          ? { state: 'ready', sources: toMusicSources(result.libraries), generation }
          : { ...result, generation }
      return { ...current, jellyfin }
    }
  }
}

function toMusicSources(libraries: JellyfinLibrary[]): JellyfinMusicSource[] {
  const sources = new Map<string, JellyfinMusicSource>()
  for (const library of libraries) {
    if (!JELLYFIN_SOURCE_ID.test(library.sourceId) || !library.sourceId.endsWith(`_${library.id}`)) continue
    sources.set(library.sourceId, {
      kind: 'jellyfin',
      id: library.sourceId,
      libraryId: library.id,
      label: library.name || 'Jellyfin library',
    })
  }
  return [...sources.values()]
}

export function parseMusicScope(stored: string | null): MusicScope {
  if (stored) {
    try {
      const value: unknown = JSON.parse(stored)
      if (
        typeof value === 'object' &&
        value &&
        'kind' in value &&
        value.kind === 'selected' &&
        'sourceIds' in value &&
        Array.isArray(value.sourceIds)
      ) {
        const ids = [
          ...new Set(
            value.sourceIds.filter(
              (id): id is string => typeof id === 'string' && (id === LOCAL_SOURCE.id || JELLYFIN_SOURCE_ID.test(id))
            )
          ),
        ]
        const [first, ...rest] = ids
        if (first) return { kind: 'selected', sourceIds: [first, ...rest] }
      }
    } catch {
      // Unreadable browser preferences use the default.
    }
  }
  return { kind: 'all' }
}

export function musicScope(state: MusicSourcesState): MusicScope {
  return state.preference.state === 'ready' ? state.preference.scope : { kind: 'all' }
}

export function scopeIncludesLocal(state: MusicSourcesState): boolean {
  const scope = musicScope(state)
  return scope.kind === 'all' || scope.sourceIds.includes(LOCAL_SOURCE.id)
}

export function awaitingJellyfin(state: MusicSourcesState): boolean {
  const scope = musicScope(state)
  return (
    state.jellyfin.state === 'checking' &&
    (scope.kind === 'all' || scope.sourceIds.some((id) => id !== LOCAL_SOURCE.id))
  )
}

export function availableMusicSources(state: MusicSourcesState): MusicSource[] {
  return [LOCAL_SOURCE, ...(state.jellyfin.state === 'ready' ? state.jellyfin.sources : [])]
}

export function resolveMusicScope(state: MusicSourcesState): { sources: MusicSource[]; unavailableIds: string[] } {
  const scope = musicScope(state)
  const available = availableMusicSources(state)
  if (scope.kind === 'all') return { sources: available, unavailableIds: [] }

  const byId = new Map(available.map((source) => [source.id, source]))
  const sources: MusicSource[] = []
  const unavailableIds: string[] = []
  for (const id of scope.sourceIds) {
    const source = byId.get(id)
    if (source) sources.push(source)
    else unavailableIds.push(id)
  }
  return { sources, unavailableIds }
}

export function setMusicSourceChecked(scope: MusicScope, id: string, checked: boolean): MusicScope {
  const selected = scope.kind === 'selected' ? scope.sourceIds : []
  const ids = checked ? [...new Set([...selected, id])] : selected.filter((sourceId) => sourceId !== id)
  const [first, ...rest] = ids
  return first ? { kind: 'selected', sourceIds: [first, ...rest] } : scope
}
