import { defineConfig } from 'vitest/config'
import { qwikVite } from '@builder.io/qwik/optimizer'

import { sourceAlias } from './vite.alias'

export default defineConfig({
  plugins: [qwikVite()],
  resolve: { alias: sourceAlias },
  test: {
    environment: 'node',
    include: ['src/**/*.test.ts', 'src/**/*.test.tsx', 'scripts/*.test.mjs'],
  },
})
