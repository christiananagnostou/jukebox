import { useContext, useSignal, useVisibleTask$ } from '@builder.io/qwik'

import { StoreActionsContext, StoreContext } from '~/routes/layout'
import { CATALOG_SEARCH_KEY, normalizeCatalogSearch } from '~/services/library-search'
import { musicScope, type MusicScope } from '~/services/music-sources'

const HISTORY_KEY = 'jukeboxCatalog'
const VIEWPORTS = '.scroll'

type BrowsePage = '/songs/' | '/albums/' | '/artists/' | '/storage/' | '/playlists/'
type FocusAnchor = { href: string; item: string; label: string | null; inPage: boolean }
interface BrowseCheckpoint {
  page: BrowsePage
  scope: MusicScope
  search: string
  scroll: number[]
  focus?: FocusAnchor
}

const FOCUSABLE = 'a[href], button[data-browse-item]'

function anchorOf(link: HTMLElement, root: HTMLElement): FocusAnchor {
  return {
    href: link.getAttribute('href') || '',
    item: link.dataset.browseItem || link.closest<HTMLElement>('[data-catalog-item]')?.dataset.catalogItem || '',
    label: link.getAttribute('aria-label'),
    inPage: root.contains(link),
  }
}

export function useBrowseHistory(page: BrowsePage) {
  const store = useContext(StoreContext)
  const actions = useContext(StoreActionsContext)
  const root = useSignal<HTMLElement>()

  useVisibleTask$(
    ({ track, cleanup }) => {
      const element = track(() => root.value)
      if (!element) return
      const viewports = () => [...element.querySelectorAll<HTMLElement>(VIEWPORTS)]
      const remember = (event: MouseEvent) => {
        if (event.button || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
        const target = event.target instanceof Element ? event.target : undefined
        const link = target?.closest<HTMLElement>(FOCUSABLE)
        const travel = target?.closest('.nav-history button:enabled')
        if (
          !travel &&
          (!link ||
            (link instanceof HTMLAnchorElement && (link.origin !== location.origin || link.href === location.href)))
        )
          return
        const anchor =
          link ??
          (element.contains(document.activeElement)
            ? document.activeElement?.closest<HTMLElement>(FOCUSABLE)
            : undefined)
        const scope = musicScope(store.musicSources)
        const checkpoint: BrowseCheckpoint = {
          page,
          scope: scope.kind === 'selected' ? { kind: 'selected', sourceIds: [...scope.sourceIds] } : { kind: 'all' },
          search: store.searchTerms[CATALOG_SEARCH_KEY] ?? '',
          scroll: viewports().map((viewport) => viewport.scrollTop),
          focus: anchor ? anchorOf(anchor, element) : undefined,
        }
        history.replaceState({ ...history.state, [HISTORY_KEY]: checkpoint }, '')
      }
      // Capture the departing entry before the router's document listener can push the next one.
      window.addEventListener('click', remember, true)
      cleanup(() => window.removeEventListener('click', remember, true))

      let stopRestore = () => {}
      const restoreVisit = () => {
        stopRestore()
        if (location.pathname.replace(/\/$/, '') !== page.replace(/\/$/, '')) return
        const checkpoint = history.state?.[HISTORY_KEY] as BrowseCheckpoint | undefined
        if (checkpoint?.page !== page) return

        store.searchTerms[CATALOG_SEARCH_KEY] = checkpoint.search
        store.catalogSearch = normalizeCatalogSearch(checkpoint.search)
        const scope = JSON.stringify(checkpoint.scope)
        const atScope = () => JSON.stringify(musicScope(store.musicSources)) === scope
        if (!atScope()) void actions.selectMusicScope(checkpoint.scope)
        let frame = 0

        const stop = () => {
          observer.disconnect()
          cancelAnimationFrame(frame)
          clearTimeout(deadline)
          document.removeEventListener('pointerdown', stop, true)
          document.removeEventListener('keydown', stop, true)
          document.removeEventListener('wheel', stop, true)
        }
        const restore = () => {
          frame = 0
          if (!atScope()) return
          const regions = viewports()
          if (regions.length !== checkpoint.scroll.length) return
          for (const [index, region] of regions.entries()) {
            const top = checkpoint.scroll[index]
            if (top > 0 && region.scrollHeight <= region.clientHeight) return
            if (region.scrollTop !== top) region.scrollTop = top
          }

          const target = checkpoint.focus
          if (!target) {
            stop()
            return
          }
          const linkRoot = target.inPage ? element : document
          const links = linkRoot.querySelectorAll<HTMLElement>(FOCUSABLE)
          for (const link of links) {
            const candidate = anchorOf(link, element)
            if (
              candidate.inPage === target.inPage &&
              candidate.href === target.href &&
              candidate.item === target.item &&
              (Boolean(target.item) || candidate.label === target.label)
            ) {
              link.focus({ preventScroll: true })
              stop()
              return
            }
          }
          if (element.querySelector('.library-empty')) stop()
        }
        const observer = new MutationObserver(() => {
          if (!frame) frame = requestAnimationFrame(restore)
        })
        // A removed item or disconnected source may never produce the saved row.
        const deadline = window.setTimeout(stop, 15000)
        observer.observe(element, { childList: true, subtree: true, attributes: true, attributeFilter: ['style'] })
        document.addEventListener('pointerdown', stop, true)
        document.addEventListener('keydown', stop, true)
        document.addEventListener('wheel', stop, true)
        restore()
        stopRestore = stop
      }
      restoreVisit()
      window.addEventListener('popstate', restoreVisit)
      cleanup(() => {
        stopRestore()
        window.removeEventListener('popstate', restoreVisit)
      })
    },
    { strategy: 'document-ready' }
  )

  return root
}
