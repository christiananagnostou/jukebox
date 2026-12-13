import { encode, QrCodeDataType } from 'uqr'
import { expect, it } from 'vitest'

import { pairingCode } from './PairingCode'

it('keeps all alignment marks and a quiet border even when the address length changes', () => {
  const cases = new Set<boolean>()
  for (const length of [1, 7, 15, 25, 32, 37, 42, 52, 63]) {
    const address = `https://${'a'.repeat(length)}.example.test:8443`
    const code = pairingCode(address)
    const { types, data, size } = encode(address, { ecc: 'H', border: 4, minVersion: 4 })
    expect(code.size).toBe(size)
    expect(code.corners).toEqual([
      [4, 4],
      [size - 11, 4],
      [4, size - 11],
    ])
    cases.add(code.logoSize > 0)
    const drawn = new Set(
      [...code.path.matchAll(/M(\d+)\.15 (\d+)\.15/g)].map(([, x, y]) => Number(y) * size + Number(x))
    )
    const expected = new Set<number>()
    const radius = (code.logoSize * size) / 2
    for (const [y, row] of data.entries()) {
      for (const [x, dark] of row.entries()) {
        const covered = radius > 0 && Math.max(Math.abs(x + 0.5 - size / 2), Math.abs(y + 0.5 - size / 2)) < radius + 1
        if (covered) expect(types[y][x]).toBe(QrCodeDataType.Data)
        if (dark && !covered && types[y][x] !== QrCodeDataType.Position) expected.add(y * size + x)
      }
    }
    expect(drawn).toEqual(expected)
  }
  expect(cases).toEqual(new Set([true, false]))
})
