import {
  $,
  component$,
  noSerialize,
  useComputed$,
  useContext,
  useId,
  useSignal,
  useStore,
  useTask$,
  useVisibleTask$,
  type NoSerialize,
  type QRL,
  type Signal,
} from '@builder.io/qwik'

import type { ListItemStyle } from '~/App'
import { SongRow } from '~/components/library/SongRow'
import { SongTable } from '~/components/library/SongTable'
import { EmptyState } from '~/components/Shared/EmptyState'
import { PageToolbar } from '~/components/Shared/PageToolbar'
import { useDebouncedSearch } from '~/hooks/useLibrarySearch'
import { usePlaylistRefresh } from '~/hooks/usePlaylistRefresh'
import { StoreActionsContext, StoreContext } from '~/routes/layout'
import { LIBRARY_SEARCH_DELAY_MS, normalizeCatalogSearch } from '~/services/library-search'
import { validPlaylistName, type PlaylistSummary } from '~/services/playlist-client'
import {
  createSmartPlaylist,
  deleteSmartPlaylist,
  getSmartPlaylist,
  smartPlaylistItemAt,
  SmartPlaylistPager,
  smartPlaylistPlaybackAt,
  updateSmartPlaylist,
  type SmartPlaylist,
  type SmartPlaylistCatalogState,
  type SmartPlaylistSource,
} from '~/services/smart-playlist-client'
import {
  defaultSmartPlaylistDraft,
  smartPlaylistDefinitionFromDraft,
  smartPlaylistDraftFromDefinition,
} from '~/services/smart-playlist-editor'
import { getErrorMessage } from '~/utils/Errors'

import { formatLastPlayed } from './built-in-collections'
import PlaylistTrackSearch, { emptyPlaylist, FindLibraryTerm } from './PlaylistTrackSearch'
import { SmartPlaylistRules } from './SmartPlaylistRules'

interface SmartPlaylistViewProps {
  onCreated$: QRL<(playlist: PlaylistSummary) => void>
  onDeleted$: QRL<(id: string) => void>
  onUpdated$: QRL<(playlist: PlaylistSummary) => void>
  search: Signal<string>
  playlistId?: string
}

