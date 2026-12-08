import { component$ } from '@builder.io/qwik'

import Player from './player'
import Queue from './queue'

export default component$(() => {
  return (
    <aside class="app-audio-sidebar h-screen min-w-0 flex z-20 flex-col overflow-y-auto overflow-x-hidden border-l border-slate-700/80 text-sm">
      <div class="panel-top-spacer flex h-full flex-col border-t border-slate-700/80">
        <Player />

        <Queue />
      </div>
    </aside>
  )
})
