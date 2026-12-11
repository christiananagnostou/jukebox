import { component$, Slot } from '@builder.io/qwik'

export const EmptyState = component$<{ message: string }>(({ message }) => (
  <div class="library-empty">
    <div class="library-empty-content" role="status">
      <pre class="library-empty-jukebox" aria-hidden="true">
        {String.raw`     .-""-.
   .' .--. '.
  / .' __ '. \
 / /  /  \  \ \
| |  ( () )  | |
| '---\__/---' |
| [`}
        <span>{'o  o  o  o'}</span>
        {String.raw`] |
| .----------. |
| |/\/\/\/\/\| |
| |\/\/\/\/\/| |
|_|__________|_|`}
      </pre>
      <p>{message}</p>
      <Slot />
    </div>
  </div>
))
