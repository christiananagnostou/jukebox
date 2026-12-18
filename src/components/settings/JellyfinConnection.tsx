import { $, component$, useComputed$, useContext, useStore, useVisibleTask$ } from '@builder.io/qwik'

import { Switch } from '~/components/Shared/Switch'
import { NavigationIcon } from '~/components/svg/NavigationIcon'
import { RefreshIcon } from '~/components/svg/RefreshIcon'
import { StoreContext } from '~/routes/layout'
import {
  jellyfinCatalogStatus,
  jellyfinConnect,
  jellyfinDisconnect,
  jellyfinError,
  jellyfinHealth,
  jellyfinRefreshCatalog,
  jellyfinSetSharing,
  jellyfinStatus,
  subscribeJellyfinCatalog,
  type JellyfinCatalogStatus,
  type JellyfinStatus,
} from '~/services/jellyfin'
import { connectionWarning } from '~/services/jellyfin-health'

export const JellyfinConnection = component$(() => {
  const store = useContext(StoreContext)
  const state = useStore({
    testing: false,
    server: '',
    username: '',
    allowHttp: false,
    webAtSignIn: false,
    session: undefined as JellyfinStatus | undefined,
    busy: false,
    checking: true,
    error: '',
    catalog: undefined as JellyfinCatalogStatus | undefined,
    refreshingCatalog: false,
  })
  useVisibleTask$(async () => {
    try {
      const status = await jellyfinStatus()
      state.session = status
      if (status.connected) void jellyfinHealth.check(true)
      state.error = status.warning || ''
    } catch (error) {
      state.error = jellyfinError(error)
    } finally {
      state.checking = false
    }
  })
  useVisibleTask$(({ track, cleanup }) => {
    if (!track(() => state.session?.connected)) return
    let disposed = false
    let stop: (() => void) | undefined
    let request = 0
    const read = async () => {
      const current = ++request
      try {
        const catalog = await jellyfinCatalogStatus()
        if (!disposed && request === current) state.catalog = catalog
      } catch {
        // Connection changes or an older desktop bridge can end this read.
      }
    }
    void subscribeJellyfinCatalog(() => void read())
      .then((unlisten) => {
        if (disposed) unlisten()
        else stop = unlisten
      })
      .catch(() => undefined)
    void read()
    cleanup(() => {
      disposed = true
      stop?.()
    })
  })
  const warning = useComputed$(() => connectionWarning(store.jellyfinHealth))
  const signedIn = useComputed$(() => state.session?.connected && store.jellyfinHealth !== 'expired')
  const toggleSharing = $(async (target: 'phone' | 'web') => {
    const session = state.session
    if (state.busy || !session?.connected) return
    state.busy = true
    state.error = ''
    const enabled = target === 'phone' ? session.phoneEnabled : session.mobileEnabled
    try {
      state.session = await jellyfinSetSharing(session.generation, target, !enabled)
    } catch (error) {
      state.error = jellyfinError(error)
    } finally {
      state.busy = false
    }
  })
  const checkConnection = $(async () => {
    if (state.testing) return
    state.testing = true
    try {
      await jellyfinHealth.check(true)
    } finally {
      state.testing = false
    }
  })
  const refreshCatalog = $(async () => {
    if (store.jellyfinHealth !== 'reachable' || state.busy || state.refreshingCatalog || state.catalog?.refreshing)
      return
    state.refreshingCatalog = true
    state.error = ''
    try {
      state.catalog = await jellyfinRefreshCatalog()
    } catch (error) {
      state.error = jellyfinError(error)
    } finally {
      state.refreshingCatalog = false
    }
  })
  const connect = $(async (_event: Event, form: HTMLFormElement) => {
    if (state.busy) return
    state.busy = true
    state.error = ''
    const password = form.elements.namedItem('password') as HTMLInputElement
    const secret = password.value
    password.value = ''
    try {
      const status = await jellyfinConnect({
        server: state.server,
        username: state.username,
        password: secret,
        allowHttp: state.allowHttp,
        mobile: state.webAtSignIn,
      })
      state.session = status
      state.webAtSignIn = false
      if (!status.connected) throw new Error('Sign-in did not complete. Try again.')
      state.error = status.warning || ''
    } catch (error) {
      state.session = await jellyfinStatus().catch(() => undefined)
      state.error = jellyfinError(error)
    } finally {
      state.busy = false
    }
  })
  return (
    <section class="settings-control-group jellyfin-settings" aria-label="Jellyfin">
      <div class="settings-control-row">
        <div>
          <h2 id="jellyfin-heading">
            <NavigationIcon name="jellyfin" />
            Server connection
          </h2>
          <p role="status" data-tone={warning.value ? 'error' : undefined}>
            {state.testing || state.checking
              ? 'Checking…'
              : warning.value ||
                (!state.session?.connected
                  ? 'Sign in to add your server’s music.'
                  : store.jellyfinHealth === 'reachable'
                    ? 'Connected'
                    : 'Checking…')}
          </p>
          {state.session?.connected && warning.value && (
            <p>
              {store.jellyfinHealth === 'unreachable'
                ? 'Your sign-in is saved. Check your network and try again.'
                : store.jellyfinHealth === 'expired'
                  ? 'Sign in again to use this server.'
                  : 'Check music library access for this account on your server.'}
            </p>
          )}
        </div>
        {!state.checking && signedIn.value && (
          <button
            class="workspace-secondary-action"
            type="button"
            disabled={state.testing || state.busy}
            onClick$={checkConnection}
          >
            Check connection
          </button>
        )}
      </div>
      {state.checking ? null : signedIn.value ? (
        <>
          <div class="settings-control-row">
            <div>
              <h2>
                <NavigationIcon name="songs" />
                Search index
              </h2>
              <p role="status">
                {store.jellyfinHealth !== 'reachable'
                  ? 'Connect to refresh your music.'
                  : state.refreshingCatalog || state.catalog?.refreshing
                    ? 'Refreshing the Jellyfin search index…'
                    : state.catalog?.error
                      ? 'Last index refresh failed.'
                      : state.catalog?.indexedLibraries &&
                          state.catalog.indexedLibraries === state.catalog.totalLibraries
                        ? 'Jellyfin search index ready.'
                        : state.catalog?.indexedLibraries
                          ? 'Some Jellyfin libraries are still being indexed.'
                          : 'Update search after adding music on your server.'}
              </p>
            </div>
            <button
              class="workspace-secondary-action"
              type="button"
              aria-label="Refresh Jellyfin index"
              disabled={
                store.jellyfinHealth !== 'reachable' ||
                state.busy ||
                state.refreshingCatalog ||
                state.catalog?.refreshing
              }
              onClick$={refreshCatalog}
            >
              <RefreshIcon />
              Refresh
            </button>
          </div>
          <div class="settings-control-row" id="paired-iphones">
            <div>
              <h2>
                <NavigationIcon name="phone" />
                Paired iPhones
              </h2>
              <p>Show the current Jellyfin track and up to three upcoming tracks. Read-only.</p>
            </div>
            <Switch
              label="Paired iPhones"
              checked={!!state.session?.phoneEnabled}
              disabled={state.busy}
              onToggle$={() => toggleSharing('phone')}
            />
          </div>
          <div class="settings-control-row">
            <div>
              <h2>
                <NavigationIcon name="window" />
                Private web player
              </h2>
              <p>
                Anyone who can reach your private player can browse and stream this account’s music. No pairing
                required.
              </p>
            </div>
            <Switch
              label="Private web player"
              checked={!!state.session?.mobileEnabled}
              disabled={state.busy}
              onToggle$={() => toggleSharing('web')}
            />
          </div>
          <div class="settings-control-row">
            <div>
              <h2>Saved sign-in</h2>
              <p>Disconnect to remove this account from Jukebox.</p>
            </div>
            <button
              class="workspace-secondary-action"
              type="button"
              disabled={state.busy}
              onClick$={async () => {
                state.busy = true
                state.error = ''
                try {
                  await jellyfinDisconnect()
                  state.session = undefined
                } catch (error) {
                  state.session = await jellyfinStatus().catch(() => undefined)
                  state.error = jellyfinError(error)
                } finally {
                  state.busy = false
                }
              }}
            >
              Disconnect
            </button>
          </div>
        </>
      ) : (
        <form class="jellyfin-connection" preventdefault:submit onSubmit$={connect}>
          <label class="jellyfin-field jellyfin-server-field">
            Server URL
            <input
              type="url"
              required
              autoComplete="url"
              placeholder="https://music.example.com"
              value={state.server}
              onInput$={(_, input) => (state.server = input.value)}
              aria-describedby="jellyfin-server-help"
            />
          </label>
          <p class="jellyfin-note jellyfin-server-help" id="jellyfin-server-help">
            Use your Jellyfin address, including its port or base path.
          </p>
          <label class="jellyfin-field">
            Username
            <input
              required
              autoComplete="username"
              value={state.username}
              onInput$={(_, input) => (state.username = input.value)}
            />
          </label>
          <label class="jellyfin-field">
            Password
            <input name="password" type="password" autoComplete="current-password" />
          </label>
          <details class="jellyfin-options">
            <summary>Connection options</summary>
            <label class="jellyfin-check">
              <input
                class="app-checkbox"
                type="checkbox"
                checked={state.allowHttp}
                onChange$={(_, input) => (state.allowHttp = input.checked)}
              />
              <span>
                Allow HTTP<span>Only for a trusted private network. Your sign-in and music will not be encrypted.</span>
              </span>
            </label>
            <label class="jellyfin-check">
              <input
                class="app-checkbox"
                type="checkbox"
                checked={state.webAtSignIn}
                onChange$={(_, input) => (state.webAtSignIn = input.checked)}
              />
              <span>
                Private web player
                <span>
                  Allow browsing and streaming without phone pairing. Manage paired iPhones separately after sign-in.
                </span>
              </span>
            </label>
          </details>
          <div class="jellyfin-sign-in-footer">
            <p class="jellyfin-note">Your password is never saved. Sign-in is kept securely until you disconnect.</p>
            <button class="workspace-primary-action" type="submit" disabled={state.busy}>
              {state.busy ? 'Signing in…' : 'Sign in'}
            </button>
          </div>
        </form>
      )}
      {state.error && (
        <p class="jellyfin-feedback" role="alert">
          {state.error}
        </p>
      )}
    </section>
  )
})
