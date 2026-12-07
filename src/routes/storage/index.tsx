import {
  $,
  component$,
  noSerialize,
  useComputed$,
  useContext,
  useSignal,
  useStore,
  useVisibleTask$,
  type NoSerialize,
} from '@builder.io/qwik'
import { Link, type DocumentHead } from '@builder.io/qwik-city'

import type { ListItemStyle } from '~/App'
import { PageToolbar } from '~/components/Shared/PageToolbar'
import { PlaybackIndicator } from '~/components/Shared/PlaybackIndicator'
import { scrollTopForVirtualRow } from '~/components/Shared/virtual-range'
import VirtualList from '~/components/Shared/VirtualList'
import { NavigationIcon } from '~/components/svg/NavigationIcon'
import { useBrowseHistory } from '~/hooks/useBrowseHistory'
import { useSearchActivity } from '~/hooks/useLibrarySearch'
import { useStoragePlayNode } from '~/hooks/useStoragePage'
import {
  createFolderTree,
  FolderTree,
  folderKey,
  isFolderRowSelectable,
  moveFolderSelection,
  visibleFolderRows,
} from '~/services/folder-tree'
import { queryStorage } from '~/services/library-client'
import { CATALOG_SEARCH_KEY, normalizeCatalogSearch } from '~/services/library-search'
import { scopeIncludesLocal } from '~/services/music-sources'

import { StoreActionsContext, StoreContext } from '../layout'

const ROW_HEIGHT = 34
const COLLAPSED_FOLDERS_KEY = 'jukebox.collapsed-folders.v1'
const rowId = (key: string) => `folder-${encodeURIComponent(key)}`
const keys = {
  ArrowDown: 'down',
  j: 'down',
  ArrowUp: 'up',
  k: 'up',
  ArrowLeft: 'left',
  h: 'left',
  ArrowRight: 'right',
  l: 'right',
  Home: 'first',
  End: 'last',
  Enter: 'activate',
} as const

