import { defineConfig } from 'vitest/config'
import { qwikVite } from '@builder.io/qwik/optimizer'

import { sourceAlias } from './vite.alias'

export default defineConfig({
  plugins: [qwikVite()],
  resolve: { alias: sourceAlias },
  test: {
    environment: 'node',
    include: [
      'src/**/*.test.ts',
      'src/**/*.test.tsx',
      'src-tauri/src/remote_access/**/*.test.js',
      'scripts/*.test.mjs',
    ],
  },
})
