import { component$, Slot } from '@builder.io/qwik'

export const EmptyState = component$<{ message: string }>(({ message }) => (
  <div class="library-empty">
    <div class="library-empty-content" role="status">
      <pre class="library-empty-jukebox" aria-hidden="true">
        {String.raw`    .-"""-.
  .' .---. '.
 / .' .-. '. \
| /  ( o )  \ |
| '---'-'---' |
| [`}
        <span>o o o o o</span>
        {String.raw`] |
| .---------. |
| |\/\/\/\/\| |
| |/\/\/\/\/| |
|_|_________|_|`}
      </pre>
      <h2>{message}</h2>
      <Slot />
    </div>
  </div>
))
