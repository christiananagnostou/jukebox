import { Buffer } from 'node:buffer'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import type { Page } from '@playwright/test'
import type { PlaybackCommand } from '../../src/services/playback-client'
import type { SmartPlaylistDefinition, SmartPlaylistQuery } from '../../src/services/smart-playlist-client'

type RecordedCall = { command: string; args: Record<string, unknown>; bytes: number; started: number; done?: number }
type FixtureWindow = Window & {
  setPairedListening: (enabled: boolean) => void
  setPhoneHistory: (enabled: boolean) => void
  emitFixtureEvent: (event: string, payload: unknown) => void
  jukeboxCalls: RecordedCall[]
  finishRouteCheck?: () => void
  finishCollectionCheck?: () => void
  finishPlaybackLookup?: () => void
  finishQueueRestore?: () => void
  finishTrackDetails?: () => void
  finishSourceQuery?: () => void
  finishSourceDiscovery?: () => void
  finishCatalogRefresh?: () => void
  finishFavoriteRating?: () => void
  finishProviderPlaylists?: () => void
  expireJellyfinOnNextRead?: () => void
  fixtureAudio?: HTMLAudioElement
}
type DesktopFixtureOptions = {
  holdFirstRouteCheck?: boolean
  noTailscale?: boolean
  listenerEnabled?: boolean
  serveUrl?: string
  pairingUrl?: string
  failOpenLogs?: boolean
  playbackPhone?: boolean
  pairedListening?: boolean
  phoneManagedHistory?: boolean
  rankingSync?: boolean
  firstDeviceStatus?: 'pending' | 'failed'
  failServe?: boolean
  holdFirstCollection?: boolean
  pausedJellyfin?: boolean
  pausedLocal?: boolean
  queueSize?: number
  holdPlaybackLookup?: boolean
  holdQueueRestore?: boolean
  holdTrackDetails?: boolean
  failTrackDetailsOnce?: boolean
  exposeSources?: boolean
  holdFirstSourceQuery?: boolean
  holdCatalogRefresh?: boolean
  mixedPlaylists?: boolean
  smartPlaylist?: boolean
  holdPlaylistTracks?: boolean
  mixedCollections?: boolean
  holdFavoriteRating?: boolean
  failPlaylistTrackLookupOnce?: boolean
  partialPlaylistSearchOnce?: boolean
  failPlaylistPermissionOnce?: boolean
  providerPlaylistSize?: number
  albumSize?: number
  providerPlaylists?: boolean
  editableProviderPlaylist?: boolean
  loseProviderEditResponseOnce?: boolean
  partialProviderListOnce?: boolean
  failProviderListOnce?: boolean
  holdProviderPlaylists?: boolean
  changeProviderPlaylistOnCopy?: boolean
  transcodedJellyfin?: boolean
  offlineJellyfin?: boolean
  missingLocalFile?: boolean
  mediaUrl?: string
  jellyfinDurationMs?: number
  truncatedJellyfinLoads?: number
  searchMetadata?: boolean
  holdSearchTerm?: string
  folderTimeout?: boolean
  groupedCopies?: boolean
}

const audio = Buffer.alloc(44 + 8000 * 2 * 30)
audio.write('RIFF')
audio.writeUInt32LE(audio.length - 8, 4)
audio.write('WAVEfmt ', 8)
audio.writeUInt32LE(16, 16)
audio.writeUInt16LE(1, 20)
audio.writeUInt16LE(1, 22)
audio.writeUInt32LE(8000, 24)
audio.writeUInt32LE(16000, 28)
audio.writeUInt16LE(2, 32)
audio.writeUInt16LE(16, 34)
audio.write('data', 36)
audio.writeUInt32LE(audio.length - 44, 40)

function twoToneAudio() {
  const tone = Buffer.from(audio)
  for (let offset = 44; offset < tone.length; offset += 2) {
    const time = (offset - 44) / 16_000
    const sample = Math.sin(2 * Math.PI * 62.5 * time) + Math.sin(2 * Math.PI * 2000 * time)
    tone.writeInt16LE(Math.round(4000 * sample), offset)
  }
  return tone
}

function audioFrom(audio: Buffer, startMs: number, endMs: number) {
  if (!startMs && endMs === 30_000) return audio
  const body = Buffer.concat([audio.subarray(0, 44), audio.subarray(44 + startMs * 16, 44 + endMs * 16)])
  body.writeUInt32LE(body.length - 8, 4)
  body.writeUInt32LE(body.length - 44, 40)
  return body
}

function waveResponse(media: Buffer, rangeHeader = '') {
  const range = /^bytes=(\d+)-(\d*)$/.exec(rangeHeader)
  const start = range ? Number(range[1]) : 0
  const end = Math.min(range?.[2] ? Number(range[2]) : media.length - 1, media.length - 1)
  return {
    status: range ? 206 : 200,
    headers: {
      'Content-Type': 'audio/wav',
      'Accept-Ranges': 'bytes',
      ...(range && { 'Content-Range': `bytes ${start}-${end}/${media.length}` }),
    },
    body: media.subarray(start, end + 1),
  }
}

