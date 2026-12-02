import { defineConfig } from 'vite'
import { qwikVite } from '@builder.io/qwik/optimizer'
import { qwikCity } from '@builder.io/qwik-city/vite'

import { sourceAlias } from './vite.alias'

export default defineConfig(() => {
  return {
    plugins: [qwikCity(), qwikVite()],
    resolve: { alias: sourceAlias },
    preview: {
      headers: {
        'Cache-Control': 'public, max-age=600',
      },
    },
  }
})
