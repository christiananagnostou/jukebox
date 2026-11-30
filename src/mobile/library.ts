import { createLibraryClient } from '../../src-tauri/src/remote_access/data-cache.js'
import { MAX_QUEUE_LENGTH, createPlayerState, replaceQueue } from '../../src-tauri/src/remote_access/player-core.js'
import type { Album, Artist, LibraryModel, View } from './model'
import { jellyfinItemId, type JellyfinPage } from '../jellyfin/model'

/** HTTP adapter only: no Qwik, native IPC, rendering, or playback side effects. */
export class LibraryController {
  private generation = 0
  private committedSearch = ''
  private client
  constructor(
    readonly state: LibraryModel,
    private fetcher: typeof fetch = (...args) => fetch(...args),
    private onRevision: (revision: string) => void = () => {}
  ) {
    this.client = createLibraryClient(fetcher)
  }
  dispose() {
    ++this.generation
    this.client.clear()
  }
  invalidate() {
    this.client.clear()
  }
  async selectSource(source: LibraryModel['source'], library = '') {
    Object.assign(this.state, {
      source,
      musicLibrary: library,
      album: '',
      artist: '',
      albumLabel: '',
      artistLabel: '',
      search: '',
      view: 'albums',
    })
    this.invalidate()
    await this.load()
  }
  private async remotePage(generation: number, search: string): Promise<Response> {
    const s = this.state
    if (!s.musicLibrary) {
      const fetcher = this.fetcher
      const response = await fetcher('/api/jellyfin/libraries', { cache: 'no-store' })
      if (!response.ok)
        throw new Error(
          'Connect Jellyfin in desktop Library settings and enable sharing with the private mobile player.'
        )
      const libraries = await response.json()
      if (generation !== this.generation) throw new Error('Request superseded.')
      if (!Array.isArray(libraries)) throw new Error('Invalid music-library response.')
      s.musicLibraries = libraries
      s.musicLibrary = libraries[0]?.id || ''
      if (!s.musicLibrary) throw new Error('This account has no available music libraries.')
    }
    const params = new URLSearchParams({
      library: s.musicLibrary,
      kind: s.view,
      search,
      album: jellyfinItemId(s.album),
      artist: jellyfinItemId(s.artist),
      offset: String(s.offset),
      limit: '50',
    })
    const fetcher = this.fetcher
    const response = await fetcher(`/api/jellyfin/items?${params}`, { cache: 'no-store' })
    if (!response.ok)
      throw new Error(
        response.status === 401
          ? 'Your Jellyfin connection ended. Sign in again in desktop Library settings.'
          : 'Could not load Jellyfin music. Try again.'
      )
    const page = (await response.json()) as JellyfinPage
    if (generation !== this.generation) throw new Error('Request superseded.')
    const revision = page.items[0]?.id.split('_')[1] || 'jellyfin'
    if (s.view === 'tracks')
      return new Response(
        JSON.stringify(
          page.items.map((item) => ({
            id: item.id,
            file: item.name,
            title: item.name,
            album: item.album,
            artist: item.artist,
            duration: item.duration,
            codec: item.codec || 'mp3',
          }))
        ),
        {
          headers: {
            'x-jukebox-catalog-revision': revision,
            'x-jukebox-next-cursor':
              s.offset + page.items.length < page.total ? String(s.offset + page.items.length) : '',
          },
        }
      )
    return new Response(
      JSON.stringify({
        revision,
        total: page.total,
        items: page.items.map((item) =>
          s.view === 'albums'
            ? { name: item.name, value: item.id, artist: item.artist, artistValue: s.artist, date: '', trackCount: 0 }
            : { name: item.name, value: item.id, albumCount: 0, trackCount: 0 }
        ),
      })
    )
  }
  async navigate(view: View, artist = '', album = '') {
    this.state.albumLabel = album
      ? this.state.albums.find((item) => item.value === album)?.name || this.state.albumLabel || album
      : ''
    this.state.artistLabel = artist
      ? this.state.artists.find((item) => item.value === artist)?.name || this.state.artistLabel || artist
      : ''
    Object.assign(this.state, { view, artist, album, search: '' })
    await this.load()
  }
  async back() {
    const s = this.state
    await this.navigate(s.album ? 'albums' : 'artists', s.album ? s.artist : '')
  }
  async load(append = false, refresh = false): Promise<void> {
    const s = this.state
    const generation = ++this.generation
    if (refresh) this.client.clear()
    if (!append && !refresh) this.committedSearch = s.search
    const search = this.committedSearch
    if (!append)
      Object.assign(s, { cursor: '', offset: 0, total: 0, revision: '', tracks: [], albums: [], artists: [] })
    s.loading = true
    s.error = ''
    s.more = false
    const params = new URLSearchParams({ limit: '50', q: search })
    if (s.view === 'tracks') {
      if (s.cursor) params.set('cursor', s.cursor)
      if (s.album) params.set('album', s.album)
      if (s.artist) params.set('artist', s.artist)
    } else {
      params.set('offset', String(s.offset))
      if (s.view === 'albums' && s.artist) params.set('artist', s.artist)
    }
    try {
      const response =
        s.source === 'jellyfin'
          ? await this.remotePage(generation, search)
          : await this.client.get(`/api/${s.view}?${params}`, { refresh })
      if (generation !== this.generation) return
      if (response.status === 409 && append) return this.load(false, true)
      if (!response.ok) throw new Error('Could not load the library. Try again.')
      const body = await response.json()
      if (generation !== this.generation) return
      const revision =
        s.view === 'tracks' ? response.headers.get('x-jukebox-catalog-revision') || '' : String(body.revision)
      if (append && s.revision && s.revision !== revision) return this.load(false, true)
      if (s.view === 'tracks') {
        const rows = replaceQueue(createPlayerState(), body).queue
        s.tracks = [...s.tracks, ...rows].slice(0, MAX_QUEUE_LENGTH)
        s.cursor = response.headers.get('x-jukebox-next-cursor') || ''
        s.offset = s.tracks.length
        s.more = Boolean(s.cursor) && s.offset < MAX_QUEUE_LENGTH
      } else {
        if (!Array.isArray(body.items) || !Number.isFinite(body.total)) throw new Error('Invalid library response.')
        if (s.view === 'albums') s.albums = [...s.albums, ...(body.items as Album[])]
        else s.artists = [...s.artists, ...(body.items as Artist[])]
        s.offset += body.items.length
        s.total = body.total
        s.more = s.offset < s.total
      }
      s.revision = revision
      s.offline = response.headers.get('x-jukebox-offline') === 'true'
      if (!s.offline && revision) this.onRevision(revision)
    } catch (error) {
      if (generation === this.generation)
        s.error = error instanceof Error ? error.message : 'Could not load the library.'
    } finally {
      if (generation === this.generation) s.loading = false
    }
  }
}