export async function serveEqualizerTone(origin: string) {
  const recording = twoToneAudio()
  const server = createServer((req, res) => {
    const start = Number(new URL(req.url!, origin).searchParams.get('startMs') || 0)
    const { status, headers, body } = waveResponse(audioFrom(recording, start, 30_000), req.headers.range)
    res.writeHead(req.method === 'OPTIONS' ? 204 : status, {
      ...headers,
      'Access-Control-Allow-Origin': origin,
      'Access-Control-Allow-Headers': 'range',
      'Access-Control-Allow-Methods': 'GET, HEAD',
      'Content-Length': req.method === 'OPTIONS' ? 0 : body.length,
    })
    res.end(req.method === 'GET' ? body : undefined)
  })
  await new Promise<void>((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve))
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/equalizer.wav`,
    close: () => {
      server.close()
      server.closeAllConnections()
    },
  }
}

export async function mockDesktop(page: Page, options: DesktopFixtureOptions = {}) {
  const streamIds = new Set<string>()
  if (!options.mediaUrl)
    await page.route('**/synthetic-playback.wav*', (route) => {
      const params = new URL(route.request().url()).searchParams
      const startMs = Number(params.get('startMs') || 0)
      const stream = params.get('streamId')
      if (stream) streamIds.add(stream)
      const truncated = stream && [...streamIds].indexOf(stream) < (options.truncatedJellyfinLoads ?? 0)
      const media = audioFrom(audio, startMs, truncated ? startMs + 2_000 : 30_000)
      return route.fulfill(waveResponse(media, route.request().headers().range))
    })
  await page.addInitScript((options) => {
    const { pausedJellyfin, exposeSources, mixedPlaylists, mixedCollections, providerPlaylists, transcodedJellyfin } =
      options
    const audioTimeline = transcodedJellyfin
      ? { audio: { durationMs: options.jellyfinDurationMs ?? 30_000, transcodes: true } }
      : {}
    if (transcodedJellyfin) {
      window.Audio = new Proxy(window.Audio, {
        construct(Audio, args: [string?]) {
          const element = new Audio(...args)
          ;(window as FixtureWindow).fixtureAudio ??= element
          return element
        },
      })
    }
    let {
      holdFirstRouteCheck,
      holdFirstCollection,
      holdPlaybackLookup,
      holdTrackDetails,
      failTrackDetailsOnce,
      holdFirstSourceQuery,
      holdPlaylistTracks,
      holdFavoriteRating,
      holdProviderPlaylists,
      failProviderListOnce,
      failPlaylistTrackLookupOnce,
      failPlaylistPermissionOnce,
      partialProviderListOnce,
      loseProviderEditResponseOnce,
    } = options
    let connected =
      !(mixedPlaylists || mixedCollections) || localStorage.getItem('jukebox.fixture-jellyfin-disconnected') !== '1'
    const jellyfinStatus = () => ({
      connected,
      generation: 1,
    })
    let catalogRevision = 0
    let holdDiscovery = Boolean(holdFirstSourceQuery)
    let expireJellyfinOnNextRead = false
    const calls: RecordedCall[] = []
    const callbacks = new Map<number, (event: unknown) => void>()
    const subscriptions = new Map<number, string>()
    let callbackId = 0
    const emitFixtureEvent = (event: string, payload: unknown) => {
      for (const [id, subscribed] of subscriptions) {
        if (event === subscribed) callbacks.get(id)?.({ event, id, payload })
      }
    }
    const createdPlaylists: { id: string; name: string; entryCount: number; sourceIds: string[] }[] = []
    let folderTimeout = options.folderTimeout
    const folderRefresh = (status: 'failed' | 'completed', id: number) => ({
      status,
      scan: {
        id,
        rootId: 1,
        status,
        discovered: 2,
        unavailable: 0,
        updated: 0,
        failed: Number(status === 'failed'),
        startedAt: 'now',
        ...(status === 'failed' && {
          errorSummary: 'Jukebox timed out waiting for the music folder. Your existing library was kept.',
        }),
      },
    })
    const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
    const emptyPage = { items: [], total: 0, revision: 1 }
    const jellyfinId = (item: string) => `jf_aa10aa10aa10aa10_a1_${item}`
    const firstAlbumId = jellyfinId('ab00')
    const firstArtistId = jellyfinId('ac00')
    const firstTrackId = jellyfinId('0')
    const secondTrackId = jellyfinId('1')
    const providerPlaylistId = 'jfp_aa10aa10aa10aa10_e1'
    const deniedProviderPlaylistId = 'jfp_aa10aa10aa10aa10_e2'
    const copiedPlaylistId = 'playlist_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
    const fixturePlaylistId = 'playlist_0123456789abcdef0123456789abcdef'
    const emptyPlaylistId = 'playlist_eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee'
    const fixtureSourceId = 'jf_aa10aa10aa10aa10_a1'
    const now = '2026-08-31T00:00:00Z'
    const providerTrack = (id: string) => ({
      id,
      ...audioTimeline,
      kind: 'tracks',
      name: options.providerPlaylistSize
        ? `Entry ${parseInt(id.split('_').pop()!, 16) + 1}`
        : id === firstTrackId
          ? options.groupedCopies
            ? 'Local Song 1'
            : 'Track 1'
          : 'Track 2',
      album: 'Album 1',
      artist: 'Artist 1',
      albumId: firstAlbumId,
      artists: [{ id: firstArtistId, name: 'Artist 1' }],
      duration: '2:00',
      trackNumber: id === firstTrackId ? 1 : 2,
      artwork: '/jukebox-icon.png',
    })
    let copiedPlaylistName = ''
    let providerName = 'Evening mix'
    let providerRevision = 0
    const providerEntries = options.providerPlaylistSize
      ? Array.from({ length: options.providerPlaylistSize }, (_, position) => ({
          state: 'playable',
          trackId: jellyfinId(position.toString(16)),
          entryId: position.toString(16),
        }))
      : [
          { state: 'playable', trackId: firstTrackId, entryId: '100' },
          { state: 'unsupported_media' },
          { state: 'unavailable_track' },
          { state: 'playable', trackId: secondTrackId, entryId: '103' },
          { state: 'playable', trackId: firstTrackId, entryId: '104' },
        ]
    const providerRevisionId = () =>
      providerRevision ? `fixture-revision-${providerRevision}` : 'fixture-playlist-revision'
    const providerTrackIds = [firstTrackId, secondTrackId, firstTrackId]
    const ratingsKey = 'jukebox.fixture-ratings'
    const ratings: Record<string, number> = JSON.parse(
      localStorage.getItem(ratingsKey) ||
        JSON.stringify({
          'local-0': mixedCollections ? 1 : 0,
          [firstTrackId]: holdFavoriteRating ? 2 : 0,
        })
    )
    const localTrack = (index: number, q = '') => ({
      id: `local-${index}`,
      title: `${q ? q + ' ' : ''}Local Song ${index + 1}`,
      album: 'Local Album 1',
      artist: 'Local Artist 1',
      duration: '0:03:24.000',
      trackNumber: index + 1,
      favorRating: ratings[`local-${index}`] || 0,
      path: '/music/fixture/synthetic.wav',
    })
    const smartLists = new Map<string, { name: string; definition: SmartPlaylistDefinition }>()
    if (options.smartPlaylist)
      smartLists.set('playlist_smart', {
        name: 'Practice rotation',
        definition: {
          version: 1,
          matchMode: 'all',
          rules: [{ field: 'text', value: 'Local Song 1' }],
          resultLimit: 100,
          sort: 'title',
          direction: 'asc',
        },
      })
    const smartTracks = [
      { ...localTrack(0), artist: 'Northline' },
      { ...localTrack(1), title: 'Blue Hour', artist: 'Paper City' },
      { ...localTrack(2), title: 'Night Crossing', artist: 'Northline' },
    ]
    function smartRecord(id: string) {
      const playlist = smartLists.get(id)
      if (!playlist) throw new Error('Smart playlist was deleted.')
      return {
        definition: playlist.definition,
        summary: { id, name: playlist.name, kind: 'smart', entryCount: 0, createdAt: now, updatedAt: now },
      }
    }
    function smartPage(definition: SmartPlaylistDefinition, query: SmartPlaylistQuery) {
      const matches = smartTracks.filter((song) => {
        const rules = definition.rules.map((rule) => {
          if (rule.field === 'availability') return rule.value === 'available'
          if (rule.field === 'text') return song.title.toLowerCase().includes(rule.value.toLowerCase())
          if (rule.field === 'artist') return song.artist.toLowerCase().includes(rule.value.toLowerCase())
          if (rule.field === 'root') return rule.value === 1
          throw new Error('Unexpected smart playlist fixture rule: ' + rule.field)
        })
        return definition.matchMode === 'all' ? rules.every(Boolean) : rules.some(Boolean)
      })
      if (definition.sort === 'title') matches.sort((a, b) => a.title.localeCompare(b.title))
      if (definition.direction === 'desc') matches.reverse()
      const limited = matches
        .slice(0, definition.resultLimit)
        .filter((song) => !query.q || matchesMetadata(query.q, song.title, song.artist, song.album))
      return {
        items: limited
          .slice(query.offset, query.offset + query.limit)
          .map((track) => ({ track, availability: 'available', lastPlayedAt: now, playCount: 2, listenedMs: 60000 })),
        total: limited.length,
        revision: JSON.stringify(definition),
      }
    }
    const searchArtist = 'Alina Verdan'
    const searchAlbums = [
      { name: 'First Light', artist: searchArtist, trackCount: 2 },
      { name: 'Night Sky', artist: searchArtist, trackCount: 1 },
      { name: 'Ocean', artist: 'Alina Reed', trackCount: 1 },
      { name: 'Shore', artist: 'Noor Verdan', trackCount: 1 },
    ]
    const localSearchTracks = [
      { title: 'Forest Echo', album: 'First Light', artist: searchArtist },
      { title: 'Amber Light', album: 'First Light', artist: searchArtist },
      { title: 'Drift', album: 'Night Sky', artist: searchArtist },
      { title: 'Parking Lot', album: 'Ocean', artist: 'Alina Reed' },
      { title: 'River Stones', album: 'Shore', artist: 'Noor Verdan' },
    ]
    const remoteSearchTracks = [
      { name: 'Harbor Light', album: 'Coast', artist: searchArtist },
      { name: 'Slow Tide', album: 'Coast', artist: searchArtist },
      { name: 'Alina Verse', album: 'Tribute', artist: 'Guest Ensemble' },
    ]
    function matchesMetadata(q: string, ...fields: string[]) {
      const words = fields.join(' ').toLowerCase().split(/\s+/)
      return q
        .toLowerCase()
        .split(/\s+/)
        .every((token) => !token || words.some((word) => word.startsWith(token)))
    }
    function searchPage<Item>(items: Item[], offset: number, limit: number) {
      return { total: items.length, items: items.slice(offset, offset + limit), revision: 1 }
    }
    const groupId = (kind: string, remote: boolean, index: number) =>
      `${kind}_${(index + (remote ? 100_000 : 0)).toString(16).padStart(32, '0')}`
    window.addEventListener('fixture-tailscale-installed', () => {
      options.noTailscale = false
    })
    let serving = false
    let pairingId: string | null = null
    const phone = {
      id: 'phone',
      name: 'iPhone',
      connected: true,
      rankingsEnabled: !!options.rankingSync,
      rankingsManagedByPhone: !!options.phoneManagedHistory,
    }
    let devices = options.playbackPhone ? [phone] : []
    let phoneSelected = false
    let phonePaused = false
    let fixtureRoot = { id: 1, path: '/music', enabled: true, watchStatus: 'watching' }
    const settingsKey = 'jukebox.fixture-settings'
    let settings = JSON.parse(
      localStorage.getItem(settingsKey) ??
        JSON.stringify({
          closeOnX: false,
          musicFolder: '/music/fixture',
          remoteAccessEnabled: options.listenerEnabled ?? true,
          collapseDuplicateCopies: true,
        })
    )
    const savedKey = 'jukebox.fixture-playlist-entries'
    const saved = mixedPlaylists ? localStorage.getItem(savedKey) : null
    function authoredEntry(songId: string, position: number) {
      const isRemote = songId.startsWith('jf_')
      return {
        id: `entry_${position.toString(16).padStart(32, '0')}`,
        playlistId: fixturePlaylistId,
        position,
        sourceId: isRemote ? fixtureSourceId : 'local',
        addedAt: now,
        title: isRemote ? '' : localTrack(0).title,
        artist: isRemote ? '' : localTrack(0).artist,
        album: isRemote ? '' : localTrack(0).album,
        ...(!isRemote && { trackNumber: position + 1, date: '1991', sampleRate: '44100' }),
        availability: isRemote ? 'unverified' : 'available',
        songId,
      }
    }
    const authored: ReturnType<typeof authoredEntry>[] = saved
      ? JSON.parse(saved)
      : [firstTrackId, 'local-0', firstTrackId].map(authoredEntry)
    const restoredId = options.pausedLocal ? 'local-0' : pausedJellyfin ? firstTrackId : undefined
    const playback = {
      canUndoQueueEdit: false,
      context: {
        epoch: 0,
        cursor: restoredId ? 0 : (null as number | null),
        order: restoredId ? [0] : [],
        trackIds: restoredId ? [restoredId] : [],
      },
      current: restoredId ? { contextIndex: 0, trackId: restoredId } : null,
      durationMs: restoredId ? 120_000 : 0,
      error: null as null | { code: string; recoverable: boolean },
      history: [],
      muted: false,
      positionMs: 0,
      queue: (options.queueSize
        ? Array.from({ length: options.queueSize }, (_, i) => ({
            entryId: 'queue-' + i,
            trackId: jellyfinId((i + 1).toString(16)),
          }))
        : holdPlaybackLookup
          ? [
              { entryId: 'remote-first', trackId: firstTrackId },
              { entryId: 'remote-second', trackId: firstTrackId },
            ]
          : []) as { entryId: string; trackId: string }[],
      repeatMode: 'off',
      revision: 0,
      schemaVersion: 1,
      shuffle: { enabled: false, seed: 0 },
      status: restoredId ? 'paused' : 'stopped',
      transitionPending: false,
      volumePercent: 100,
    }
    let rollback: typeof playback | undefined
    const invoke = async (command: string, args: Record<string, unknown> = {}) => {
      const call: RecordedCall = { command, args, bytes: 0, started: performance.now() }
      calls.push(call)
      const reply = async (command = call.command, args = call.args): Promise<unknown> => {
        switch (command) {
          case 'get_settings':
            return { settings }
          case 'set_settings':
            settings = { ...settings, ...(args.settings as Record<string, unknown>) }
            localStorage.setItem(settingsKey, JSON.stringify(settings))
            return { settings }
          case 'list_library_roots':
            return [fixtureRoot]
          case 'set_library_root_enabled':
            fixtureRoot = { ...fixtureRoot, enabled: Boolean(args.enabled) }
            return fixtureRoot
          case 'pick_import_files':
            return ['/music/fixture/synthetic.wav']
          case 'pick_import_directories':
            return ['/music']
          case 'add_library_root':
            return fixtureRoot
          case 'classify_import_paths': {
            const paths = args.paths as string[]
            return { directories: paths.filter((p) => p === '/music'), files: paths.filter((p) => p !== '/music') }
          }
          case 'get_metadata':
            return localTrack(0)
          case 'clear_play_history':
            return { affected: 2 }
          case 'list_library_refreshes':
            return folderTimeout ? [folderRefresh('failed', 4)] : []
          case 'start_library_refresh': {
            folderTimeout = false
            const completed = folderRefresh('completed', 5)
            emitFixtureEvent('library-refresh-progress', completed)
            return completed
          }
          case 'resolve_playback_tracks':
            return mixedPlaylists || mixedCollections || options.groupedCopies
              ? (args.trackIds as string[]).map((id) => localTrack(Number(id.split('-').at(-1))))
              : []
          case 'authorize_playback_asset':
            if (options.missingLocalFile && !String(args.trackId).startsWith('jf_')) throw 'file_missing'
            return options.mediaUrl ?? new URL('/synthetic-playback.wav', window.location.href).href
          case 'get_jellyfin_favorite_rating': {
            if (!connected) throw { code: 'disconnected', message: 'Connect to Jellyfin again.' }
            const rating = ratings[args.id as string] || 0
            if (holdFavoriteRating) {
              holdFavoriteRating = false
              await new Promise<void>((resolve) => {
                ;(window as FixtureWindow).finishFavoriteRating = resolve
              })
            }
            return rating
          }
          case 'update_jellyfin_favorite_rating':
          case 'update_favorite_rating':
            ratings[args.id as string] = args.rating as number
            localStorage.setItem(ratingsKey, JSON.stringify(ratings))
            return
          case 'jellyfin_track_details': {
            if (holdTrackDetails) {
              holdTrackDetails = false
              await new Promise<void>((resolve) => {
                ;(window as FixtureWindow).finishTrackDetails = resolve
              })
            }
            if (failTrackDetailsOnce) {
              failTrackDetailsOnce = false
              throw { code: 'item_missing' }
            }
            return {
              year: 1991,
              disc: 1,
              albumArtist: 'Artist 1',
              genres: ['Jazz', 'Fusion'],
              studios: ['Studio A'],
              composers: ['Composer ' + (args.id === firstTrackId ? 1 : 2)],
              audio: { codec: 'flac', sampleRate: 44100, bitDepth: 16, bitRate: 710000, channels: 2 },
              albumNotes: 'Recorded in a single session. '.repeat(14) + 'Final note.',
              trackNotes: null,
            }
          }
          case 'jellyfin_resolve_tracks': {
            if (!connected) throw { code: 'disconnected', message: 'Connect to Jellyfin again.' }
            if (holdPlaybackLookup || holdPlaylistTracks) {
              holdPlaybackLookup = false
              holdPlaylistTracks = false
              await new Promise<void>((resolve) => {
                ;(window as FixtureWindow).finishPlaybackLookup = resolve
              })
            }
            if (options.queueSize) return (args.trackIds as string[]).map(providerTrack)
            if (!providerPlaylists) return [providerTrack(firstTrackId)]
            return (args.trackIds as string[])
              .filter((id) => id === firstTrackId || id === secondTrackId)
              .map(providerTrack)
          }
          case 'take_companion_audio':
            switch (args.ticket) {
              case 'preflight':
                return { type: 'preload', trackId: secondTrackId, positionMs: 9500 }
              case 'remote-play':
                return { type: 'control', action: 'play', generation: 1 }
              case 'remote-next':
                return { type: 'control', action: 'next', generation: 2 }
              case 'remote-seek':
                return { type: 'control', action: 'seek', positionMs: 12000, generation: 3 }
              case 'receive-paused':
              case 'receive':
                return {
                  type: 'receiveTransfer',
                  paused: args.ticket === 'receive-paused',
                  generation: 2,
                  trackIds: [secondTrackId, firstTrackId, secondTrackId],
                  positionMs: 11000,
                  durationMs: 30000,
                }
              case 'release':
                return { type: 'releaseTransfer', generation: 4, trackId: secondTrackId }
            }
            return null
          case 'get_playback_snapshot':
            if (options.holdQueueRestore) {
              options.holdQueueRestore = false
              await new Promise<void>((resolve) => {
                ;(window as FixtureWindow).finishQueueRestore = resolve
              })
            }
            return { ...playback }
          case 'dispatch_playback_command': {
            const { command } = args.request as { command: PlaybackCommand }
            if (command.type === 'setRepeat') playback.repeatMode = command.repeatMode
            if (command.type === 'setShuffle') playback.shuffle = { enabled: command.enabled, seed: command.seed }
            if (command.type === 'setVolume') {
              playback.muted = command.muted
              playback.volumePercent = command.volumePercent
            }
            if (command.type === 'enqueue') playback.queue = [...playback.queue, ...(command.entries || [])]
            if (command.type === 'releaseTransfer') {
              playback.status = 'paused'
              playback.positionMs = command.positionMs
            }
            if (command.type === 'replaceContext' || command.type === 'receiveTransfer') {
              const startIndex = command.type === 'receiveTransfer' ? 0 : command.startIndex
              rollback = structuredClone(playback)
              playback.error = null
              const trackIds = command.trackIds
              const trackId = trackIds[startIndex]
              playback.context = {
                epoch: playback.revision + 1,
                cursor: startIndex,
                trackIds,
                order: trackIds.map((_, index) => index),
              }
              playback.current = { contextIndex: startIndex, trackId }
              playback.durationMs = command.type === 'receiveTransfer' ? command.durationMs : 0
              playback.positionMs = command.type === 'receiveTransfer' ? command.positionMs : 0
              if (command.type === 'receiveTransfer') playback.queue = []
              playback.status = command.type === 'receiveTransfer' && command.paused ? 'paused' : 'playing'
              playback.transitionPending = true
            }
            if (command.type === 'extendContext' && command.trackIds) {
              const length = playback.context.trackIds.length
              playback.context.order.push(...command.trackIds.map((_, index) => length + index))
              playback.context.trackIds.push(...command.trackIds)
            }
            if (command.type === 'next' || command.type === 'ended') {
              const cursor = (playback.context.cursor ?? -1) + 1
              const contextIndex = playback.context.order[cursor]
              if (contextIndex !== undefined) {
                rollback = structuredClone(playback)
                playback.error = null
                playback.context.cursor = cursor
                playback.current = { contextIndex, trackId: playback.context.trackIds[contextIndex] }
                playback.status = 'playing'
                playback.transitionPending = true
                playback.positionMs = 0
              }
            }
            if (command.type === 'commitTransition') {
              playback.transitionPending = false
              rollback = undefined
            }
            if (rollback && (command.type === 'rejectTransition' || command.type === 'cancelTransition')) {
              Object.assign(playback, rollback, { revision: playback.revision, transitionPending: false })
              if (command.type === 'rejectTransition') {
                playback.status = 'paused'
                playback.error = { code: command.code, recoverable: command.recoverable }
              }
              rollback = undefined
            }
            if (command.type === 'pause') playback.status = 'paused'
            if (command.type === 'play') {
              playback.status = 'playing'
              playback.error = null
            }
            if (command.type === 'reportError') {
              playback.status = 'paused'
              playback.error = { code: 'decoder', recoverable: true }
            }
            playback.revision += 1
            return { ...playback }
          }
          case 'observe_playback_position': {
            const { positionMs, durationMs } = args.observation as { positionMs: number; durationMs: number }
            playback.positionMs = positionMs
            playback.durationMs = durationMs
            playback.revision += 1
            return { positionMs, durationMs, revision: playback.revision }
          }
          case 'query_tracks': {
            if (!exposeSources) return emptyPage
            const {
              q,
              offset = 0,
              limit,
              artist,
              album,
            } = args.query as {
              q: string
              offset?: number
              limit: number
              artist?: string
              album?: string
            }
            if (options.searchMetadata) {
              const songs = localSearchTracks
                .map((item, index) => ({ ...localTrack(index), ...item }))
                .filter(
                  (item) =>
                    (!artist || artist === item.artist) &&
                    (!album || album === item.album) &&
                    matchesMetadata(q, item.title, item.album, item.artist)
                )
              return searchPage(songs, offset, limit)
            }
            const total = q === 'no result' ? 0 : q ? 4 : 600
            const items = Array.from({ length: Math.max(0, Math.min(limit, total - offset)) }, (_, index) =>
              localTrack(offset + index, q)
            )
            return { items, total, revision: 1 }
          }
          case 'query_grouped_catalog': {
            const { sourceIds, view, collection, collapse, q, offset, limit, listen } = args.query as {
              listen?: { kind: 'overview'; start: number; end: number } | { kind: 'day'; date: number; through: number }
              sourceIds: string[]
              view: 'albums' | 'artists' | 'tracks'
              collection?: { kind: 'album' | 'artist'; id: string; copyId?: string }
              collapse: boolean
              q: string
              offset: number
              limit: number
            }
            const ordinal = collection ? Number.parseInt(collection.id.split('_').at(-1)!, 16) : 0
            const remoteCollection = ordinal >= 100_000
            const includesLocal =
              sourceIds.includes('local') && (!collection || !remoteCollection || options.groupedCopies)
            const includesRemote =
              connected &&
              sourceIds.includes(fixtureSourceId) &&
              (!collection || remoteCollection || options.groupedCopies) &&
              !collection?.copyId?.startsWith('local-')
            const localEnabled = includesLocal && !collection?.copyId?.startsWith('jf_')
            if (
              (holdFirstSourceQuery || (options.holdSearchTerm && options.holdSearchTerm === q)) &&
              includesRemote &&
              !collection
            ) {
              holdFirstSourceQuery = false
              options.holdSearchTerm = undefined
              await new Promise<void>((resolve) => {
                ;(window as FixtureWindow).finishSourceQuery = resolve
              })
            }
            const revision = catalogRevision * 8 + sourceIds.length * 2 + Number(collapse)
            if (!listen && args.knownRevision === revision && (includesRemote || !sourceIds.includes(fixtureSourceId)))
              return null
            const localPage = localEnabled
              ? ((await reply(`query_${view}`, {
                  query: {
                    q,
                    offset: 0,
                    limit: collection ? 12 : listen ? 20 : 10_000,
                  },
                })) as { items: Record<string, unknown>[] })
              : { items: [] }
            const remotePage = includesRemote
              ? ((await reply('jellyfin_query', {
                  query: {
                    kind: view,
                    search: q,
                    offset: 0,
                    limit: collection ? 12 : listen ? 20 : 10_000,
                    album: collection?.kind === 'album' ? 'ab00' : '',
                  },
                })) as { items: Record<string, unknown>[] })
              : { items: [] }
            const index = ordinal % 100_000
            const heading =
              collection && (localEnabled || includesRemote)
                ? {
                    name:
                      options.groupedCopies && collection.kind === 'artist'
                        ? 'Local Artist 1'
                        : `${remoteCollection ? '' : 'Local '}${collection.kind === 'album' ? 'Album' : 'Artist'} ${index + 1}`,
                    artist: remoteCollection ? 'Fixture artist' : 'Local Artist 1',
                    artistId: groupId('artist', remoteCollection, 0),
                    copies:
                      collection.kind === 'album'
                        ? [
                            ...(includesLocal ? [{ id: `local-album-${index}`, sourceId: 'local' }] : []),
                            ...(includesRemote ? [{ id: firstAlbumId, sourceId: fixtureSourceId }] : []),
                          ]
                        : [],
                  }
                : null
            function grouped(row: Record<string, unknown>, remote: boolean, index: number) {
              const matching = options.groupedCopies && index === 0
              const id = groupId(view.slice(0, -1), remote && !matching, index)
              const sourceId = remote ? fixtureSourceId : 'local'
              const copy = {
                id: remote
                  ? String(row.id)
                  : String(row.id ?? `local-${view === 'albums' ? 'album' : 'artist'}-${index}`),
                sourceId,
              }
              const copies = [copy]
              if (!remote && matching && collapse && includesRemote) {
                copies.push({ id: view === 'tracks' ? firstTrackId : firstAlbumId, sourceId: fixtureSourceId })
              }
              const shared = { kind: view, id, copies }
              if (view === 'tracks')
                return {
                  ...shared,
                  track: matching && remote ? { ...row, name: String(localTrack(0).title) } : row,
                  artistId: groupId('artist', remote && !matching, 0),
                  albumId: groupId('album', remote && !matching, 0),
                }
              const name = matching && remote ? (view === 'albums' ? 'Local Album 1' : 'Local Artist 1') : row.name
              return {
                ...shared,
                name,
                trackCount: row.trackCount ?? 12,
                albumCount: row.albumCount ?? 1,
                artist: row.artist,
                artistId: groupId('artist', remote && !matching, 0),
                cover: row.artwork ?? row.visualsPath,
                year: 2001,
              }
            }
            const items = Array.from({ length: Math.max(localPage.items.length, remotePage.items.length) }).flatMap(
              (_, index) => {
                const local = localPage.items[index]
                const remote = remotePage.items[index]
                return [
                  ...(local ? [grouped(local, false, index)] : []),
                  ...(remote && !(local && options.groupedCopies && (collapse || view === 'artists') && index === 0)
                    ? [grouped(remote, true, index)]
                    : []),
                ]
              }
            )
            if (listen) {
              const page = { revision, indexing: false, collection: null, collapse, sourceUnavailable: false }
              if (listen.kind === 'day') {
                const history = !items.length
                  ? []
                  : listen.through === 11
                    ? [items[0]]
                    : includesRemote && localEnabled
                      ? [items[1], items[0], items[1]]
                      : includesRemote
                        ? [items[0], items[0]]
                        : [items[0]]
                return { ...page, items: history.slice(offset, offset + limit), total: history.length }
              }
              const from = new Date(
                Math.floor(listen.start / 10000),
                (Math.floor(listen.start / 100) % 100) - 1,
                listen.start % 100,
                12
              )
              const days = Array.from({ length: 366 }, (_, i) => {
                const day = new Date(from)
                day.setDate(day.getDate() + i)
                const date = day.getFullYear() * 10000 + (day.getMonth() + 1) * 100 + day.getDate()
                const first = i === 1
                const localMs = localEnabled ? (first ? 2 : 3 + ((i * 7) % 13)) * 60000 : 0
                const jellyfinMs = includesRemote && !first ? (4 + ((i * 5) % 11)) * 60000 : 0
                return {
                  date,
                  localMs,
                  jellyfinMs,
                  plays: Number(localMs > 0) + 2 * Number(jellyfinMs > 0),
                  through: first ? 11 : 22 + i,
                }
              }).filter((day) => day.date <= listen.end && day.plays && Math.floor(day.date / 10000) !== 2025)
              const paired = options.pairedListening && includesRemote
              const rankingSync = paired && options.rankingSync
              const previous =
                rankingSync && listen.start === 20261201
                  ? Array.from({ length: 10 }, (_, i) => ({ date: 20261101 + i, jellyfinMs: 20 * 60000 }))
                  : []
              const top = days.length ? items.slice(0, 5) : []
              const ranked: typeof items = []
              const leaders: {
                kind: string
                listenedMs: number
                previousMs: number
                plays: number
                gapDays: number
              }[] = []
              const scopes: Record<string, unknown> = {}
              const addScope = (id: string, rows: typeof items, count: number) => {
                const start = leaders.length
                for (const kind of ['artist', 'album', 'track', 'discovery', 'rediscovery']) {
                  rows.forEach((item, i) => {
                    if (kind === 'discovery' && i !== rows.length - 1) return
                    if (kind === 'rediscovery' && i !== 0) return
                    ranked.push(item)
                    leaders.push({
                      kind,
                      listenedMs: (count - i) * 60000,
                      previousMs: 120000,
                      plays: count - i,
                      gapDays: kind === 'rediscovery' ? 38 : 0,
                    })
                  })
                }
                scopes[id] = {
                  start,
                  end: leaders.length,
                  artists: rows.length,
                  albums: rows.length,
                  tracks: rows.length,
                  plays: rows.reduce((total, _, index) => total + count - index, 0),
                  discoveries: 1,
                  rediscoveries: 1,
                }
              }
              const remoteTop = days.length ? items.filter((row) => row.copies[0].sourceId !== 'local').slice(0, 3) : []
              if (rankingSync) {
                const artists = ['Mira Sol', 'Paper City', 'Northline']
                const albums = ['Night Ferry', 'First Light', 'Blue Hour']
                remoteTop.forEach((item, index) => {
                  if ('track' in item) {
                    item.track = { ...item.track, artist: artists[index], album: albums[index] }
                    item.artistId = groupId('artist', true, index)
                    item.albumId = groupId('album', true, index)
                  }
                })
              }
              addScope('all', paired ? remoteTop : top, rankingSync ? 9 : 5)
              if (paired) {
                addScope('a'.repeat(32), remoteTop, 5)
                addScope(
                  'local',
                  top.filter((row) => row.copies[0].sourceId === 'local'),
                  6
                )
                if (rankingSync) addScope('b'.repeat(32), remoteTop.toReversed(), 4)
              }
              const hours = Array.from({ length: 168 }, (_, i) => (i % 24 < 7 ? 0 : ((i * 3) % 13) * 60000))
              const overview = {
                scopes,
                phones: paired
                  ? [
                      {
                        deviceId: 'b'.repeat(32),
                        syncedAt: Date.now() - 30000,
                        managedByPhone: !!options.phoneManagedHistory,
                        enabled: !!rankingSync,
                        shared: !!rankingSync,
                        partial: false,
                      },
                    ]
                  : [],
                devices: paired
                  ? [
                      {
                        deviceId: 'a'.repeat(32),
                        name: 'Mac',
                        kind: 'desktop',
                        days: [...previous, ...days].map(({ date, jellyfinMs }) => ({
                          date: String(date).replace(/^(....)(..)(..)$/, '$1-$2-$3'),
                          listenedMs: jellyfinMs,
                        })),
                      },
                      {
                        deviceId: 'b'.repeat(32),
                        name: 'iPhone',
                        kind: 'phone',
                        days: [6, 0, 4, 0, 8, 13, 9, 0, 0, 5, 0, 0, 7, 16, 0, 3, 8, 9].map((minutes, i) => ({
                          date: '2026-12-' + String(i + 1).padStart(2, '0'),
                          listenedMs: minutes * 60000,
                        })),
                      },
                    ]
                  : undefined,
                days,
                hours,
                previousMs: 160 * 60000,
                artists: top.length,
                tracks: top.length,
                leaders,
              }
              return { ...page, overview, items: ranked, total: leaders.length }
            }
            return {
              items: items.slice(offset, offset + limit),
              total: items.length,
              revision,
              indexing: false,
              collection: heading,
              collapse,
            }
          }
          case 'query_artists': {
            if (!exposeSources) return emptyPage
            const { q, offset, limit } = args.query as { q: string; offset: number; limit: number }
            if (options.searchMetadata) {
              const artists = [searchArtist, 'Alina Reed', 'Noor Verdan']
                .filter((name) => matchesMetadata(q, name))
                .map((name) => ({ name, value: name, trackCount: 1, albumCount: 1 }))
              return searchPage(artists, offset, limit)
            }
            const total = q === 'no result' ? 0 : q ? 4 : 100
            return {
              items: Array.from({ length: Math.max(0, Math.min(limit, total - offset)) }, (_, index) => {
                const name = `${q ? q + ' ' : ''}Local Artist ${offset + index + 1}`
                return { name, value: name, trackCount: 6, albumCount: 2 }
              }),
              total,
              revision: 1,
            }
          }
          case 'list_jellyfin_playlists': {
            if (!connected) throw { code: 'disconnected', message: 'Connect to Jellyfin again.' }
            if (holdProviderPlaylists) {
              holdProviderPlaylists = false
              await new Promise<void>((resolve) => {
                ;(window as FixtureWindow).finishProviderPlaylists = resolve
              })
            }
            if (failProviderListOnce) {
              failProviderListOnce = false
              throw { code: 'unavailable', message: 'Jellyfin playlists are unavailable.' }
            }
            if (!providerPlaylists) return emptyPage
            const list = [
              { id: providerPlaylistId, name: providerName },
              { id: deniedProviderPlaylistId, name: 'Restricted mix' },
            ]
            if (partialProviderListOnce) {
              partialProviderListOnce = false
              return {
                total: 1,
                items: list.slice(0, 1),
                warning: 'Some Jellyfin playlists could not be checked. Try again.',
              }
            }
            return { total: list.length, items: list }
          }
          case 'search_jellyfin_playlist_contents': {
            if (!connected) throw { code: 'disconnected' }
            if (args.playlistId && options.partialPlaylistSearchOnce) {
              options.partialPlaylistSearchOnce = false
              return { counts: {}, trackIds: [], incomplete: true }
            }
            const ids = providerEntries.flatMap((entry) => {
              if (!entry.trackId) return []
              const t = providerTrack(entry.trackId)
              return matchesMetadata(String(args.q), t.name, t.artist, t.album) ? [t.id] : []
            })
            return {
              counts: { [providerPlaylistId]: ids.length },
              trackIds: args.playlistId ? [...new Set(ids)] : [],
              incomplete: false,
            }
          }
          case 'get_jellyfin_playlist_tracks': {
            if (!connected) throw { code: 'disconnected' }
            if (failPlaylistTrackLookupOnce) {
              failPlaylistTrackLookupOnce = false
              throw { code: 'unavailable', message: 'Jellyfin is unavailable. Check the server address and try again.' }
            }
            return Object.fromEntries((args.trackIds as string[]).map((id) => [id, providerTrack(id)]))
          }
          case 'get_jellyfin_playlist_page':
          case 'get_jellyfin_playlist': {
            if (!connected) throw { code: 'disconnected', message: 'Connect to Jellyfin again.' }
            if (args.id === deniedProviderPlaylistId)
              throw { code: 'access_denied', message: 'Your Jellyfin account cannot access this playlist.' }
            const offset = Number(args.offset ?? 0)
            const limit = Number(args.limit ?? providerEntries.length)
            const entries = structuredClone(providerEntries.slice(offset, offset + limit))
            const tracks = Object.fromEntries(
              entries.flatMap(({ trackId }) => (trackId ? [[trackId, providerTrack(trackId)]] : []))
            )
            if (offset || entries.length !== providerEntries.length)
              return {
                kind: 'page',
                total: providerEntries.length,
                entries,
                tracks,
                ...(offset === 0 && { order: providerEntries }),
              }
            const detail = { canReorder: true, entries, revision: providerRevisionId(), tracks }
            return command === 'get_jellyfin_playlist_page' ? { kind: 'complete', detail } : detail
          }
          case 'get_jellyfin_playlist_edit_access':
            if (failPlaylistPermissionOnce) {
              failPlaylistPermissionOnce = false
              throw { code: 'unavailable' }
            }
            if (args.id !== providerPlaylistId) throw { code: 'access_denied' }
            return Boolean(options.editableProviderPlaylist)
          case 'edit_jellyfin_playlist': {
            if (args.id !== providerPlaylistId || !options.editableProviderPlaylist) throw { code: 'access_denied' }
            if (args.revision !== providerRevisionId())
              throw { code: 'playlist_changed', message: 'Reload the playlist before editing.' }
            const edit = args.edit as {
              kind: string
              name: string
              entryId: string
              direction: string
              trackId: string
            }
            if (edit.kind === 'rename') providerName = edit.name.trim()
            else {
              const position = providerEntries.findIndex((entry) => entry.entryId === edit.entryId)
              if (position === -1 && edit.kind !== 'add') throw { code: 'uneditable_entry' }
              if (edit.kind === 'add')
                providerEntries.push({ state: 'playable', trackId: edit.trackId, entryId: '105' })
              if (edit.kind === 'remove') providerEntries.splice(position, 1)
              if (edit.kind === 'move')
                providerEntries.splice(
                  position + (edit.direction === 'up' ? -1 : 1),
                  0,
                  ...providerEntries.splice(position, 1)
                )
              providerRevision++
            }
            if (loseProviderEditResponseOnce) {
              loseProviderEditResponseOnce = false
              throw {
                code: 'edit_unconfirmed',
                message: 'Reload the playlist to check whether Jellyfin saved this change.',
              }
            }
            return
          }
          case 'copy_jellyfin_playlist':
            if (options.changeProviderPlaylistOnCopy)
              throw { code: 'playlist_changed', message: 'The Jellyfin playlist changed. Reload it before copying.' }
            copiedPlaylistName = args.name as string
            return {
              id: copiedPlaylistId,
              name: copiedPlaylistName,
              kind: 'manual',
              entryCount: 3,
              createdAt: now,
              updatedAt: now,
            }
          case 'create_playlist': {
            const name = args.name as string
            if (name === 'Late shift') throw { message: 'A playlist with this name already exists.' }
            const playlist = { id: 'playlist_dddddddddddddddddddddddddddddddd', name, entryCount: 0, sourceIds: [] }
            createdPlaylists.push(playlist)
            return { ...playlist, kind: 'manual', createdAt: now, updatedAt: now }
          }
          case 'list_playlists': {
            if (!mixedPlaylists) return emptyPage
            const { sourceIds, q, jellyfinSources } = args.query as {
              sourceIds?: string[]
              q?: string
              jellyfinSources?: string[]
            }
            const matchingTracks = q
              ? authored.filter((entry) => {
                  if (sourceIds && !sourceIds.includes(entry.sourceId)) return false
                  if (entry.sourceId === 'local') return matchesMetadata(q, entry.title, entry.artist, entry.album)
                  const t = providerTrack(entry.songId)
                  return jellyfinSources?.includes(entry.sourceId) && matchesMetadata(q, t.name, t.artist, t.album)
                }).length
              : 0
            const lists = [
              ...createdPlaylists,
              {
                id: fixturePlaylistId,
                name: 'Late shift',
                entryCount: authored.length,
                sourceIds: ['local', fixtureSourceId],
              },
              {
                id: 'playlist_cccccccccccccccccccccccccccccccc',
                name: 'Local only',
                entryCount: 1,
                sourceIds: ['local'],
              },
              { id: emptyPlaylistId, name: 'Empty playlist', entryCount: 0, sourceIds: [] },
              ...Array.from(smartLists, ([id, playlist]) => ({
                id,
                name: playlist.name,
                entryCount: 0,
                sourceIds: ['local'],
              })),
              ...(copiedPlaylistName
                ? [
                    {
                      id: copiedPlaylistId,
                      name: copiedPlaylistName,
                      entryCount: 3,
                      sourceIds: [fixtureSourceId],
                    },
                  ]
                : []),
            ].filter(
              (list) =>
                (!q ||
                  list.name.toLowerCase().includes(q.toLowerCase()) ||
                  (list.id === fixturePlaylistId && matchingTracks > 0)) &&
                (!sourceIds || !list.entryCount || sourceIds.some((id) => list.sourceIds.includes(id)))
            )
            return {
              items: lists.map(({ id, name, entryCount }) => ({
                id,
                name,
                entryCount,
                matchingTracks: id === fixturePlaylistId ? matchingTracks : 0,
                kind: smartLists.has(id) ? 'smart' : 'manual',
                createdAt: now,
                updatedAt: now,
              })),
              total: lists.length,
              metadata: q
                ? { favorites: matchingTracks, recently_played: 0, most_played: 0, never_played: 0 }
                : undefined,
            }
          }
          case 'get_smart_playlist':
            return smartRecord(String(args.playlistId))
          case 'query_smart_playlist':
            return smartPage(smartRecord(String(args.playlistId)).definition, args.query as SmartPlaylistQuery)
          case 'preview_smart_playlist':
            return smartPage(args.definition as SmartPlaylistDefinition, args.query as SmartPlaylistQuery)
          case 'create_smart_playlist':
          case 'update_smart_playlist': {
            const id = args.playlistId ? String(args.playlistId) : 'playlist_smart_' + smartLists.size
            smartLists.set(id, { name: String(args.name), definition: args.definition as SmartPlaylistDefinition })
            return smartRecord(id)
          }
          case 'delete_smart_playlist':
            return { affected: Number(smartLists.delete(String(args.playlistId))) }
          case 'list_playlist_entries': {
            if (
              !mixedPlaylists ||
              args.playlistId === emptyPlaylistId ||
              createdPlaylists.some((list) => list.id === args.playlistId)
            )
              return emptyPage
            const { q, jellyfinSources, limit, offset } = args.query as {
              q?: string
              jellyfinSources?: string[]
              limit: number
              offset: number
            }
            const allEntries =
              args.playlistId === copiedPlaylistId
                ? providerTrackIds.map((id, index) => ({ ...authoredEntry(id, index), playlistId: copiedPlaylistId }))
                : authored
            const entries = allEntries.filter(
              (entry) =>
                !q ||
                (entry.sourceId === 'local'
                  ? matchesMetadata(q, entry.title, entry.artist, entry.album)
                  : connected &&
                    jellyfinSources?.includes(fixtureSourceId) &&
                    matchesMetadata(
                      q,
                      providerTrack(entry.songId).name,
                      providerTrack(entry.songId).artist,
                      providerTrack(entry.songId).album
                    ))
            )
            return { items: entries.slice(offset, offset + limit), total: entries.length }
          }
          case 'add_playlist_entries': {
            const ids = args.songIds as string[]
            authored.push(...ids.map((id, index) => authoredEntry(id, authored.length + index)))
            localStorage.setItem(savedKey, JSON.stringify(authored))
            return { affected: ids.length }
          }
          case 'get_playlist_playback':
            return {
              entryIds: authored.map((entry) => entry.id),
              trackIds: authored.map((entry) => entry.songId),
              index: authored.findIndex((entry) => entry.id === args.entryId),
              limited: false,
            }
          case 'pick_m3u_import':
            return {
              token: 'fixture-preview-token',
              suggestedName: 'Review only',
              totalEntries: 1,
              matchedEntries: 1,
              ambiguousEntries: 0,
              duplicateEntries: 0,
              unavailableEntries: 0,
              unmatchedEntries: 0,
              missingEntries: 0,
            }
          case 'discard_m3u_import':
            return true
          case 'preview_m3u_export':
            return {
              exportedEntries: authored.filter((entry) => entry.sourceId === 'local').length,
              skippedUnavailableEntries: authored.filter((entry) => entry.sourceId !== 'local').length,
            }
          case 'query_built_in_collection': {
            if (!mixedCollections) return emptyPage
            const { kind, sourceIds, offset, limit } = args.query as {
              kind: string
              sourceIds?: string[]
              offset: number
              limit: number
            }
            const ids = kind === 'never_played' ? ['local-1'] : [firstTrackId, 'local-0']
            const entries = ids.flatMap((id) => {
              const remote = id === firstTrackId
              const sourceId = remote ? fixtureSourceId : 'local'
              const favoriteRating = ratings[id] || 0
              if ((sourceIds && !sourceIds.includes(sourceId)) || (kind === 'favorites' && !favoriteRating)) return []
              return [
                {
                  track: remote ? { id, sourceId } : localTrack(Number(id.split('-').at(-1))),
                  lastPlayedAt: kind === 'never_played' ? null : now,
                  listenedMs: 60_000,
                  playCount: kind === 'never_played' ? 0 : 1,
                  favoriteRating: kind === 'favorites' ? favoriteRating : undefined,
                },
              ]
            })
            return {
              items: entries.slice(offset, offset + limit),
              total: entries.length,
              revision: JSON.stringify(ratings),
            }
          }
          case 'query_albums': {
            const { q, offset, limit, artist } = args.query as {
              q: string
              offset: number
              limit: number
              artist?: string
            }
            if (options.searchMetadata) {
              const albums = searchAlbums
                .filter((album) => (!artist || artist === album.artist) && matchesMetadata(q, album.name, album.artist))
                .map((album) => ({
                  ...album,
                  value: album.name,
                  artistValue: album.artist,
                  date: '2001',
                  visualsPath: '/jukebox-icon.png',
                }))
              return searchPage(albums, offset, limit)
            }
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
                  visualsPath: '/jukebox-icon.png',
                }
              }),
            }
          }
          case 'query_storage': {
            const folderTerm = (args.query as { q: string }).q
            if (
              options.searchMetadata &&
              folderTerm &&
              !localSearchTracks.some((t) => matchesMetadata(folderTerm, t.title, t.artist, t.album))
            )
              return emptyPage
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
          case 'jellyfin_connect':
            connected = true
            localStorage.removeItem('jukebox.fixture-jellyfin-disconnected')
            return jellyfinStatus()
          case 'jellyfin_disconnect':
            connected = false
            localStorage.setItem('jukebox.fixture-jellyfin-disconnected', '1')
            return
          case 'take_playback_stream_error':
            return null
          case 'jellyfin_status':
            if (args.probe && options.offlineJellyfin && !sessionStorage.getItem('fixture-server-online')) {
              throw { code: 'unavailable', message: 'Server unreachable' }
            }
            return jellyfinStatus()
          case 'jellyfin_catalog_status':
            return {
              refreshing: false,
              indexedLibraries: Number(catalogRevision > 0),
              totalLibraries: 1,
              revision: catalogRevision,
            }
          case 'jellyfin_refresh_catalog':
            if (options.holdCatalogRefresh) {
              await new Promise<void>((resolve) => {
                ;(window as FixtureWindow).finishCatalogRefresh = resolve
              })
            }
            return { refreshing: false, indexedLibraries: 1, totalLibraries: 1, revision: ++catalogRevision }
          case 'jellyfin_libraries':
            if (holdDiscovery) {
              holdDiscovery = false
              await new Promise<void>((resolve) => {
                ;(window as FixtureWindow).finishSourceDiscovery = resolve
              })
            }
            return [{ id: 'a1', name: 'Fixture music', ...(exposeSources && { sourceId: 'jf_aa10aa10aa10aa10_a1' }) }]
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
                artwork: '/jukebox-icon.png',
              }),
            }
          }
          case 'jellyfin_query': {
            if (expireJellyfinOnNextRead) {
              expireJellyfinOnNextRead = false
              connected = false
              throw { code: 'expired', message: 'Sign in to Jellyfin again.' }
            }
            if (holdFirstSourceQuery && (args.query as { sourceId?: string }).sourceId) {
              holdFirstSourceQuery = false
              await new Promise<void>((resolve) => {
                ;(window as FixtureWindow).finishSourceQuery = resolve
              })
            }
            await wait(160)
            const { kind, search, offset, limit, album } = args.query as {
              kind: string
              search: string
              offset: number
              limit: number
              album: string
            }
            if (options.searchMetadata) {
              const row = {
                kind,
                artist: searchArtist,
                album: 'Coast',
                artwork: '/jukebox-icon.png',
                artists: [{ id: firstArtistId, name: searchArtist }],
              }
              const items =
                kind === 'tracks'
                  ? remoteSearchTracks.map((item, index) => ({
                      ...row,
                      ...item,
                      id: jellyfinId(String(index)),
                      albumId: firstAlbumId,
                      duration: '2:00',
                    }))
                  : kind === 'albums'
                    ? [{ ...row, name: 'Coast', id: firstAlbumId }]
                    : [{ ...row, name: searchArtist, id: firstArtistId }]
              return searchPage(
                items.filter((item) => matchesMetadata(search, item.name, item.artist)),
                offset,
                limit
              )
            }
            const label = kind === 'albums' ? 'Album' : kind === 'artists' ? 'Artist' : 'Track'
            const total = search === 'no result' ? 0 : search ? 3 : album ? (options.albumSize ?? 12) : 8000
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
                  ...(kind === 'tracks' && audioTimeline),
                  name: `${search ? search + ' ' : ''}${label} ${offset + index + 1}`,
                  artist: 'Fixture artist',
                  artists: kind === 'artists' ? undefined : [{ id: firstArtistId, name: 'Fixture artist' }],
                  album: 'Album 1',
                  albumId: kind === 'tracks' ? (album ? jellyfinId(album) : firstAlbumId) : undefined,
                  duration: '2:00',
                  trackNumber: index + 1,
                  codec: 'flac',
                  ...(kind === 'albums' ? { year: 2001 } : {}),
                  artwork: kind === 'artists' ? undefined : `/jukebox-icon.png?art=${id}`,
                }
              }),
            }
          }
          case 'open_diagnostics_directory':
            if (options.failOpenLogs) throw new Error('Could not open the log folder.')
            return '/logs/jukebox'
          case 'set_remote_access_enabled':
            settings.remoteAccessEnabled = args.enabled
            return { enabled: args.enabled, running: args.enabled, port: 45321, url: 'http://127.0.0.1:45321' }
          case 'start_tailscale_serve':
            if (options.failServe) throw new Error('Private route failed.')
            serving = true
            return {
              installed: true,
              connected: true,
              serveManaged: true,
              serveConfigured: true,
              url: 'https://music.example.test:8443',
            }
          case 'stop_tailscale_serve':
            serving = false
            return {
              installed: true,
              connected: true,
              serveManaged: false,
              serveConfigured: false,
              recommendedHttpsPort: 8443,
            }
          case 'get_remote_access_status':
            await wait(20)
            return {
              enabled: settings.remoteAccessEnabled,
              running: settings.remoteAccessEnabled,
              url: 'http://127.0.0.1:45321',
              port: 45321,
            }
          case 'begin_companion_pairing':
            pairingId = 'invite'
            window.addEventListener(
              'fixture-pair',
              (event) => {
                if (!pairingId) return
                const paired = { ...phone, ...(event as CustomEvent<Partial<typeof phone>>).detail }
                devices = [...devices, paired]
                pairingId = null
                emitFixtureEvent('companion://devices', '')
              },
              { once: true }
            )
            return {
              id: pairingId,
              uri:
                'jukebox://pair?v=1&origin=' +
                encodeURIComponent(
                  new URL(options.pairingUrl || options.serveUrl || 'https://music.example.test:8443').origin
                ) +
                '#' +
                'a'.repeat(64),
            }
          case 'cancel_companion_pairing':
            if (args.id === pairingId) pairingId = null
            return
          case 'companion_status':
            if (options.firstDeviceStatus) {
              const first = options.firstDeviceStatus
              delete options.firstDeviceStatus
              if (first === 'failed') throw new Error('Device status unavailable')
              await new Promise<void>((resolve) =>
                window.addEventListener('fixture-devices-ready', () => resolve(), { once: true })
              )
            }
            return {
              pendingId: pairingId,
              devices,
              signedIn: connected,
              output: {
                online: devices.map((d) => d.id),
                selected: phoneSelected ? 'phone' : null,
                pending: null,
                error: null,
                current: phoneSelected
                  ? {
                      phoneState: 'device1',
                      itemId: '2',
                      status: phonePaused ? 'paused' : 'playing',
                      durationMs: 30000,
                      positionMs: 8200,
                      title: 'Track 2',
                      artist: 'Fixture artist',
                      nextItemIds: ['1', '2'],
                      hasMore: false,
                    }
                  : null,
              },
            }
          case 'phone_playback_tracks':
            return [secondTrackId, firstTrackId, secondTrackId].map(providerTrack)
          case 'request_playback_device': {
            const { output, action } = args.choice as { output?: string; action?: string }
            if (output) phoneSelected = output === 'phone'
            if (action) phonePaused = action === 'pause'
            emitFixtureEvent('companion://devices', '')
            return
          }
          case 'set_companion_rankings':
            devices = devices.map((d) => (d.id === args.id ? { ...d, rankingsEnabled: !!args.enabled } : d))
            emitFixtureEvent('companion://devices', '')
            return
          case 'revoke_companion':
            devices = devices.filter((device) => device.id !== args.id)
            phoneSelected = false
            emitFixtureEvent('companion://devices', '')
            return
          case 'open_tailscale_download':
            return
          case 'get_tailscale_status':
            if (options.noTailscale)
              return { installed: false, connected: false, serveManaged: false, serveConfigured: false }
            if (holdFirstRouteCheck) {
              holdFirstRouteCheck = false
              await new Promise<void>((resolve) => {
                ;(window as FixtureWindow).finishRouteCheck = resolve
              })
            } else if (!serving && !options.serveUrl) await wait(80)
            if (serving || options.serveUrl)
              return {
                installed: true,
                connected: true,
                serveConfigured: true,
                serveManaged: serving,
                url: options.serveUrl || 'https://music.example.test:8443',
              }
            return { installed: true, connected: true, serveConfigured: false, recommendedHttpsPort: 8443 }
          case 'plugin:event|listen':
            subscriptions.set(args.handler as number, args.event as string)
            return args.handler
          case 'plugin:event|unlisten':
            subscriptions.delete(args.eventId as number)
            callbacks.delete(args.eventId as number)
            return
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
      setPairedListening: (enabled: boolean) => {
        options.pairedListening = enabled
        emitFixtureEvent('companion://listening', '')
      },
      setPhoneHistory: (enabled: boolean) => {
        options.rankingSync = enabled
        devices = devices.map((d) => (d.rankingsManagedByPhone ? { ...d, rankingsEnabled: enabled } : d))
        emitFixtureEvent('companion://devices', '')
        emitFixtureEvent('companion://listening', '')
      },
      emitFixtureEvent,
      jukeboxCalls: calls,
      expireJellyfinOnNextRead: () => {
        expireJellyfinOnNextRead = true
      },
      __TAURI_INTERNALS__: {
        metadata: { currentWindow: { label: 'main' }, currentWebview: { label: 'main' } },
        invoke,
        transformCallback: (handler: (event: unknown) => void) => {
          const id = ++callbackId
          callbacks.set(id, handler)
          return id
        },
        convertFileSrc: (value: string) => value,
      },
      __TAURI_EVENT_PLUGIN_INTERNALS__: { unregisterListener: () => {} },
    })
  }, options)
}

export function publishCatalog(page: Page) {
  return page.evaluate(() => (window as FixtureWindow).emitFixtureEvent('jellyfin-catalog://changed', 'published'))
}

export function setPairedListening(page: Page, enabled: boolean) {
  return page.evaluate((enabled) => (window as FixtureWindow).setPairedListening(enabled), enabled)
}

export function setPhoneHistory(page: Page, enabled: boolean) {
  return page.evaluate((enabled) => (window as FixtureWindow).setPhoneHistory(enabled), enabled)
}

export function recordedCalls(page: Page) {
  return page.evaluate(() => (window as FixtureWindow).jukeboxCalls)
}

export async function finishRouteCheck(page: Page) {
  await page.waitForFunction(() => !!(window as FixtureWindow).finishRouteCheck)
  return page.evaluate(() => (window as FixtureWindow).finishRouteCheck?.())
}

export function finishCollectionCheck(page: Page) {
  return page.evaluate(() => (window as FixtureWindow).finishCollectionCheck?.())
}

export async function finishTrackDetails(page: Page) {
  await page.waitForFunction(() => Boolean((window as FixtureWindow).finishTrackDetails))
  await page.evaluate(() => (window as FixtureWindow).finishTrackDetails?.())
}

export async function finishQueueRestore(page: Page) {
  await page.waitForFunction(() => Boolean((window as FixtureWindow).finishQueueRestore))
  await page.evaluate(() => (window as FixtureWindow).finishQueueRestore?.())
}

export async function finishPlaybackLookup(page: Page) {
  await page.evaluate(() => (window as FixtureWindow).finishPlaybackLookup?.())
}

export async function finishSourceDiscovery(page: Page) {
  await page.waitForFunction(() => Boolean((window as FixtureWindow).finishSourceDiscovery))
  await page.evaluate(() => (window as FixtureWindow).finishSourceDiscovery?.())
}

export async function finishCatalogRefresh(page: Page) {
  await page.waitForFunction(() => Boolean((window as FixtureWindow).finishCatalogRefresh))
  await page.evaluate(() => (window as FixtureWindow).finishCatalogRefresh?.())
}

export async function finishSourceQuery(page: Page) {
  await page.evaluate(() => (window as FixtureWindow).finishSourceQuery?.())
}

export async function finishFavoriteRating(page: Page) {
  await page.evaluate(() => (window as FixtureWindow).finishFavoriteRating?.())
}

export async function finishProviderPlaylists(page: Page) {
  await page.waitForFunction(() => typeof (window as FixtureWindow).finishProviderPlaylists === 'function')
  await page.evaluate(() => (window as FixtureWindow).finishProviderPlaylists?.())
}

export async function expireJellyfinOnNextRead(page: Page) {
  await page.evaluate(() => (window as FixtureWindow).expireJellyfinOnNextRead?.())
}

export function desktopAudioState(page: Page) {
  return page.evaluate(() => {
    const audio = (window as FixtureWindow).fixtureAudio
    return audio && { src: audio.src, time: audio.currentTime, paused: audio.paused }
  })
}

export async function companionAudio(
  page: Page,
  ticket: 'preflight' | 'receive' | 'release' | 'receive-paused' | 'remote-play' | 'remote-next' | 'remote-seek'
) {
  await page.waitForFunction(() =>
    (window as FixtureWindow).jukeboxCalls.some(
      (call) => call.command === 'plugin:event|listen' && call.args.event === 'companion://audio' && call.done != null
    )
  )
  await page.evaluate((ticket) => (window as FixtureWindow).emitFixtureEvent('companion://audio', ticket), ticket)
  await page.waitForFunction(
    (ticket) =>
      (window as FixtureWindow).jukeboxCalls.some(
        (call) => call.command === 'finish_companion_audio' && call.args.ticket === ticket
      ),
    ticket
  )
  return page.evaluate(
    (ticket) =>
      (window as FixtureWindow).jukeboxCalls.find(
        (call) => call.command === 'finish_companion_audio' && call.args.ticket === ticket
      )!.args.positionMs as number | null,
    ticket
  )
}
