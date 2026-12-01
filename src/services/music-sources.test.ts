import { describe, expect, it } from 'vitest'

import {
  availableMusicSources,
  createMusicSources,
  LOCAL_SOURCE,
  musicScope,
  parseMusicScope,
  reduceMusicSources,
  resolveMusicScope,
  setMusicSourceChecked,
  type MusicScope,
} from './music-sources'

const original = { id: 'a1', name: 'Music', sourceId: 'jf_0123456789abcdef0123456789abcdef_a1' }
const replacement = { id: 'a1', name: 'Music', sourceId: 'jf_0123456789abcdef0123456789abcdee_a1' }
const otherLibrary = { id: 'a2', name: 'More music', sourceId: 'jf_0123456789abcdef0123456789abcdef_a2' }

describe('music source scope', () => {
  it('preserves explicit selections when sources disconnect or a different account publishes matching names and IDs', () => {
    for (const included of [
      [original.sourceId],
      ['local', original.sourceId],
      [original.sourceId, otherLibrary.sourceId],
    ]) {
      const scope = parseMusicScope(JSON.stringify({ kind: 'selected', sourceIds: included }))
      let state = reduceMusicSources(createMusicSources(), { type: 'restorePreference', scope })
      for (const [index, libraries] of [[], [replacement], [original, otherLibrary]].entries()) {
        const generation = index + 1
        state = reduceMusicSources(state, { type: 'checkJellyfin', generation })
        expect(availableMusicSources(state)).toEqual([LOCAL_SOURCE])
        state = reduceMusicSources(state, { type: 'finishJellyfin', generation, result: { state: 'ready', libraries } })
        const available = new Set(['local', ...libraries.map(({ sourceId }) => sourceId)])
        const { sources, unavailableIds } = resolveMusicScope(state)
        expect(sources.map(({ id }) => id)).toEqual(included.filter((id) => available.has(id)))
        expect(unavailableIds).toEqual(included.filter((id) => !available.has(id)))
        expect(musicScope(state)).toEqual(scope)
      }
    }
  })

  it('rejects stale results and admits new available sources only when All sources is selected', () => {
    for (const newest of [2, 3, 7]) {
      let state = createMusicSources()
      for (let generation = 1; generation <= newest; generation += 1) {
        state = reduceMusicSources(state, { type: 'checkJellyfin', generation })
      }
      for (let generation = newest - 1; generation > 0; generation -= 1) {
        const stale = reduceMusicSources(state, {
          type: 'finishJellyfin',
          generation,
          result: { state: 'ready', libraries: [original] },
        })
        expect(stale).toBe(state)
      }
      state = reduceMusicSources(state, {
        type: 'finishJellyfin',
        generation: newest,
        result: { state: 'ready', libraries: [replacement] },
      })
      expect(resolveMusicScope(state).sources.map(({ id }) => id)).toEqual(['local', replacement.sourceId])
      const expired = reduceMusicSources(state, {
        type: 'finishJellyfin',
        generation: newest,
        result: { state: 'disconnected' },
      })
      expect(expired).toBe(state)
    }
  })

  it('keeps a manual choice when a preference read arrives late and never creates an empty scope', () => {
    const all: MusicScope = { kind: 'all' }
    const local = setMusicSourceChecked(all, 'local', true)
    expect(local).toEqual({ kind: 'selected', sourceIds: ['local'] })
    expect(setMusicSourceChecked(local, 'local', false)).toBe(local)
    expect(setMusicSourceChecked(local, original.sourceId, true)).toEqual({
      kind: 'selected',
      sourceIds: ['local', original.sourceId],
    })

    const chosen = reduceMusicSources(createMusicSources(), { type: 'selectScope', scope: local })
    expect(reduceMusicSources(chosen, { type: 'restorePreference', scope: all })).toBe(chosen)
    expect(parseMusicScope('{"kind":"selected","sourceIds":["local","local","invalid"]}')).toEqual(local)
  })
})
