import type { Page } from '@playwright/test'

type RecordedCall = { command: string; args: Record<string, unknown>; bytes: number; started: number; done?: number }
type FixtureWindow = Window & {
  jukeboxCalls: RecordedCall[]
  finishRouteCheck?: () => void
  finishCollectionCheck?: () => void
}
type DesktopFixtureOptions = { holdFirstRouteCheck?: boolean; holdFirstCollection?: boolean; pausedJellyfin?: boolean }

export async function mockDesktop(page: Page, options: DesktopFixtureOptions = {}) {
  await page.addInitScript(({ holdFirstRouteCheck, holdFirstCollection, pausedJellyfin }) => {
    const calls: RecordedCall[] = []
    const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
    const emptyPage = { items: [], total: 0, revision: 1 }
    const jellyfinId = (item: string) => `jf_aa10aa10aa10aa10_a1_${item}`
    const firstAlbumId = jellyfinId('ab00')
    const firstArtistId = jellyfinId('ac00')
    const firstTrackId = jellyfinId('0')
    const playback = {
      canUndoQueueEdit: false,
      context: { order: pausedJellyfin ? [0] : [], trackIds: pausedJellyfin ? [firstTrackId] : [] },
      current: pausedJellyfin ? { contextIndex: 0, trackId: firstTrackId } : null,
      durationMs: pausedJellyfin ? 120_000 : 0,
      history: [],
      muted: false,
      positionMs: 0,
      queue: [] as { entryId: string; trackId: string }[],
      repeatMode: 'off',
      revision: 0,
      schemaVersion: 1,
      shuffle: { enabled: false, seed: 0 },
      status: pausedJellyfin ? 'paused' : 'stopped',
      volumePercent: 100,
    }
    const invoke = async (command: string, args: Record<string, unknown> = {}) => {
      const call: RecordedCall = { command, args, bytes: 0, started: performance.now() }
      calls.push(call)
      const reply = async () => {
        switch (command) {
          case 'get_settings':
            return { settings: { closeOnX: false, musicFolder: '/music/fixture', remoteAccessEnabled: true } }
          case 'list_library_roots':
            return [{ id: 1 }]
          case 'list_library_refreshes':
            return []
          case 'resolve_playback_tracks':
            return pausedJellyfin
              ? [
                  {
                    id: firstTrackId,
                    title: 'Track 1',
                    album: 'Album 1',
                    artist: 'Artist 1',
                    jellyfinAlbumId: firstAlbumId,
                    jellyfinArtists: [{ id: firstArtistId, name: 'Artist 1' }],
                    duration: '2:00',
                    path: '',
                    visualsPath: '/favicon.svg',
                    favorRating: 0,
                  },
                ]
              : []
          case 'get_playback_snapshot':
            return { ...playback }
          case 'dispatch_playback_command': {
            const { command } = args.request as { command: { type: string; entries?: typeof playback.queue } }
            if (command.type === 'enqueue') playback.queue = [...playback.queue, ...(command.entries || [])]
            playback.revision += 1
            return { ...playback }
          }
          case 'query_tracks':
          case 'query_artists':
          case 'list_playlists':
          case 'query_built_in_collection':
            return emptyPage
          case 'query_albums': {
            const { offset, limit } = args.query as { offset: number; limit: number }
            return {
              total: 120,
              revision: 1,
              items: Array.from({ length: Math.max(0, Math.min(limit, 120 - offset)) }, (_, index) => {
                const name = `Local Album ${offset + index + 1}`
                return {
                  name,
                  value: name,
                  artist: 'Local artist',
                  artistValue: 'Local artist',
                  date: '2001',
                  isCompilation: false,
                  trackCount: 12,
                  visualsPath: '/favicon.svg',
                }
              }),
            }
          }
          case 'query_storage': {
            const { rootId, parent, offset, limit } = args.query as {
              rootId?: number
              parent: string
              offset: number
              limit: number
            }
            const root = {
              rootId: 1,
              kind: 'root',
              name: 'Fixture music',
              relativePath: '',
              displayPath: '/music/fixture',
              trackCount: 8000,
            }
            if (!rootId) return { items: [root], total: 1, revision: 1 }
            if (!parent)
              return {
                items: [{ ...root, kind: 'directory', name: 'Recordings', relativePath: 'Recordings' }],
                total: 1,
                revision: 1,
              }
            return {
              total: 8000,
              revision: 1,
              items: Array.from({ length: Math.min(limit, 8000 - offset) }, (_, index) => {
                const number = offset + index + 1
                return {
                  ...root,
                  kind: 'track',
                  name: `Recording ${number}`,
                  relativePath: `Recordings/${number}.flac`,
                  songId: String(number),
                  trackCount: 1,
                }
              }),
            }
          }
          case 'jellyfin_status':
            return { connected: true, mobileEnabled: false }
          case 'jellyfin_libraries':
            return [{ id: 'a1', name: 'Fixture music' }]
          case 'jellyfin_collection': {
            const { kind, id } = args as { kind: 'album' | 'artist'; id: string }
            if (holdFirstCollection) {
              holdFirstCollection = false
              await new Promise<void>((resolve) => {
                ;(window as FixtureWindow).finishCollectionCheck = resolve
              })
            }
            const number = Number.parseInt(id.split('_').at(-1)!.slice(2), 16) + 1
            return {
              id,
              kind: kind === 'album' ? 'albums' : 'artists',
              name: `${kind === 'album' ? 'Album' : 'Artist'} ${number}`,
              artist: 'Fixture artist',
              ...(kind === 'album' && {
                artists: [{ id: firstArtistId, name: 'Fixture artist' }],
                artwork: '/favicon.svg',
              }),
            }
          }
          case 'jellyfin_query': {
            await wait(160)
            const { kind, search, offset, limit, album } = args.query as {
              kind: string
              search: string
              offset: number
              limit: number
              album: string
            }
            const label = kind === 'albums' ? 'Album' : kind === 'artists' ? 'Artist' : 'Track'
            const total = search === 'no result' ? 0 : search ? 3 : album ? 12 : 8000
            return {
              total,
              items: Array.from({ length: Math.max(0, Math.min(limit, total - offset)) }, (_, index) => {
                const suffix = (offset + index).toString(16)
                const id = jellyfinId(
                  kind === 'tracks' ? suffix : `${kind === 'albums' ? 'ab' : 'ac'}${suffix.padStart(2, '0')}`
                )
                return {
                  id,
                  kind,
                  name: `${search ? search + ' ' : ''}${label} ${offset + index + 1}`,
                  artist: 'Fixture artist',
                  artists: kind === 'artists' ? undefined : [{ id: firstArtistId, name: 'Fixture artist' }],
                  album: 'Album 1',
                  albumId: kind === 'tracks' ? (album ? jellyfinId(album) : firstAlbumId) : undefined,
                  duration: '2:00',
                  trackNumber: index + 1,
                  codec: 'flac',
                  ...(kind === 'albums' ? { year: 2001 } : {}),
                  artwork: kind === 'artists' ? undefined : `/favicon.svg?art=${id}`,
                }
              }),
            }
          }
          case 'get_remote_access_status':
            await wait(20)
            return { enabled: true, running: true, url: 'http://127.0.0.1:45321', port: 45321 }
          case 'get_tailscale_status':
            if (holdFirstRouteCheck) {
              holdFirstRouteCheck = false
              await new Promise<void>((resolve) => {
                ;(window as FixtureWindow).finishRouteCheck = resolve
              })
            } else await wait(80)
            return { installed: true, connected: true, serveConfigured: false, recommendedHttpsPort: 8443 }
          case 'plugin:event|listen':
            return calls.length
          default:
            return undefined
        }
      }
      const result = await reply()
      call.done = performance.now()
      call.bytes = new TextEncoder().encode(JSON.stringify(result) ?? '').length
      return result
    }

    Object.assign(window, {
      jukeboxCalls: calls,
      __TAURI_INTERNALS__: {
        metadata: { currentWebview: { label: 'main' } },
        invoke,
        transformCallback: () => 1,
        convertFileSrc: (value: string) => value,
      },
      __TAURI_EVENT_PLUGIN_INTERNALS__: { unregisterListener: () => {} },
    })
  }, options)
}

export function recordedCalls(page: Page) {
  return page.evaluate(() => (window as FixtureWindow).jukeboxCalls)
}

export function finishRouteCheck(page: Page) {
  return page.evaluate(() => (window as FixtureWindow).finishRouteCheck?.())
}

export function finishCollectionCheck(page: Page) {
  return page.evaluate(() => (window as FixtureWindow).finishCollectionCheck?.())
}
