export const AUDIO_CACHE = 'jukebox-audio-v1'
export const LIBRARY_CACHE = 'jukebox-library-v1'
export const MAX_OFFLINE_TRACKS = 5
export const MAX_OFFLINE_TRACK_BYTES = 32 * 1024 * 1024

/** Coalesce concurrent reads, bound memory, and invalidate all pages on revision changes. */
export const createLibraryClient = (fetcher = fetch, now = Date.now) => {
  const entries = new Map()
  const pending = new Map()
  let revision = -1
  return {
    clear() {
      entries.clear()
      pending.clear()
      revision = -1
    },
    async get(url, { refresh = false } = {}) {
      const cached = entries.get(url)
      if (!refresh && cached && now() - cached.saved < 45_000) return cached.response.clone()
      if (refresh) {
        entries.delete(url)
        pending.delete(url)
      }
      if (pending.has(url)) return (await pending.get(url)).clone()
      const request = Promise.resolve().then(async () => {
        const controller = new AbortController()
        const timeout = setTimeout(() => controller.abort(), 8_000)
        try {
          const response = await fetcher(url, { signal: controller.signal })
          if (response.ok && response.headers.get('x-jukebox-offline') !== 'true') {
            const header = response.headers.get('x-jukebox-catalog-revision')
            const nextRevision = Number(header ?? (await response.clone().json()).revision)
            if (pending.get(url) !== request || !Number.isSafeInteger(nextRevision) || nextRevision < revision) {
              return response
            }
            if (nextRevision > revision) {
              entries.clear()
              revision = nextRevision
            }
            entries.delete(url)
            entries.set(url, { saved: now(), response: response.clone() })
            while (entries.size > 40) entries.delete(entries.keys().next().value)
          }
          return response
        } finally {
          clearTimeout(timeout)
          if (pending.get(url) === request) pending.delete(url)
        }
      })
      pending.set(url, request)
      return (await request).clone()
    },
  }
}

export const trimCache = async (cache, limit) => {
  const keys = await cache.keys()
  await Promise.all(keys.slice(0, Math.max(0, keys.length - limit)).map((key) => cache.delete(key)))
}

// Cache Storage exposes a sequential stream. Discard the prefix and stop reading at the last requested byte.
const readRange = (body, start, end) => {
  const reader = body.getReader()
  let offset = 0
  return new ReadableStream({
    async pull(controller) {
      while (offset <= end) {
        const { value, done } = await reader.read()
        if (done) throw new Error('Incomplete saved song')
        const from = Math.max(0, start - offset)
        const until = Math.min(value.byteLength, end + 1 - offset)
        offset += value.byteLength
        if (offset > end) {
          controller.enqueue(value.subarray(from, until))
          controller.close()
          void reader.cancel().catch(() => {})
          return
        }
        if (from < until) {
          controller.enqueue(value.subarray(from, until))
          return
        }
      }
    },
    cancel(reason) {
      return reader.cancel(reason)
    },
  })
}

/** Serve Safari's bounded, open, and suffix byte ranges from a complete saved track. */
export const cachedAudioResponse = async (response, range) => {
  if (!range) return response
  const length = response.headers.get('content-length')
  const size = length !== null && /^\d+$/.test(length) ? Number(length) : NaN
  // Older or externally populated cache entries may have no length header.
  const blob = Number.isSafeInteger(size) && response.body ? null : await response.blob()
  const total = blob?.size ?? size
  const match = /^bytes=(\d*)-(\d*)$/.exec(range)
  const invalid = () => {
    if (!blob) void response.body.cancel().catch(() => {})
    return new Response(null, { status: 416, headers: { 'Content-Range': `bytes */${total}` } })
  }
  if (!match || (!match[1] && !match[2]) || !total) return invalid()
  const start = match[1] ? Number(match[1]) : Math.max(0, total - Number(match[2]))
  const end = match[1] && match[2] ? Math.min(Number(match[2]), total - 1) : total - 1
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start >= total || end < start) return invalid()
  const headers = new Headers(response.headers)
  headers.set('Content-Range', `bytes ${start}-${end}/${total}`)
  headers.set('Content-Length', String(end - start + 1))
  headers.set('Accept-Ranges', 'bytes')
  return new Response(blob ? blob.slice(start, end + 1) : readRange(response.body, start, end), {
    status: 206,
    headers,
  })
}

/** Stream into a bounded buffer; never save partial or oversized media responses. */
export const saveOfflineTrack = async (cache, url, fetcher = fetch) => {
  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), 60_000)
  try {
    const response = await fetcher(url, { cache: 'no-store', signal: controller.signal })
    if (!response.ok || response.status === 206 || !response.body)
      throw new Error('Could not save this song. Try again when connected.')
    if (Number(response.headers.get('content-length')) > MAX_OFFLINE_TRACK_BYTES) {
      controller.abort()
      throw new Error('This song is too large to save offline (32 MB maximum).')
    }
    const reader = response.body.getReader()
    const chunks = []
    let size = 0
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      size += value.byteLength
      if (size > MAX_OFFLINE_TRACK_BYTES) {
        await reader.cancel()
        throw new Error('This song is too large to save offline (32 MB maximum).')
      }
      chunks.push(value)
    }
    if (!size) throw new Error('This song did not download. Try again.')
    const headers = new Headers(response.headers)
    headers.set('Content-Length', String(size))
    await cache.put(url, new Response(new Blob(chunks), { headers }))
    await trimCache(cache, MAX_OFFLINE_TRACKS)
  } finally {
    clearTimeout(timeout)
  }
}
