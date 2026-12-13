import { $, component$, useComputed$, useContext, useStore, useVisibleTask$ } from '@builder.io/qwik'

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
  jellyfinStatus,
  subscribeJellyfinCatalog,
  type JellyfinCatalogStatus,
} from '~/services/jellyfin'
import { connectionWarning } from '~/services/jellyfin-health'

export const JellyfinConnection = component$(() => {
  const store = useContext(StoreContext)
  const state = useStore({
    testing: false,
    server: '',
    username: '',
    allowHttp: false,
    mobile: false,
    connected: false,
    busy: false,
    checking: true,
    error: '',
    catalog: undefined as JellyfinCatalogStatus | undefined,
    refreshingCatalog: false,
  })
  useVisibleTask$(async () => {
    try {
      const status = await jellyfinStatus()
      state.connected = status.connected
      state.mobile = status.mobileEnabled
      if (status.connected) void jellyfinHealth.check(true)
      state.error = status.warning || ''
    } catch (error) {
      state.error = jellyfinError(error)
    } finally {
      state.checking = false
    }
  })
  useVisibleTask$(({ track, cleanup }) => {
    if (!track(() => state.connected)) return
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
  const signedIn = useComputed$(() => state.connected && store.jellyfinHealth !== 'expired')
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
        mobile: state.mobile,
      })
      state.connected = status.connected
      state.mobile = status.mobileEnabled
      if (!status.connected) throw new Error('Sign-in did not complete. Try again.')
      state.error = status.warning || ''
    } catch (error) {
      state.connected = (await jellyfinStatus().catch(() => ({ connected: false }))).connected
      state.error = jellyfinError(error)
    } finally {
      state.busy = false
    }
  })
  return (
    <section class="settings-control-group jellyfin-settings" aria-labelledby="jellyfin-heading">
      <header class="settings-group-header">
        <div>
          <h2 id="jellyfin-heading">
            <NavigationIcon name="jellyfin" />
            Jellyfin
          </h2>
          {state.connected && (
            <p>
              {store.jellyfinHealth === 'unreachable'
                ? 'Check your network or private connection, then try again.'
                : store.jellyfinHealth === 'expired'
                  ? 'Sign in again to use this server.'
                  : store.jellyfinHealth === 'denied'
                    ? 'Check music library access for this account on your server.'
                    : state.mobile
                      ? 'Shared with your private mobile player.'
                      : 'Mobile sharing is off.'}
            </p>
          )}
        </div>
        {(state.checking || state.connected || warning.value) && (
          <span class="jellyfin-connection-state" role="status" data-warning={warning.value ? 'true' : undefined}>
            {state.testing
              ? 'Checking…'
              : warning.value || (store.jellyfinHealth === 'reachable' ? 'Connected' : 'Checking…')}
          </span>
        )}
      </header>
      {state.checking ? null : signedIn.value ? (
        <div class="jellyfin-connected">
          <div class="settings-action-row">
            <button
              class={warning.value ? 'workspace-primary-action' : 'workspace-secondary-action'}
              type="button"
              disabled={state.testing || state.busy}
              onClick$={checkConnection}
            >
              Check connection
            </button>
            <button
              class="workspace-secondary-action"
              type="button"
              disabled={
                store.jellyfinHealth !== 'reachable' ||
                state.busy ||
                state.refreshingCatalog ||
                state.catalog?.refreshing
              }
              onClick$={refreshCatalog}
            >
              <RefreshIcon />
              Refresh Jellyfin index
            </button>
            <button
              class="workspace-secondary-action"
              type="button"
              disabled={state.busy}
              onClick$={async () => {
                state.busy = true
                state.error = ''
                try {
                  await jellyfinDisconnect()
                  state.connected = false
                } catch (error) {
                  state.connected = (await jellyfinStatus().catch(() => ({ connected: false }))).connected
                  state.error = jellyfinError(error)
                } finally {
                  state.busy = false
                }
              }}
            >
              Disconnect
            </button>
          </div>
          {store.jellyfinHealth === 'reachable' &&
          (state.refreshingCatalog ||
            state.catalog?.refreshing ||
            state.catalog?.error ||
            state.catalog?.indexedLibraries) ? (
            <p class="jellyfin-note" role="status">
              {state.refreshingCatalog || state.catalog?.refreshing
                ? 'Refreshing the Jellyfin search index…'
                : state.catalog?.error
                  ? 'Last index refresh failed.'
                  : state.catalog?.indexedLibraries === state.catalog?.totalLibraries
                    ? 'Jellyfin search index ready.'
                    : 'Some Jellyfin libraries are still being indexed.'}
            </p>
          ) : null}
          {store.jellyfinHealth === 'unreachable' && <p class="jellyfin-note">Your sign-in is saved.</p>}
        </div>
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
                checked={state.mobile}
                onChange$={(_, input) => (state.mobile = input.checked)}
              />
              <span>
                Listen on mobile
                <span>
                  Share this account’s music with devices that can reach your private Jukebox player. Remote listening
                  must also be enabled.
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
