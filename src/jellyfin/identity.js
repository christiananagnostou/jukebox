/** @param {unknown} id */
export function parseJellyfinId(id) {
  if (typeof id !== 'string') return undefined
  const match = /^jf_([a-f0-9]{16}(?:[a-f0-9]{16})?)_([a-fA-F0-9-]{1,64})_([a-fA-F0-9-]{1,64})$/.exec(id)
  if (!match) return undefined
  return {
    binding: match[1].length === 32 ? /** @type {const} */ ('account') : /** @type {const} */ ('legacySession'),
    key: match[1],
    sourceId: match[1].length === 32 ? id.slice(0, id.lastIndexOf('_')) : undefined,
    library: match[2],
    item: match[3],
  }
}