export default component$((props: SmartPlaylistViewProps) => {
  const store = useContext(StoreContext)
  const storeActions = useContext(StoreActionsContext)
  const catalog = useStore<SmartPlaylistCatalogState>({
    error: '',
    pages: {},
    revision: '',
    status: 'loading',
    total: 0,
  })
  const pager = useSignal<NoSerialize<SmartPlaylistPager>>()
  const saved = useSignal<SmartPlaylist>()
  const name = useSignal('')
  const draft = useStore(defaultSmartPlaylistDraft())
  const formId = useId()
  const mode = useSignal<'view' | 'edit' | 'delete'>(props.playlistId ? 'view' : 'edit')
  const search = props.search
  const query = useDebouncedSearch(search)
  const action = useSignal<'' | 'save' | 'delete'>('')
  const actionError = useSignal('')
  const loadError = useSignal('')
  const retryLoad = useSignal(0)

  useVisibleTask$(({ cleanup }) => {
    const reader = new SmartPlaylistPager(catalog)
    pager.value = noSerialize(reader)
    cleanup(() => reader.dispose())
  })
  useVisibleTask$(({ track, cleanup }) => {
    const id = track(() => props.playlistId)
    track(() => retryLoad.value)
    if (!id) return
    let active = true
    loadError.value = ''
    void getSmartPlaylist(id)
      .then((playlist) => {
        if (active) saved.value = playlist
      })
      .catch((error) => {
        if (active) loadError.value = getErrorMessage(error)
      })
    cleanup(() => {
      active = false
    })
  })
  const validation = useComputed$(() => {
    if (mode.value !== 'edit') return undefined
    try {
      return { definition: smartPlaylistDefinitionFromDraft(draft), error: '' }
    } catch (error) {
      return { error: getErrorMessage(error) }
    }
  })
  const savedKey = useComputed$(
    () =>
      saved.value &&
      JSON.stringify(smartPlaylistDefinitionFromDraft(smartPlaylistDraftFromDefinition(saved.value.definition)))
  )
  const targetKey = useComputed$(() => {
    if (mode.value !== 'edit') return JSON.stringify(props.playlistId) || ''
    if (!validation.value?.definition) return ''
    const rules = JSON.stringify(validation.value.definition)
    return props.playlistId && rules === savedKey.value ? JSON.stringify(props.playlistId) : rules
  })
  useTask$(({ track }) => {
    const key = track(() => targetKey.value)
    const q = track(() => (mode.value === 'view' ? query.value : ''))
    const reader = track(() => pager.value)
    if (!reader) return
    if (!key) return reader.clear()
    const source: SmartPlaylistSource = JSON.parse(key)
    void reader.reset(source, typeof source === 'string' ? 0 : LIBRARY_SEARCH_DELAY_MS, q)
  })
  usePlaylistRefresh(
    $(async () => {
      await pager.value?.reload()
      if (catalog.error) throw new Error(catalog.error)
    })
  )

  const edit = $(() => {
    if (!saved.value) return
    name.value = saved.value.summary.name
    Object.assign(draft, smartPlaylistDraftFromDefinition(saved.value.definition))
    actionError.value = ''
    mode.value = 'edit'
  })
  const cancel = $(() => {
    if (action.value) return
    actionError.value = ''
    if (props.playlistId) mode.value = 'view'
    else history.back()
  })
  const save = $(async () => {
    const definition = validation.value?.definition
    if (action.value || !definition || !validPlaylistName(name.value) || (props.playlistId && !saved.value)) return
    action.value = 'save'
    actionError.value = ''
    try {
      if (props.playlistId) {
        const playlist = await updateSmartPlaylist(props.playlistId, name.value.trim(), definition)
        saved.value = playlist
        mode.value = 'view'
        await props.onUpdated$(playlist.summary)
      } else {
        const playlist = await createSmartPlaylist(name.value.trim(), definition)
        await props.onCreated$(playlist.summary)
      }
    } catch (error) {
      actionError.value = getErrorMessage(error)
    } finally {
      action.value = ''
    }
  })
  const remove = $(async () => {
    const id = props.playlistId
    if (!id || action.value || mode.value !== 'delete') return
    action.value = 'delete'
    actionError.value = ''
    try {
      await deleteSmartPlaylist(id)
      await props.onDeleted$(id)
    } catch (error) {
      actionError.value = getErrorMessage(error)
    } finally {
      action.value = ''
    }
  })
  const playItem = $(async (index: number, id: string) => {
    const playback = smartPlaylistPlaybackAt(catalog, index)
    if (!playback || playback.song.id !== id) return
    actionError.value = ''
    try {
      await storeActions.playTracks(playback.playlist, playback.playlistIndex, {
        kind: 'playlist',
        label: (mode.value === 'edit' ? name.value.trim() : saved.value?.summary.name) || 'Smart playlist preview',
      })
    } catch (error) {
      actionError.value = getErrorMessage(error)
    }
  })

  const title = props.playlistId ? saved.value?.summary.name || 'Smart playlist' : 'New smart playlist'
  const editing = mode.value === 'edit'
  const ruleError = validation.value?.error
  const hasMatches = !ruleError && catalog.total > 0
  const pending = catalog.status === 'loading' || (!editing && query.value !== normalizeCatalogSearch(search.value))
  return (
    <section class="smart-playlist" aria-label={title}>
      <PageToolbar
        title={title}
        secondary
        items={!editing && catalog.status === 'ready' ? { count: catalog.total, unit: 'song' } : undefined}
      >
        {editing ? (
          <>
            <button type="button" disabled={!!action.value} onClick$={cancel}>
              Cancel
            </button>
            <button
              class="smart-save"
              type="submit"
              form={formId}
              disabled={!!action.value || !validation.value?.definition || !validPlaylistName(name.value)}
            >
              {action.value === 'save' ? 'Saving…' : props.playlistId ? 'Save changes' : 'Create smart playlist'}
            </button>
          </>
        ) : (
          mode.value === 'view' && (
            <>
              <button type="button" disabled={!saved.value} onClick$={edit}>
                Edit rules
              </button>
              <FindLibraryTerm search={search} />
              <button
                type="button"
                aria-label="Delete smart playlist"
                disabled={!saved.value}
                onClick$={() => {
                  actionError.value = ''
                  mode.value = 'delete'
                }}
              >
                Delete
              </button>
            </>
          )
        )}
      </PageToolbar>
      {editing && <SmartPlaylistRules draft={draft} name={name} formId={formId} busy={!!action.value} onSave$={save} />}
      {mode.value === 'delete' && (
        <div class="smart-message smart-confirm">
          <span>Delete this smart playlist?</span>
          <button class="smart-action" type="button" onClick$={cancel} disabled={!!action.value}>
            Cancel
          </button>
          <button class="smart-action" type="button" onClick$={remove} disabled={!!action.value}>
            Confirm delete
          </button>
        </div>
      )}
      {loadError.value && (
        <p class="smart-message" role="alert">
          {loadError.value}{' '}
          <button type="button" class="smart-action" onClick$={() => retryLoad.value++}>
            Retry loading rules
          </button>
        </p>
      )}
      {actionError.value && (
        <p class="smart-message" role="alert">
          {actionError.value}
        </p>
      )}
      {editing && (
        <header class="smart-matches-heading">
          <h3>Matching tracks</h3>
          <span class="smart-scope">On this device</span>
          <span class="smart-count" role="status">
            {ruleError
              ? ''
              : catalog.status === 'loading'
                ? hasMatches
                  ? 'Updating…'
                  : ''
                : catalog.status === 'ready'
                  ? catalog.total.toLocaleString() + (catalog.total === 1 ? ' track' : ' tracks')
                  : ''}
          </span>
        </header>
      )}
      <div class="smart-results" aria-busy={!ruleError && catalog.status === 'loading'}>
        <SongTable
          key={catalog.viewVersion ?? 0}
          count={hasMatches ? catalog.total : 0}
          label={editing ? 'Matching tracks' : title}
          collectionColumn="history"
          onRangeChange={$((start, end) => pager.value?.ensureRange(start, end))}
          renderItem={component$(({ index, style }: { index: number; style: ListItemStyle }) => {
            const item = smartPlaylistItemAt(catalog, index)
            if (!item) return null
            const { track, availability } = item
            return (
              <SongRow
                key={track.id}
                index={index}
                style={style}
                song={track}
                disabled={availability !== 'available'}
                playing={store.playback.current?.id === track.id}
                onPlay$={$(() => playItem(index, track.id))}
                onQueue$={$(async () => {
                  try {
                    await storeActions.enqueueSong(track)
                  } catch (error) {
                    actionError.value = getErrorMessage(error)
                  }
                })}
              >
                <span title={formatLastPlayed(item.lastPlayedAt)}>
                  {availability === 'available'
                    ? item.playCount + ' plays · ' + formatLastPlayed(item.lastPlayedAt)
                    : 'Unavailable'}
                </span>
              </SongRow>
            )
          })}
        >
          {!pending &&
            !ruleError &&
            !catalog.error &&
            !hasMatches &&
            catalog.status === 'ready' &&
            (!editing && query.value ? (
              emptyPlaylist(query.value)
            ) : (
              <EmptyState message="No tracks match these rules." />
            ))}
        </SongTable>
        {(ruleError || catalog.error) && (
          <div class={'smart-result-message' + (hasMatches ? ' smart-page-error' : '')} role="status">
            {ruleError ? (
              ruleError
            ) : (
              <>
                {catalog.error}{' '}
                <button type="button" class="smart-action" onClick$={() => pager.value?.reload()}>
                  Retry matches
                </button>
              </>
            )}
          </div>
        )}
      </div>
      {mode.value === 'view' && <PlaylistTrackSearch search={search} pending={pending} />}
    </section>
  )
})
