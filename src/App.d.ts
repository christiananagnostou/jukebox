import type { JellyfinAudioTimeline } from '~/jellyfin/model'
import type { CatalogContinuation } from '~/services/catalog-continuation'
import type { EqualizerPreset } from '~/services/desktop-equalizer'
import type { JellyfinHealth } from '~/services/jellyfin-health'
import type { TrackQueryScope } from '~/services/library-client'
import type { LibraryRefresh } from '~/services/library-refresh'
import type { MusicScope, MusicSourcesState } from '~/services/music-sources'
import type { PlaybackIssue } from '~/services/playback-issue'

export interface Store {
  jellyfinHealth: JellyfinHealth
  musicSources: MusicSourcesState
  jellyfinCatalogRefreshKey: number
  libraryCatalog: { refreshKey: number; folderErrors: Record<string, string> }
  playback: PlaybackViewState
  equalizer: { preset: EqualizerPreset; message: string }
  pendingRatings: Record<string, Song['favorRating']>
  jellyfinRatingsRevision: number
  listeningHistoryRevision: number
  catalogSearch: string
  searchTerms: Record<string, string>
  pendingSearches: Record<string, string>
  settings: Settings
  bootstrap: BootstrapState
  sync: SyncState

  sorting:
    | 'title-desc'
    | 'title-asc'
    | 'artist-desc'
    | 'artist-asc'
    | 'album-desc'
    | 'album-asc'
    | 'track-asc'
    | 'track-desc'
    | 'hertz-asc'
    | 'hertz-desc'
    | 'date-asc'
    | 'date-desc'
    | 'fave-asc'
    | 'fave-desc'
    | 'date-added-asc'
    | 'date-added-desc'
    | 'default'

  showKeyShortcuts: boolean
}

export interface PlaybackViewState {
  canUndoQueueEdit: boolean
  context: PlaybackTrackView[]
  current?: PlaybackTrackView
  issue?: PlaybackIssue
  currentContextIndex: number | null
  upcomingIndices: number[]
  currentTime: number
  duration: number
  error: string
  isPaused: boolean
  muted: boolean
  queue: QueuedSong[]
  repeatMode: 'off' | 'one' | 'all'
  shuffleEnabled: boolean
  shuffleSeed: number
  source?: PlaybackSource
  volumePercent: number
}

export interface Settings {
  closeOnX: boolean
  musicFolder: string
  remoteAccessEnabled: boolean
  collapseDuplicateCopies: boolean
}

export interface SettingsWarning {
  code: 'unreadable' | 'invalid_json'
  message: string
}

export type PreferenceChanges = Partial<Omit<Settings, 'remoteAccessEnabled'>>

export interface SettingsSnapshot {
  settings: Settings
  warning?: SettingsWarning | null
}

export interface BootstrapState {
  settingsWarning: string
  settingsReady?: boolean
}

export interface RemoteAccessStatus {
  enabled: boolean
  error?: string
  port: number
  running: boolean
  url: string
}

export interface TailscaleStatus {
  backendState?: string
  connected: boolean
  dnsName?: string
  error?: string
  httpsPort?: number
  installed: boolean
  recommendedHttpsPort?: number
  serveConfigured: boolean
  serveManaged: boolean
  url?: string
}

export interface SyncState {
  status: 'idle' | 'scanning' | 'importing' | 'error'
  processed: number
  total: number
  lastRunAt: string
  message: string
}

export interface LibraryCatalogState {
  error: string
  loadedSongCount: number
  pages: Record<string, Song[]>
  query?: TrackQueryScope
  refreshKey: number
  revision: number
  status: 'loading' | 'ready' | 'error'
  total: number
}

export interface AggregateCatalogState<Item, Metadata = never> {
  error: string
  indexing?: boolean
  metadata?: Metadata
  pages: Record<string, Item[]>
  revision: number
  status: 'loading' | 'refreshing' | 'ready' | 'error'
  total: number
}

export interface ArtistSummary {
  albumCount: number
  name: string
  trackCount: number
  value: string
}

export interface AlbumSummary {
  artist: string
  artistValue: string
  date: string
  isCompilation: boolean
  name: string
  trackCount: number
  value: string
  visualsPath: string
}

export interface JellyfinArtistCredit {
  id: string
  name: string
}

