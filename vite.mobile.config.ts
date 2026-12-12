import { defineConfig } from 'vite'
import { qwikVite } from '@builder.io/qwik/optimizer'

import { sourceAlias } from './vite.alias'

export default defineConfig({
  publicDir: false,
  resolve: { alias: sourceAlias },
  plugins: [
    qwikVite({
      srcDir: 'src/mobile',
      client: { input: 'src/mobile/root.tsx', outDir: '.mobile-build' },
      ssr: { input: 'src/mobile/entry.ssr.tsx', outDir: '.mobile-ssr' },
    }),
  ],
  build: { sourcemap: false, rollupOptions: { output: { entryFileNames: '[name].mjs' } } },
})
