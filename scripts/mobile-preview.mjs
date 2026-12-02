// Synthetic, loopback-only test server for the production mobile build. Never serves user music.
import http from 'node:http'
import { readFile } from 'node:fs/promises'
import { resolve, extname, sep } from 'node:path'
import { createHash } from 'node:crypto'

const root = resolve('.mobile-dist')
const port = process.argv.includes('--ephemeral-port') ? 0 : 45324
const tracks = Array.from({ length: 650 }, (_, i) => ({
  id: String(i),
  title: `Song ${i + 1}`,
  file: `${i}.wav`,
  artist: i < 3 ? 'First artist' : 'Guest artist',
  album: 'Together',
  duration: '0:30',
  codec: 'wav',
  compilation: 1,
}))
const jellyfinSource = 'jf_1234567890abcdef_a1'
const jellyfinTracks = [0, 1].map((i) => ({
  id: `${jellyfinSource}_a${i}`,
  name: `Server song ${i + 1}`,
  kind: 'tracks',
  album: 'Server album',
  albumId: `${jellyfinSource}_aa`,
  artist: 'Server artist',
  artists: [{ id: `${jellyfinSource}_ab`, name: 'Server artist' }],
  duration: '0:30',
  trackNumber: i + 1,
}))
const jellyfinAlbum = {
  id: `${jellyfinSource}_aa`,
  name: 'Server album',
  kind: 'albums',
  artist: 'Server artist',
}
const jellyfinArtist = { ...jellyfinAlbum, id: `${jellyfinSource}_ab`, name: 'Server artist', kind: 'artists' }
const matchesTerms = (query, ...fields) =>
  query.split(/\s+/).every((term) => fields.join(' ').toLowerCase().includes(term))
function jellyfinPage(kind, q, offset = 0, limit = 50) {
  if (indexing && q) return { items: [], total: 0, indexing: true }
  const songs = jellyfinTracks.filter((song) => matchesTerms(q, song.name, song.album, song.artist))
  const album = songs.length || matchesTerms(q, jellyfinAlbum.name, jellyfinAlbum.artist)
  const artist = songs.length || matchesTerms(q, jellyfinArtist.name)
  const matches =
    kind === 'tracks' ? songs : kind === 'albums' ? (album ? [jellyfinAlbum] : []) : artist ? [jellyfinArtist] : []
  return { items: matches.slice(offset, offset + limit), total: matches.length, revision: 1 }
}
function localPage(kind, q, offset = 0, limit = 50, artist = null) {
  const library = largeLibrary ? tracks : tracks.slice(0, 6)
  const songs = library.filter(
    (track) => (!artist || track.artist === artist) && matchesTerms(q, track.title, track.album, track.artist)
  )
  if (kind === 'tracks')
    return {
      items: songs.slice(offset, offset + limit),
      nextCursor: offset + limit < songs.length ? String(offset + limit) : null,
      revision: 1,
    }
  const matches =
    kind === 'artists'
      ? [...new Set(songs.map((song) => song.artist))].map((name) => ({
          name,
          value: name,
          albumCount: 1,
          trackCount: library.filter((track) => track.artist === name).length,
        }))
      : songs.some((song) => !artist || artist === song.artist) || (!artist && matchesTerms(q, 'Together'))
        ? [
            {
              name: 'Together',
              value: 'Together',
              artist: 'Various Artists',
              artistValue: '',
              date: '2026',
              trackCount: library.length,
              isCompilation: true,
            },
          ]
        : []
  return { items: matches.slice(offset, offset + limit), total: matches.length, revision: 1 }
}

