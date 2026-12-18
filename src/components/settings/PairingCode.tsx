import { component$ } from '@builder.io/qwik'
import { encode, QrCodeDataType } from 'uqr'

// Two modules here plus the surrounding panel clearance form the quiet zone.
const margin = 2
const badge = 9

export function pairingCode(address: string) {
  const { data, size, types } = encode(address, { ecc: 'H', border: margin, minVersion: 4 })
  const start = (size - badge) / 2
  // Longer addresses can put an alignment pattern in the middle. Leave it intact.
  const branded = types
    .slice(start, start + badge)
    .every((row) => row.slice(start, start + badge).every((type) => type === QrCodeDataType.Data))
  const modules: string[] = []
  for (const [y, row] of data.entries()) {
    for (const [x, dark] of row.entries()) {
      if (!dark || types[y][x] === QrCodeDataType.Position) continue
      if (branded && x >= start && x < start + badge && y >= start && y < start + badge) continue
      modules.push(`M${x}.15 ${y}.15h.7v.7h-.7z`)
    }
  }
  const far = size - margin - 7
  const corners = [
    [margin, margin],
    [far, margin],
    [margin, far],
  ]
  return { size, corners, path: modules.join(''), logoSize: branded ? (badge - 2) / size : 0 }
}

export const PairingCode = component$(({ address }: { address: string }) => {
  const { size, corners, path, logoSize } = pairingCode(address)
  return (
    <div
      role="img"
      class="pairing-code"
      aria-label={
        address.startsWith('jukebox:') ? 'Scan to pair Jukebox for iPhone' : 'Scan to open Jukebox on your phone'
      }
    >
      <svg aria-hidden="true" viewBox={`0 0 ${size} ${size}`} fill="currentColor" stroke="currentColor">
        <path d={path} stroke-width=".25" stroke-linejoin="round" />
        {corners.map(([x, y]) => (
          <g key={`${x}-${y}`} transform={`translate(${x} ${y})`}>
            <rect x=".5" y=".5" width="6" height="6" rx="1.25" fill="none" />
            <rect x="2" y="2" width="3" height="3" rx=".65" stroke="none" />
          </g>
        ))}
      </svg>
      {logoSize > 0 && <img alt="" src="/jukebox-icon.png" style={{ width: `${logoSize * 100}%` }} />}
    </div>
  )
})