export interface Song {
  id: string
  path: string
  file: string
  title: string
  album: string
  artist: string
  jellyfinAlbumId?: string
  jellyfinArtists?: JellyfinArtistCredit[]
  jellyfinAudio?: JellyfinAudioTimeline
  genre: string
  bpm: number
  compilation: number
  date: string
  encoder: string
  trackTotal: number
  trackNumber: number
  codec: string
  duration: string
  sampleRate: string
  side: number
  startTime: number
  favorRating: 0 | 1 | 2
  dateAdded: string
  visualsPath: string
}

export type TrackUnavailableReason = 'missing' | 'signIn' | 'denied' | 'unreachable'

export type PlaybackTrackView =
  | { id: string; state: 'unresolved' }
  | { id: string; state: 'ready'; song: Song }
  | { id: string; state: 'unavailable'; reason: TrackUnavailableReason }

export interface QueuedSong {
  entryId: string
  track: PlaybackTrackView
}

export interface PlaybackSource {
  kind: 'album' | 'artist' | 'collection' | 'folder' | 'library' | 'playlist'
  label: string
  jellyfinCollectionId?: string
  playlistEntries?: { playlistId: string; ids: string[] }
  continuationNotice?: { state: 'retry' | 'changed'; message: string } | { state: 'limit' }
}

export type PlaybackRequest = {
  continuation?: CatalogContinuation
  index: number
  source?: PlaybackSource
} & ({ songs: Song[] } | { song: Song; trackIds: string[] })

export type PlaybackPreparation = (
  signal: AbortSignal
) => PlaybackRequest | undefined | Promise<PlaybackRequest | undefined>

export interface Metadata {
  id: string
  codec: string
  duration: string
  sample_rate: number
  meta_tags: { [key: string]: string }
  visual_info: {
    media_type: string
    image_path: string
  }
}

export type ListItemStyle = {
  position: 'absolute' | 'relative'
  top: string
  width: '100%'
}

export interface StoreActions {
  refreshLibraryFolder: QRL<(rootId: number) => Promise<LibraryRefresh>>
  refreshMusicSources: QRL<() => Promise<void>>
  selectMusicScope: QRL<(scope: MusicScope) => void>
  clearUpcoming: QRL<() => Promise<void>>
  clearPlayback: QRL<() => Promise<void>>
  enqueueSong: QRL<(song: Song) => Promise<void>>
  moveQueuedSong: QRL<(entryId: string, beforeEntryId?: string | null) => Promise<void>>
  playContextTrack: QRL<(index: number) => Promise<void> | undefined>
  loadQueueThrough: QRL<(index: number) => Promise<void> | undefined>
  retryTrackMetadata: QRL<(id: string) => Promise<void> | undefined>
  playSong: QRL<(song: Song, index: number, source?: PlaybackSource) => Promise<void> | undefined>
  playSelection: QRL<(prepare: QRL<PlaybackPreparation>) => Promise<void>>
  playTracks: QRL<(songs: Song[], index: number, source?: PlaybackSource) => Promise<void> | undefined>
  pauseSong: QRL<() => Promise<void> | undefined>
  retryPlayback: QRL<() => Promise<void> | undefined>
  resumeSong: QRL<() => Promise<void> | undefined>
  nextSong: QRL<() => Promise<void> | undefined>
  prevSong: QRL<() => Promise<void> | undefined>
  seekSong: QRL<(positionSeconds: number) => Promise<void> | undefined>
  removeQueuedSong: QRL<(entryId: string) => Promise<void>>
  setMuted: QRL<(muted: boolean) => Promise<void>>
  setEqualizerPreset: QRL<(preset: EqualizerPreset) => void>
  setRepeatMode: QRL<(repeatMode: 'off' | 'one' | 'all') => Promise<void>>
  setShuffleEnabled: QRL<(enabled: boolean) => Promise<void>>
  setVolumePercent: QRL<(volumePercent: number, mode?: 'preview' | 'flush') => Promise<void>>
  undoQueueEdit: QRL<() => Promise<void>>
}

export interface StorageNode {
  displayPath: string
  kind: 'directory' | 'root' | 'track'
  name: string
  relativePath: string
  rootId: number
  songId?: string
  trackCount: number
}