const LocalFolders = component$(() => {
  const store = useContext(StoreContext)
  const { playNode, failed } = useStoragePlayNode(store, useContext(StoreActionsContext))
  const controller = useSignal<NoSerialize<FolderTree>>()
  const treeRef = useSignal<HTMLDivElement>()
  const tree = useStore(createFolderTree(), { deep: true })
  const root = useBrowseHistory('/storage/')
  const selected = useSignal('')
  const refreshKey = useSignal(store.libraryCatalog.refreshKey)
  const rows = useComputed$(() => visibleFolderRows(tree))
  useSearchActivity(
    useComputed$(
      () =>
        normalizeCatalogSearch(store.searchTerms[CATALOG_SEARCH_KEY] ?? '') !== store.catalogSearch ||
        rows.value.some((row) => row.type === 'loading')
    )
  )
  const activeIndex = useComputed$(() => {
    const active = rows.value.findIndex((row) => row.key === selected.value && isFolderRowSelectable(row))
    return active >= 0 ? active : rows.value.findIndex(isFolderRowSelectable)
  })

  useVisibleTask$(({ cleanup }) => {
    try {
      const saved: unknown = JSON.parse(localStorage.getItem(COLLAPSED_FOLDERS_KEY) || 'null')
      if (Array.isArray(saved)) {
        for (const key of saved) {
          if (typeof key === 'string' && key.startsWith('[')) tree.collapsed[key] = true
        }
      }
    } catch {
      // The tree remains usable when storage is unavailable.
    }
    const folders = new FolderTree(tree, queryStorage, () => {
      try {
        localStorage.setItem(COLLAPSED_FOLDERS_KEY, JSON.stringify(Object.keys(tree.collapsed)))
      } catch {
        // Keep the collapse in the current tree when it cannot be saved.
      }
    })
    controller.value = noSerialize(folders)
    cleanup(() => folders.dispose())
  })

  useVisibleTask$(({ track }) => {
    const folders = track(() => controller.value)
    const q = track(() => store.catalogSearch)
    const sorting = track(() => store.sorting)
    const revision = track(() => store.libraryCatalog.refreshKey)
    const reload = revision !== refreshKey.value
    refreshKey.value = revision
    void folders?.reset({ direction: sorting.endsWith('-desc') ? 'desc' : 'asc', q }, reload)
  })

  const handleKey = $((command: (typeof keys)[keyof typeof keys]) => {
    const folders = controller.value
    const items = rows.value
    const current = activeIndex.value
    const row = items[current]
    if (!folders || !row) return
    let next = current
    switch (command) {
      case 'up':
        next = moveFolderSelection(items, current, -1)
        break
      case 'down':
        next = moveFolderSelection(items, current, 1)
        break
      case 'first':
        next = moveFolderSelection(items, -1, 1)
        break
      case 'last':
        next = moveFolderSelection(items, 0, -1)
        break
      case 'left':
        if (row.type === 'node' && tree.expanded[row.key]) folders.collapse(row.node)
        else if (row.parent) next = items.findIndex((item) => item.key === folderKey(row.parent))
        break
      case 'right':
        if (row.type !== 'node' || row.node.kind === 'track') break
        if (!tree.expanded[row.key]) void folders.expand(row.node)
        else {
          const child = items[current + 1]
          if (child && child.depth > row.depth && isFolderRowSelectable(child)) next = current + 1
        }
        break
      case 'activate':
        if (row.type === 'node') void playNode(row.node)
        else if (isFolderRowSelectable(row)) void folders.load(row.parent)
        break
    }
    const target = items[next]
    if (!target) return
    selected.value = target.key
    const scroller = treeRef.value?.querySelector('.scroll')
    if (!scroller) return
    const top = scrollTopForVirtualRow(scroller.scrollTop, scroller.clientHeight, ROW_HEIGHT, next, items.length)
    if (top !== undefined) scroller.scrollTop = top
  })

  useVisibleTask$(({ cleanup }) => {
    const onKey = (event: KeyboardEvent) => {
      if (event.altKey || event.ctrlKey || event.metaKey || event.defaultPrevented || store.showKeyShortcuts) return
      const target = event.target
      if (target instanceof Element && target.closest('button, a, input, select, textarea, [contenteditable]')) return
      if (!Object.hasOwn(keys, event.key)) return
      const command = keys[event.key as keyof typeof keys]
      if (!command || (event.repeat && command === 'activate')) return
      // Arrow keys belong to the focused tree. The established letter shortcuts work across the page.
      if (event.key !== 'Enter' && event.key.length > 1 && target !== treeRef.value) return
      event.preventDefault()
      void handleKey(command)
    }
    window.addEventListener('keydown', onKey)
    cleanup(() => window.removeEventListener('keydown', onKey))
  })

  return (
    <section ref={root} class="desktop-page" aria-labelledby="folders-title">
      <PageToolbar title="Folders" id="folders-title">
        <button
          type="button"
          disabled={!Object.keys(tree.expanded).length}
          onClick$={() => {
            controller.value?.collapseAll()
            selected.value = ''
          }}
        >
          Collapse all
        </button>
        <Link href="/settings/library/">Manage folders</Link>
      </PageToolbar>
      {failed.value && (
        <div class="source-browse-message source-browse-error" role="alert">
          <span>Could not play {failed.value.name}.</span>
          <button type="button" class="page-utility-button" onClick$={() => failed.value && playNode(failed.value)}>
            Retry playback
          </button>
        </div>
      )}
      <div
        class="folder-tree"
        role="tree"
        aria-label="Music folders"
        aria-activedescendant={rows.value[activeIndex.value] ? rowId(rows.value[activeIndex.value].key) : undefined}
        tabIndex={0}
        ref={treeRef}
      >
        {!rows.value.length && (
          <p class="folder-tree-empty" role="status">
            {store.catalogSearch
              ? `No tracks on this device match “${store.catalogSearch}”.`
              : 'Add a music folder to browse it here.'}
            {store.catalogSearch ? (
              <Link class="metadata-link" href="/songs/">
                View songs
              </Link>
            ) : (
              <Link class="metadata-link" href="/settings/library/">
                Manage folders
              </Link>
            )}
          </p>
        )}
        <VirtualList
          numItems={rows.value.length}
          itemHeight={ROW_HEIGHT}
          onRangeChange={$((start, end) => {
            for (const row of rows.value.slice(start, end + 1)) {
              if (row.type === 'more') void controller.value?.load(row.parent)
            }
          })}
          renderItem={component$(({ index, style }: { index: number; style: ListItemStyle }) => {
            const row = rows.value[index]
            if (!row) return null
            const node = row.type === 'node' ? row.node : undefined
            const expandable = Boolean(node && node.kind !== 'track')
            const expanded = expandable ? Boolean(tree.expanded[row.key]) : undefined
            const selectable = isFolderRowSelectable(row)
            return (
              <div
                key={row.key}
                id={rowId(row.key)}
                role="treeitem"
                class={['desktop-list-row', 'folder-tree-row', { 'folder-tree-status': !node }]}
                aria-level={row.depth}
                aria-posinset={row.type === 'node' ? row.index + 1 : undefined}
                aria-setsize={row.type === 'node' ? row.count : undefined}
                aria-expanded={expanded}
                aria-selected={selectable ? index === activeIndex.value : undefined}
                aria-disabled={!selectable}
                style={{ ...style, '--folder-depth': String(row.depth - 1), height: `${ROW_HEIGHT}px` }}
                title={node?.kind === 'root' ? node.displayPath : node?.name}
                onClick$={(event) => {
                  if (!selectable) return
                  treeRef.value?.focus({ preventScroll: true })
                  selected.value = row.key
                  if (!node) void controller.value?.load(row.parent)
                  else if (expandable && event.detail <= 1) {
                    if (expanded) controller.value?.collapse(node)
                    else void controller.value?.expand(node)
                  }
                }}
                onDblClick$={() => {
                  if (node?.kind === 'track') void playNode(node)
                }}
              >
                {node ? (
                  <>
                    <span class="folder-tree-toggle" aria-hidden="true">
                      {expandable && (
                        <svg viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor">
                          <path d="m6 4 4 4-4 4" />
                        </svg>
                      )}
                    </span>
                    <span class="folder-tree-icon" aria-hidden="true">
                      {node.songId && node.songId === store.playback.current?.id ? (
                        <PlaybackIndicator />
                      ) : (
                        <NavigationIcon name={expandable ? 'folder' : 'songs'} />
                      )}
                    </span>
                    <span class="folder-tree-name">
                      {store.catalogSearch && expandable
                        ? node.relativePath || node.displayPath || node.name
                        : node.name}
                    </span>
                    {expandable && (
                      <span class="folder-tree-count">
                        {node.trackCount.toLocaleString()} {node.trackCount === 1 ? 'track' : 'tracks'}
                      </span>
                    )}
                  </>
                ) : row.type === 'error' ? (
                  <span role="alert">
                    {row.text} <strong>Retry</strong>
                  </span>
                ) : (
                  row.type !== 'node' && !(row.type === 'loading' && store.catalogSearch) && <span>{row.text}</span>
                )}
              </div>
            )
          })}
        />
      </div>
    </section>
  )
})

export default component$(() => {
  const store = useContext(StoreContext)
  const resolved = store.musicSources.preference.state === 'ready'
  return resolved && scopeIncludesLocal(store.musicSources) ? (
    <LocalFolders />
  ) : (
    <section class="desktop-page">
      <PageToolbar title="Folders" />
      {resolved && (
        <div class="source-browse-message">
          <p>Folders shows music on this device.</p>
          <Link href="/albums/" class="page-utility-button">
            Browse albums
          </Link>
        </div>
      )}
    </section>
  )
})

export const head: DocumentHead = { title: 'Folders · Jukebox' }
