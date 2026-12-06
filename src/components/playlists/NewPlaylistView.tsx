import { component$, useSignal, useVisibleTask$, type QRL } from '@builder.io/qwik'

import { PageToolbar } from '~/components/Shared/PageToolbar'

export default component$<{
  busy: boolean
  error: string
  onCreate$: QRL<(name: string) => void>
  onCancel$: QRL<() => void>
}>((props) => {
  const name = useSignal('')
  const input = useSignal<HTMLInputElement>()
  useVisibleTask$(() => input.value?.focus())

  return (
    <section class="playlist-new-view" aria-label="New playlist">
      <PageToolbar title="New playlist" secondary />
      <form
        class="playlist-new-form workspace-page"
        aria-label="Create playlist"
        preventdefault:submit
        onSubmit$={() => props.onCreate$(name.value.trim())}
      >
        <label for="new-playlist-name">Playlist name</label>
        <input
          id="new-playlist-name"
          ref={input}
          class="app-form-control"
          type="text"
          required
          autoComplete="off"
          maxLength={200}
          value={name.value}
          onInput$={(_, field) => (name.value = field.value)}
        />
        <p>Saved in Jukebox. You can add tracks from any connected source.</p>
        {props.error && (
          <p role="alert" class="settings-message" data-tone="error">
            {props.error}
          </p>
        )}
        <div class="settings-action-row">
          <button type="submit" class="workspace-primary-action" disabled={props.busy || !name.value.trim()}>
            {props.busy ? 'Creating…' : 'Create playlist'}
          </button>
          <button type="button" class="workspace-secondary-action" disabled={props.busy} onClick$={props.onCancel$}>
            Cancel
          </button>
        </div>
      </form>
    </section>
  )
})