const groupId = (kind, id) => `${kind}_${createHash('md5').update(id).digest('hex')}`
const localGroupAlbum = groupId('album', 'Together')
const remoteGroupAlbum = groupId('album', jellyfinAlbum.id)
const remoteGroupArtist = groupId('artist', jellyfinArtist.id)
function groupedPage({ sourceIds, view, collection, q, offset, limit }) {
  const remote = sourceIds.includes(jellyfinSource) && !jellyfinExpired
  const local = sourceIds.includes('local')
  let localArtist = null
  if (collection?.kind === 'artist') {
    localArtist = ['First artist', 'Guest artist'].find((name) => groupId('artist', name) === collection.id)
  }
  const includeLocal =
    local && (!collection || localArtist || collection.id === localGroupAlbum) && !collection?.copyId?.startsWith('jf_')
  const includeRemote =
    remote &&
    (!collection ||
      [remoteGroupAlbum, remoteGroupArtist].includes(collection.id) ||
      (copiesEnabled && collection.id === localGroupAlbum)) &&
    collection?.copyId !== 'local-together'
  const held = includeRemote && indexing && Boolean(q)
  const localRows = includeLocal
    ? localPage(view, q, 0, 1000, localArtist).items.map((item) => {
        if (view === 'tracks')
          return {
            kind: view,
            id: groupId('track', item.id),
            track: item,
            copies: [{ id: item.id, sourceId: 'local' }],
          }
        return {
          kind: view,
          id: groupId(view.slice(0, -1), item.value),
          ...item,
          copies: [{ id: 'local-together', sourceId: 'local' }],
          coverTrack: '0',
        }
      })
    : []
  const remoteRows =
    includeRemote && !held
      ? jellyfinPage(view, q).items.map((item) => {
          const origin = { id: item.id, sourceId: jellyfinSource }
          const id = groupId(view.slice(0, -1), item.id)
          if (view === 'tracks') return { kind: view, id, track: item, copies: [origin] }
          return {
            kind: view,
            id,
            name: item.name,
            artist: item.artist,
            trackCount: 2,
            albumCount: 1,
            copies: [origin],
          }
        })
      : []
  if (copiesEnabled && localRows.length && remoteRows.length && (view === 'albums' || view === 'tracks')) {
    localRows[0].copies.push(remoteRows.shift().copies[0])
  }
  const rows = [...localRows, ...remoteRows]
  return {
    items: rows.slice(offset, offset + limit),
    total: rows.length,
    revision: 10 + Number(includeRemote),
    collapse: true,
    sourceUnavailable: jellyfinExpired && sourceIds.includes(jellyfinSource),
    indexing: held,
  }
}
const wave = Buffer.alloc(44 + 8000 * 2 * 30)
wave.write('RIFF')
wave.writeUInt32LE(wave.length - 8, 4)
wave.write('WAVEfmt ', 8)
wave.writeUInt32LE(16, 16)
wave.writeUInt16LE(1, 20)
wave.writeUInt16LE(1, 22)
wave.writeUInt32LE(8000, 24)
wave.writeUInt32LE(16000, 28)
wave.writeUInt16LE(2, 32)
wave.writeUInt16LE(16, 34)
wave.write('data', 36)
wave.writeUInt32LE(wave.length - 44, 40)
let offline = false
let jellyfinExpired = false
let largeLibrary = false
let indexing = false
let copiesEnabled = false
const csp =
  "default-src 'none'; style-src 'self'; script-src 'self'; worker-src 'self'; manifest-src 'self'; media-src 'self'; connect-src 'self'; img-src 'self'; base-uri 'none'; frame-ancestors 'none'"
