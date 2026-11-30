import { $, component$, useStore, useVisibleTask$ } from '@builder.io/qwik'
import { Link, useNavigate } from '@builder.io/qwik-city'
import {
  jellyfinConnect,
  jellyfinDisconnect,
  jellyfinError,
  jellyfinLibraries,
  jellyfinStatus,
} from '~/services/jellyfin'

export const JellyfinConnection = component$(() => {
  const navigate = useNavigate()
  const state = useStore({
    server: '',
    username: '',
    allowHttp: false,
    mobile: false,
    connected: false,
    busy: false,
    checking: true,
    error: '',
  })
  useVisibleTask$(async () => {
    try {
      const status = await jellyfinStatus()
      state.connected = status.connected
      state.mobile = status.mobileEnabled
      state.error = status.warning || ''
    } catch (error) {
      state.error = jellyfinError(error)
    } finally {
      state.checking = false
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
      // Confirm discovery before promising a usable library.
      await jellyfinLibraries()
      await navigate('/jellyfin/')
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
          <h2 id="jellyfin-heading">Jellyfin</h2>
          <p>Listen to music from your Jellyfin server.</p>
        </div>
        {state.connected && <span class="jellyfin-connection-state">Connected</span>}
      </header>
      {state.checking ? (
        <p class="settings-empty" role="status">
          Checking connection…
        </p>
      ) : state.connected ? (
        <div class="jellyfin-connected">
          <p>
            {state.mobile
              ? 'Available on desktop and in your private mobile player.'
              : 'Connected for desktop listening. Mobile sharing is off.'}
          </p>
          <div class="settings-action-row">
            <Link class="workspace-primary-action" href="/jellyfin/">
              Browse music
            </Link>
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
          <p class="jellyfin-note">Your sign-in is saved securely until you disconnect.</p>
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
                type="checkbox"
                checked={state.allowHttp}
                onChange$={(_, input) => (state.allowHttp = input.checked)}
              />
              <span>
                Allow HTTP<span>Only for a trusted private network. Your sign-in and music will not be encrypted.</span>
              </span>
            </label>
            <label class="jellyfin-check">
              <input type="checkbox" checked={state.mobile} onChange$={(_, input) => (state.mobile = input.checked)} />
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
