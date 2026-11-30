import type { Store, StoreActions } from '~/App'
import { $ } from '@builder.io/qwik'
import { aggregateItemAt, librarySongAt, loadTrackSelection } from '~/services/library-client'
import { albumSummaryTrackQuery } from '~/services/library-destination'

export const ArtistPageState: Pick<Store, 'artistView'> = {
  artistView: {
    artistIdx: 0,
    albumIdx: 0,
    trackIdx: 0,
    cursorCol: 0,
    artists: { error: '', pages: {}, revision: 0, status: 'loading', total: 0 },
    albums: { error: '', pages: {}, revision: 0, status: 'loading', total: 0 },
    tracks: {
      error: '',
      loadedSongCount: 0,
      pages: {},
      refreshKey: 0,
      revision: 0,
      status: 'loading',
      total: 0,
    },
    selectedArtistKey: '',
    selectedAlbumKey: '',
  },
}

export function useArtistPage(store: Store, storeActions: StoreActions) {
  const playHighlighted = $(async () => {
    const { cursorCol, artistIdx, albumIdx, trackIdx } = store.artistView
    store.bootstrap.libraryError = ''
    try {
      if (cursorCol === 0) {
        const artist = aggregateItemAt(store.artistView.artists, artistIdx)
        if (!artist) return
        store.artistView.albumIdx = 0
        const q = store.searchTerms.local ?? ''
        await storeActions.playSelection(
          $(async (signal: AbortSignal) => ({
            songs: await loadTrackSelection({ artist: artist.value, direction: 'asc', q, sort: 'default' }, { signal }),
            index: 0,
            source: { kind: 'artist', label: artist.name },
          }))
        )
        return
      }
      const album = aggregateItemAt(store.artistView.albums, albumIdx)
      const query = album && albumSummaryTrackQuery(album)
      if (!album || !query) return
      const track = cursorCol === 2 ? librarySongAt(store.artistView.tracks, trackIdx) : undefined
      if (cursorCol === 2 && !track) return
      await storeActions.playSelection(
        $(async (signal: AbortSignal) => {
          const songs = await loadTrackSelection(query, { signal })
          return {
            songs,
            index: track ? songs.findIndex((song) => song.id === track.id) : 0,
            source: { kind: 'album', label: album.name },
          }
        })
      )
    } catch {
      store.bootstrap.libraryError = 'Jukebox could not prepare that selection for playback.'
    }
  })

  const moveCursorUp = $(() => {
    if (store.artistView.cursorCol === 0) {
      if (store.artistView.artistIdx > 0) {
        store.artistView.artistIdx -= 1
      }
      store.artistView.albumIdx = 0
      store.artistView.trackIdx = 0
    }
    if (store.artistView.cursorCol === 1) {
      if (store.artistView.albumIdx > 0) {
        store.artistView.albumIdx -= 1
      }
      store.artistView.trackIdx = 0
    }
    if (store.artistView.cursorCol === 2) {
      if (store.artistView.trackIdx > 0) {
        store.artistView.trackIdx -= 1
      }
    }
  })

  const moveCursorDown = $(() => {
    if (store.artistView.cursorCol === 0) {
      if (store.artistView.artistIdx < store.artistView.artists.total - 1) {
        store.artistView.artistIdx += 1
      }
      store.artistView.albumIdx = 0
      store.artistView.trackIdx = 0
    }
    if (store.artistView.cursorCol === 1) {
      if (store.artistView.albumIdx < store.artistView.albums.total - 1) {
        store.artistView.albumIdx += 1
      }
      store.artistView.trackIdx = 0
    }
    if (store.artistView.cursorCol === 2) {
      if (store.artistView.trackIdx < store.artistView.tracks.total - 1) {
        store.artistView.trackIdx += 1
      }
    }
  })

  const moveCursorLeft = $(() => {
    if (store.artistView.cursorCol > 0) {
      store.artistView.cursorCol -= 1
    }
  })

  const moveCursorRight = $(() => {
    if (store.artistView.cursorCol < 2) {
      store.artistView.cursorCol += 1
    }
  })

  return {
    playHighlighted,
    moveCursorUp,
    moveCursorDown,
    moveCursorLeft,
    moveCursorRight,
  }
}
