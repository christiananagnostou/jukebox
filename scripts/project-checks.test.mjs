import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, expect, it } from 'vitest'

const projectFile = (path) => fileURLToPath(new URL(path, import.meta.url))
let cwd
beforeEach(() => {
  cwd = mkdtempSync(join(tmpdir(), 'jukebox-check-'))
})
afterEach(() => rmSync(cwd, { recursive: true, force: true }))

it('keeps renderer command names synchronized with registered Tauri handlers', () => {
  execFileSync(process.execPath, [projectFile('./native-commands.mjs'), '--check'])
})

it('rejects builder paths even in a file named like the upstream audio plugin', () => {
  const file = join(cwd, 'libgsttauriasset.so')
  writeFileSync(file, Buffer.from('\u0000' + homedir()))
  const check = spawnSync(process.execPath, [projectFile('./check-bundle-portability.mjs'), file], { encoding: 'utf8' })
  expect(check.status).toBe(1)
  expect(check.stderr).toContain('libgsttauriasset.so: embeds builder home directory')
})

it('checks typed declarations and Qwik hooks, including aliases and shadowed calls', () => {
  writeFileSync(
    join(cwd, 'example.ts'),
    [
      "import { useComputed$ as derive } from '@builder.io/qwik'",
      "import * as qwik from '@builder.io/qwik'",
      'async function lookup() { return 1 }',
      'export const badInline = derive(async () => 1)',
      'export const badNamed = qwik.useComputed$(lookup)',
      'export const ok = derive(() => 1)',
      'export function shadow(derive) { return derive(async () => 1) }',
      'export type bad_name = string',
      'export function compute() { return derive(() => 1) }',
      'export function useCount() { return derive(() => 1) }',
      'export interface GoodName { raw_wire_field: string }',
    ].join('\n')
  )
  const lint = spawnSync(
    process.execPath,
    [
      projectFile('../node_modules/oxlint/bin/oxlint'),
      '-c',
      projectFile('../.oxlintrc.json'),
      '-f',
      'json',
      'example.ts',
    ],
    { cwd, encoding: 'utf8' }
  )
  expect(lint.status, lint.stderr).toBe(1)
  const { diagnostics } = JSON.parse(lint.stdout)
  expect(diagnostics.map((d) => d.labels[0].span.line).sort((a, b) => a - b)).toEqual([4, 5, 8, 9])
})

it('rejects private network locations while accepting runtime templates, loopback and reserved test names', () => {
  execFileSync('git', ['init', '-q'], { cwd })
  const file = join(cwd, 'sample')
  const check = () => spawnSync(process.execPath, [projectFile('./check-public-source.mjs')], { cwd, encoding: 'utf8' })
  writeFileSync(file, ['https://fixture.example.test', 'http://127.0.0.1:1234', 'https://{host}:{port}'].join('\n'))
  execFileSync('git', ['add', 'sample'], { cwd })
  expect(check().status).toBe(0)
  const hosts = [
    ['box', 'tail', 'ts', 'net'],
    ['example', 'local'],
    ['192', '168', '1', '7'],
  ].map((parts) => parts.join('.'))
  writeFileSync(file, hosts.map((host) => 'https://' + host + ':443/music').join('\n'))
  const result = check()
  expect(result.status).toBe(1)
  expect(result.stderr).toContain('sample:1: private tailnet hostname')
  expect(result.stderr).toContain('sample:2: hardcoded LAN address')
  expect(result.stderr).toContain('sample:3: hardcoded LAN address')
})
