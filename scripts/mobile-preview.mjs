// Synthetic, loopback-only test server for the production mobile build. Never serves user music.
import http from 'node:http'
import { readFile } from 'node:fs/promises'
import { resolve, extname, sep } from 'node:path'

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
      if (offline) {
        res.writeHead(503)
        res.end('Test host unavailable')
        return
      }
      if (req.method !== 'GET') {
        res.writeHead(405)
        res.end()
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
          const items = (
            kind === 'tracks'
              ? jellyfinTracks
              : [
                  {
                    id: `${jellyfinSource}_${kind === 'albums' ? 'aa' : 'ab'}`,
                    name: kind === 'albums' ? 'Server album' : 'Server artist',
                    kind,
                    album: '',
                    artist: 'Server artist',
                    duration: '',
                    trackNumber: 0,
                  },
                ]
          ).filter((item) => item.name.toLowerCase().includes(search))
          const album = url.searchParams.get('album')
          const artist = url.searchParams.get('artist')
          const matches = (!album || album === 'aa') && (!artist || artist === 'ab') ? items : []
          res.setHeader('Content-Type', 'application/json')
          res.end(JSON.stringify({ items: matches, total: matches.length }))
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
        if (url.pathname === '/api/tracks') {
          const matches = (largeLibrary ? tracks : tracks.slice(0, 6)).filter((track) =>
            track.title.toLowerCase().includes(q)
          )
          const offset = Number(url.searchParams.get('cursor') || 0)
          const limit = Number(url.searchParams.get('limit') || 50)
          if (offset + limit < matches.length) res.setHeader('x-jukebox-next-cursor', String(offset + limit))
          res.end(JSON.stringify(matches.slice(offset, offset + limit)))
          return
        }
        res.end(
          JSON.stringify(
            url.pathname === '/api/artists'
              ? {
                  items: 'first artist'.includes(q)
                    ? [{ name: 'First artist', value: 'First artist', albumCount: 1, trackCount: 6 }]
                    : [],
                  total: Number('first artist'.includes(q)),
                  revision: 1,
                }
              : {
                  items: 'together'.includes(q)
                    ? [
                        {
                          name: 'Together',
                          value: 'Together',
                          artist: 'Various Artists',
                          artistValue: '',
                          date: '2026',
                          trackCount: 6,
                          isCompilation: true,
                        },
                      ]
                    : [],
                  total: Number('together'.includes(q)),
                  revision: 1,
                }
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
