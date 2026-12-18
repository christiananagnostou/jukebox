import { expect, it } from 'vitest'
import { nativeChecks, needsNative } from './ci-scope.mjs'

it('uses browser coverage for UI-only changes and fails closed on unknown or mixed inputs', () => {
  const ui = [
    'src/components/nav.tsx',
    'src/services/navigation-history.ts',
    'src/global.css',
    'tests/desktop/mouse-history.spec.ts',
  ]
  expect(needsNative(ui)).toBe(false)
  expect(needsNative([])).toBe(true)
  for (const path of [
    'src-tauri/src/lib.rs',
    'src-tauri/Cargo.lock',
    'src-tauri/tauri.conf.json',
    'src-tauri/src/companion/transfer.rs',
    'package-lock.json',
    'scripts/build.mjs',
    'vite.config.ts',
    '.github/workflows/ci.yml',
    'public/icon.svg',
    'unknown',
  ]) {
    expect(needsNative([...ui, path])).toBe(true)
  }
  expect(nativeChecks(undefined)).toBe(true)
  expect(nativeChecks('HEAD')).toBe(true)
})