http
  .createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://localhost')
      if (url.pathname === '/test/jellyfin-session' && req.method === 'POST') {
        jellyfinExpired = url.searchParams.get('expired') === '1'
        res.end('ok')
        return
      }
      if (url.pathname === '/test/network' && req.method === 'POST') {
        offline = url.searchParams.get('offline') === '1'
        res.end('ok')
        return
      }
      if (url.pathname === '/test/large-library' && req.method === 'POST') {
        largeLibrary = url.searchParams.get('enabled') === '1'
        res.end('ok')
        return
      }
      if (url.pathname === '/test/jellyfin-index' && req.method === 'POST') {
        indexing = url.searchParams.get('pending') === '1'
        res.end('ok')
        return
      }
      if (url.pathname === '/test/copies' && req.method === 'POST') {
        copiesEnabled = url.searchParams.get('enabled') === '1'
        res.end('ok')
        return
      }
      if (offline) {
        res.writeHead(503)
        res.end('Test host unavailable')
        return
      }
      if (url.pathname === '/api/catalog/groups' || url.pathname === '/api/catalog/groups/local') {
        const params = url.searchParams
        const query = url.pathname.endsWith('/local')
          ? {
              sourceIds: ['local'],
              view: params.get('view'),
              q: params.get('q'),
              offset: Number(params.get('offset')),
              limit: 50,
              collection: params.has('group')
                ? {
                    kind: params.get('kind'),
                    id: params.get('group'),
                    copyId: params.get('copy'),
                  }
                : undefined,
            }
          : JSON.parse(await Array.fromAsync(req).then((chunks) => Buffer.concat(chunks).toString('utf8')))
        query.q = String(query.q || '').toLowerCase()
        res.setHeader('Cache-Control', 'no-store')
        res.setHeader('Content-Type', 'application/json')
        res.end(JSON.stringify(groupedPage(query)))
        return
      }
      if (req.method !== 'GET') {
        res.writeHead(405)
        res.end()
        return
      }
      if (url.pathname === '/api/catalog/search') {
        const kind = url.searchParams.get('kind')
        const q = (url.searchParams.get('q') ?? '').toLowerCase()
        if (url.searchParams.get('sources') !== jellyfinSource || !['tracks', 'albums', 'artists'].includes(kind)) {
          res.writeHead(400)
          res.end('{}')
          return
        }
        res.setHeader('Cache-Control', 'no-store')
        res.setHeader('Content-Type', 'application/json')
        res.end(
          JSON.stringify({
            local: localPage(kind, q),
            jellyfin: {
              [jellyfinSource]: jellyfinExpired
                ? { code: 'disconnected', message: 'Jellyfin is disconnected' }
                : jellyfinPage(kind, q),
            },
          })
        )
        return
      }
      if (url.pathname.startsWith('/api/jellyfin/')) {
        res.setHeader('Cache-Control', 'no-store')
        if (jellyfinExpired) {
          res.writeHead(401)
          res.end('{}')
          return
        }
        if (url.pathname === '/api/jellyfin/libraries') {
          res.setHeader('Content-Type', 'application/json')
          res.end(JSON.stringify([{ id: 'a1', name: 'Synthetic Jellyfin music', sourceId: jellyfinSource }]))
          return
        }
        const metadata = /^\/api\/jellyfin\/(jf_[a-f0-9_]+)\/metadata$/.exec(url.pathname)
        if (metadata) {
          const track = jellyfinTracks.find((item) => item.id === metadata[1])
          res.statusCode = track ? 200 : 404
          res.setHeader('Content-Type', 'application/json')
          res.end(JSON.stringify(track ?? {}))
          return
        }
        if (url.pathname === '/api/jellyfin/items') {
          const kind = url.searchParams.get('kind')
          const search = url.searchParams.get('search')?.toLowerCase() ?? ''
          if (
            url.searchParams.get('library') !== 'a1' ||
            url.searchParams.get('sourceId') !== jellyfinSource ||
            !['tracks', 'albums', 'artists'].includes(kind)
          ) {
            res.writeHead(400)
            res.end('{}')
            return
          }
          const album = url.searchParams.get('album')
          const artist = url.searchParams.get('artist')
          const offset = Number(url.searchParams.get('offset') ?? 0)
          const limit = Number(url.searchParams.get('limit') ?? 50)
          const matches =
            (!album || album === 'aa') && (!artist || artist === 'ab')
              ? jellyfinPage(kind, search, offset, limit)
              : { items: [], total: 0, revision: 1 }
          res.setHeader('Content-Type', 'application/json')
          res.end(JSON.stringify(matches))
          return
        }
      }
      if (/^\/api\/(tracks\/\d+|jellyfin\/jf_[a-f0-9_]+)\/stream$/.test(url.pathname)) {
        const range = /bytes=(\d+)-(\d*)/.exec(req.headers.range || '')
        const start = range ? Number(range[1]) : 0
        const end = range?.[2] ? Math.min(Number(range[2]), wave.length - 1) : wave.length - 1
        res.setHeader('Content-Type', 'audio/wav')
        res.setHeader('Accept-Ranges', 'bytes')
        if (range) {
          res.statusCode = 206
          res.setHeader('Content-Range', `bytes ${start}-${end}/${wave.length}`)
        }
        res.setHeader('Content-Length', end - start + 1)
        res.end(wave.subarray(start, end + 1))
        return
      }
      if (url.pathname.includes('artwork')) {
        res.setHeader('Content-Type', 'image/png')
        res.end(await readFile(resolve('src-tauri/src/remote_access/icon-192.png')))
        return
      }
      if (url.pathname.startsWith('/api/')) {
        res.setHeader('Content-Type', 'application/json')
        res.setHeader('x-jukebox-catalog-revision', '1')
        const q = (url.searchParams.get('q') || '').toLowerCase()
        const limit = Number(url.searchParams.get('limit') || 50)
        if (url.pathname === '/api/tracks') {
          const offset = Number(url.searchParams.get('cursor') || 0)
          const { items, nextCursor } = localPage('tracks', q, offset, limit)
          if (nextCursor) res.setHeader('x-jukebox-next-cursor', nextCursor)
          res.end(JSON.stringify(items))
          return
        }
        const offset = Number(url.searchParams.get('offset') || 0)
        res.end(
          JSON.stringify(
            localPage(url.pathname.slice('/api/'.length), q, offset, limit, url.searchParams.get('artist'))
          )
        )
        return
      }
      const path = resolve(root, `.${url.pathname === '/' ? '/index.html' : url.pathname}`)
      if (!path.startsWith(root + sep) || path.endsWith('q-manifest.json')) {
        res.writeHead(404)
        res.end()
        return
      }
      const content = await readFile(path)
      const mime = {
        '.html': 'text/html',
        '.js': 'text/javascript',
        '.mjs': 'text/javascript',
        '.css': 'text/css',
        '.json': 'application/json',
        '.webmanifest': 'application/manifest+json',
        '.png': 'image/png',
        '.svg': 'image/svg+xml',
      }[extname(path)]
      res.setHeader('Content-Type', mime || 'application/octet-stream')
      res.setHeader('Cache-Control', 'no-store')
      if (path.endsWith('index.html')) res.setHeader('Content-Security-Policy', csp)
      res.end(content)
    } catch {
      res.writeHead(404)
      res.end('Not found')
    }
  })
  .listen(port, '127.0.0.1', function () {
    console.log(`Mobile fixture: http://127.0.0.1:${this.address().port}`)
  })
